import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  readFileNoFollowSync,
  SAFE_GIT_DIFF_FLAGS,
  SAFE_GIT_FLAGS,
  toPosixRelPath,
} from '../../protocol/index.js';
import { isActiveDocOrHarnessFile, type RepoInventory, type SafeRepoFile } from './scanner.js';

const execFileAsync = promisify(execFile);

const MAX_TOMBSTONE_SURVIVOR_BYTES = 16 * 1024 * 1024; // 16 MB for generated .pb.go / large source files

export interface TombstoneIndex {
  /** Deleted symbols (len >= 6) from recent 200 non-merge commits that have 0 matches in current codebase */
  extinctDeletedSymbols: Set<string>;
  /** Extinct old POSIX repo-relative file path -> surviving current POSIX repo-relative path via git mv */
  renamedFiles: Map<string, string>;
  /** Whether D-02 was skipped due to shallow clone (<5 parented commits with .git/shallow) */
  skippedDueToShallowClone: boolean;
  shallowNote?: string;
}

const SOURCE_CODE_EXT_RE =
  /\.(?:proto|thrift|vue|svelte|astro|mdx|sh|bash|zsh|mjs|cjs|mts|cts|jsx|tsx|ts|js|py|go|rs|java|kt|rb|php|cs|swift|c|cc|cpp|h|hpp|prisma|sql|graphql|gql)$/i;

const DELETED_DECL_PATTERNS: RegExp[] = [
  // TS/JS exported declarations
  /^-\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]{5,})\b/,
  // Python top-level or method def/class
  /^-\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]{5,})\b/,
  // Go exported func / method / type
  /^-\s*func\s+(?:\([^)]+\)\s*)?([A-Z][A-Za-z0-9_]{5,})\b/,
  /^-\s*type\s+([A-Z][A-Za-z0-9_]{5,})\b/,
  // Rust public items
  /^-\s*pub\s+(?:async\s+|const\s+|unsafe\s+)*(?:fn|struct|enum|trait|type|mod)\s+([A-Za-z_][A-Za-z0-9_]{5,})\b/,
];

function readSurvivorTextFile(file: SafeRepoFile): string | null {
  if (file.sizeBytes > MAX_TOMBSTONE_SURVIVOR_BYTES) return null;
  const buf = readFileNoFollowSync(file.absPath, MAX_TOMBSTONE_SURVIVOR_BYTES);
  if (!buf) return null;
  if (buf.indexOf(0x00) !== -1) return null;
  return buf.toString('utf8');
}

function parseRenameLines(stdout: string, rawMap: Map<string, string>): void {
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine || !rawLine.startsWith('R')) continue;
    const parts = rawLine.split('\t');
    if (parts.length < 3) continue;
    const oldPath = toPosixRelPath(parts[1].trim());
    const newPath = toPosixRelPath(parts[2].trim());
    if (!oldPath || !newPath || oldPath === newPath) continue;
    if (!rawMap.has(oldPath)) {
      rawMap.set(oldPath, newPath);
    }
  }
}

/**
 * Collect recent `git mv` / rename chains (`A -> B`, `B -> C` => `A -> C`)
 * mapping extinct old paths (`!allFilesSet.has(old)`) to surviving current paths (`allFilesSet.has(cur)`).
 */
export async function collectGitRenamedFiles(
  inventory: RepoInventory,
  hasDotGit: boolean
): Promise<Map<string, string>> {
  const renamedFiles = new Map<string, string>();
  if (!hasDotGit) return renamedFiles;

  const repoRoot = inventory.realRepoRoot;
  const rawMap = new Map<string, string>();

  // 1. Check staged-but-uncommitted git mv renames first (newest)
  try {
    const { stdout: stagedOut } = await execFileAsync(
      'git',
      [
        ...SAFE_GIT_FLAGS,
        '-c',
        'core.quotePath=false',
        'diff',
        ...SAFE_GIT_DIFF_FLAGS,
        '--cached',
        '--diff-filter=R',
        '-M',
        '--name-status',
      ],
      { cwd: repoRoot, timeout: 5000, maxBuffer: 4 * 1024 * 1024 }
    );
    parseRenameLines(stagedOut, rawMap);
  } catch {
    // ignore if HEAD doesn't exist or git fails
  }

  // 2. Check recent 200 parented commits (newest to oldest)
  try {
    const { stdout: logOut } = await execFileAsync(
      'git',
      [
        ...SAFE_GIT_FLAGS,
        '-c',
        'core.quotePath=false',
        'log',
        ...SAFE_GIT_DIFF_FLAGS,
        '-n',
        '200',
        '--min-parents=1',
        '--diff-filter=R',
        '-M',
        '--name-status',
        '--format=',
      ],
      { cwd: repoRoot, timeout: 8000, maxBuffer: 8 * 1024 * 1024 }
    );
    parseRenameLines(logOut, rawMap);
  } catch {
    // ignore
  }

  // 3. Follow transitive rename chains (A -> B, B -> C => A -> C)
  for (const [oldPath, directNext] of rawMap.entries()) {
    if (inventory.allFilesSet.has(oldPath)) continue;
    let cur = directNext;
    const visited = new Set<string>([oldPath]);
    while (rawMap.has(cur) && !visited.has(cur)) {
      visited.add(cur);
      cur = rawMap.get(cur)!;
    }
    if (cur !== oldPath && inventory.allFilesSet.has(cur)) {
      renamedFiles.set(oldPath, cur);
    }
  }

  return renamedFiles;
}

async function findGitGrepSurvivors(
  repoRoot: string,
  candidates: string[]
): Promise<Set<string>> {
  const survivors = new Set<string>();
  if (candidates.length === 0) return survivors;

  const candidateSet = new Set(candidates);
  const excludeArgs = [
    '--',
    '.',
    ':(exclude)*.md',
    ':(exclude)*.mdc',
    ':(exclude).cursorrules',
    ':(exclude).windsurfrules',
    ':(exclude).clinerules',
    ':(exclude).clinerules/**',
    ':(exclude).cline/rules/**',
    ':(exclude).roorules',
    ':(exclude).roorules-*',
    ':(exclude).roo/rules*/**',
    ':(exclude).reporot-baseline.json',
    ':(exclude)reporot-fixes/**',
    ':(exclude)benchmark/**',
    ':(exclude)tests/fixtures/**',
    ':(exclude)test/fixtures/**',
  ];

  // Process in batches of 40 symbols
  const batchSize = 40;
  for (let i = 0; i < candidates.length; i += batchSize) {
    const batch = candidates.slice(i, i + batchSize);
    const args = [...SAFE_GIT_FLAGS, 'grep', '-Fw', '-I', '-o', '-h'];
    for (const sym of batch) {
      args.push('-e', sym);
    }
    args.push(...excludeArgs);

    try {
      const { stdout } = await execFileAsync('git', args, {
        cwd: repoRoot,
        timeout: 8000,
        maxBuffer: 16 * 1024 * 1024,
      });
      for (const line of stdout.split(/\r?\n/)) {
        const sym = line.trim();
        if (sym && candidateSet.has(sym)) {
          survivors.add(sym);
        }
      }
    } catch (err: unknown) {
      const code = (err as { code?: number | string } | null)?.code;
      if (code === 1) {
        // Exit code 1 means 0 matches found across tracked non-Markdown files
        continue;
      }
      // Fallback (e.g., maxBuffer exceeded on a very frequent symbol): check each symbol individually with -q
      for (const sym of batch) {
        try {
          await execFileAsync(
            'git',
            [...SAFE_GIT_FLAGS, 'grep', '-Fw', '-I', '-q', '-e', sym, ...excludeArgs],
            {
              cwd: repoRoot,
              timeout: 5000,
            }
          );
          // Exit 0 => at least 1 non-Markdown match exists!
          survivors.add(sym);
        } catch {
          // Exit 1 (no match) or git unavailable -> keep prior safeFiles result
        }
      }
    }
  }

  return survivors;
}

/**
 * Build the Dual-Evidence 200-Commit Tombstone Index (v3.2 Spec 2.1.5 & v3.1 Blueprint 2.2.B):
 * 1. Mandatory `--min-parents=1` prevents shallow-clone root commit from dumping the entire repo into RAM!
 * 2. Detects shallow clone (`.git/shallow` present and `< 5` parented commits) and gracefully skips `D-02`.
 * 3. Verifies 0 whole-word occurrences across ALL current non-doc source files (up to 16 MB for `.pb.go`/generated)
 *    AND confirms via `git grep -Fw -I` ground-truth safety net before marking a symbol extinct.
 * 4. Also collects recent `git mv` rename chains (`renamedFiles`) for deterministic `fix` remediation.
 */
export async function buildTombstoneIndex(
  inventory: RepoInventory,
  docReferencedFilter?: ReadonlySet<string>
): Promise<TombstoneIndex> {
  const repoRoot = inventory.realRepoRoot;

  // Check if .git exists and whether it is a shallow clone
  let hasDotGit = false;
  let isShallow = false;
  try {
    const dotGit = path.join(repoRoot, '.git');
    const st = fs.lstatSync(dotGit);
    if (!st.isSymbolicLink() && (st.isDirectory() || st.isFile())) {
      hasDotGit = true;
      let gitDir = dotGit;
      if (st.isFile()) {
        const dotGitBuf = readFileNoFollowSync(dotGit, 4096);
        const txt = dotGitBuf ? dotGitBuf.toString('utf8') : '';
        const m = /^gitdir:\s*(.+)$/m.exec(txt);
        if (m) gitDir = path.resolve(repoRoot, m[1].trim());
      }
      let commonDir = gitDir;
      const commonDirFile = path.join(gitDir, 'commondir');
      const commonBuf = readFileNoFollowSync(commonDirFile, 4096);
      if (commonBuf) {
        const rel = commonBuf.toString('utf8').trim();
        if (rel) commonDir = path.resolve(gitDir, rel);
      }
      if (fs.existsSync(path.join(gitDir, 'shallow')) || fs.existsSync(path.join(commonDir, 'shallow'))) {
        isShallow = true;
      }
    }
  } catch {
    // ignore
  }

  const renamedFiles = await collectGitRenamedFiles(inventory, hasDotGit);

  if (docReferencedFilter && docReferencedFilter.size === 0) {
    return {
      extinctDeletedSymbols: new Set(),
      renamedFiles,
      skippedDueToShallowClone: false,
    };
  }

  if (isShallow) {
    try {
      const { stdout: countOut } = await execFileAsync(
        'git',
        [...SAFE_GIT_FLAGS, 'rev-list', '--count', '--min-parents=1', '-n', '10', 'HEAD'],
        { cwd: repoRoot, timeout: 8000 }
      );
      const parentedCount = Number(countOut.trim()) || 0;
      if (parentedCount < 5) {
        return {
          extinctDeletedSymbols: new Set(),
          renamedFiles,
          skippedDueToShallowClone: true,
          shallowNote: `Shallow clone detected (${parentedCount} parented commits < 5); skipped D-02 tombstone scan safely.`,
        };
      }
    } catch {
      return {
        extinctDeletedSymbols: new Set(),
        renamedFiles,
        skippedDueToShallowClone: true,
        shallowNote: 'Shallow clone detected; skipped D-02 tombstone scan safely.',
      };
    }
  }

  let logPatch = '';
  try {
    const { stdout } = await execFileAsync(
      'git',
      [
        ...SAFE_GIT_FLAGS,
        'log',
        ...SAFE_GIT_DIFF_FLAGS,
        '-n',
        '200',
        '--min-parents=1',
        '-p',
        '-U0',
        '--no-merges',
        '--',
        '*.ts',
        '*.tsx',
        '*.js',
        '*.mjs',
        '*.py',
        '*.go',
        '*.rs',
      ],
      {
        cwd: repoRoot,
        timeout: 8000,
        maxBuffer: 32 * 1024 * 1024,
      }
    );
    logPatch = stdout;
  } catch {
    return {
      extinctDeletedSymbols: new Set(),
      renamedFiles,
      skippedDueToShallowClone: false,
    };
  }

  if (!logPatch) {
    return {
      extinctDeletedSymbols: new Set(),
      renamedFiles,
      skippedDueToShallowClone: false,
    };
  }

  const deletedCandidates = new Set<string>();
  const lines = logPatch.split('\n');
  for (const line of lines) {
    if (!line.startsWith('-') || line.startsWith('---')) continue;
    if (line.length > 1000) continue;
    for (const re of DELETED_DECL_PATTERNS) {
      const m = re.exec(line);
      if (m && m[1] && m[1].length >= 6) {
        if (!docReferencedFilter || docReferencedFilter.has(m[1])) {
          deletedCandidates.add(m[1]);
        }
        break;
      }
    }
  }

  if (deletedCandidates.size === 0) {
    return {
      extinctDeletedSymbols: new Set(),
      renamedFiles,
      skippedDueToShallowClone: false,
    };
  }

  // Second evidence: scan current working-tree code/config (up to 16 MB for generated .pb.go / IDL files)
  const survivingCodeIdentifiers = new Set<string>();
  const identRe = /[A-Za-z_$][A-Za-z0-9_$]{5,}/g;

  for (const file of inventory.safeFiles) {
    if (
      /^(?:benchmark|tests?\/fixtures|reporot-fixes)\//i.test(file.relPath) ||
      file.relPath === '.reporot-baseline.json'
    ) {
      continue;
    }
    if (
      file.relPath.endsWith('.md') ||
      file.relPath.endsWith('.mdc') ||
      isActiveDocOrHarnessFile(file.relPath)
    ) {
      continue;
    }
    if (
      !SOURCE_CODE_EXT_RE.test(file.relPath) &&
      !file.relPath.endsWith('.json') &&
      !file.relPath.endsWith('.yaml') &&
      !file.relPath.endsWith('.yml') &&
      !file.relPath.endsWith('.toml')
    ) {
      continue;
    }
    const content = readSurvivorTextFile(file);
    if (!content) continue;
    let m: RegExpExecArray | null;
    identRe.lastIndex = 0;
    while ((m = identRe.exec(content)) !== null) {
      if (deletedCandidates.has(m[0])) {
        survivingCodeIdentifiers.add(m[0]);
      }
    }
    if (survivingCodeIdentifiers.size === deletedCandidates.size) break;
  }

  const potentiallyExtinct: string[] = [];
  for (const cand of deletedCandidates) {
    if (!survivingCodeIdentifiers.has(cand)) {
      potentiallyExtinct.push(cand);
    }
  }

  // Ultimate Git Ground-Truth Safety Net: verify 0 tracked non-Markdown occurrences via `git grep -Fw -I`
  if (potentiallyExtinct.length > 0 && hasDotGit) {
    const gitSurvivors = await findGitGrepSurvivors(repoRoot, potentiallyExtinct);
    for (const sym of gitSurvivors) {
      survivingCodeIdentifiers.add(sym);
    }
  }

  const extinctDeletedSymbols = new Set<string>();
  for (const cand of deletedCandidates) {
    if (!survivingCodeIdentifiers.has(cand)) {
      extinctDeletedSymbols.add(cand);
    }
  }

  return {
    extinctDeletedSymbols,
    renamedFiles,
    skippedDueToShallowClone: false,
  };
}
