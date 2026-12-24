import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { readFileNoFollowSync, SAFE_GIT_FLAGS } from '../../protocol/index.js';

const execFileAsync = promisify(execFile);

/**
 * Resolve Claude Code config root respecting CLAUDE_CONFIG_DIR override.
 */
export function getClaudeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.CLAUDE_CONFIG_DIR?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), '.claude');
}

/**
 * Resolve OpenAI Codex CLI home root respecting CODEX_HOME override.
 */
export function getCodexHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.CODEX_HOME?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), '.codex');
}

/**
 * Cross-platform canonical path normalizer (v3.2 Spec 2.1.2):
 * - Strips Windows extended-length prefix `\\?\` (and `\\?\UNC\`)
 * - Converts all `\` separators to `/`
 * - Normalizes Windows drive paths (`C:/...`), WSL mounts (`/mnt/c/...`),
 *   and Git Bash mingw64 drive paths (`/c/Users/...`) bidirectionally to lowercase drive `c:/...`
 * - Strips trailing `/` (preserving root `/` or `c:/` -> `c:`)
 */
export function canonicalizePath(rawPath: string): string {
  if (!rawPath) return '';
  let p = rawPath.trim();

  // Strip Windows extended-length prefixes: \\?\UNC\server\share or \\?\C:\...
  if (/^(?:\\\\\?\\|\/\/\?\/)UNC[\\/]/i.test(p)) {
    p = '//' + p.slice(8);
  } else if (p.startsWith('\\\\?\\') || p.startsWith('//?/')) {
    p = p.slice(4);
  }

  // Normalize all backslashes to POSIX slashes
  p = p.replace(/\\/g, '/');

  // Preserve leading UNC double slash if present, collapse redundant internal slashes
  const isUnc = p.startsWith('//') && !p.startsWith('///');
  p = (isUnc ? '//' : '') + p.replace(/^\/+/, p.startsWith('/') && !isUnc ? '/' : '').replace(/\/{2,}/g, '/');

  // Normalize WSL mount path: /mnt/c/... -> c:/...
  const wslMatch = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/.exec(p);
  if (wslMatch) {
    const drive = wslMatch[1].toLowerCase();
    const rest = wslMatch[2] ?? '';
    p = rest ? `${drive}:/${rest}` : `${drive}:`;
  } else {
    // Normalize Windows drive letter: C:/... or C: -> c:/... or c:
    const winDriveMatch = /^([a-zA-Z]):(?:\/(.*))?$/.exec(p);
    if (winDriveMatch) {
      const drive = winDriveMatch[1].toLowerCase();
      const rest = winDriveMatch[2] ?? '';
      p = rest ? `${drive}:/${rest}` : `${drive}:`;
    } else {
      // Normalize Git Bash / MSYS2 / mingw64 single-letter drive mount: /c/Users/... -> c:/Users/...
      // Guarded so real POSIX root directories (all >=2 letters, or if /<letter> actually exists on POSIX) aren't touched.
      const mingwMatch = /^\/([a-zA-Z])\/(.+)$/.exec(p);
      if (mingwMatch) {
        const letter = mingwMatch[1];
        const existsOnPosix = process.platform !== 'win32' && safeRootDirExists(`/${letter}`);
        if (!existsOnPosix) {
          p = `${letter.toLowerCase()}:/${mingwMatch[2]}`;
        }
      }
    }
  }

  // Strip trailing slashes (except bare POSIX root "/")
  if (p.length > 1) {
    p = p.replace(/\/+$/, '');
  }

  return p;
}

const posixSingleLetterCache = new Map<string, boolean>();
function safeRootDirExists(rootCandidate: string): boolean {
  const cached = posixSingleLetterCache.get(rootCandidate);
  if (cached !== undefined) return cached;
  let exists = false;
  try {
    exists = fs.existsSync(rootCandidate);
  } catch {
    exists = false;
  }
  posixSingleLetterCache.set(rootCandidate, exists);
  return exists;
}

function isRawNonPosixWindowsSyntax(rawPath: string): boolean {
  return /^(?:[A-Za-z]:(?:[\\/]|$)|\\\\\?\\|\/\/\?\/)/.test(rawPath.trim());
}

/**
 * Case-aware comparison key for canonical paths:
 * Windows/WSL/mingw drive paths normalize to lowercase (NTFS case-insensitivity);
 * native POSIX paths preserve exact case unless macOS realpath already canonicalized them.
 */
export function pathComparisonKey(rawOrCanonical: string): string {
  const canon = canonicalizePath(rawOrCanonical);
  return /^[a-z]:(?:\/|$)/.test(canon) ? canon.toLowerCase() : canon;
}

/**
 * Check if candidatePath is equal to or nested inside parentPath after cross-platform canonicalization.
 */
export function isPathEqualOrInside(candidatePath: string, parentPath: string): boolean {
  const child = pathComparisonKey(candidatePath);
  const parent = pathComparisonKey(parentPath);
  if (!child || !parent) return false;
  if (child === parent) return true;
  const prefix = parent === '/' ? '/' : `${parent}/`;
  return child.startsWith(prefix);
}

function safeRealpathCanonical(p: string): string {
  try {
    return canonicalizePath(fs.realpathSync.native(p));
  } catch {
    return canonicalizePath(path.resolve(p));
  }
}

/**
 * Pure `fs` zero-subprocess resolver for a directory's Git common-dir (v3.2 Spec 2.1.2).
 *
 * Walks upward looking for `.git`:
 * - If `.git` is a directory -> returns canonicalized `.git` directory path.
 * - If `.git` is a regular file (git worktree or submodule) -> parses `gitdir: <path>`,
 *   checks `<gitdir>/commondir`, and resolves the real shared main `.git` directory.
 * - Uses an optional `Map` cache so thousands of session JSONL headers spawn 0 `git` processes!
 */
export function resolveGitCommonDirFs(
  startDir: string,
  cache: Map<string, string | null> = new Map()
): string | null {
  if (!startDir) return null;

  // Only skip host fs walk on non-win32 when input uses raw Windows drive/UNC syntax (e.g. C:\... or \\?\...)
  // Real WSL2 mounted paths (/mnt/c/...) start with '/' and MUST walk the filesystem normally!
  if (process.platform !== 'win32' && isRawNonPosixWindowsSyntax(startDir)) {
    return null;
  }

  let current = path.resolve(startDir);
  const visited: string[] = [];

  while (true) {
    const cacheKey = canonicalizePath(current);
    if (cache.has(cacheKey)) {
      const hit = cache.get(cacheKey) ?? null;
      for (const v of visited) cache.set(v, hit);
      return hit;
    }
    visited.push(cacheKey);

    const dotGit = path.join(current, '.git');
    try {
      const st = fs.lstatSync(dotGit);
      if (st.isSymbolicLink()) {
        // Refuse symlinked .git to prevent out-of-repo read or device hang
      } else if (st.isDirectory()) {
        const resolved = safeRealpathCanonical(dotGit);
        for (const v of visited) cache.set(v, resolved);
        return resolved;
      } else if (st.isFile()) {
        const dotGitBuf = readFileNoFollowSync(dotGit, 4096);
        const content = dotGitBuf ? dotGitBuf.toString('utf8') : '';
        const m = /^gitdir:\s*(.+)$/m.exec(content);
        if (m) {
          const gitDirRaw = m[1].trim();
          const gitDirAbs = path.resolve(current, gitDirRaw);
          const commonDirFile = path.join(gitDirAbs, 'commondir');
          let finalGitCommon = gitDirAbs;
          const commonBuf = readFileNoFollowSync(commonDirFile, 4096);
          if (commonBuf) {
            const relCommon = commonBuf.toString('utf8').trim();
            if (relCommon) {
              finalGitCommon = path.resolve(gitDirAbs, relCommon);
            }
          }
          const resolved = safeRealpathCanonical(finalGitCommon);
          for (const v of visited) cache.set(v, resolved);
          return resolved;
        }
      }
    } catch {
      // .git does not exist at this level; walk up
    }

    const parent = path.dirname(current);
    if (parent === current) {
      for (const v of visited) cache.set(v, null);
      return null;
    }
    current = parent;
  }
}

export interface RepoAttributionTarget {
  repoRoot: string;
  canonicalRepoRoot: string;
  gitCommonDir: string | null;
  commonDirCache: Map<string, string | null>;
}

/**
 * Resolve the target repository identity once (permitted single `git rev-parse --git-common-dir` call
 * without `--path-format=absolute` for Git <2.31 compatibility, falling back to `resolveGitCommonDirFs`).
 */
export async function resolveTargetRepoIdentity(targetDir: string): Promise<RepoAttributionTarget> {
  const commonDirCache = new Map<string, string | null>();
  const isSyntheticWinOnPosix =
    process.platform !== 'win32' && isRawNonPosixWindowsSyntax(targetDir);

  if (isSyntheticWinOnPosix) {
    return {
      repoRoot: targetDir,
      canonicalRepoRoot: canonicalizePath(targetDir),
      gitCommonDir: null,
      commonDirCache,
    };
  }

  const absTarget = path.resolve(targetDir);
  let realRoot = absTarget;
  try {
    realRoot = fs.realpathSync.native(absTarget);
  } catch {
    realRoot = absTarget;
  }

  let gitCommonDir: string | null = null;
  try {
    const { stdout } = await execFileAsync('git', [...SAFE_GIT_FLAGS, 'rev-parse', '--git-common-dir'], {
      cwd: realRoot,
      timeout: 8000,
    });
    const trimmed = stdout.trim();
    if (trimmed) {
      const absCommon = path.resolve(realRoot, trimmed);
      gitCommonDir = safeRealpathCanonical(absCommon);
      commonDirCache.set(canonicalizePath(realRoot), gitCommonDir);
    }
  } catch {
    gitCommonDir = resolveGitCommonDirFs(realRoot, commonDirCache);
  }

  // If targetDir is inside a git repo subdirectory, find the actual working tree root
  let repoRoot = realRoot;
  let walk = realRoot;
  while (true) {
    try {
      if (fs.existsSync(path.join(walk, '.git'))) {
        repoRoot = walk;
        break;
      }
    } catch {
      // ignore
    }
    const parent = path.dirname(walk);
    if (parent === walk) break;
    walk = parent;
  }

  return {
    repoRoot,
    canonicalRepoRoot: canonicalizePath(repoRoot),
    gitCommonDir,
    commonDirCache,
  };
}

/**
 * Determine with zero subprocesses whether a session JSONL's `cwd` belongs to the target repository
 * (including any associated `git worktree` in sibling directories, subdirectories, or cross-platform
 * Windows/WSL/GitBash drive-path representations, while rejecting nested independent submodules/repos).
 */
export function doesCwdBelongToRepo(
  sessionCwd: string | undefined | null,
  target: RepoAttributionTarget
): boolean {
  if (!sessionCwd) return false;

  const sessionCommonDir = resolveGitCommonDirFs(sessionCwd, target.commonDirCache);
  if (target.gitCommonDir && sessionCommonDir) {
    return pathComparisonKey(sessionCommonDir) === pathComparisonKey(target.gitCommonDir);
  }

  // If sessionCwd resolved to a DIFFERENT git repo (e.g. target had no git, or nested independent git repo)
  if (!target.gitCommonDir && sessionCommonDir) {
    return isPathEqualOrInside(sessionCwd, target.canonicalRepoRoot);
  }

  // Fallback when sessionCwd directory was later deleted from disk or synthetic cross-platform path test
  return isPathEqualOrInside(sessionCwd, target.canonicalRepoRoot);
}
