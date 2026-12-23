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

const ROOT_ROORULES_MODE_RE = /^\.roorules-[A-Za-z0-9_-]+$/;
const ROO_RULES_DIR_FILE_RE = /^\.roo\/rules(?:-[A-Za-z0-9_-]+)?\/.+\.(?:md|markdown|txt)$/i;
const CLINE_WORKFLOW_FILE_RE = /^\.(?:clinerules|cline)\/workflows\/.+\.(?:md|markdown|txt)$/i;
const CLINE_HOOKS_FILE_RE = /^\.(?:clinerules|cline)\/hooks\//i;
const CLINE_RULES_DIR_FILE_RE = /^\.(?:clinerules|cline\/rules)\/.+\.(?:md|markdown|txt)$/i;

function stripInlineYamlComment(val: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < val.length; i++) {
    const ch = val[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && val[i - 1] !== '\\') {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(val[i - 1]))) {
      return val.slice(0, i).trim();
    }
  }
  return val.trim();
}

function unquoteYamlAtom(raw: string): string {
  const s = stripInlineYamlComment(raw);
  if (!s) return '';
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  if (/^(?:null|~)$/i.test(s)) return '';
  return s.trim();
}

/**
 * Extract closed YAML frontmatter block text matching `parseMarkdownDocument` delimiter rules
 * (`---` open on line 1, `---` or `...` close with optional trailing whitespace).
 */
export function extractClosedFrontmatterText(rawContent: string): string | null {
  const lines = rawContent.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return null;
  const fmLines: string[] = [];
  for (let i = 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === '---' || t === '...') {
      return fmLines.join('\n');
    }
    fmLines.push(lines[i]);
  }
  return null;
}

/**
 * Read a scalar YAML frontmatter property, rejecting empty quotes (`""` / `''`), whitespace-only
 * values, empty arrays (`[]`), and YAML `null`/`~`.
 */
export function getYamlScalarField(fmText: string, key: string): string | null {
  if (!fmText) return null;
  const lines = fmText.split(/\r?\n/);
  const keyRe = new RegExp(`^\\s*${key}\\s*:\\s*(.*)$`);
  for (const line of lines) {
    const m = keyRe.exec(line);
    if (!m) continue;
    const rest = stripInlineYamlComment(m[1]);
    if (!rest || rest.startsWith('[')) return '';
    return unquoteYamlAtom(rest);
  }
  return null;
}

/**
 * Read a YAML frontmatter field that may be a single string, an inline `[...]` array,
 * or a multi-line `- item` list. Distinguishes absent key vs present-but-empty (`""`, `[]`, bare `key:`).
 */
export function getYamlStringOrListField(
  fmText: string,
  key: string
): { present: boolean; values: string[] } {
  if (!fmText) return { present: false, values: [] };
  const lines = fmText.split(/\r?\n/);
  const keyRe = new RegExp(`^\\s*${key}\\s*:\\s*(.*)$`);
  for (let i = 0; i < lines.length; i++) {
    const m = keyRe.exec(lines[i]);
    if (!m) continue;
    const rest = stripInlineYamlComment(m[1]);
    if (rest.startsWith('[')) {
      const closeIdx = rest.lastIndexOf(']');
      const inner = closeIdx > 0 ? rest.slice(1, closeIdx).trim() : rest.slice(1).trim();
      if (!inner) return { present: true, values: [] };
      const items = inner
        .split(',')
        .map((part) => unquoteYamlAtom(part))
        .filter((v) => v.length > 0);
      return { present: true, values: items };
    }
    if (rest.length > 0) {
      const scalar = unquoteYamlAtom(rest);
      return { present: true, values: scalar ? [scalar] : [] };
    }
    // Multi-line YAML list (`- item`) following bare `key:`
    const values: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const sub = lines[j];
      if (!sub.trim() || /^\s*#/.test(sub)) continue;
      const itemMatch = /^\s*-\s*(.*)$/.exec(sub);
      if (!itemMatch) break;
      const val = unquoteYamlAtom(itemMatch[1]);
      if (val) values.push(val);
    }
    return { present: true, values };
  }
  return { present: false, values: [] };
}

/**
 * Determine whether a repo-relative path is an active Documentation / AI Harness file to audit.
 * Excludes test/benchmark synthetic fixtures, archives, changelogs, lifecycle hooks, and license notices.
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
  if (/(?:^|\/)(?:archive|archived|deprecated|history|fixtures|__fixtures__|vendor)\//i.test(relPath)) {
    return false;
  }
  if (/(?:^|\/)(?:\.scratch|\.opencode)\//i.test(relPath)) {
    return false;
  }
  // Exclude Cline executable lifecycle hook scripts (.clinerules/hooks/*, .cline/hooks/*)
  if (CLINE_HOOKS_FILE_RE.test(relPath)) {
    return false;
  }
  const base = path.posix.basename(relPath);
  if (
    /^(?:CHANGELOG\.md|THIRD_PARTY_NOTICES\.md|LICENSE(?:\.md)?|MIGRATION\.md|UPGRADING\.md|.*-migration\.md)$/i.test(
      base
    )
  ) {
    return false;
  }

  // Single-file extensionless AI rulebooks at repo root
  if (
    relPath === '.cursorrules' ||
    relPath === '.windsurfrules' ||
    relPath === '.clinerules' ||
    relPath === '.roorules' ||
    ROOT_ROORULES_MODE_RE.test(relPath) ||
    relPath === '.github/copilot-instructions.md' ||
    relPath === '.junie/guidelines.md' ||
    relPath === '.junie/AGENTS.md'
  ) {
    return true;
  }
  if (relPath.startsWith('.cursor/rules/') && (relPath.endsWith('.mdc') || relPath.endsWith('.md'))) {
    return true;
  }
  if (relPath.startsWith('.windsurf/rules/') && relPath.endsWith('.md')) {
    return true;
  }
  if (CLINE_WORKFLOW_FILE_RE.test(relPath) || CLINE_RULES_DIR_FILE_RE.test(relPath)) {
    return true;
  }
  if (ROO_RULES_DIR_FILE_RE.test(relPath)) {
    return true;
  }
  if (relPath.startsWith('.github/instructions/') && relPath.endsWith('.md')) {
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
  if (CLINE_HOOKS_FILE_RE.test(relPath) || CLINE_WORKFLOW_FILE_RE.test(relPath)) {
    return false;
  }
  const base = path.posix.basename(relPath);
  if (
    base.toLowerCase() === 'readme.md' &&
    (relPath.startsWith('.cursor/rules/') || relPath.startsWith('.github/instructions/'))
  ) {
    return false;
  }
  return (
    base === 'CLAUDE.md' ||
    base === 'AGENTS.md' ||
    base === 'GEMINI.md' ||
    relPath === '.github/copilot-instructions.md' ||
    relPath.startsWith('.github/instructions/') ||
    relPath === '.junie/guidelines.md' ||
    relPath === '.junie/AGENTS.md' ||
    relPath === '.cursorrules' ||
    relPath.startsWith('.cursor/rules/') ||
    relPath === '.windsurfrules' ||
    relPath.startsWith('.windsurf/rules/') ||
    relPath === '.clinerules' ||
    CLINE_RULES_DIR_FILE_RE.test(relPath) ||
    relPath === '.roorules' ||
    ROOT_ROORULES_MODE_RE.test(relPath) ||
    ROO_RULES_DIR_FILE_RE.test(relPath)
  );
}

/**
 * Determine whether a parsed harness document is genuinely always-resident (not disabled,
 * not shadowed by a higher-precedence Roo directory, and not scoped to on-demand globs/triggers).
 */
export function isAlwaysResidentHarnessDoc(
  doc: Pick<ParsedMarkdownDoc, 'relPath' | 'frontmatterText' | 'hasUnclosedFrontmatter'>,
  allFiles?: Iterable<string>
): boolean {
  const rel = doc.relPath;
  if (!isPrimaryHarnessFile(rel)) return false;
  const fm = doc.hasUnclosedFrontmatter ? '' : doc.frontmatterText;

  if (rel.startsWith('.cursor/rules/')) {
    if (!rel.endsWith('.mdc') || doc.hasUnclosedFrontmatter) return false;
    return getYamlScalarField(fm, 'alwaysApply')?.toLowerCase() === 'true';
  }
  if (rel.startsWith('.windsurf/rules/')) {
    if (doc.hasUnclosedFrontmatter) return false;
    const trig = (getYamlScalarField(fm, 'trigger') ?? 'always_on').toLowerCase();
    return trig === 'always_on';
  }
  if (CLINE_RULES_DIR_FILE_RE.test(rel)) {
    if (doc.hasUnclosedFrontmatter) return false;
    if (getYamlScalarField(fm, 'disabled')?.toLowerCase() === 'true') return false;
    const pathsField = getYamlStringOrListField(fm, 'paths');
    return !pathsField.present;
  }
  if (rel === '.roorules') {
    if (allFiles) {
      for (const p of allFiles) {
        if (/^\.roo\/rules\/.+\.(?:md|markdown|txt)$/i.test(p)) return false;
      }
    }
    return true;
  }
  if (ROOT_ROORULES_MODE_RE.test(rel)) {
    const modeSlug = rel.slice('.roorules-'.length);
    if (modeSlug !== 'code') return false;
    if (allFiles) {
      for (const p of allFiles) {
        if (p.startsWith('.roo/rules-code/') && /\.(?:md|markdown|txt)$/i.test(p)) return false;
      }
    }
    return true;
  }
  if (ROO_RULES_DIR_FILE_RE.test(rel)) {
    return /^\.roo\/rules(?:-code)?\//i.test(rel);
  }
  if (rel.startsWith('.github/instructions/')) {
    if (!rel.endsWith('.instructions.md') || doc.hasUnclosedFrontmatter) return false;
    const applyField = getYamlStringOrListField(fm, 'applyTo');
    return applyField.values.some((g) => g === '**' || g === '**/*');
  }
  return true;
}

/**
 * Determine whether a parsed document participates in root/workspace-wide cross-agent D-11 conflict checks.
 * Excludes subdirectory-scoped CLAUDE.md/AGENTS.md/GEMINI.md and on-demand Cline slash workflows.
 */
export function isRootScopeHarnessDoc(relPath: string): boolean {
  if (CLINE_WORKFLOW_FILE_RE.test(relPath) || CLINE_HOOKS_FILE_RE.test(relPath)) {
    return false;
  }
  const base = path.posix.basename(relPath);
  if (base.toLowerCase() === 'readme.md') {
    return false;
  }
  if (
    relPath === 'CLAUDE.md' ||
    relPath === 'AGENTS.md' ||
    relPath === 'GEMINI.md' ||
    relPath === '.cursorrules' ||
    relPath === '.windsurfrules' ||
    relPath === '.clinerules' ||
    relPath === '.roorules' ||
    relPath === '.roorules-code' ||
    relPath === '.github/copilot-instructions.md' ||
    relPath === '.junie/guidelines.md' ||
    relPath === '.junie/AGENTS.md'
  ) {
    return true;
  }
  if (relPath.startsWith('.cursor/rules/') && relPath.endsWith('.mdc')) return true;
  if (relPath.startsWith('.windsurf/rules/') && relPath.endsWith('.md')) return true;
  if (CLINE_RULES_DIR_FILE_RE.test(relPath)) return true;
  if (/^\.roo\/rules(?:-code)?\/.+\.(?:md|markdown|txt)$/i.test(relPath)) return true;
  if (relPath.startsWith('.github/instructions/') && relPath.endsWith('.instructions.md')) {
    return true;
  }
  return false;
}
