import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { slugifyHeading, toPosixRelPath } from '../../protocol/index.js';

const execFileAsync = promisify(execFile);

export const MAX_SCAN_FILE_BYTES = 1_048_576; // 1 MB anti-DoS cap
export const MAX_SCAN_LINE_CHARS = 10_000;    // 10k chars anti-ReDoS cap

export interface SafeRepoFile {
  relPath: string; // POSIX relative path
  absPath: string;
  sizeBytes: number;
}

export interface RepoInventory {
  repoRoot: string;
  realRepoRoot: string;
  /** All safe non-symlink relative POSIX file paths in repo */
  allFilesSet: Set<string>;
  /** All safe non-symlink directory relative POSIX paths in repo */
  allDirsSet: Set<string>;
  safeFiles: SafeRepoFile[];
  skippedSymlinks: number;
  skippedOversizedOrBinary: number;
  isTemplateRepo: boolean;
}

const IGNORED_WALK_DIRS = new Set([
  '.git',
  '.worktrees',
  'worktrees',
  '.claude',
  'node_modules',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.output',
  '.cache',
  'coverage',
  '.wrangler',
  'reporot-fixes',
  'vendor',
  'target',
  '.venv',
  'venv',
  '__pycache__',
]);

const MAX_NON_GIT_WALK_FILES = 10_000;

/**
 * Discover repository files safely enforcing all 4 Host Security Defenses:
 * 1. `execFile("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { timeout: 8000 })`
 * 2. `fs.lstatSync` physically rejecting all symlinks + `realpath` containment inside `realRepoRoot`
 * 3. Size `< 1MB` and `\0` binary check deferred to content reader
 */
export async function discoverSafeRepoInventory(repoPath: string): Promise<RepoInventory> {
  const absRoot = path.resolve(repoPath);
  const realRepoRoot = fs.realpathSync.native(absRoot);
  const rootPrefix = realRepoRoot.endsWith(path.sep) ? realRepoRoot : realRepoRoot + path.sep;

  let candidateRelPaths: string[] = [];
  let gitSucceeded = false;

  try {
    const { stdout } = await execFileAsync(
      'git',
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      {
        cwd: realRepoRoot,
        timeout: 8000,
        maxBuffer: 16 * 1024 * 1024,
      }
    );
    candidateRelPaths = stdout
      .split('\0')
      .map((s) => s.trim())
      .filter(Boolean);
    gitSucceeded = true;
  } catch {
    gitSucceeded = false;
  }

  if (!gitSucceeded) {
    // Fallback pure-fs directory walk rejecting symlinks, nested Git repos, and capping file count
    const stack = [''];
    while (stack.length > 0 && candidateRelPaths.length < MAX_NON_GIT_WALK_FILES) {
      const relDir = stack.pop()!;
      const absDir = relDir ? path.join(realRepoRoot, relDir) : realRepoRoot;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
      } catch {
        continue;
      }
      if (relDir !== '' && entries.some((e) => e.name === '.git')) {
        continue;
      }
      for (const entry of entries) {
        if (candidateRelPaths.length >= MAX_NON_GIT_WALK_FILES) break;
        if (entry.isSymbolicLink()) continue;
        if (relDir === '.claude' && entry.name === 'worktrees') continue;
        const childRel = relDir ? `${relDir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (!IGNORED_WALK_DIRS.has(entry.name)) {
            stack.push(childRel);
          }
        } else if (entry.isFile()) {
          candidateRelPaths.push(childRel);
        }
      }
    }
  }

  const allFilesSet = new Set<string>();
  const allDirsSet = new Set<string>(['', '.']);
  const safeFiles: SafeRepoFile[] = [];
  let skippedSymlinks = 0;
  // Memoize intermediate directory symlink checks so large monorepos don't repeat O(F * Depth) lstatSync syscalls
  const dirSafeCache = new Map<string, boolean>();

  for (const rawRel of candidateRelPaths) {
    const posixRel = toPosixRelPath(rawRel);
    if (!posixRel || posixRel.startsWith('.claude/worktrees/') || posixRel.startsWith('reporot-fixes/')) continue;

    // Check intermediate path segments for symlinks as well!
    const segments = posixRel.split('/');
    let hasSymlinkAncestor = false;
    let accum = realRepoRoot;
    for (let i = 0; i < segments.length - 1; i++) {
      accum = path.join(accum, segments[i]);
      let dirSafe = dirSafeCache.get(accum);
      if (dirSafe === undefined) {
        try {
          const st = fs.lstatSync(accum);
          dirSafe = !st.isSymbolicLink() && st.isDirectory();
        } catch {
          dirSafe = false;
        }
        dirSafeCache.set(accum, dirSafe);
      }
      if (!dirSafe) {
        hasSymlinkAncestor = true;
        break;
      }
    }
    if (hasSymlinkAncestor) {
      skippedSymlinks++;
      continue;
    }

    const absFile = path.join(realRepoRoot, ...segments);
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(absFile);
    } catch {
      continue;
    }
    if (lst.isSymbolicLink()) {
      skippedSymlinks++;
      continue;
    }
    if (!lst.isFile()) continue;

    // Since realRepoRoot is canonical and every intermediate segment + leaf passed !isSymbolicLink(),
    // absFile is guaranteed canonical; enforce strict prefix containment inside realRepoRoot.
    const realFile = path.resolve(absFile);
    if (realFile !== realRepoRoot && !realFile.startsWith(rootPrefix)) {
      skippedSymlinks++;
      continue;
    }

    allFilesSet.add(posixRel);
    let dirCursor = path.posix.dirname(posixRel);
    while (dirCursor && dirCursor !== '.' && !allDirsSet.has(dirCursor)) {
      allDirsSet.add(dirCursor);
      dirCursor = path.posix.dirname(dirCursor);
    }

    safeFiles.push({
      relPath: posixRel,
      absPath: realFile,
      sizeBytes: lst.size,
    });
  }

  safeFiles.sort((a, b) => a.relPath.localeCompare(b.relPath));

  const isTemplateRepo =
    allFilesSet.has('cookiecutter.json') ||
    allFilesSet.has('plopfile.js') ||
    allFilesSet.has('plopfile.ts') ||
    allDirsSet.has('templates') ||
    allDirsSet.has('archetypes');

  return {
    repoRoot: absRoot,
    realRepoRoot,
    allFilesSet,
    allDirsSet,
    safeFiles,
    skippedSymlinks,
    skippedOversizedOrBinary: 0,
    isTemplateRepo,
  };
}

/**
 * Safely read a text file enforcing `< 1MB` and zero `\0` binary bytes.
 */
export function readSafeTextFile(file: SafeRepoFile, inventory?: RepoInventory): string | null {
  if (file.sizeBytes > MAX_SCAN_FILE_BYTES) {
    if (inventory) inventory.skippedOversizedOrBinary++;
    return null;
  }
  let buf: Buffer;
  try {
    const lst = fs.lstatSync(file.absPath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_SCAN_FILE_BYTES) {
      if (inventory) inventory.skippedOversizedOrBinary++;
      return null;
    }
    buf = fs.readFileSync(file.absPath);
  } catch {
    return null;
  }
  // Check for NUL byte -> binary file
  if (buf.indexOf(0x00) !== -1) {
    if (inventory) inventory.skippedOversizedOrBinary++;
    return null;
  }
  return buf.toString('utf8');
}

export interface ParsedMarkdownLine {
  lineNumber: number; // 1-based
  raw: string;
  skippedLongLine: boolean;
  inCodeFence: boolean;
  codeFenceLang: string;
  inHtmlComment: boolean;
  inYamlFrontmatter: boolean;
  headingSlug: string;
  headingTitle: string;
}

export interface ParsedMarkdownDoc {
  relPath: string;
  rawText: string;
  rawLines: string[];
  lines: ParsedMarkdownLine[];
  hasUnclosedFrontmatter: boolean;
  frontmatterText: string;
}

/**
 * O(N) single-pass Markdown line state machine (no catastrophic regex backtracking).
 */
export function parseMarkdownDocument(relPath: string, content: string): ParsedMarkdownDoc {
  const rawLines = content.split(/\r?\n/);
  const lines: ParsedMarkdownLine[] = [];

  let inYamlFrontmatter = false;
  let frontmatterClosed = true;
  const frontmatterLines: string[] = [];
  if (rawLines[0]?.trim() === '---') {
    inYamlFrontmatter = true;
    frontmatterClosed = false;
  }

  let inCodeFence = false;
  let codeFenceMarker = '';
  let codeFenceLang = '';
  let inHtmlComment = false;
  let headingSlug = 'root';
  let headingTitle = '';

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    const lineNumber = i + 1;

    if (raw.length > MAX_SCAN_LINE_CHARS) {
      lines.push({
        lineNumber,
        raw: '',
        skippedLongLine: true,
        inCodeFence,
        codeFenceLang,
        inHtmlComment,
        inYamlFrontmatter,
        headingSlug,
        headingTitle,
      });
      continue;
    }

    if (i === 0 && inYamlFrontmatter) {
      lines.push({
        lineNumber,
        raw,
        skippedLongLine: false,
        inCodeFence: false,
        codeFenceLang: '',
        inHtmlComment: false,
        inYamlFrontmatter: true,
        headingSlug,
        headingTitle,
      });
      continue;
    }

    if (inYamlFrontmatter) {
      if (raw.trim() === '---' || raw.trim() === '...') {
        inYamlFrontmatter = false;
        frontmatterClosed = true;
        lines.push({
          lineNumber,
          raw,
          skippedLongLine: false,
          inCodeFence: false,
          codeFenceLang: '',
          inHtmlComment: false,
          inYamlFrontmatter: true,
          headingSlug,
          headingTitle,
        });
        continue;
      }
      frontmatterLines.push(raw);
      lines.push({
        lineNumber,
        raw,
        skippedLongLine: false,
        inCodeFence: false,
        codeFenceLang: '',
        inHtmlComment: false,
        inYamlFrontmatter: true,
        headingSlug,
        headingTitle,
      });
      continue;
    }

    // Fenced code blocks (``` or ~~~)
    const trimmed = raw.trimStart();
    if (!inHtmlComment) {
      const fenceMatch = /^(`{3,}|~{3,})([^\s`~]*)/.exec(trimmed);
      if (fenceMatch) {
        const marker = fenceMatch[1];
        if (!inCodeFence) {
          inCodeFence = true;
          codeFenceMarker = marker[0].repeat(marker.length);
          codeFenceLang = (fenceMatch[2] ?? '').trim().toLowerCase();
          lines.push({
            lineNumber,
            raw,
            skippedLongLine: false,
            inCodeFence: true,
            codeFenceLang,
            inHtmlComment: false,
            inYamlFrontmatter: false,
            headingSlug,
            headingTitle,
          });
          continue;
        } else if (
          marker[0] === codeFenceMarker[0] &&
          marker.length >= codeFenceMarker.length &&
          trimmed.slice(marker.length).trim() === ''
        ) {
          lines.push({
            lineNumber,
            raw,
            skippedLongLine: false,
            inCodeFence: true,
            codeFenceLang,
            inHtmlComment: false,
            inYamlFrontmatter: false,
            headingSlug,
            headingTitle,
          });
          inCodeFence = false;
          codeFenceMarker = '';
          codeFenceLang = '';
          continue;
        }
      }
    }

    // Multi-line HTML comment tracking outside code fences
    let lineIsComment = inHtmlComment;
    if (!inCodeFence) {
      if (!inHtmlComment && trimmed.startsWith('<!--')) {
        lineIsComment = true;
        if (!trimmed.includes('-->')) {
          inHtmlComment = true;
        }
      } else if (inHtmlComment && raw.includes('-->')) {
        lineIsComment = true;
        inHtmlComment = false;
      }

      // Markdown ATX Heading (# .. ######)
      if (!lineIsComment) {
        const hMatch = /^(#{1,6})\s+(.+?)\s*#*$/.exec(raw);
        if (hMatch) {
          headingTitle = hMatch[2].trim();
          headingSlug = slugifyHeading(headingTitle);
        }
      }
    }

    lines.push({
      lineNumber,
      raw,
      skippedLongLine: false,
      inCodeFence,
      codeFenceLang,
      inHtmlComment: lineIsComment,
      inYamlFrontmatter: false,
      headingSlug,
      headingTitle,
    });
  }

  return {
    relPath,
    rawText: content,
    rawLines,
    lines,
    hasUnclosedFrontmatter: !frontmatterClosed,
    frontmatterText: frontmatterLines.join('\n'),
  };
}

/**
 * Determine whether a repo-relative path is an active Documentation / AI Harness file to audit.
 * Excludes test/benchmark synthetic fixtures, archives, changelogs, and license notices.
 */
export function isActiveDocOrHarnessFile(relPath: string): boolean {
  // Exclude synthetic fixtures, archives, changelogs, legal notices
  if (
    /^(?:benchmark|tests?|__tests__|fixtures|vendor|reporot-fixes|node_modules|dist|site)\//i.test(
      relPath
    )
  ) {
    return false;
  }
  if (/(?:^|\/)(?:archive|archived|deprecated|history|fixtures|__fixtures__)\//i.test(relPath)) {
    return false;
  }
  if (/(?:^|\/)(?:\.scratch|\.opencode)\//i.test(relPath)) {
    return false;
  }
  const base = path.posix.basename(relPath);
  if (/^(?:CHANGELOG\.md|THIRD_PARTY_NOTICES\.md|LICENSE(?:\.md)?)$/i.test(base)) {
    return false;
  }

  if (relPath === '.cursorrules' || relPath === '.github/copilot-instructions.md') {
    return true;
  }
  if (relPath.startsWith('.cursor/rules/') && (relPath.endsWith('.mdc') || relPath.endsWith('.md'))) {
    return true;
  }
  if (relPath.startsWith('.claude/') && relPath.endsWith('.md')) {
    return true;
  }
  if (relPath.endsWith('.md') || relPath.endsWith('.mdc')) {
    return true;
  }
  return false;
}

export function isPrimaryHarnessFile(relPath: string): boolean {
  const base = path.posix.basename(relPath);
  return (
    base === 'CLAUDE.md' ||
    base === 'AGENTS.md' ||
    relPath === '.github/copilot-instructions.md' ||
    relPath === '.cursorrules' ||
    relPath.startsWith('.cursor/rules/')
  );
}
