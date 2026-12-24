import fs from 'node:fs';
import path from 'node:path';
import {
  isLineIgnoredByComment,
  toPosixRelPath,
  type DocsRuleId,
  type Finding,
  type Severity,
} from '../../protocol/index.js';
import {
  getYamlScalarField,
  getYamlStringOrListField,
  isAlwaysResidentHarnessDoc,
  isPrimaryHarnessFile,
  isRootScopeHarnessDoc,
  readSafeTextFile,
  type ParsedMarkdownDoc,
  type RepoInventory,
} from './scanner.js';
import type { TombstoneIndex } from './tombstone.js';

export type RawFinding = Omit<Finding, 'ordinalWithinHeading' | 'fingerprint'>;

const BUILTIN_PM_SUBCOMMANDS = new Set([
  'install',
  'i',
  'ci',
  'add',
  'remove',
  'rm',
  'un',
  'uninstall',
  'init',
  'create',
  'publish',
  'pack',
  'version',
  'exec',
  'dlx',
  'npx',
  'x',
  'run',
  'run-script',
  'why',
  'list',
  'ls',
  'll',
  'la',
  'outdated',
  'audit',
  'fund',
  'cache',
  'config',
  'set',
  'get',
  'login',
  'logout',
  'whoami',
  'link',
  'unlink',
  'prune',
  'dedupe',
  'rebuild',
  'up',
  'update',
  'upgrade',
  'patch',
  'store',
  'env',
  'pm',
  'workspaces',
  'workspace',
  'filter',
  'help',
  'completion',
  'doctor',
  'info',
  'view',
  'show',
  'search',
  'pkg',
  'prefix',
  'root',
  'bin',
  'deploy',
  'node',
  'fetch',
  'patch-commit',
  'global',
  'berry',
  'plugin',
  'policies',
  'constraints',
  'npm',
  'stage',
  'explain',
  'unplug',
  'approve-builds',
  'licenses',
  'autoclean',
  'import',
  'generate-lock-entry',
  'owner',
  'tag',
  'team',
  'access',
  'deprecate',
  'dist-tag',
  'ping',
  'sbom',
  'signatures',
  'self-update',
  'setup',
  'patch-remove',
  'cat-index',
  'cat-file',
  'find-hash',
  'server',
]);

const COMMON_CLI_BINS = new Set([
  'tsc',
  'tsx',
  'tsup',
  'vite',
  'vitest',
  'next',
  'nuxt',
  'astro',
  'remix',
  'remotion',
  'prisma',
  'drizzle-kit',
  'playwright',
  'cypress',
  'jest',
  'eslint',
  'prettier',
  'biome',
  'turbo',
  'nx',
  'lerna',
  'changeset',
  'husky',
  'lint-staged',
  'storybook',
  'tailwindcss',
  'wrangler',
  'esbuild',
  'rollup',
  'webpack',
  'graphql-codegen',
  'openapi-typescript',
]);

const SHELL_FENCE_LANGS = new Set([
  '',
  'sh',
  'bash',
  'zsh',
  'shell',
  'console',
  'terminal',
  'powershell',
  'ps1',
  'cmd',
]);

const GENERATED_OUTPUT_LINE_RE =
  /\b(?:written to|writes? to|outputs? to|generates?|generated at|generated in|generated into|emits? to|emitted to|saves? to|saved to|bundles? to|compiles? to|packs? to|copies\s+\S+\s+to)\b|\b(?:create|creating)\s+(?:a\s+)?(?:new\s+)?(?:[A-Za-z0-9_-]+\s+){0,2}(?:file\s*(?:at|:)?\s*)?`/i;

const GITIGNORE_OR_CONDITIONAL_PATH_LINE_RE =
  /(?:^|[^\w])\.gitignore\b|\bgitignored\b|\bwhen\s+(?:already\s+)?in(?:side)?\b|\b(?:if|where|when)\s+present\b|\bis\s+rejected\b|\bnot\s+included\s+in\b|~\/\.cursor\//i;

const GENERATED_PATH_PREFIX_RE =
  /^(?:\.\/)?(?:dist|build|out|target|coverage|\.next|\.nuxt|\.turbo|node_modules|vendor|reporot-fixes)\//i;

const GENERATED_EXACT_PATHS = new Set([
  '.reporot-baseline.json',
  'reporot-card.svg',
  '.github/workflows/reporot.yml',
  '.github/workflows/reporot.yaml',
]);

const KNOWN_FILE_EXT_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|json|yaml|yml|toml|sh|sql|prisma|md|mdc|html|css|graphql|gql)$/i;

const STANDARD_REPO_PREFIX_RE =
  /^(?:\.\.?\/|(?:src|lib|pkg|packages|apps|services|scripts|docs|specs|cmd|internal|api|server|client|web|db|prisma|migrations|config|\.github|\.cursor|\.claude|\.windsurf|\.clinerules|\.cline|\.roo|\.junie)\/)/;

export interface PackageScriptsMap {
  /** dirRelPath ("" for root) -> Set of script names */
  byDir: Map<string, Set<string>>;
  allScriptsUnion: Set<string>;
  /** Binary / package names declared in dependencies/devDependencies/peerDependencies/optionalDependencies */
  declaredDepBins: Set<string>;
  hasAnyPackageJson: boolean;
  isMonorepo: boolean;
}

export function loadRepoPackageScripts(inventory: RepoInventory): PackageScriptsMap {
  const byDir = new Map<string, Set<string>>();
  const allScriptsUnion = new Set<string>();
  const declaredDepBins = new Set<string>();
  let isMonorepo = false;

  const depFields = [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ] as const;

  for (const f of inventory.safeFiles) {
    if (/^(?:benchmark|tests?\/fixtures)\//i.test(f.relPath)) continue;
    if (path.posix.basename(f.relPath) !== 'package.json') continue;
    const content = readSafeTextFile(f, inventory);
    if (!content) continue;
    try {
      const parsed = JSON.parse(content) as Record<string, unknown>;
      if (parsed.workspaces) isMonorepo = true;
      const dir = path.posix.dirname(f.relPath);
      const normDir = dir === '.' ? '' : dir;
      if (normDir !== '') isMonorepo = true;
      const scriptsSet = new Set<string>();
      if (parsed.scripts && typeof parsed.scripts === 'object') {
        for (const k of Object.keys(parsed.scripts as Record<string, unknown>)) {
          scriptsSet.add(k);
          allScriptsUnion.add(k);
        }
      }
      for (const field of depFields) {
        const depObj = parsed[field];
        if (!depObj || typeof depObj !== 'object') continue;
        for (const depName of Object.keys(depObj as Record<string, unknown>)) {
          const lower = depName.toLowerCase();
          if (lower.startsWith('@') && lower.includes('/')) {
            const unscoped = lower.slice(lower.indexOf('/') + 1);
            declaredDepBins.add(unscoped);
            if (unscoped.endsWith('-cli') && unscoped.length > 4) {
              declaredDepBins.add(unscoped.slice(0, -4));
            }
            if (lower === '@playwright/test') declaredDepBins.add('playwright');
            if (lower === '@biomejs/biome') declaredDepBins.add('biome');
          } else {
            declaredDepBins.add(lower);
            if (lower.endsWith('-cli') && lower.length > 4) {
              declaredDepBins.add(lower.slice(0, -4));
            }
            if (lower === 'typescript') declaredDepBins.add('tsc');
          }
        }
      }
      byDir.set(normDir, scriptsSet);
    } catch {
      // ignore invalid package.json
    }
  }

  if (inventory.allFilesSet.has('pnpm-workspace.yaml')) {
    isMonorepo = true;
  }

  return {
    byDir,
    allScriptsUnion,
    declaredDepBins,
    hasAnyPackageJson: byDir.size > 0,
    isMonorepo,
  };
}

export function getAllowedScriptsForDoc(
  docRelPath: string,
  pkgMap: PackageScriptsMap,
  activeCdSubdir?: string
): Set<string> {
  const allowed = new Set<string>();
  const startDirs: string[] = [];
  const docDir = path.posix.dirname(docRelPath);
  startDirs.push(docDir === '.' ? '' : docDir);

  if (activeCdSubdir) {
    const baseDir = docDir === '.' ? '' : docDir;
    const joined = toPosixRelPath(path.posix.join(baseDir, activeCdSubdir));
    startDirs.push(joined);
    startDirs.push(toPosixRelPath(activeCdSubdir));
  }

  // Patch 4: Walk ancestors from doc directory up to repo root
  for (const start of startDirs) {
    let cur = start;
    while (true) {
      const s = pkgMap.byDir.get(cur);
      if (s) {
        for (const name of s) allowed.add(name);
      }
      if (!cur || cur === '.') break;
      const parent = path.posix.dirname(cur);
      cur = parent === '.' ? '' : parent;
    }
  }

  // If root/docs/primary-harness/.agents/.claude/.github doc in a monorepo (or hybrid repo with no root package.json)
  // references workspace/child scripts, include workspace union
  const hasRootPkg = pkgMap.byDir.has('');
  if (
    (pkgMap.isMonorepo || (!hasRootPkg && pkgMap.byDir.size >= 1)) &&
    (docDir === '.' ||
      docDir === 'docs' ||
      docDir.startsWith('docs/') ||
      docDir === '.agents' ||
      docDir.startsWith('.agents/') ||
      docDir === '.claude' ||
      docDir.startsWith('.claude/') ||
      docDir === '.github' ||
      docDir.startsWith('.github/') ||
      isPrimaryHarnessFile(docRelPath))
  ) {
    for (const s of pkgMap.allScriptsUnion) allowed.add(s);
  }

  return allowed;
}

interface ExtractedScriptInvocation {
  pm: string;
  script: string;
  cdDir?: string;
  isImplicitBareSubcommand?: boolean;
}

/**
 * Patch 1: Extract package-manager script invocations strictly from command-slot first-word positions.
 */
function extractCommandSlotScripts(
  commandLine: string,
  currentCdDir?: string
): { invocations: ExtractedScriptInvocation[]; nextCdDir?: string } {
  const invocations: ExtractedScriptInvocation[] = [];
  let cdDir = currentCdDir;

  const trimmedLine = commandLine.trim();
  if (!trimmedLine || trimmedLine.startsWith('#') || trimmedLine.startsWith('//')) {
    return { invocations, nextCdDir: cdDir };
  }

  // Split chained shell commands on &&, ||, ;
  const segments = trimmedLine.split(/\s*(?:&&|\|\||;)\s*/);
  for (const seg of segments) {
    let s = seg.trim();
    // Strip leading shell prompt ($ or >) only when followed by space
    s = s.replace(/^(?:\$|❯|>)\s+/, '');
    // Strip leading ENV_VAR=value assignments
    while (/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+/.test(s)) {
      s = s.replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+/, '');
    }
    if (!s) continue;

    // Track `cd <subdir>` in code block
    const cdMatch = /^cd\s+([^\s;|&]+)/.exec(s);
    if (cdMatch) {
      const target = cdMatch[1].replace(/^['"]|['"]$/g, '');
      if (!target.startsWith('/') && !target.includes('$')) {
        cdDir = target;
      }
      continue;
    }

    const tokens = s.split(/\s+/);
    const pm = tokens[0];
    if (pm !== 'npm' && pm !== 'pnpm' && pm !== 'yarn' && pm !== 'bun') {
      continue;
    }

    // Parse flags before subcommand (e.g. --prefix packages/app, --prefix=packages/app, --filter=web)
    let idx = 1;
    let prefixOverride: string | undefined;
    while (idx < tokens.length && tokens[idx].startsWith('-')) {
      const flag = tokens[idx];
      if (
        (flag === '--prefix' || flag === '-C' || flag === '--cwd') &&
        idx + 1 < tokens.length
      ) {
        prefixOverride = tokens[idx + 1];
        idx += 2;
      } else if (/^(?:--prefix|--cwd|-C)=(.+)$/.test(flag)) {
        prefixOverride = flag.slice(flag.indexOf('=') + 1);
        idx++;
      } else if (
        flag === '-r' ||
        flag === '--recursive' ||
        flag === '--workspaces' ||
        flag === '-ws'
      ) {
        prefixOverride = '__ALL_WORKSPACES__';
        idx++;
      } else if (
        (flag === '--filter' || flag === '-F' || flag === '--workspace' || flag === '-w') &&
        idx + 1 < tokens.length
      ) {
        prefixOverride = '__ALL_WORKSPACES__';
        idx += 2;
      } else if (/^(?:--filter|-F|--workspace|-w)=(.+)$/.test(flag)) {
        prefixOverride = '__ALL_WORKSPACES__';
        idx++;
      } else {
        idx++;
      }
    }

    if (idx >= tokens.length) continue;
    const sub = tokens[idx];

    // Check trailing workspace/prefix flags after subcommand (e.g. `npm run ensure-stats --workspace site`)
    for (let tIdx = idx + 1; tIdx < tokens.length; tIdx++) {
      const tf = tokens[tIdx];
      if (
        (tf === '--workspace' || tf === '-w' || tf === '--filter' || tf === '-F') &&
        tIdx + 1 < tokens.length
      ) {
        prefixOverride = '__ALL_WORKSPACES__';
      } else if (
        /^(?:--workspace|-w|--filter|-F)=/.test(tf) ||
        tf === '--workspaces' ||
        tf === '-ws'
      ) {
        prefixOverride = '__ALL_WORKSPACES__';
      } else if ((tf === '--prefix' || tf === '-C' || tf === '--cwd') && tIdx + 1 < tokens.length) {
        prefixOverride = tokens[tIdx + 1];
      } else if (/^(?:--prefix|--cwd|-C)=(.+)$/.test(tf)) {
        prefixOverride = tf.slice(tf.indexOf('=') + 1);
      }
    }

    if (sub === 'run' || sub === 'run-script') {
      const script = tokens[idx + 1];
      // `bun run server.ts` or `bun run ./script.ts` executes a file directly, not a package.json script
      if (
        pm === 'bun' &&
        script &&
        (/\.(?:[cm]?[jt]sx?|sh)$/i.test(script) || script.includes('/'))
      ) {
        continue;
      }
      if (
        script &&
        !script.startsWith('-') &&
        !/[<>{}$*?]/.test(script) &&
        /^[A-Za-z0-9_:.-]+$/.test(script)
      ) {
        invocations.push({ pm, script, cdDir: prefixOverride ?? cdDir });
      }
    } else if (sub === 'test' || sub === 'start') {
      // Note: `bun test` is Bun's built-in test runner even when scripts.test is absent!
      if (pm === 'bun' && sub === 'test') continue;
      invocations.push({ pm, script: sub, cdDir: prefixOverride ?? cdDir });
    } else if (
      (pm === 'pnpm' || pm === 'yarn') &&
      !sub.startsWith('-') &&
      !BUILTIN_PM_SUBCOMMANDS.has(sub) &&
      !/[<>{}$*?/\\]/.test(sub) &&
      /^[A-Za-z0-9_:.-]+$/.test(sub)
    ) {
      invocations.push({
        pm,
        script: sub,
        cdDir: prefixOverride ?? cdDir,
        isImplicitBareSubcommand: true,
      });
    }
  }

  return { invocations, nextCdDir: cdDir };
}

function stripInlineCodeSpans(line: string): string {
  return line.replace(/`[^`]*`/g, '');
}

/**
 * Strip `#anchor`, `?query`, trailing `:line` / `:line:col` / `:start-end` / `:start-end:col`,
 * and trailing slashes from a documented file path reference.
 */
export function stripPathLineAnchor(raw: string): string {
  return raw
    .trim()
    .replace(/#.*$/, '')
    .replace(/\?.*$/, '')
    .replace(/:L?\d+(?:-L?\d+)?(?::\d+)?$/i, '')
    .replace(/\/+$/, '');
}

const DOC_SITE_ROOT_PREFIXES = [
  'site',
  'site/docs',
  'site/static',
  'docs',
  'docs/docs',
  'docs/public',
  'docs/src/content/docs',
  'website',
  'website/docs',
  'website/public',
  'website/client/src',
  'website/client/src/en',
  'website/client/src/public',
];

function isSafeContainedSymlinkTarget(relCandidate: string, inventory: RepoInventory): boolean {
  if (!inventory.realRepoRoot || !relCandidate) return false;
  const parts = relCandidate.split('/');
  if (parts.some((seg) => seg === '..')) return false;
  try {
    const absCandidate = path.join(inventory.realRepoRoot, ...parts);
    const resolvedReal = fs.realpathSync.native(absCandidate);
    const rootPrefix = inventory.realRepoRoot.endsWith(path.sep)
      ? inventory.realRepoRoot
      : inventory.realRepoRoot + path.sep;
    if (resolvedReal !== inventory.realRepoRoot && !resolvedReal.startsWith(rootPrefix)) {
      return false;
    }
    const relToReal = toPosixRelPath(path.relative(inventory.realRepoRoot, resolvedReal));
    return inventory.allFilesSet.has(relToReal) || inventory.allDirsSet.has(relToReal);
  } catch {
    return false;
  }
}

function doesRepoPathExist(
  rawCandidate: string,
  docRelPath: string,
  inventory: RepoInventory,
  sameLineDirs?: string[]
): boolean {
  const cleaned = stripPathLineAnchor(rawCandidate);
  const docDir = path.posix.dirname(docRelPath);

  const candidates = new Set<string>();
  if (cleaned.startsWith('./') || cleaned.startsWith('../')) {
    const relFromDoc = toPosixRelPath(
      path.posix.normalize(path.posix.join(docDir === '.' ? '' : docDir, cleaned))
    );
    candidates.add(relFromDoc);
    candidates.add(toPosixRelPath(cleaned));
  } else if (cleaned.startsWith('/')) {
    const stripped = toPosixRelPath(cleaned);
    const slugVariants = [stripped];
    const firstSlash = stripped.indexOf('/');
    const repoBaseName = path.basename(inventory.repoRoot || '').toLowerCase();
    if (firstSlash > 0) {
      const firstSeg = stripped.slice(0, firstSlash).toLowerCase();
      if (firstSeg === repoBaseName) {
        slugVariants.push(stripped.slice(firstSlash + 1));
      }
    }
    for (const sv of slugVariants) {
      if (!sv) return true;
      candidates.add(sv);
      for (const prefix of DOC_SITE_ROOT_PREFIXES) {
        candidates.add(toPosixRelPath(path.posix.join(prefix, sv)));
      }
    }
  } else {
    // Walk all ancestor directories from docDir up to repo root ('') so monorepo sub-services & skills resolve cleanly
    let anc = docDir === '.' ? '' : docDir;
    while (true) {
      const joined = anc ? path.posix.join(anc, cleaned) : cleaned;
      candidates.add(toPosixRelPath(path.posix.normalize(joined)));
      if (!anc || anc === '.') break;
      const parent = path.posix.dirname(anc);
      anc = parent === '.' ? '' : parent;
    }
    if (sameLineDirs && sameLineDirs.length > 0) {
      for (const sDir of sameLineDirs) {
        candidates.add(toPosixRelPath(path.posix.normalize(path.posix.join(sDir, cleaned))));
        if (docDir && docDir !== '.') {
          candidates.add(
            toPosixRelPath(path.posix.normalize(path.posix.join(docDir, sDir, cleaned)))
          );
        }
      }
    }
  }

  for (const c of candidates) {
    if (!c) return true;
    if (
      inventory.allFilesSet.has(c) ||
      inventory.allDirsSet.has(c) ||
      inventory.allFilesSet.has(`${c}/index.html`) ||
      inventory.allFilesSet.has(`${c}/index.md`) ||
      inventory.allFilesSet.has(`${c}/index.mdx`) ||
      inventory.allFilesSet.has(`${c}.md`) ||
      inventory.allFilesSet.has(`${c}.mdx`)
    ) {
      return true;
    }
    if (isSafeContainedSymlinkTarget(c, inventory)) {
      return true;
    }
  }
  return false;
}

function resolveRenamedPath(
  rawCandidate: string,
  docRelPath: string,
  renamedFiles?: Map<string, string>
): { oldRel: string; newRel: string } | null {
  if (!renamedFiles || renamedFiles.size === 0) return null;
  const cleaned = stripPathLineAnchor(rawCandidate);
  if (!cleaned) return null;
  const docDir = path.posix.dirname(docRelPath);

  const candidates: string[] = [];
  if (cleaned.startsWith('./') || cleaned.startsWith('../')) {
    candidates.push(
      toPosixRelPath(path.posix.normalize(path.posix.join(docDir === '.' ? '' : docDir, cleaned)))
    );
    candidates.push(toPosixRelPath(cleaned));
  } else if (cleaned.startsWith('/')) {
    candidates.push(toPosixRelPath(cleaned));
  } else {
    let anc = docDir === '.' ? '' : docDir;
    while (true) {
      const joined = anc ? path.posix.join(anc, cleaned) : cleaned;
      candidates.push(toPosixRelPath(path.posix.normalize(joined)));
      if (!anc || anc === '.') break;
      const parent = path.posix.dirname(anc);
      anc = parent === '.' ? '' : parent;
    }
  }

  for (const c of candidates) {
    const target = renamedFiles.get(c);
    if (target) return { oldRel: c, newRel: target };
  }
  return null;
}

function isCandidateExplicitRepoPath(token: string, inventory: RepoInventory): boolean {
  if (!token || token.length < 4 || token.length > 180) return false;
  if (!token.includes('/')) return false;
  if (
    token.startsWith('http://') ||
    token.startsWith('https://') ||
    token.startsWith('mailto:') ||
    token.startsWith('file://') ||
    token.startsWith('@') ||
    token.startsWith('--') ||
    token.startsWith('~') ||
    token.startsWith('$') ||
    token.startsWith('/Users/') ||
    token.startsWith('/home/') ||
    token.startsWith('/mnt/') ||
    token.startsWith('/tmp/') ||
    token.startsWith('/etc/') ||
    token.startsWith('/var/') ||
    /^[A-Za-z]:[\\/]/.test(token)
  ) {
    return false;
  }
  // Skip wildcards, templates, placeholders, ranges, date/ID masks
  if (/[*?<>{}\[\]$`|()]|\.\.\.|1\.x|x\.y|<|>/.test(token)) return false;
  if (
    /(?:^|\/)(?:example|sample|your[-_]|my[-_]|myplugin|path\/to|foo\/bar|NNNN[-_]|configXx)/i.test(
      token
    )
  ) {
    return false;
  }
  if (
    /(?:^|[^A-Za-z0-9])(?:YYYY(?:[-_]?MM(?:[-_]?DD)?)?|HHMM(?:SS)?|XXXX)(?:[^A-Za-z0-9]|$)|YYYYMMDD|HHMM/i.test(
      token
    )
  ) {
    return false;
  }

  const base = stripPathLineAnchor(token);
  if (!KNOWN_FILE_EXT_RE.test(base)) return false;

  // Patch 2: Generated/output paths
  const norm = toPosixRelPath(base);
  if (GENERATED_PATH_PREFIX_RE.test(base) || GENERATED_EXACT_PATHS.has(norm)) {
    return false;
  }

  // Must either start with ./ or ../ or a known/existing top-level repo directory
  if (STANDARD_REPO_PREFIX_RE.test(base)) return true;
  const firstSeg = norm.split('/')[0];
  return inventory.allDirsSet.has(firstSeg);
}

/**
 * Audit a single parsed Markdown / Harness document for D-01, D-02, D-05, D-07a, D-08a, D-09, D-10.
 */
export function auditSingleDocument(params: {
  doc: ParsedMarkdownDoc;
  inventory: RepoInventory;
  pkgScripts: PackageScriptsMap;
  tombstone: TombstoneIndex;
  strictMode?: boolean;
}): RawFinding[] {
  const { doc, inventory, pkgScripts, tombstone } = params;
  const findings: RawFinding[] = [];
  const seenInDoc = new Set<string>();
  const primaryHarness = isPrimaryHarnessFile(doc.relPath);
  const docTier: 'harness' | 'secondary' =
    primaryHarness || doc.relPath === 'README.md' ? 'harness' : 'secondary';

  const pushFinding = (
    ruleId: DocsRuleId,
    severity: Severity,
    line: number,
    headingSlug: string,
    entity: string,
    title: string,
    message: string,
    suggestion?: string,
    fixable = false
  ) => {
    if (isLineIgnoredByComment(doc.rawLines, line - 1, ruleId)) return;
    const isDocWidePathEntity =
      entity.startsWith('path:') ||
      entity.startsWith('link:') ||
      entity.startsWith('archive-ref:') ||
      entity.startsWith('archive-link:');
    const dedupeKey = isDocWidePathEntity ? `${ruleId}|${entity}` : `${ruleId}|${line}|${entity}`;
    if (seenInDoc.has(dedupeKey)) return;
    seenInDoc.add(dedupeKey);
    findings.push({
      ruleId,
      severity,
      file: doc.relPath,
      line,
      headingSlug,
      entity,
      title,
      message,
      suggestion,
      fixable,
      docTier,
      defaultOn: true,
    });
  };

  // --- Rule D-10: AI Rule Extension, Frontmatter, Truncation & Shadowing Traps ---
  const docBaseLower = path.posix.basename(doc.relPath).toLowerCase();
  const hasOpeningFrontmatter = doc.rawLines[0]?.trim() === '---';

  if (
    doc.relPath.startsWith('.cursor/rules/') &&
    doc.relPath.endsWith('.md') &&
    docBaseLower !== 'readme.md'
  ) {
    pushFinding(
      'D-10',
      'high',
      1,
      'root',
      `cursor-md-ext:${doc.relPath}`,
      'Silent Dead Cursor Rule (.md instead of .mdc)',
      `Cursor silently ignores '.md' files inside '.cursor/rules/' (${doc.relPath}). Agents will never load this rule.`,
      `Rename '${doc.relPath}' to '${doc.relPath.slice(0, -3)}.mdc' and add YAML frontmatter.`,
      true
    );
  } else if (doc.relPath.startsWith('.cursor/rules/') && doc.relPath.endsWith('.mdc')) {
    if (doc.hasUnclosedFrontmatter) {
      pushFinding(
        'D-10',
        'high',
        1,
        'root',
        `cursor-mdc-frontmatter:${doc.relPath}`,
        'Malformed .mdc YAML Frontmatter',
        `Unclosed YAML frontmatter '---' in '${doc.relPath}' prevents Cursor rule activation.`,
        `Close the YAML frontmatter block with '---'.`,
        false
      );
    }
  }

  // Windsurf (.windsurfrules & .windsurf/rules/*.md): 12,000-character per-file silent truncation (LF-normalized for cross-OS CI determinism) & trigger frontmatter traps
  if (
    doc.relPath === '.windsurfrules' ||
    (doc.relPath.startsWith('.windsurf/rules/') &&
      doc.relPath.endsWith('.md') &&
      docBaseLower !== 'readme.md')
  ) {
    const normalizedCharLen = doc.rawText.replace(/\r\n/g, '\n').length;
    if (normalizedCharLen > 12_000) {
      const droppedChars = normalizedCharLen - 12_000;
      pushFinding(
        'D-10',
        'high',
        1,
        'root',
        `windsurf-12k-truncation:${doc.relPath}`,
        'Silent Windsurf Rule Truncation (>12,000 chars)',
        `Windsurf Cascade truncates individual rule files at 12,000 characters; '${doc.relPath}' (${normalizedCharLen.toLocaleString()} chars) silently drops its trailing ${droppedChars.toLocaleString()} character(s).`,
        `Split '${doc.relPath}' into modular '.windsurf/rules/*.md' files (<12,000 chars each) scoped via 'trigger: glob' or 'trigger: model_decision'.`,
        false
      );
    }
    if (doc.relPath.startsWith('.windsurf/rules/')) {
      if (doc.hasUnclosedFrontmatter) {
        pushFinding(
          'D-10',
          'high',
          1,
          'root',
          `windsurf-frontmatter:${doc.relPath}`,
          'Malformed Windsurf Rule YAML Frontmatter',
          `Unclosed YAML frontmatter '---' in '${doc.relPath}' prevents Windsurf trigger parsing.`,
          `Close the YAML frontmatter block with '---'.`,
          false
        );
      } else if (hasOpeningFrontmatter) {
        const fm = doc.frontmatterText;
        const trigger = (getYamlScalarField(fm, 'trigger') ?? '').toLowerCase();
        if (trigger === 'glob') {
          const globsField = getYamlStringOrListField(fm, 'globs');
          if (!globsField.present || globsField.values.length === 0) {
            pushFinding(
              'D-10',
              'high',
              1,
              'root',
              `windsurf-missing-globs:${doc.relPath}`,
              'Silent Dead Windsurf Rule (trigger: glob without globs)',
              `'${doc.relPath}' sets 'trigger: glob' without a non-empty 'globs' pattern, so Cascade will never auto-attach it.`,
              `Add a non-empty 'globs' field (e.g. 'globs: "src/**/*.ts"') or change 'trigger' to 'model_decision'.`,
              false
            );
          }
        } else if (trigger === 'model_decision') {
          const desc = getYamlScalarField(fm, 'description');
          if (!desc) {
            pushFinding(
              'D-10',
              'high',
              1,
              'root',
              `windsurf-missing-description:${doc.relPath}`,
              'Silent Dead Windsurf Rule (trigger: model_decision without description)',
              `'${doc.relPath}' sets 'trigger: model_decision' without a non-empty 'description', leaving Cascade zero metadata to select this rule.`,
              `Add a concise 'description' field to the YAML frontmatter in '${doc.relPath}'.`,
              false
            );
          }
        }
      }
    }
  }

  // Cline (.clinerules/*.md & .cline/rules/*.md): unclosed frontmatter & empty paths dead rule trap
  if (
    /^\.(?:clinerules|cline\/rules)\/.+\.(?:md|markdown|txt)$/i.test(doc.relPath) &&
    !/^\.(?:clinerules|cline)\/workflows\//i.test(doc.relPath) &&
    docBaseLower !== 'readme.md'
  ) {
    if (doc.hasUnclosedFrontmatter) {
      pushFinding(
        'D-10',
        'high',
        1,
        'root',
        `cline-frontmatter:${doc.relPath}`,
        'Malformed Cline Rule YAML Frontmatter',
        `Unclosed YAML frontmatter '---' in '${doc.relPath}' breaks Cline path-scoping parsing.`,
        `Close the YAML frontmatter block with '---'.`,
        false
      );
    } else if (hasOpeningFrontmatter) {
      const fm = doc.frontmatterText;
      const isDisabled = getYamlScalarField(fm, 'disabled')?.toLowerCase() === 'true';
      const pathsField = getYamlStringOrListField(fm, 'paths');
      if (!isDisabled && pathsField.present && pathsField.values.length === 0) {
        pushFinding(
          'D-10',
          'high',
          1,
          'root',
          `cline-empty-paths:${doc.relPath}`,
          'Silent Dead Cline Rule (Empty paths: [])',
          `'${doc.relPath}' defines an empty 'paths' filter without 'disabled: true', so Cline will never activate it.`,
          `Provide at least one glob under 'paths:', remove 'paths:' for always-on loading, or set 'disabled: true'.`,
          false
        );
      }
    }
  }

  // Roo Code (.roorules & .roorules-<mode>): silent directory-precedence shadowing trap
  if (doc.relPath === '.roorules') {
    const hasDirRules = Array.from(params.inventory.allFilesSet).some((p) =>
      /^\.roo\/rules\/.+\.(?:md|markdown|txt)$/i.test(p)
    );
    if (hasDirRules) {
      pushFinding(
        'D-10',
        'high',
        1,
        'root',
        `roo-shadowed-roorules:${doc.relPath}`,
        'Silently Shadowed .roorules File',
        `Roo Code completely ignores root '.roorules' when '.roo/rules/' contains rule files. Instructions in '.roorules' are dead.`,
        `Merge any needed instructions into '.roo/rules/*.md' and remove '.roorules'.`,
        false
      );
    }
  } else if (/^\.roorules-[A-Za-z0-9_-]+$/.test(doc.relPath)) {
    const modeSlug = doc.relPath.slice('.roorules-'.length);
    const prefix = `.roo/rules-${modeSlug}/`;
    const hasModeDirRules = Array.from(params.inventory.allFilesSet).some(
      (p) => p.startsWith(prefix) && /\.(?:md|markdown|txt)$/i.test(p)
    );
    if (hasModeDirRules) {
      pushFinding(
        'D-10',
        'high',
        1,
        'root',
        `roo-shadowed-mode:${doc.relPath}`,
        `Silently Shadowed ${doc.relPath} File`,
        `Roo Code ignores '${doc.relPath}' because '${prefix}' contains active rule files.`,
        `Move remaining instructions into '${prefix}*.md' and delete '${doc.relPath}'.`,
        false
      );
    }
  }

  // GitHub Copilot (.github/instructions/*): silent wrong suffix (.md instead of .instructions.md) & missing applyTo
  if (
    doc.relPath.startsWith('.github/instructions/') &&
    doc.relPath.endsWith('.md') &&
    docBaseLower !== 'readme.md'
  ) {
    if (!doc.relPath.endsWith('.instructions.md')) {
      pushFinding(
        'D-10',
        'high',
        1,
        'root',
        `copilot-instructions-ext:${doc.relPath}`,
        'Silent Dead Copilot Instruction File (Missing .instructions.md)',
        `GitHub Copilot silently ignores '${doc.relPath}' inside '.github/instructions/' because it does not end with '.instructions.md'.`,
        `Rename '${doc.relPath}' to '${doc.relPath.slice(0, -3)}.instructions.md' with an 'applyTo' YAML frontmatter field.`,
        false
      );
    } else if (doc.hasUnclosedFrontmatter) {
      pushFinding(
        'D-10',
        'high',
        1,
        'root',
        `copilot-frontmatter:${doc.relPath}`,
        'Malformed Copilot .instructions.md Frontmatter',
        `Unclosed YAML frontmatter '---' in '${doc.relPath}' prevents GitHub Copilot from loading this instruction file.`,
        `Close the YAML frontmatter block with '---'.`,
        false
      );
    } else {
      const applyField = hasOpeningFrontmatter
        ? getYamlStringOrListField(doc.frontmatterText, 'applyTo')
        : { present: false, values: [] };
      if (!applyField.present || applyField.values.length === 0) {
        pushFinding(
          'D-10',
          'high',
          1,
          'root',
          `copilot-missing-applyto:${doc.relPath}`,
          'Silent Dead Copilot Instruction File (Missing applyTo)',
          `'${doc.relPath}' lacks a non-empty 'applyTo' YAML frontmatter glob, so GitHub Copilot never auto-attaches it.`,
          `Add YAML frontmatter with 'applyTo: "**"' (or path globs) at the top of '${doc.relPath}'.`,
          false
        );
      }
    }
  }

  // --- Rule D-09: Oversized Resident Harness Bloat without Code-Truth Guardrail ---
  const alwaysResidentHarness =
    primaryHarness && isAlwaysResidentHarnessDoc(doc, params.inventory.allFilesSet);
  const byteSize = Buffer.byteLength(doc.rawText, 'utf8');
  const bloatByteLimit = params.strictMode ? 10_000 : 18_000;
  const bloatLineLimit = params.strictMode ? 250 : 450;
  if (
    alwaysResidentHarness &&
    (byteSize > bloatByteLimit || doc.rawLines.length > bloatLineLimit)
  ) {
    const hasCodeTruthGuardrail =
      /\b(?:code is (?:the )?(?:single )?source of truth|source code takes precedence|verify against actual code)\b/i.test(
        doc.rawText
      );
    if (!hasCodeTruthGuardrail) {
      pushFinding(
        'D-09',
        'medium',
        1,
        'root',
        `bloat:${doc.relPath}`,
        'Oversized Resident AI Harness File',
        `'${doc.relPath}' is ${doc.rawLines.length} lines (${(byteSize / 1024).toFixed(1)} KB), causing resident prompt bloat & instruction drift.`,
        'Split domain-specific workflows into on-demand skills/.mdc rules and add a code-first precedence guardrail.'
      );
    }
  }

  let currentFenceCdDir: string | undefined;
  const reportedTombstonesInDoc = new Set<string>();

  for (const ln of doc.lines) {
    if (ln.skippedLongLine || ln.inHtmlComment || ln.inYamlFrontmatter) continue;

    if (!ln.inCodeFence) {
      currentFenceCdDir = undefined;
    }

    // --- Fenced Code Block Checks ---
    if (ln.inCodeFence) {
      const trimmed = ln.raw.trim();
      if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) continue;

      // D-01: Shell command-slot script checks
      if (pkgScripts.hasAnyPackageJson && SHELL_FENCE_LANGS.has(ln.codeFenceLang)) {
        const { invocations, nextCdDir } = extractCommandSlotScripts(ln.raw, currentFenceCdDir);
        currentFenceCdDir = nextCdDir;
        for (const inv of invocations) {
          const allowed =
            inv.cdDir === '__ALL_WORKSPACES__'
              ? pkgScripts.allScriptsUnion
              : getAllowedScriptsForDoc(doc.relPath, pkgScripts, inv.cdDir);
          if (!allowed.has(inv.script)) {
            if (
              inv.isImplicitBareSubcommand &&
              (pkgScripts.declaredDepBins.has(inv.script.toLowerCase()) ||
                COMMON_CLI_BINS.has(inv.script.toLowerCase()))
            ) {
              continue;
            }
            pushFinding(
              'D-01',
              'high',
              ln.lineNumber,
              ln.headingSlug,
              `script:${inv.script}`,
              'Dead Package Script in Harness/Docs',
              `Command '${inv.pm} run ${inv.script}' references non-existent package.json script '${inv.script}'.`,
              `Update '${doc.relPath}' to an existing script (${Array.from(allowed).slice(0, 5).join(', ') || 'none'}).`
            );
          }
        }
      }

      // D-02: Tombstone deleted symbols inside code fences
      if (!tombstone.skippedDueToShallowClone && tombstone.extinctDeletedSymbols.size > 0) {
        const identRe = /\b([A-Za-z_$][A-Za-z0-9_$]{5,})\b/g;
        let m: RegExpExecArray | null;
        while ((m = identRe.exec(ln.raw)) !== null) {
          const sym = m[1];
          if (
            tombstone.extinctDeletedSymbols.has(sym) &&
            !reportedTombstonesInDoc.has(`${ln.headingSlug}:${sym}`)
          ) {
            // Skip self-contained tutorial declarations inside fenced code blocks (e.g. `export const useTheme = ...` or `defaultTheme?: Theme`)
            const selfDeclRe = new RegExp(
              `(?:\\b(?:export|const|let|var|function|class|interface|type)\\s+${sym}\\b|^\\s*${sym}\\s*\\??\\s*:)`,
              'm'
            );
            if (selfDeclRe.test(doc.rawText)) {
              continue;
            }
            reportedTombstonesInDoc.add(`${ln.headingSlug}:${sym}`);
            pushFinding(
              'D-02',
              'high',
              ln.lineNumber,
              ln.headingSlug,
              `symbol:${sym}`,
              'Deleted Code Symbol Still Referenced in Docs (Tombstone Match)',
              `Symbol '${sym}' was deleted in recent git history and has 0 surviving references in the codebase, yet '${doc.relPath}' still references it.`,
              `Remove or update stale references to '${sym}'.`
            );
          }
        }
      }
      continue;
    }

    // --- Non-Fence Markdown Prose & Inline Code Checks ---

    // 1. Inspect inline backtick spans `...`
    const inlineCodeRe = /`([^`]+)`/g;
    let codeMatch: RegExpExecArray | null;
    const lineHasGeneratedVerb = GENERATED_OUTPUT_LINE_RE.test(ln.raw);
    const lineHasGitignoreOrConditionalPath = GITIGNORE_OR_CONDITIONAL_PATH_LINE_RE.test(ln.raw);
    const docDirForSameLine = path.posix.dirname(doc.relPath);
    const sameLineDirs: string[] = [];
    for (const dm of ln.raw.matchAll(/`([^`\s]+)`/g)) {
      const dCand = toPosixRelPath(dm[1].replace(/\/+$/, ''));
      if (!dCand) continue;
      if (inventory.allDirsSet.has(dCand)) {
        sameLineDirs.push(dCand);
      } else if (
        docDirForSameLine &&
        docDirForSameLine !== '.' &&
        inventory.allDirsSet.has(toPosixRelPath(path.posix.join(docDirForSameLine, dCand)))
      ) {
        sameLineDirs.push(toPosixRelPath(path.posix.join(docDirForSameLine, dCand)));
      }
    }

    while ((codeMatch = inlineCodeRe.exec(ln.raw)) !== null) {
      const span = codeMatch[1].trim();
      if (!span) continue;

      // D-01: Inline command backtick (e.g. `npm run test:integration`)
      if (
        pkgScripts.hasAnyPackageJson &&
        /^(?:\$\s+)?(?:npm|pnpm|yarn|bun)\s+/.test(span)
      ) {
        const { invocations } = extractCommandSlotScripts(span);
        for (const inv of invocations) {
          const allowed =
            inv.cdDir === '__ALL_WORKSPACES__'
              ? pkgScripts.allScriptsUnion
              : getAllowedScriptsForDoc(doc.relPath, pkgScripts, inv.cdDir);
          if (!allowed.has(inv.script)) {
            if (
              inv.isImplicitBareSubcommand &&
              (pkgScripts.declaredDepBins.has(inv.script.toLowerCase()) ||
                COMMON_CLI_BINS.has(inv.script.toLowerCase()))
            ) {
              continue;
            }
            pushFinding(
              'D-01',
              'high',
              ln.lineNumber,
              ln.headingSlug,
              `script:${inv.script}`,
              'Dead Package Script in Harness/Docs',
              `Inline command \`${span}\` references non-existent package.json script '${inv.script}'.`,
              `Replace '${inv.script}' with a valid script from package.json.`
            );
          }
        }
      }

      // D-01: Explicit repo-relative file path inside backticks (e.g. `src/auth/legacyGuard.ts`)
      if (!lineHasGeneratedVerb && isCandidateExplicitRepoPath(span, inventory)) {
        // Skip inline code span when it is the label of an external HTTP(S) Markdown link (e.g. [`packages/sdk-go/package.json`](https://github.com/.../blob/v4-go/...))
        const afterIdx = (codeMatch.index ?? 0) + codeMatch[0].length;
        const beforeChar = (codeMatch.index ?? 0) > 0 ? ln.raw[(codeMatch.index ?? 0) - 1] : '';
        if (beforeChar === '[' && /^\s*\]\(\s*https?:\/\//i.test(ln.raw.slice(afterIdx))) {
          continue;
        }
        // Skip illustrative example clauses directly preceding the span ("such as `src/client.ts#L10`", "e.g., `src/foo.ts`")
        const prefixBeforeSpan = ln.raw.slice(0, codeMatch.index ?? 0);
        if (/(?:\bsuch\s+as|\be\.g\.|\bfor\s+example)\s*,?\s*$/i.test(prefixBeforeSpan)) {
          continue;
        }
        // Patch 3: Template repo auto-denoising
        if (inventory.isTemplateRepo && /template|scaffold|skeleton/i.test(span)) {
          continue;
        }
        const cleanRel = toPosixRelPath(stripPathLineAnchor(span));
        if (!doesRepoPathExist(span, doc.relPath, inventory, sameLineDirs)) {
          // D-08a check first if pointing into archive
          if (primaryHarness && /(?:^|\/)(?:archive|archived|deprecated|obsolete)\//i.test(span)) {
            pushFinding(
              'D-08a',
              'medium',
              ln.lineNumber,
              ln.headingSlug,
              `archive-ref:${cleanRel}`,
              'Active Harness Penetrates Archive/Deprecated Directory',
              `Active harness '${doc.relPath}' references archived/deprecated path '${span}'.`
            );
          } else if (!lineHasGitignoreOrConditionalPath) {
            const renamed = resolveRenamedPath(span, doc.relPath, tombstone.renamedFiles);
            pushFinding(
              'D-01',
              'high',
              ln.lineNumber,
              ln.headingSlug,
              `path:${cleanRel}`,
              'Dead File Path Referenced in Harness/Docs',
              `Path \`${span}\` referenced in '${doc.relPath}' does not exist in the repository.`,
              renamed
                ? `Update stale path '${renamed.oldRel}' -> '${renamed.newRel}' (detected via git mv). Renamed in git to '${renamed.newRel}'.`
                : `Update or remove dead path \`${span}\`.`,
              Boolean(renamed)
            );
          }
        } else if (
          primaryHarness &&
          /(?:^|\/)(?:archive|archived|deprecated|obsolete)\//i.test(span)
        ) {
          pushFinding(
            'D-08a',
            'medium',
            ln.lineNumber,
            ln.headingSlug,
            `archive-ref:${cleanRel}`,
            'Active Harness Penetrates Archive/Deprecated Directory',
            `Active harness '${doc.relPath}' feeds archived/deprecated document '${span}' into live agent context.`,
            'Remove direct archive reference from active AI harness.'
          );
        }
      }

      // D-02: Tombstoned symbol inside backticks (e.g. `reconcileLegacyInvoiceBatch` or `reconcileLegacyInvoiceBatch()`)
      if (!tombstone.skippedDueToShallowClone && tombstone.extinctDeletedSymbols.size > 0) {
        const symMatch = /^([A-Za-z_$][A-Za-z0-9_$]{5,})(?:\s*\(.*\))?$/.exec(span);
        if (symMatch) {
          const sym = symMatch[1];
          if (
            tombstone.extinctDeletedSymbols.has(sym) &&
            !reportedTombstonesInDoc.has(`${ln.headingSlug}:${sym}`)
          ) {
            reportedTombstonesInDoc.add(`${ln.headingSlug}:${sym}`);
            pushFinding(
              'D-02',
              'high',
              ln.lineNumber,
              ln.headingSlug,
              `symbol:${sym}`,
              'Deleted Code Symbol Still Referenced in Docs (Tombstone Match)',
              `Symbol \`${sym}\` was deleted in recent git commits and no longer exists anywhere in the codebase.`,
              `Remove or update stale documentation for \`${sym}\`.`
            );
          }
        }
      }
    }

    // Strip inline code spans before checking Markdown links and D-05 prose TODOs
    const proseOnly = stripInlineCodeSpans(ln.raw);

    // 2. D-07a & D-08a: Local Relative Markdown Links [label](target)
    const linkRe = /!?\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
    let linkMatch: RegExpExecArray | null;
    while ((linkMatch = linkRe.exec(proseOnly)) !== null) {
      const rawTarget = linkMatch[2].trim().replace(/^<|>$/g, '');
      if (
        !rawTarget ||
        rawTarget.startsWith('#') ||
        rawTarget.startsWith('http://') ||
        rawTarget.startsWith('https://') ||
        rawTarget.startsWith('mailto:') ||
        rawTarget.startsWith('tel:') ||
        rawTarget.startsWith('data:') ||
        rawTarget.startsWith('file://') ||
        rawTarget.startsWith('conversation://') ||
        rawTarget.startsWith('javascript:')
      ) {
        continue;
      }

      const targetNoHash = rawTarget.split('#')[0].split('?')[0];
      if (!targetNoHash) continue;

      if (
        (primaryHarness || doc.relPath === 'README.md') &&
        /(?:^|\/)(?:archive|archived|deprecated|obsolete)\//i.test(targetNoHash)
      ) {
        pushFinding(
          'D-08a',
          'medium',
          ln.lineNumber,
          ln.headingSlug,
          `archive-link:${toPosixRelPath(targetNoHash)}`,
          'Active Document Links into Archive/Deprecated Directory',
          `'${doc.relPath}' links to archived/deprecated path '${rawTarget}', risking stale AI context ingestion.`,
          'Unlink archived documents from active root/harness docs.'
        );
      }

      if (!doesRepoPathExist(targetNoHash, doc.relPath, inventory)) {
        const cleanLinkRel = toPosixRelPath(stripPathLineAnchor(targetNoHash));
        const renamed = resolveRenamedPath(targetNoHash, doc.relPath, tombstone.renamedFiles);
        pushFinding(
          'D-07a',
          'high',
          ln.lineNumber,
          ln.headingSlug,
          `link:${cleanLinkRel}`,
          'Broken Local Relative Markdown Link',
          `Markdown link target '${rawTarget}' in '${doc.relPath}' does not exist.`,
          renamed
            ? `Update broken link '${rawTarget}' -> '${renamed.newRel}' (detected via git mv). Renamed in git to '${renamed.newRel}'.`
            : `Fix or remove broken relative link '${rawTarget}'.`,
          Boolean(renamed)
        );
      }
    }

    // 3. D-05: Stale TODO / TBD / FIXME Placeholders in Active Docs (outside inline backticks!)
    if (
      /^\s*(?:[-*>]|\d+\.)?\s*(?:TODO|TBD|FIXME)(?:\s*[:\-—(\[]|\s*$)/.test(proseOnly) ||
      /\[(?:TODO|TBD|FIXME)(?:[:\s][^\]]*)?\]/.test(proseOnly) ||
      /\b(?:TODO|FIXME)\s*:\s+\S+/.test(proseOnly)
    ) {
      const markerMatch = /\b(TODO|TBD|FIXME)\b/.exec(proseOnly);
      const marker = markerMatch ? markerMatch[1] : 'TODO';
      pushFinding(
        'D-05',
        'medium',
        ln.lineNumber,
        ln.headingSlug,
        `placeholder:${marker}`,
        `Unfinished '${marker}' Placeholder in Active Doc`,
        `Active documentation '${doc.relPath}' contains an unresolved '${marker}' placeholder.`,
        'Complete or remove the unfinished placeholder so agents do not hallucinate missing specs.'
      );
    }
  }

  return findings;
}

interface ExtractedAgentMandates {
  file: string;
  mandatedPm?: { pm: string; line: number };
  forbiddenPms: Set<string>;
  mandatedTestRunner?: { runner: string; line: number };
  mandatedApiDir?: { dir: string; line: number };
}

function extractAgentDirectiveProfile(doc: ParsedMarkdownDoc): ExtractedAgentMandates {
  const profile: ExtractedAgentMandates = {
    file: doc.relPath,
    forbiddenPms: new Set(),
  };

  for (const ln of doc.lines) {
    if (ln.skippedLongLine || ln.inHtmlComment || ln.inYamlFrontmatter) continue;
    const text = ln.raw;

    const neverRe = /\b(?:never|do\s+not|don't|must\s+not|avoid)\s+(?:use\s+|using\s+|run\s+)?`?(pnpm|yarn|bun|npm)`?(?:\s+(?:or|\/|,)\s+`?(pnpm|yarn|bun|npm)`?)*/gi;
    let nm: RegExpExecArray | null;
    while ((nm = neverRe.exec(text)) !== null) {
      if (nm[1]) profile.forbiddenPms.add(nm[1].toLowerCase());
      if (nm[2]) profile.forbiddenPms.add(nm[2].toLowerCase());
    }

    if (!profile.mandatedPm) {
      // Strip negated clauses FIRST so "Never use npm; always use pnpm." never captures "npm" as a positive mandate!
      const withoutNegations = text.replace(
        /\b(?:never|do\s+not|don't|must\s+not|avoid)\s+(?:use\s+|using\s+|run\s+)?`?(?:pnpm|yarn|bun|npm)`?(?:\s+(?:or|\/|,)\s+`?(?:pnpm|yarn|bun|npm)`?)*/gi,
        ' '
      );
      const directStrongMatch =
        /\b(?:always\s+use|must\s+use|only\s+use|strictly\s+use|package\s+manager\s*:\s*)\s*`?(pnpm|yarn|bun|npm)`?(?:\s|$|[.,;(!])/i.exec(
          withoutNegations
        );
      if (directStrongMatch) {
        profile.mandatedPm = { pm: directStrongMatch[1].toLowerCase(), line: ln.lineNumber };
      } else if (profile.forbiddenPms.size > 0) {
        // E.g. "Use pnpm (never npm or yarn)" -> after stripping "(never npm or yarn)", "Use pnpm" is unambiguous!
        const pairedUseMatch = /\buse\s+`?(pnpm|yarn|bun|npm)`?(?:\s|$|[.,;(!])/i.exec(
          withoutNegations
        );
        if (pairedUseMatch && !profile.forbiddenPms.has(pairedUseMatch[1].toLowerCase())) {
          profile.mandatedPm = { pm: pairedUseMatch[1].toLowerCase(), line: ln.lineNumber };
        }
      }
    }

    if (!profile.mandatedTestRunner) {
      const trMatch =
        /\b(?:always\s+use|must\s+use|run\s+tests?\s+with|test\s+runner\s*:\s*)`?(vitest|jest|pytest|unittest)`?\b/i.exec(
          text
        );
      if (trMatch) {
        profile.mandatedTestRunner = {
          runner: trMatch[1].toLowerCase(),
          line: ln.lineNumber,
        };
      }
    }

    if (!profile.mandatedApiDir) {
      const apiDirMatch =
        /\b(?:all\s+api\s+routes?\s+(?:live|belong|must\s+be)\s+in)\s+`?(src\/app\/api|app\/api|pages\/api|src\/pages\/api)`?/i.exec(
          text
        );
      if (apiDirMatch) {
        profile.mandatedApiDir = {
          dir: apiDirMatch[1].toLowerCase(),
          line: ln.lineNumber,
        };
      }
    }
  }

  return profile;
}

/**
 * Rule D-11: Cross-Agent Harness Split / Contradiction Detection across active workspace-wide
 * `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.cursor*`, `.windsurf*`, `.cline*`, `.roo*`, `.github/*`, and `.junie/*`.
 * Excludes disabled, shadowed, and narrowly path-scoped rules so monorepo subfolder rules don't false-positive.
 */
export function detectCrossAgentHarnessConflicts(docs: ParsedMarkdownDoc[]): RawFinding[] {
  const allDocPaths = docs.map((d) => d.relPath);
  const rootScopeDocs = docs.filter(
    (d) => isRootScopeHarnessDoc(d.relPath) && isAlwaysResidentHarnessDoc(d, allDocPaths)
  );
  if (rootScopeDocs.length < 2) return [];

  // Canonical priority order so cross-agent conflicts anchor deterministically on CLAUDE.md -> AGENTS.md -> GEMINI.md -> .cursor -> .windsurf -> .cline -> .roo -> .github -> .junie
  const harnessPriority = (rel: string): number => {
    if (rel === 'CLAUDE.md') return 0;
    if (rel === 'AGENTS.md') return 1;
    if (rel === 'GEMINI.md') return 2;
    if (rel.startsWith('.cursor')) return 3;
    if (rel.startsWith('.windsurf')) return 4;
    if (rel.startsWith('.cline')) return 5;
    if (rel.startsWith('.roo')) return 6;
    if (rel.startsWith('.github/')) return 7;
    if (rel.startsWith('.junie/')) return 8;
    return 9;
  };
  rootScopeDocs.sort((a, b) => {
    const pa = harnessPriority(a.relPath);
    const pb = harnessPriority(b.relPath);
    return pa !== pb ? pa - pb : a.relPath.localeCompare(b.relPath);
  });

  const profiles = rootScopeDocs.map(extractAgentDirectiveProfile);
  const findings: RawFinding[] = [];

  // 1. Package manager contradiction
  const withPm = profiles.filter((p) => p.mandatedPm !== undefined);
  if (withPm.length >= 2) {
    const first = withPm[0];
    for (let i = 1; i < withPm.length; i++) {
      const other = withPm[i];
      if (first.mandatedPm!.pm !== other.mandatedPm!.pm) {
        const firstDoc = rootScopeDocs.find((d) => d.relPath === first.file)!;
        if (!isLineIgnoredByComment(firstDoc.rawLines, first.mandatedPm!.line - 1, 'D-11')) {
          const lineSlug =
            firstDoc.lines[first.mandatedPm!.line - 1]?.headingSlug ?? 'root';
          findings.push({
            ruleId: 'D-11',
            severity: 'high',
            file: first.file,
            line: first.mandatedPm!.line,
            headingSlug: lineSlug,
            entity: `pm-conflict:${[first.mandatedPm!.pm, other.mandatedPm!.pm].sort().join('-vs-')}`,
            title: 'Cross-Agent Package Manager Contradiction',
            message: `'${first.file}' mandates '${first.mandatedPm!.pm}', whereas '${other.file}' (line ${other.mandatedPm!.line}) mandates '${other.mandatedPm!.pm}'. Different AI agents will fight over lockfiles.`,
            suggestion: `Align '${first.file}' and '${other.file}' onto a single package manager or keep a single canonical command block synchronized across AGENTS.md and CLAUDE.md.`,
            fixable: false,
            defaultOn: true,
          });
        }
        break;
      }
    }
  } else if (withPm.length === 1) {
    // Check if one file mandates PM X while another explicitly says "never use X" or runs conflicting PM commands
    const mandated = withPm[0];
    for (const other of profiles) {
      if (other.file === mandated.file) continue;
      if (other.forbiddenPms.has(mandated.mandatedPm!.pm)) {
        const mandatedDoc = rootScopeDocs.find((d) => d.relPath === mandated.file)!;
        if (!isLineIgnoredByComment(mandatedDoc.rawLines, mandated.mandatedPm!.line - 1, 'D-11')) {
          findings.push({
            ruleId: 'D-11',
            severity: 'high',
            file: mandated.file,
            line: mandated.mandatedPm!.line,
            headingSlug: mandatedDoc.lines[mandated.mandatedPm!.line - 1]?.headingSlug ?? 'root',
            entity: `pm-forbidden:${mandated.mandatedPm!.pm}`,
            title: 'Cross-Agent Package Manager Contradiction',
            message: `'${mandated.file}' mandates '${mandated.mandatedPm!.pm}', while '${other.file}' explicitly forbids '${mandated.mandatedPm!.pm}'.`,
            suggestion: `Unify package manager instructions across '${mandated.file}' and '${other.file}'.`,
            fixable: false,
            defaultOn: true,
          });
        }
        break;
      }
    }
  }

  // 2. Test runner contradiction
  const withRunner = profiles.filter((p) => p.mandatedTestRunner !== undefined);
  if (withRunner.length >= 2) {
    const first = withRunner[0];
    for (let i = 1; i < withRunner.length; i++) {
      const other = withRunner[i];
      if (first.mandatedTestRunner!.runner !== other.mandatedTestRunner!.runner) {
        const firstDoc = rootScopeDocs.find((d) => d.relPath === first.file)!;
        if (!isLineIgnoredByComment(firstDoc.rawLines, first.mandatedTestRunner!.line - 1, 'D-11')) {
          findings.push({
            ruleId: 'D-11',
            severity: 'high',
            file: first.file,
            line: first.mandatedTestRunner!.line,
            headingSlug: firstDoc.lines[first.mandatedTestRunner!.line - 1]?.headingSlug ?? 'root',
            entity: `runner-conflict:${[first.mandatedTestRunner!.runner, other.mandatedTestRunner!.runner].sort().join('-vs-')}`,
            title: 'Cross-Agent Test Runner Contradiction',
            message: `'${first.file}' mandates '${first.mandatedTestRunner!.runner}', whereas '${other.file}' mandates '${other.mandatedTestRunner!.runner}'.`,
            suggestion: `Unify test runner directives across '${first.file}' and '${other.file}'.`,
            fixable: false,
            defaultOn: true,
          });
        }
        break;
      }
    }
  }

  // 3. API Directory contradiction
  const withApiDir = profiles.filter((p) => p.mandatedApiDir !== undefined);
  if (withApiDir.length >= 2) {
    const first = withApiDir[0];
    for (let i = 1; i < withApiDir.length; i++) {
      const other = withApiDir[i];
      if (first.mandatedApiDir!.dir !== other.mandatedApiDir!.dir) {
        const firstDoc = rootScopeDocs.find((d) => d.relPath === first.file)!;
        if (!isLineIgnoredByComment(firstDoc.rawLines, first.mandatedApiDir!.line - 1, 'D-11')) {
          findings.push({
            ruleId: 'D-11',
            severity: 'high',
            file: first.file,
            line: first.mandatedApiDir!.line,
            headingSlug: firstDoc.lines[first.mandatedApiDir!.line - 1]?.headingSlug ?? 'root',
            entity: `apidir-conflict:${first.mandatedApiDir!.dir}-vs-${other.mandatedApiDir!.dir}`,
            title: 'Cross-Agent Architecture Directory Contradiction',
            message: `'${first.file}' places API routes in '${first.mandatedApiDir!.dir}', whereas '${other.file}' places them in '${other.mandatedApiDir!.dir}'.`,
            suggestion: `Synchronize architectural path assertions across agent harness files.`,
            fixable: false,
            defaultOn: true,
          });
        }
        break;
      }
    }
  }

  return findings;
}
