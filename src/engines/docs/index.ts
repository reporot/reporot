import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  filterFindingsByBaseline,
  finalizeFindings,
  readFileNoFollowSync,
  SAFE_GIT_DIFF_FLAGS,
  SAFE_GIT_FLAGS,
  toPosixRelPath,
  type BaselineFile,
  type Finding,
} from '../../protocol/index.js';

const execFileAsync = promisify(execFile);
import {
  auditSingleDocument,
  detectCrossAgentHarnessConflicts,
  loadRepoPackageScripts,
  type RawFinding,
} from './rules.js';
import {
  discoverSafeRepoInventory,
  isActiveDocOrHarnessFile,
  isPrimaryHarnessFile,
  parseMarkdownDocument,
  readSafeTextFile,
  type ParsedMarkdownDoc,
  type RepoInventory,
} from './scanner.js';
import { buildTombstoneIndex, type TombstoneIndex } from './tombstone.js';

export * from './scanner.js';
export * from './tombstone.js';
export * from './rules.js';

export interface ExposedContractSurface {
  exportedSymbolsCount: number;
  envVarsCount: number;
  cliFlagsAndRoutesCount: number;
  typedSchemaFieldsCount: number;
  docReferencedSymbolsCount: number;
  mcpServersCount?: number;
  recentCodeOnlyContractCommits?: number;
}

export interface DocsTimingsMs {
  inventoryMs: number;
  docParseMs: number;
  tombstoneMs: number;
  rulesMs: number;
  surfaceMs: number;
  totalMs: number;
}

export interface DocsAuditReport {
  repoRoot: string;
  safeFilesCount?: number;
  auditedDocsCount: number;
  auditedDocFiles: string[];
  findings: Finding[];
  allFindingsBeforeBaseline: Finding[];
  baselineSuppressedCount: number;
  skippedSymlinks: number;
  skippedOversizedOrBinary: number;
  tombstoneSkippedShallow: boolean;
  tombstoneNote?: string;
  renamedFiles?: Record<string, string>;
  exposedSurface: ExposedContractSurface;
  timingsMs?: DocsTimingsMs;
}

export interface AuditRepoDocsOptions {
  repoPath: string;
  strict?: boolean;
  respectBaseline?: boolean;
  baselineOverride?: BaselineFile | null;
  skipExposedSurface?: boolean;
  onProgress?: (statusText: string) => void;
}

const CONTRACT_FILE_EXT_RE = /\.(?:ts|tsx|js|mjs|cjs|py|go|rs|prisma|sql)$/i;
const TEST_OR_BUILD_PATH_RE =
  /(?:^|\/)(?:tests?|__tests__|spec|benchmark|fixtures|__fixtures__|dist|build|out|vendor|node_modules|reporot-fixes)\//i;
const TEST_BASENAME_RE = /(?:\.test\.|\.spec\.|_test\.go$|^test_)/i;

/**
 * Count how many of the last 20 non-merge commits touched source/schema/MCP contract files
 * while modifying 0 documentation/harness files (read-only L1->L2 visibility; `< 20ms`).
 */
async function countRecentCodeOnlyContractCommits(realRepoRoot: string): Promise<number> {
  try {
    if (!fs.existsSync(path.join(realRepoRoot, '.git'))) return 0;
    const { stdout } = await execFileAsync(
      'git',
      [
        ...SAFE_GIT_FLAGS,
        'log',
        ...SAFE_GIT_DIFF_FLAGS,
        '-n',
        '20',
        '--min-parents=1',
        '--no-merges',
        '--name-only',
        '--format=format:---RR_COMMIT---',
      ],
      { cwd: realRepoRoot, timeout: 3000, maxBuffer: 2 * 1024 * 1024 }
    );
    let count = 0;
    for (const block of stdout.split('---RR_COMMIT---')) {
      const files = block.split(/\r?\n/).map((s) => toPosixRelPath(s.trim())).filter(Boolean);
      if (files.length === 0) continue;
      let touchedContract = false;
      let touchedDoc = false;
      for (const rel of files) {
        if (isActiveDocOrHarnessFile(rel)) {
          touchedDoc = true;
          break;
        }
        if (TEST_OR_BUILD_PATH_RE.test(rel) || TEST_BASENAME_RE.test(path.posix.basename(rel))) continue;
        if (CONTRACT_FILE_EXT_RE.test(rel) || rel === '.mcp.json' || /openapi|swagger/i.test(rel)) {
          touchedContract = true;
        }
      }
      if (touchedContract && !touchedDoc) count++;
    }
    return count;
  } catch {
    return 0;
  }
}

function countMcpConfigServersSafe(realRepoRoot: string): number {
  const buf = readFileNoFollowSync(path.join(realRepoRoot, '.mcp.json'), 512_000);
  if (!buf) return 0;
  try {
    const parsed = JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
    if (parsed.mcpServers && typeof parsed.mcpServers === 'object') {
      return Object.keys(parsed.mcpServers as Record<string, unknown>).length;
    }
  } catch {
    // malformed .mcp.json
  }
  return 0;
}

/**
 * Measure the repository's real Exposed Contract Surface (for the 4-line CLI conversion teaser).
 * Uses O(1) hash lookups against pre-extracted document word tokens (zero O(Exports * DocBytes) scans).
 */
export function measureExposedContractSurface(
  inventory: RepoInventory,
  parsedDocs: ParsedMarkdownDoc[],
  precomputedDocWords?: ReadonlySet<string>,
  recentCodeOnlyContractCommits = 0
): ExposedContractSurface {
  const exportedSymbols = new Set<string>();
  const envVars = new Set<string>();
  const flagsAndRoutes = new Set<string>();
  let typedSchemaFieldsCount = 0;

  let docWordsSet: ReadonlySet<string>;
  if (precomputedDocWords) {
    docWordsSet = precomputedDocWords;
  } else {
    const words = new Set<string>();
    const wordRe = /[A-Za-z_$][A-Za-z0-9_$]{3,}/g;
    for (const d of parsedDocs) {
      wordRe.lastIndex = 0;
      let wm: RegExpExecArray | null;
      while ((wm = wordRe.exec(d.rawText)) !== null) {
        words.add(wm[0]);
      }
    }
    docWordsSet = words;
  }

  for (const file of inventory.safeFiles) {
    if (
      /^(?:benchmark|tests?|__tests__|node_modules|dist|site|reporot-fixes|vendor)\//i.test(
        file.relPath
      ) ||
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

    const ext = path.posix.extname(file.relPath).toLowerCase();
    if (
      ![
        '.ts',
        '.tsx',
        '.js',
        '.mjs',
        '.py',
        '.go',
        '.rs',
        '.prisma',
        '.sql',
        '.yaml',
        '.yml',
        '.json',
      ].includes(ext)
    ) {
      continue;
    }

    const content = readSafeTextFile(file, inventory);
    if (!content) continue;

    // Exported symbols
    if (ext === '.ts' || ext === '.tsx' || ext === '.js' || ext === '.mjs') {
      const expRe = /\bexport\s+(?:async\s+)?(?:function|class|const|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
      let m: RegExpExecArray | null;
      while ((m = expRe.exec(content)) !== null) exportedSymbols.add(m[1]);

      if (content.includes('.object')) {
        const zodStartRe = /\bz\.object\s*\(\s*\{/g;
        let zm: RegExpExecArray | null;
        while ((zm = zodStartRe.exec(content)) !== null) {
          const bodyStart = zm.index + zm[0].length;
          const limit = Math.min(content.length, bodyStart + 8192);
          let depth = 1;
          let pos = bodyStart;
          while (pos < limit && depth > 0) {
            const ch = content.charCodeAt(pos);
            if (ch === 123 /* { */) depth++;
            else if (ch === 125 /* } */) depth--;
            pos++;
          }
          if (depth === 0) {
            const body = content.slice(bodyStart, pos - 1);
            const props = body.match(/^\s*[A-Za-z_$][A-Za-z0-9_$]*\s*:/gm);
            if (props) typedSchemaFieldsCount += props.length;
          }
        }
      }
    } else if (ext === '.py') {
      const pyRe = /^(?:async\s+)?(?:def|class)\s+([A-Za-z][A-Za-z0-9_]*)/gm;
      let m: RegExpExecArray | null;
      while ((m = pyRe.exec(content)) !== null) {
        if (!m[1].startsWith('_')) exportedSymbols.add(m[1]);
      }
    } else if (ext === '.go') {
      const goRe = /^func\s+(?:\([^)]+\)\s*)?([A-Z][A-Za-z0-9_]*)/gm;
      let m: RegExpExecArray | null;
      while ((m = goRe.exec(content)) !== null) exportedSymbols.add(m[1]);
    } else if (ext === '.rs') {
      const rsRe = /\bpub\s+(?:async\s+|const\s+|unsafe\s+)*(?:fn|struct|enum|trait)\s+([A-Za-z_][A-Za-z0-9_]*)/g;
      let m: RegExpExecArray | null;
      while ((m = rsRe.exec(content)) !== null) exportedSymbols.add(m[1]);
    }

    // Env vars
    const envRe =
      /(?:process\.env\.([A-Z][A-Z0-9_]{2,})|os\.(?:environ(?:\.get)?|getenv|Getenv)\s*[\[(]\s*['"]([A-Z][A-Z0-9_]{2,})['"]|env::var\s*\(\s*"([A-Z][A-Z0-9_]{2,})")/g;
    let em: RegExpExecArray | null;
    while ((em = envRe.exec(content)) !== null) {
      const name = em[1] || em[2] || em[3];
      if (name) envVars.add(name);
    }

    // CLI flags & HTTP routes
    const flagRe = /['"](--[a-z0-9][a-z0-9-]{3,})['"]/g;
    let fm: RegExpExecArray | null;
    while ((fm = flagRe.exec(content)) !== null) flagsAndRoutes.add(fm[1]);

    const routeRe = /\b(?:get|post|put|patch|delete|route|HandleFunc)\s*\(\s*['"]((?:GET |POST |PUT |DELETE )?\/[A-Za-z0-9_/:.-]+)['"]/g;
    let rm: RegExpExecArray | null;
    while ((rm = routeRe.exec(content)) !== null) flagsAndRoutes.add(rm[1]);

    // Prisma / SQL / OpenAPI schema fields
    if (ext === '.prisma' && content.includes('model ')) {
      const modelRe = /\bmodel\s+\w+\s*\{([^}]{0,16384})\}/g;
      let mm: RegExpExecArray | null;
      while ((mm = modelRe.exec(content)) !== null) {
        const lines = mm[1].split('\n').filter((l) => /^\s*[A-Za-z]\w*\s+\w+/.test(l));
        typedSchemaFieldsCount += lines.length;
      }
    } else if (ext === '.sql' && /create\s+table/i.test(content)) {
      const createRe = /\bCREATE\s+TABLE\b[^(;]{0,256}\(([^;]{0,16384})\)\s*;/gi;
      let sm: RegExpExecArray | null;
      while ((sm = createRe.exec(content)) !== null) {
        const cols = sm[1]
          .split('\n')
          .filter((l) => /^\s*["`]?[A-Za-z_]\w*["`]?\s+(?:TEXT|INT|INTEGER|VARCHAR|BOOLEAN|TIMESTAMP|UUID|BIGINT|NUMERIC|JSONB)/i.test(l));
        typedSchemaFieldsCount += cols.length;
      }
    } else if (/openapi|swagger/i.test(file.relPath) && (ext === '.yaml' || ext === '.yml' || ext === '.json')) {
      const propMatches = content.match(/^\s{6,10}[A-Za-z_][A-Za-z0-9_]*\s*:/gm);
      if (propMatches) typedSchemaFieldsCount += propMatches.length;
    }
  }

  let docReferencedSymbolsCount = 0;
  for (const sym of exportedSymbols) {
    if (sym.length >= 4 && docWordsSet.has(sym)) {
      docReferencedSymbolsCount++;
    }
  }

  const mcpServersCount = countMcpConfigServersSafe(inventory.realRepoRoot);

  return {
    exportedSymbolsCount: exportedSymbols.size,
    envVarsCount: envVars.size,
    cliFlagsAndRoutesCount: flagsAndRoutes.size,
    typedSchemaFieldsCount,
    docReferencedSymbolsCount,
    mcpServersCount,
    recentCodeOnlyContractCommits,
  };
}

export function loadRepoBaselineIfPresent(repoRoot: string): BaselineFile | null {
  const baselinePath = path.join(repoRoot, '.reporot-baseline.json');
  try {
    const buf = readFileNoFollowSync(baselinePath, 2_097_152);
    if (!buf) return null;
    const raw = JSON.parse(buf.toString('utf8')) as BaselineFile;
    if (raw && raw.schemaVersion === 1 && Array.isArray(raw.entries)) {
      return raw;
    }
  } catch {
    // no baseline file
  }
  return null;
}

/**
 * Run Engine 2 ($0 Token Documentation & AI Harness Rot Audit) on a repository.
 */
export async function auditRepoDocs(options: AuditRepoDocsOptions): Promise<DocsAuditReport> {
  const t0 = performance.now();
  options.onProgress?.('Engine 2: discovering repository file inventory...');
  const inventory = await discoverSafeRepoInventory(options.repoPath);
  const pkgScripts = loadRepoPackageScripts(inventory);
  const tAfterInventory = performance.now();

  options.onProgress?.(`Engine 2: parsing active Markdown & AI harness files (${inventory.safeFiles.length} repo files)...`);
  const parsedDocs: ParsedMarkdownDoc[] = [];
  const docWordsSet = new Set<string>();
  const docIdentifiers = new Set<string>();
  const docWordRe = /[A-Za-z_$][A-Za-z0-9_$]{3,}/g;
  for (const file of inventory.safeFiles) {
    if (!isActiveDocOrHarnessFile(file.relPath)) continue;
    const content = readSafeTextFile(file, inventory);
    if (content === null) continue;
    parsedDocs.push(parseMarkdownDocument(file.relPath, content));
    docWordRe.lastIndex = 0;
    let wm: RegExpExecArray | null;
    while ((wm = docWordRe.exec(content)) !== null) {
      const word = wm[0];
      docWordsSet.add(word);
      if (word.length >= 6) {
        docIdentifiers.add(word);
      }
    }
  }
  const tAfterDocParse = performance.now();

  options.onProgress?.('Engine 2: scanning 200-commit git tombstone history...');
  const tombstone: TombstoneIndex = await buildTombstoneIndex(inventory, docIdentifiers);
  const tAfterTombstone = performance.now();

  options.onProgress?.('Engine 2: evaluating D-01..D-11 harness & doc rules...');
  const rawFindings: RawFinding[] = [];
  for (const doc of parsedDocs) {
    const docFindings = auditSingleDocument({
      doc,
      inventory,
      pkgScripts,
      tombstone,
      strictMode: options.strict,
    });
    rawFindings.push(...docFindings);
  }

  // Cross-document D-11 rule
  const d11Findings = detectCrossAgentHarnessConflicts(parsedDocs);
  for (const f of d11Findings) {
    if (!f.docTier) {
      f.docTier = isPrimaryHarnessFile(f.file) || f.file === 'README.md' ? 'harness' : 'secondary';
    }
  }
  rawFindings.push(...d11Findings);

  // Deterministic ordering by file -> line -> ruleId -> entity
  rawFindings.sort((a, b) => {
    const fc = a.file.localeCompare(b.file);
    if (fc !== 0) return fc;
    if (a.line !== b.line) return a.line - b.line;
    const rc = a.ruleId.localeCompare(b.ruleId);
    if (rc !== 0) return rc;
    return a.entity.localeCompare(b.entity);
  });

  const allFindingsBeforeBaseline = finalizeFindings(rawFindings);

  const respectBaseline = options.respectBaseline ?? true;
  const baseline =
    options.baselineOverride !== undefined
      ? options.baselineOverride
      : respectBaseline
        ? loadRepoBaselineIfPresent(inventory.realRepoRoot)
        : null;

  const { active, suppressedCount } = filterFindingsByBaseline(
    allFindingsBeforeBaseline,
    baseline
  );
  const tAfterRules = performance.now();

  const auditedDocFiles = parsedDocs.map((d) => d.relPath);
  const auditedDocsCount = parsedDocs.length;
  // Release parsed doc AST/text buffers before measuring contract surface so Peak RSS stays minimal
  parsedDocs.length = 0;

  let exposedSurface: ExposedContractSurface;
  if (options.skipExposedSurface) {
    exposedSurface = {
      exportedSymbolsCount: 0,
      envVarsCount: 0,
      cliFlagsAndRoutesCount: 0,
      typedSchemaFieldsCount: 0,
      docReferencedSymbolsCount: 0,
      mcpServersCount: 0,
      recentCodeOnlyContractCommits: 0,
    };
  } else {
    options.onProgress?.('Engine 2: measuring exposed contract surface...');
    const recentCodeOnlyContractCommits = await countRecentCodeOnlyContractCommits(
      inventory.realRepoRoot
    );
    exposedSurface = measureExposedContractSurface(
      inventory,
      parsedDocs,
      docWordsSet,
      recentCodeOnlyContractCommits
    );
  }
  const tEnd = performance.now();

  return {
    repoRoot: inventory.realRepoRoot,
    safeFilesCount: inventory.safeFiles.length,
    auditedDocsCount,
    auditedDocFiles,
    findings: active,
    allFindingsBeforeBaseline,
    baselineSuppressedCount: suppressedCount,
    skippedSymlinks: inventory.skippedSymlinks,
    skippedOversizedOrBinary: inventory.skippedOversizedOrBinary,
    tombstoneSkippedShallow: tombstone.skippedDueToShallowClone,
    tombstoneNote: tombstone.shallowNote,
    renamedFiles: Object.fromEntries(tombstone.renamedFiles),
    exposedSurface,
    timingsMs: {
      inventoryMs: Number((tAfterInventory - t0).toFixed(1)),
      docParseMs: Number((tAfterDocParse - tAfterInventory).toFixed(1)),
      tombstoneMs: Number((tAfterTombstone - tAfterDocParse).toFixed(1)),
      rulesMs: Number((tAfterRules - tAfterTombstone).toFixed(1)),
      surfaceMs: Number((tEnd - tAfterRules).toFixed(1)),
      totalMs: Number((tEnd - t0).toFixed(1)),
    },
  };
}
