import fs from 'node:fs';
import path from 'node:path';
import {
  readFileNoFollowSync,
  sanitizeForOutput,
  type ConfidenceMode,
  type SessionRuleId,
} from '../../protocol/index.js';
import {
  extractClosedFrontmatterText,
  getYamlScalarField,
  getYamlStringOrListField,
} from '../docs/scanner.js';
import {
  discoverJsonlFiles,
  mergeDuplicateMessageEvent,
  readRepoSessionsStreaming,
  type AgentKind,
  type MatchedSessionLog,
  type NormalizedSessionEvent,
  type NormalizedTurnUsage,
  type ScanReaderStats,
} from './reader.js';
import {
  getIdeAgentStorageRoots,
  readIdeAgentTasksStreaming,
} from './cline-roo.js';
import {
  getClaudeConfigDir,
  getCodexHomeDir,
  resolveTargetRepoIdentity,
} from './worktree.js';

export type BillingPlanInput =
  | 'auto'
  | 'pro'
  | 'max'
  | 'ultra'
  | 'api'
  | 'max5x'
  | 'max20x';

export type NormalizedBillingPlan = 'auto' | 'pro' | 'max' | 'ultra' | 'api';

export function normalizeBillingPlan(raw?: string): NormalizedBillingPlan {
  const cleaned = (raw ?? 'auto').trim().toLowerCase();
  if (cleaned === 'max20x' || cleaned === 'ultra') return 'ultra';
  if (cleaned === 'max5x' || cleaned === 'max') return 'max';
  if (cleaned === 'pro') return 'pro';
  if (cleaned === 'api') return 'api';
  return 'auto';
}

interface ModelPricingPerMTok {
  input: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
  output: number;
}

const PRICING_TABLE: Record<string, ModelPricingPerMTok> = {
  opus: {
    input: 15.0,
    cacheWrite5m: 18.75,
    cacheWrite1h: 30.0,
    cacheRead: 1.5,
    output: 75.0,
  },
  sonnet: {
    input: 3.0,
    cacheWrite5m: 3.75,
    cacheWrite1h: 6.0,
    cacheRead: 0.3,
    output: 15.0,
  },
  haiku: {
    input: 0.8,
    cacheWrite5m: 1.0,
    cacheWrite1h: 1.6,
    cacheRead: 0.08,
    output: 4.0,
  },
  codex: {
    input: 2.0,
    cacheWrite5m: 2.0,
    cacheWrite1h: 2.0,
    cacheRead: 0.5,
    output: 8.0,
  },
};

function getPricingForModel(model: string | undefined, agent: AgentKind): ModelPricingPerMTok {
  if (agent === 'codex') return PRICING_TABLE.codex;
  const m = (model ?? '').toLowerCase();
  if (m.includes('opus')) return PRICING_TABLE.opus;
  if (m.includes('haiku')) return PRICING_TABLE.haiku;
  if (
    m.includes('gpt-') ||
    m.includes('codex') ||
    m.includes('o1') ||
    m.includes('o3') ||
    m.includes('o4')
  ) {
    return PRICING_TABLE.codex;
  }
  return PRICING_TABLE.sonnet;
}

function computeTurnUsd(usage: NormalizedTurnUsage, pricing: ModelPricingPerMTok): number {
  const e1h = Math.min(usage.ephemeral1hInputTokens, usage.cacheCreationInputTokens);
  const e5m = Math.max(0, usage.cacheCreationInputTokens - e1h);
  return (
    (usage.inputTokens * pricing.input +
      e5m * pricing.cacheWrite5m +
      e1h * pricing.cacheWrite1h +
      usage.cacheReadInputTokens * pricing.cacheRead +
      usage.outputTokens * pricing.output) /
    1_000_000
  );
}

/**
 * Top-40 MCP Server Schema Token Fingerprint Table (v3.2 / v3.1 Blueprint 2.2.A S-03).
 */
const MCP_SCHEMA_TOKEN_FINGERPRINTS: Record<string, number> = {
  github: 14_500,
  gitlab: 13_200,
  playwright: 11_200,
  puppeteer: 7_500,
  chrome: 12_400,
  devtools: 12_400,
  linear: 9_600,
  notion: 9_200,
  sentry: 8_800,
  jira: 10_800,
  atlassian: 12_000,
  slack: 6_400,
  discord: 5_800,
  postgres: 4_200,
  mysql: 4_100,
  sqlite: 3_600,
  supabase: 9_800,
  neon: 7_400,
  cloudflare: 11_000,
  stripe: 13_500,
  vercel: 8_200,
  aws: 14_000,
  gcp: 12_500,
  kubernetes: 11_800,
  docker: 6_200,
  filesystem: 3_800,
  git: 4_600,
  fetch: 1_800,
  brave: 2_400,
  exa: 2_900,
  perplexity: 2_200,
  firecrawl: 4_400,
  context7: 2_600,
  figma: 8_600,
  canva: 7_800,
  gdrive: 6_800,
  gmail: 7_200,
  gcalendar: 5_900,
  obsidian: 4_800,
  memory: 3_100,
};

const DEFAULT_UNKNOWN_MCP_TOKENS = 3_200;

export interface SessionWasteRuleBreakdown {
  ruleId: SessionRuleId;
  title: string;
  confidence: ConfidenceMode;
  wastedTokens: number;
  wastedApiEqUsd: number;
  occurrences: number;
  details: string[];
  recommendation?: string;
}

export interface FailedToolExecution {
  sessionId: string;
  agent: AgentKind;
  toolName: string;
  command?: string;
  filePath?: string;
  errorSnippet?: string;
  wastedTokens: number;
  wastedUsd: number;
  /** Remaining unallocated per-turn USD budget after S-01..S-05 (prevents cross-rule double counting). */
  residualTurnUsd?: number;
  /** Exact S-06 spin-loop USD allocated to this failed execution on this turn. */
  s06AttributedUsd?: number;
}

export interface S01Breakdown {
  subagent5mCliffCount: number;
  subagent5mCliffUsd: number;
  overageApi5mCliffCount: number;
  overageApi5mCliffUsd: number;
  codexCacheBlackholeCount: number;
  codexCacheBlackholeUsd: number;
  netSubagent1hCounterfactualSavingsUsd: number;
  recommendSubagent1hTtl: boolean;
}

export interface S03DeadMcpServer {
  serverKey: string;
  estimatedSchemaTokens: number;
}

export interface S05TopDriver {
  label: string;
  count: number;
  avgChars: number;
  replayWeightTokens: number;
}

export interface S04ResidentBreakdown {
  alwaysResidentTokens: number;
  skillsMetadataOnlyTokens: number;
  files: Array<{ file: string; mode: 'full-always-apply' | 'frontmatter-metadata-only'; tokens: number }>;
}

export interface SessionTimingsMs {
  discoveryMs: number;
  streamParseMs: number;
  analysisMs: number;
  totalMs: number;
}

export interface SessionForensicsReport {
  repoRoot: string;
  gitCommonDir: string | null;
  plan: NormalizedBillingPlan;
  quotaPerspective: '5h_block' | 'weekly';
  hide5hBlockMetric: boolean;
  sinceDays: number;
  matchedSessionsCount: number;
  claudeSessionsCount: number;
  codexSessionsCount: number;
  clineSessionsCount: number;
  rooSessionsCount: number;
  totalTurnsCount: number;
  totalComputeApiEqUsd: number;
  preventableWasteApiEqUsd: number;
  /** Guaranteed mathematical invariant: 0 <= wastePercent <= 100 */
  wastePercent: number;
  headlineMetric: string;
  codexNativePrimaryUsedPercent: number;
  claudePeakObserved5hBlockUsd: number;
  claudePeakObservedWeeklyUsd: number;
  claudeQuotaReferenceText: string;
  rules: Record<SessionRuleId, SessionWasteRuleBreakdown>;
  s01Detail: S01Breakdown;
  s02MidSessionClaudeMdBusts: number;
  s03ToolSearchDiscountApplied: boolean;
  s03DeadMcpServers?: S03DeadMcpServer[];
  s04Detail: S04ResidentBreakdown;
  s05TopDrivers?: S05TopDriver[];
  failedToolExecutions: FailedToolExecution[];
  readerStats: ScanReaderStats;
  timingsMs?: SessionTimingsMs;
}

export interface ScanSessionsOptions {
  repoPath: string;
  agents?: AgentKind[];
  sinceDays?: number;
  nowMs?: number;
  plan?: BillingPlanInput | string;
  claudeConfigDir?: string;
  codexHomeDir?: string;
  clineStorageDir?: string;
  rooStorageDir?: string;
  /** Optional explicit JSONL paths or directories for isolated unit testing */
  extraSessionDirs?: Array<{ agent: AgentKind; dir: string }>;
  enableToolSearchEnv?: boolean;
  onProgress?: (statusText: string) => void;
}

function readRepoFileContainedNoSymlink(
  repoRoot: string,
  relPosixPath: string,
  maxBytes = 1_048_576
): string | null {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync.native(repoRoot);
  } catch {
    return null;
  }
  const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  const parts = relPosixPath.split('/').filter(Boolean);
  let cur = realRoot;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    try {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) return null;
      if (i === parts.length - 1 && (!lst.isFile() || lst.size > maxBytes)) return null;
      if (i < parts.length - 1 && !lst.isDirectory()) return null;
    } catch {
      return null;
    }
  }
  try {
    const realTarget = fs.realpathSync.native(cur);
    if (realTarget !== realRoot && !realTarget.startsWith(rootPrefix)) return null;
    const buf = readFileNoFollowSync(realTarget, maxBytes);
    return buf ? buf.toString('utf8') : null;
  } catch {
    return null;
  }
}

/**
 * Safely parse `.mcp.json` whitelisting ONLY `mcpServers` keys and command/package identifiers.
 * Physically ignores `env`, `headers`, tokens, or credentials (v3.1 Blueprint 2.1 Defense #4).
 */
export function inspectRepoMcpServersSafe(
  repoRoot: string
): Array<{ serverKey: string; estimatedSchemaTokens: number }> {
  const rawContent = readRepoFileContainedNoSymlink(repoRoot, '.mcp.json', 512_000);
  if (!rawContent) return [];

  try {
    const raw = JSON.parse(rawContent) as Record<string, unknown>;
    const serversObj = raw.mcpServers;
    if (!serversObj || typeof serversObj !== 'object') return [];

    const out: Array<{ serverKey: string; estimatedSchemaTokens: number }> = [];
    for (const [serverKey, val] of Object.entries(serversObj as Record<string, unknown>)) {
      // Whitelist ONLY key, command, and string args (physically skip val.env / val.headers!)
      let hint = serverKey.toLowerCase();
      if (val && typeof val === 'object') {
        const v = val as Record<string, unknown>;
        if (typeof v.command === 'string') hint += ' ' + v.command.toLowerCase();
        if (Array.isArray(v.args)) {
          for (const a of v.args) {
            if (typeof a === 'string' && !a.includes('=') && !a.startsWith('sk-') && a.length < 80) {
              hint += ' ' + a.toLowerCase();
            }
          }
        }
      }
      let tokens = DEFAULT_UNKNOWN_MCP_TOKENS;
      for (const [fpKey, fpTokens] of Object.entries(MCP_SCHEMA_TOKEN_FINGERPRINTS)) {
        if (hint.includes(fpKey)) {
          tokens = fpTokens;
          break;
        }
      }
      out.push({ serverKey, estimatedSchemaTokens: tokens });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Measure S-04 Resident Context Tax distinguishing `alwaysApply: true` / always-on full-body rules
 * from `.claude/skills`, path-scoped `.mdc` / `.windsurf` / `.clinerules` / `.instructions.md` frontmatter metadata.
 */
export function measureResidentHarnessContext(repoRoot: string): S04ResidentBreakdown {
  const files: S04ResidentBreakdown['files'] = [];
  let alwaysResidentTokens = 0;
  let skillsMetadataOnlyTokens = 0;

  const readSafeNoSymlink = (rel: string): string | null =>
    readRepoFileContainedNoSymlink(repoRoot, rel, 1_048_576);

  const addFullResident = (rel: string, content: string) => {
    const tokens = Math.ceil(Buffer.byteLength(content, 'utf8') / 4);
    alwaysResidentTokens += tokens;
    files.push({ file: rel, mode: 'full-always-apply', tokens });
  };

  const addMetadataOnly = (rel: string, fmOrFallback: string) => {
    const metaTokens = Math.max(15, Math.ceil(Buffer.byteLength(fmOrFallback, 'utf8') / 4));
    skillsMetadataOnlyTokens += metaTokens;
    files.push({ file: rel, mode: 'frontmatter-metadata-only', tokens: metaTokens });
  };

  let realRoot: string | null = null;
  try {
    realRoot = fs.realpathSync.native(repoRoot);
  } catch {
    realRoot = null;
  }

  const listContainedFilesRecursive = (
    relDir: string,
    extRe: RegExp,
    skipSubdirNames: Set<string> = new Set(),
    maxFiles = 200
  ): string[] => {
    if (!realRoot) return [];
    const parts = relDir.split('/').filter(Boolean);
    let cur = realRoot;
    for (const part of parts) {
      cur = path.join(cur, part);
      try {
        const st = fs.lstatSync(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) return [];
      } catch {
        return [];
      }
    }
    const found: string[] = [];
    const stack = [relDir];
    while (stack.length > 0 && found.length < maxFiles) {
      const dirRel = stack.pop()!;
      const dirAbs = path.join(realRoot, ...dirRel.split('/'));
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dirAbs, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (found.length >= maxFiles) break;
        if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
        const childRel = `${dirRel}/${entry.name}`;
        if (entry.isDirectory()) {
          if (!skipSubdirNames.has(entry.name.toLowerCase())) {
            stack.push(childRel);
          }
        } else if (entry.isFile() && extRe.test(entry.name)) {
          found.push(childRel);
        }
      }
    }
    return found.sort((a, b) => a.localeCompare(b));
  };

  for (const rootDoc of [
    'CLAUDE.md',
    'AGENTS.md',
    'GEMINI.md',
    '.cursorrules',
    '.windsurfrules',
    '.clinerules',
    '.github/copilot-instructions.md',
    '.junie/guidelines.md',
    '.junie/AGENTS.md',
  ]) {
    const content = readSafeNoSymlink(rootDoc);
    if (content !== null) {
      addFullResident(rootDoc, content);
    }
  }

  // Nested subdirectory GEMINI.md files (Gemini CLI concatenates root + subdirectory GEMINI.md files additively)
  if (realRoot) {
    const skipGeminiWalkDirs = new Set([
      '.git',
      '.claude',
      '.cursor',
      '.windsurf',
      '.clinerules',
      '.cline',
      '.roo',
      '.github',
      '.junie',
      'node_modules',
      'dist',
      'build',
      'out',
      'vendor',
      'reporot-fixes',
      'benchmark',
      'test',
      'tests',
      '__tests__',
      'fixtures',
      'site',
      '.worktrees',
      'worktrees',
    ]);
    const stack = [''];
    let scannedDirs = 0;
    while (stack.length > 0 && scannedDirs < 300) {
      const relDir = stack.pop()!;
      scannedDirs++;
      const absDir = relDir ? path.join(realRoot, ...relDir.split('/')) : realRoot;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
      } catch {
        continue;
      }
      if (relDir !== '' && entries.some((e) => e.name === '.git')) continue;
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const childRel = relDir ? `${relDir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (!entry.name.startsWith('.') && !skipGeminiWalkDirs.has(entry.name)) {
            stack.push(childRel);
          }
        } else if (relDir !== '' && entry.isFile() && entry.name === 'GEMINI.md') {
          const content = readSafeNoSymlink(childRel);
          if (content !== null) addFullResident(childRel, content);
        }
      }
    }
  }

  // .cursor/rules/*.mdc
  for (const rel of listContainedFilesRecursive('.cursor/rules', /\.mdc$/i)) {
    const content = readSafeNoSymlink(rel);
    if (!content) continue;
    const fmText = extractClosedFrontmatterText(content) ?? '';
    const alwaysApply = getYamlScalarField(fmText, 'alwaysApply')?.toLowerCase() === 'true';
    if (alwaysApply) {
      addFullResident(rel, content);
    } else {
      addMetadataOnly(rel, fmText || path.posix.basename(rel));
    }
  }

  // .windsurf/rules/**/*.md (trigger: always_on or missing frontmatter -> resident; glob/model_decision/manual -> metadata-only)
  for (const rel of listContainedFilesRecursive('.windsurf/rules', /\.md$/i)) {
    if (path.posix.basename(rel).toLowerCase() === 'readme.md') continue;
    const content = readSafeNoSymlink(rel);
    if (!content) continue;
    const fmText = extractClosedFrontmatterText(content) ?? '';
    const trigger = (getYamlScalarField(fmText, 'trigger') ?? 'always_on').toLowerCase();
    if (trigger === 'always_on') {
      addFullResident(rel, content);
    } else {
      addMetadataOnly(rel, fmText || path.posix.basename(rel));
    }
  }

  // Cline directory rules (.clinerules/ excluding hooks & workflows, and .cline/rules/)
  const clineRuleFiles = [
    ...listContainedFilesRecursive(
      '.clinerules',
      /\.(?:md|markdown|txt)$/i,
      new Set(['hooks', 'workflows'])
    ),
    ...listContainedFilesRecursive(
      '.cline/rules',
      /\.(?:md|markdown|txt)$/i,
      new Set(['hooks', 'workflows'])
    ),
  ];
  for (const rel of clineRuleFiles) {
    if (path.posix.basename(rel).toLowerCase() === 'readme.md') continue;
    const content = readSafeNoSymlink(rel);
    if (!content) continue;
    const fmText = extractClosedFrontmatterText(content) ?? '';
    if (getYamlScalarField(fmText, 'disabled')?.toLowerCase() === 'true') continue;
    const pathsField = getYamlStringOrListField(fmText, 'paths');
    if (pathsField.present) {
      if (pathsField.values.length > 0) {
        addMetadataOnly(rel, fmText || path.posix.basename(rel));
      }
    } else {
      addFullResident(rel, content);
    }
  }

  // Roo Code rules (.roo/rules/* shadows root .roorules; .roo/rules-code/* shadows root .roorules-code)
  const rooGeneralDirFiles = listContainedFilesRecursive('.roo/rules', /\.(?:md|markdown|txt)$/i);
  if (rooGeneralDirFiles.length > 0) {
    for (const rel of rooGeneralDirFiles) {
      const content = readSafeNoSymlink(rel);
      if (content !== null) addFullResident(rel, content);
    }
  } else {
    const rootRoo = readSafeNoSymlink('.roorules');
    if (rootRoo !== null) addFullResident('.roorules', rootRoo);
  }

  const rooCodeDirFiles = listContainedFilesRecursive('.roo/rules-code', /\.(?:md|markdown|txt)$/i);
  if (rooCodeDirFiles.length > 0) {
    for (const rel of rooCodeDirFiles) {
      const content = readSafeNoSymlink(rel);
      if (content !== null) addFullResident(rel, content);
    }
  } else {
    const rootRooCode = readSafeNoSymlink('.roorules-code');
    if (rootRooCode !== null) addFullResident('.roorules-code', rootRooCode);
  }

  // GitHub Copilot .github/instructions/**/*.instructions.md (applyTo: "**" or "**/*" -> resident; scoped -> metadata-only)
  for (const rel of listContainedFilesRecursive('.github/instructions', /\.instructions\.md$/i)) {
    const content = readSafeNoSymlink(rel);
    if (!content) continue;
    const fmText = extractClosedFrontmatterText(content) ?? '';
    const applyField = getYamlStringOrListField(fmText, 'applyTo');
    if (applyField.values.some((g) => g === '**' || g === '**/*')) {
      addFullResident(rel, content);
    } else if (applyField.values.length > 0) {
      addMetadataOnly(rel, fmText || path.posix.basename(rel));
    }
  }

  // .claude/skills/*/SKILL.md
  try {
    if (realRoot) {
      const dotClaude = path.join(realRoot, '.claude');
      const skillsDir = path.join(dotClaude, 'skills');
      if (
        !fs.lstatSync(dotClaude).isSymbolicLink() &&
        !fs.lstatSync(skillsDir).isSymbolicLink() &&
        fs.lstatSync(skillsDir).isDirectory()
      ) {
        for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
          if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
          const rel = `.claude/skills/${entry.name}/SKILL.md`;
          const content = readSafeNoSymlink(rel);
          if (!content) continue;
          const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
          const fmText = fmMatch ? fmMatch[1] : entry.name;
          addMetadataOnly(rel, fmText);
        }
      }
    }
  } catch {
    // no .claude/skills
  }

  return {
    alwaysResidentTokens,
    skillsMetadataOnlyTokens,
    files,
  };
}

/**
 * Run Engine 1 (2026 Quota & Preventable Waste Forensics) for a target repository.
 */
export async function scanRepoSessions(options: ScanSessionsOptions): Promise<SessionForensicsReport> {
  const tStart = performance.now();
  const sinceDays = options.sinceDays ?? 30;
  const nowMs = options.nowMs ?? Date.now();
  const sinceCutoffMs = nowMs - sinceDays * 86_400_000;
  const plan = normalizeBillingPlan(options.plan);
  const agents: AgentKind[] = options.agents ?? ['claude', 'codex', 'cline', 'roo'];

  options.onProgress?.('Engine 1: resolving repo identity & discovering local AI session ledgers...');
  const target = await resolveTargetRepoIdentity(options.repoPath);

  const candidateFiles: Array<{ agent: AgentKind; filePath: string }> = [];
  const clineRoots: string[] = [];
  const rooRoots: string[] = [];

  if (options.extraSessionDirs && options.extraSessionDirs.length > 0) {
    for (const d of options.extraSessionDirs) {
      if (d.agent === 'cline') {
        clineRoots.push(d.dir);
      } else if (d.agent === 'roo') {
        rooRoots.push(d.dir);
      } else {
        const found = await discoverJsonlFiles(d.dir);
        for (const f of found) candidateFiles.push({ agent: d.agent, filePath: f });
      }
    }
  } else {
    const tasks: Array<Promise<Array<{ agent: AgentKind; filePath: string }>>> = [];
    if (agents.includes('claude')) {
      const claudeDir = options.claudeConfigDir ?? getClaudeConfigDir();
      const projectsDir = path.join(claudeDir, 'projects');
      const searchRoot = fs.existsSync(projectsDir) ? projectsDir : claudeDir;
      tasks.push(
        discoverJsonlFiles(searchRoot).then((found) =>
          found.map((filePath) => ({ agent: 'claude' as const, filePath }))
        )
      );
    }
    if (agents.includes('codex')) {
      const codexDir = options.codexHomeDir ?? getCodexHomeDir();
      const sessionsDir = path.join(codexDir, 'sessions');
      const archivedDir = path.join(codexDir, 'archived_sessions');
      const codexRoots: string[] = [];
      if (fs.existsSync(sessionsDir)) codexRoots.push(sessionsDir);
      if (fs.existsSync(archivedDir)) codexRoots.push(archivedDir);
      if (codexRoots.length === 0) codexRoots.push(codexDir);
      for (const searchRoot of codexRoots) {
        tasks.push(
          discoverJsonlFiles(searchRoot).then((found) =>
            found.map((filePath) => ({ agent: 'codex' as const, filePath }))
          )
        );
      }
    }
    if (agents.includes('cline')) {
      clineRoots.push(...getIdeAgentStorageRoots('cline', options.clineStorageDir));
    }
    if (agents.includes('roo')) {
      rooRoots.push(...getIdeAgentStorageRoots('roo', options.rooStorageDir));
    }
    const groups = await Promise.all(tasks);
    for (const g of groups) candidateFiles.push(...g);
  }
  const tAfterDiscovery = performance.now();

  const accumulator = createSessionForensicsAccumulator({
    repoRoot: target.repoRoot,
    gitCommonDir: target.gitCommonDir,
    plan,
    sinceDays,
    enableToolSearchEnv:
      options.enableToolSearchEnv ??
      /^(1|true|yes|auto)$/i.test(process.env.ENABLE_TOOL_SEARCH ?? ''),
    releaseEventsAfterAnalysis: true,
  });

  let inlineAnalysisMs = 0;
  const { stats } = await readRepoSessionsStreaming({
    files: candidateFiles,
    target,
    sinceCutoffMs,
    onSession: (session) => {
      const ta0 = performance.now();
      accumulator.ingestSession(session);
      inlineAnalysisMs += performance.now() - ta0;
    },
    onProgress: options.onProgress
      ? (p) => {
          const mb = (p.bytesStreamed / (1024 * 1024)).toFixed(1);
          options.onProgress!(
            `Engine 1: probing logs ${p.probedFiles}/${p.totalFiles} (matched ${p.matchedSessions}, streamed ${mb} MB)...`
          );
        }
      : undefined,
  });

  if (clineRoots.length > 0) {
    await readIdeAgentTasksStreaming({
      agent: 'cline',
      storageRoots: clineRoots,
      target,
      sinceCutoffMs,
      stats,
      onSession: (session) => {
        const ta0 = performance.now();
        accumulator.ingestSession(session);
        inlineAnalysisMs += performance.now() - ta0;
      },
    });
  }
  if (rooRoots.length > 0) {
    await readIdeAgentTasksStreaming({
      agent: 'roo',
      storageRoots: rooRoots,
      target,
      sinceCutoffMs,
      stats,
      onSession: (session) => {
        const ta0 = performance.now();
        accumulator.ingestSession(session);
        inlineAnalysisMs += performance.now() - ta0;
      },
    });
  }
  const tAfterStream = performance.now();

  const report = accumulator.finalize(stats);
  const tEnd = performance.now();

  const totalStreamPhaseMs = tAfterStream - tAfterDiscovery;
  const finalizeMs = tEnd - tAfterStream;
  const streamOnlyMs = Math.max(0, totalStreamPhaseMs - inlineAnalysisMs);
  const totalAnalysisMs = inlineAnalysisMs + finalizeMs;

  report.timingsMs = {
    discoveryMs: Number((tAfterDiscovery - tStart).toFixed(1)),
    streamParseMs: Number(streamOnlyMs.toFixed(1)),
    analysisMs: Number(totalAnalysisMs.toFixed(1)),
    totalMs: Number((tEnd - tStart).toFixed(1)),
  };
  return report;
}

function deduplicateEventsIfNeeded(
  agent: AgentKind,
  events: NormalizedSessionEvent[]
): NormalizedSessionEvent[] {
  const seenMsgIds = new Set<string>();
  let needsDedup = false;
  let prevTotalTokens: number | undefined;
  for (const ev of events) {
    if (ev.messageId) {
      if (seenMsgIds.has(ev.messageId)) {
        needsDedup = true;
        break;
      }
      seenMsgIds.add(ev.messageId);
    }
    if (agent === 'codex' && ev.codexTotalTokens !== undefined && ev.usage !== null) {
      if (prevTotalTokens !== undefined && ev.codexTotalTokens === prevTotalTokens) {
        needsDedup = true;
        break;
      }
      prevTotalTokens = ev.codexTotalTokens;
    }
  }
  if (!needsDedup) return events;

  const out: NormalizedSessionEvent[] = [];
  const byMessageId = new Map<string, NormalizedSessionEvent>();
  let lastTotalTokens: number | undefined;
  for (const rawEv of events) {
    const ev: NormalizedSessionEvent = {
      ...rawEv,
      toolCalls: [...rawEv.toolCalls],
      toolResults: [...rawEv.toolResults],
    };
    if (agent === 'codex' && ev.codexTotalTokens !== undefined) {
      if (lastTotalTokens !== undefined && ev.codexTotalTokens === lastTotalTokens) {
        ev.usage = null;
      } else {
        lastTotalTokens = ev.codexTotalTokens;
      }
    }
    if (ev.messageId) {
      const existing = byMessageId.get(ev.messageId);
      if (existing) {
        mergeDuplicateMessageEvent(existing, ev);
        continue;
      }
      byMessageId.set(ev.messageId, ev);
    }
    out.push(ev);
  }
  return out;
}

const SHELL_TOOL_NAME_RE =
  /^(?:bash|shell|shell_command|exec_command|execute_command|run_command|terminal)$/i;
const MULTI_SUBCOMMAND_BINS = new Set([
  'git',
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'cargo',
  'go',
  'docker',
  'kubectl',
  'gh',
  'aws',
  'gcloud',
  'terraform',
  'pytest',
  'python',
  'python3',
  'node',
]);

/**
 * Format a safe, privacy-preserving S-05 replay source label (e.g. `Bash (git diff)` or `Read`).
 * Never leaks file paths, flags, secrets, or command arguments.
 */
function formatSafeToolDriverLabel(toolName: string, command?: string): string {
  const baseTool = (toolName || 'Tool').trim() || 'Tool';
  if (!command || !SHELL_TOOL_NAME_RE.test(baseTool)) {
    return baseTool;
  }
  let s = command.trim();
  // Strip leading simple ENV_VAR=val assignments
  while (/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+/.test(s)) {
    s = s.replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+/, '');
  }
  const tokens = s.split(/\s+/);
  const bin = tokens[0];
  // Strictly accept plain binary names only (never paths containing / or \ or variables)
  if (!bin || !/^[A-Za-z][A-Za-z0-9._-]{0,23}$/.test(bin)) {
    return baseTool;
  }
  const lowerBin = bin.toLowerCase();
  const second = tokens[1];
  if (
    MULTI_SUBCOMMAND_BINS.has(lowerBin) &&
    second &&
    /^[a-z][a-z0-9_-]{1,20}$/.test(second)
  ) {
    return `${baseTool} (${lowerBin} ${second})`;
  }
  return `${baseTool} (${lowerBin})`;
}

interface ClaudeS03SessionSummary {
  agent: AgentKind;
  sessionTurnIndex: number;
  firstTurnTotalInputTokens: number;
  prevModel: string | undefined;
  sessionComputeUsd: number;
  sessionTheoreticalUsd: number;
  sessionWasteUsd: number;
}

const MAX_RETAINED_FAILED_TOOL_EXECUTIONS = 5_000;
const MAX_S02_DETAIL_ENTRIES = 25;

export function createSessionForensicsAccumulator(params: {
  repoRoot: string;
  gitCommonDir: string | null;
  plan: NormalizedBillingPlan;
  sinceDays: number;
  enableToolSearchEnv?: boolean;
  releaseEventsAfterAnalysis?: boolean;
}): {
  ingestSession: (session: MatchedSessionLog) => void;
  finalize: (readerStats: ScanReaderStats) => SessionForensicsReport;
} {
  const { repoRoot, gitCommonDir, plan, sinceDays } = params;
  const hide5hBlockMetric = plan === 'ultra';
  const quotaPerspective = hide5hBlockMetric ? 'weekly' : '5h_block';

  const rules: Record<SessionRuleId, SessionWasteRuleBreakdown> = {
    'S-01': {
      ruleId: 'S-01',
      title: '5m Ephemeral Cache Cliff & Codex Cache Blackhole',
      confidence: 'Exact Measured',
      wastedTokens: 0,
      wastedApiEqUsd: 0,
      occurrences: 0,
      details: [],
    },
    'S-02': {
      ruleId: 'S-02',
      title: 'Prefix / Tool Sequence Mutation Cache Bust',
      confidence: 'Exact Measured',
      wastedTokens: 0,
      wastedApiEqUsd: 0,
      occurrences: 0,
      details: [],
    },
    'S-03': {
      ruleId: 'S-03',
      title: 'Dead MCP Schema Tax',
      confidence: 'Conservative Est.',
      wastedTokens: 0,
      wastedApiEqUsd: 0,
      occurrences: 0,
      details: [],
    },
    'S-04': {
      ruleId: 'S-04',
      title: 'Resident Context Tax',
      confidence: 'Exact Measured',
      wastedTokens: 0,
      wastedApiEqUsd: 0,
      occurrences: 0,
      details: [],
    },
    'S-05': {
      ruleId: 'S-05',
      title: 'Giant Tool Output Replay Waste',
      confidence: 'Exact Measured',
      wastedTokens: 0,
      wastedApiEqUsd: 0,
      occurrences: 0,
      details: [],
    },
    'S-06': {
      ruleId: 'S-06',
      title: 'Long-Session Degradation & Error Spin Loops',
      confidence: 'Conservative Est.',
      wastedTokens: 0,
      wastedApiEqUsd: 0,
      occurrences: 0,
      details: [],
    },
  };

  const s01Detail: S01Breakdown = {
    subagent5mCliffCount: 0,
    subagent5mCliffUsd: 0,
    overageApi5mCliffCount: 0,
    overageApi5mCliffUsd: 0,
    codexCacheBlackholeCount: 0,
    codexCacheBlackholeUsd: 0,
    netSubagent1hCounterfactualSavingsUsd: 0,
    recommendSubagent1hTtl: false,
  };

  const s04Detail = measureResidentHarnessContext(repoRoot);
  const mcpServers = inspectRepoMcpServersSafe(repoRoot);
  const usedMcpServerKeys = new Set<string>();
  const failedToolExecutions: FailedToolExecution[] = [];
  const claudeS03Summaries: ClaudeS03SessionSummary[] = [];
  const s05DriverStats = new Map<
    string,
    { count: number; totalChars: number; replayWeightTokens: number }
  >();

  let matchedSessionsCount = 0;
  let claudeSessionsCount = 0;
  let codexSessionsCount = 0;
  let clineSessionsCount = 0;
  let rooSessionsCount = 0;
  let totalTurnsCount = 0;
  let totalComputeApiEqUsd = 0;
  let claudeTotalWasteUsd = 0;
  let codexNativePrimaryUsedPercent = 0;
  let s02MidSessionClaudeMdBusts = 0;
  let anyToolSearchDetected = Boolean(params.enableToolSearchEnv);

  let subagent1hSavedGrossUsd = 0;
  let subagent1hExtraWriteCostUsd = 0;

  const claude5hBuckets = new Map<number, number>();
  const claudeWeeklyBuckets = new Map<number, number>();

  // Track cross-session Codex window state so multiple 1-turn sessions don't re-add cumulative used_percent
  let globalLastCodexPct: number | null = null;
  let globalLastCodexResetsAt: number | undefined;

  const ingestSession = (session: MatchedSessionLog): void => {
    matchedSessionsCount++;
    if (session.agent === 'claude') claudeSessionsCount++;
    else if (session.agent === 'codex') codexSessionsCount++;
    else if (session.agent === 'cline') clineSessionsCount++;
    else if (session.agent === 'roo') rooSessionsCount++;

    const toolCallById = new Map<string, { name: string; command?: string; filePath?: string }>();
    let prevTurnTs: number | null = null;
    let prevModel: string | undefined;
    let prevUsage: NormalizedTurnUsage | null = null;
    let prevTurnHad5mEphemeral = false;
    let pendingCompactReset = false;
    let pendingHarnessEditFile: string | undefined;
    let activeGiantReplayTokens = 0;
    let activeGiantSources: Array<{
      label: string;
      charLength: number;
      tokens: number;
      recordedInStats: boolean;
    }> = [];
    let consecutiveErrorTurns = 0;
    let sessionTurnIndex = 0;
    let firstTurnTotalInputTokens = 0;
    let sessionComputeUsd = 0;
    let sessionTheoreticalUsd = 0;
    let sessionWasteUsd = 0;

    // Codex rate_limits.primary.used_percent tracking within session
    let prevCodexPct: number | null = null;
    let prevCodexResetsAt: number | undefined;
    let codexPctSampleCount = 0;
    let firstCodexPctResetsAt: number | undefined;

    let pendingErrorsForNextUsage: Array<{
      toolName: string;
      command?: string;
      filePath?: string;
      errorSnippet?: string;
    }> = [];

    const sessionEvents = deduplicateEventsIfNeeded(session.agent, session.events);

    for (const ev of sessionEvents) {
      // Single-pass MCP & ToolSearch tracking (replaces separate Pass 1 over all retained sessions!)
      if (ev.toolSearchDetected) anyToolSearchDetected = true;
      for (const tc of ev.toolCalls) {
        if (tc.id) {
          toolCallById.set(tc.id, { name: tc.name, command: tc.command, filePath: tc.filePath });
        }
        const mcpMatch = /^mcp__([^_]+)__/.exec(tc.name);
        if (mcpMatch) {
          usedMcpServerKeys.add(mcpMatch[1].toLowerCase());
        } else if (mcpServers.length > 0) {
          const lowerTc = tc.name.toLowerCase();
          for (const srv of mcpServers) {
            if (lowerTc.includes(srv.serverKey.toLowerCase())) {
              usedMcpServerKeys.add(srv.serverKey.toLowerCase());
            }
          }
        }
      }

      if (ev.isCompactBoundary) {
        pendingCompactReset = true;
        activeGiantReplayTokens = 0;
        activeGiantSources = [];
      }
      if (ev.midSessionHarnessEdited) {
        pendingHarnessEditFile = ev.midSessionHarnessEdited;
      }

      // Codex native quota delta tracking
      if (session.agent === 'codex' && ev.codexRateLimitPrimaryPct !== undefined) {
        const pct = ev.codexRateLimitPrimaryPct;
        codexPctSampleCount++;
        if (prevCodexPct === null) {
          // Only count delta once we have two samples, OR if single-event rollout started from 0 in synthetic fixture
          prevCodexPct = pct;
          prevCodexResetsAt = ev.codexRateLimitResetsAt;
          firstCodexPctResetsAt = ev.codexRateLimitResetsAt;
        } else if (
          (ev.codexRateLimitResetsAt !== undefined &&
            prevCodexResetsAt !== undefined &&
            ev.codexRateLimitResetsAt !== prevCodexResetsAt) ||
          pct < prevCodexPct
        ) {
          // Window reset occurred -> add new window usage from 0
          codexNativePrimaryUsedPercent += Math.max(0, pct);
          prevCodexPct = pct;
          prevCodexResetsAt = ev.codexRateLimitResetsAt;
        } else {
          codexNativePrimaryUsedPercent += Math.max(0, pct - prevCodexPct);
          prevCodexPct = pct;
        }
      }

      // Inspect tool results (giant outputs -> S-05; errors -> S-06 & Causal Waste Join)
      let eventHadError = false;
      for (const tr of ev.toolResults) {
        const linked = tr.toolUseId ? toolCallById.get(tr.toolUseId) : undefined;
        const toolName = tr.toolName ?? linked?.name ?? 'Tool';
        const command = tr.command ?? linked?.command;
        const filePath = tr.filePath ?? linked?.filePath;

        if (tr.charLength > 12_000) {
          const giantTokens = Math.ceil((tr.charLength - 2_000) / 4);
          activeGiantReplayTokens += giantTokens;
          activeGiantSources.push({
            label: formatSafeToolDriverLabel(toolName, command),
            charLength: tr.charLength,
            tokens: giantTokens,
            recordedInStats: false,
          });
        }

        if (tr.isError) {
          eventHadError = true;
          pendingErrorsForNextUsage.push({
            toolName,
            command,
            filePath,
            errorSnippet: tr.errorSnippet,
          });
        }
      }

      if (eventHadError) {
        consecutiveErrorTurns++;
      } else if (ev.toolResults.length > 0) {
        consecutiveErrorTurns = 0;
      }

      if (!ev.usage) continue;

      // Process billed LLM turn
      sessionTurnIndex++;
      totalTurnsCount++;
      const model = ev.model ?? prevModel;
      const pricing = getPricingForModel(model, session.agent);
      const theoreticalTurnUsd = computeTurnUsd(ev.usage, pricing);
      const hasExplicitCost = ev.explicitCostUsd !== undefined && ev.explicitCostUsd > 0;
      const turnUsd = hasExplicitCost ? ev.explicitCostUsd! : theoreticalTurnUsd;
      // Scale theoretical PRICING_TABLE waste rates to actual ledger USD when provider reported explicit cost
      // (prevents 10x-20x waste overestimation on Flash/DeepSeek/mini models or underestimation on o1-pro).
      const costScale =
        hasExplicitCost && theoreticalTurnUsd > 0 ? turnUsd / theoreticalTurnUsd : 1;
      sessionComputeUsd += turnUsd;
      sessionTheoreticalUsd += theoreticalTurnUsd;
      totalComputeApiEqUsd += turnUsd;

      const turnTotalInput =
        ev.usage.inputTokens +
        ev.usage.cacheCreationInputTokens +
        ev.usage.cacheReadInputTokens;
      if (sessionTurnIndex === 1) {
        firstTurnTotalInputTokens = turnTotalInput;
      }

      if (session.agent === 'claude') {
        const ts = ev.timestampMs ?? session.mtimeMs;
        const b5h = Math.floor(ts / (5 * 3_600_000));
        const bWeek = Math.floor(ts / (7 * 86_400_000));
        claude5hBuckets.set(b5h, (claude5hBuckets.get(b5h) ?? 0) + turnUsd);
        claudeWeeklyBuckets.set(bWeek, (claudeWeeklyBuckets.get(bWeek) ?? 0) + turnUsd);
      }

      // Track 1h counterfactual extra write cost on initial subagent 5m creations
      const isSubagentTurn = session.isSubagentFile || ev.isSidechain;
      const turn5mTokens =
        ev.usage.ephemeral5mInputTokens > 0
          ? ev.usage.ephemeral5mInputTokens
          : ev.usage.ephemeral1hInputTokens === 0
            ? ev.usage.cacheCreationInputTokens
            : 0;

      // Cap per-turn preventable waste at turnUsd so total waste NEVER exceeds 100%
      let remainingTurnWasteBudgetUsd = turnUsd;
      const allocateWaste = (
        ruleId: SessionRuleId,
        tokens: number,
        rawUsd: number,
        countIncrement = 1
      ): number => {
        if (rawUsd <= 0 || remainingTurnWasteBudgetUsd <= 0) return 0;
        const cappedUsd = Math.min(rawUsd, remainingTurnWasteBudgetUsd);
        const ratio = cappedUsd / rawUsd;
        const cappedTokens = Math.round(tokens * ratio);
        remainingTurnWasteBudgetUsd -= cappedUsd;
        sessionWasteUsd += cappedUsd;
        if (session.agent === 'claude') claudeTotalWasteUsd += cappedUsd;
        rules[ruleId].wastedApiEqUsd += cappedUsd;
        rules[ruleId].wastedTokens += cappedTokens;
        rules[ruleId].occurrences += countIncrement;
        return cappedUsd;
      };

      // --- Rule S-01: 5m Ephemeral Cache Cliff & Codex Cache Blackhole ---
      const supportsAnthropicEphemeralCache =
        session.agent === 'claude' || session.agent === 'cline' || session.agent === 'roo';
      let hitS01CliffOnTurn = false;
      if (supportsAnthropicEphemeralCache && prevUsage && !pendingCompactReset) {
        const gapMs =
          ev.timestampMs !== null && prevTurnTs !== null ? ev.timestampMs - prevTurnTs : 0;
        const prevCachedPrefix =
          prevUsage.cacheReadInputTokens + prevUsage.cacheCreationInputTokens;

        if (
          prevTurnHad5mEphemeral &&
          gapMs > 300_000 && // > 5 minutes TTL expiry
          prevCachedPrefix >= 1_500 &&
          ev.usage.cacheReadInputTokens < prevCachedPrefix * 0.5 &&
          ev.usage.cacheCreationInputTokens + ev.usage.inputTokens >= 1_500
        ) {
          hitS01CliffOnTurn = true;
          const cliffTokens = Math.min(
            prevCachedPrefix,
            ev.usage.cacheCreationInputTokens + ev.usage.inputTokens
          );
          const actualReingestRate =
            ev.usage.cacheCreationInputTokens > 0 ? pricing.cacheWrite5m : pricing.input;
          const rawCliffUsd =
            ((cliffTokens * Math.max(0, actualReingestRate - pricing.cacheRead)) / 1_000_000) *
            costScale;
          const creditedUsd = allocateWaste('S-01', cliffTokens, rawCliffUsd, 1);

          if (session.agent === 'claude' && isSubagentTurn) {
            s01Detail.subagent5mCliffCount++;
            s01Detail.subagent5mCliffUsd += creditedUsd;
            if (gapMs <= 3_600_000) {
              // Within 1h window -> 1h TTL would have converted 1.25x rewrite into 0.1x read!
              subagent1hSavedGrossUsd +=
                (cliffTokens * (pricing.cacheWrite5m - pricing.cacheRead)) / 1_000_000;
            }
          } else {
            s01Detail.overageApi5mCliffCount++;
            s01Detail.overageApi5mCliffUsd += creditedUsd;
          }
        }
      } else if (session.agent === 'codex' && prevUsage && !pendingCompactReset) {
        const prevTotalIn = prevUsage.inputTokens + prevUsage.cacheReadInputTokens;
        if (
          prevTotalIn >= 3_000 &&
          ev.usage.inputTokens >= 3_000 &&
          ev.usage.cacheReadInputTokens < prevTotalIn * 0.2
        ) {
          hitS01CliffOnTurn = true;
          const missedCacheTokens = Math.min(prevTotalIn, ev.usage.inputTokens);
          const rawBlackholeUsd =
            (missedCacheTokens * Math.max(0, pricing.input - pricing.cacheRead)) / 1_000_000;
          const creditedUsd = allocateWaste('S-01', missedCacheTokens, rawBlackholeUsd, 1);
          s01Detail.codexCacheBlackholeCount++;
          s01Detail.codexCacheBlackholeUsd += creditedUsd;
        }
      }

      if (
        session.agent === 'claude' &&
        isSubagentTurn &&
        !hitS01CliffOnTurn &&
        ev.usage.ephemeral5mInputTokens > 0
      ) {
        // Initial non-cliff 5m cache write in subagent would cost +0.75x under 1h TTL (2.0x vs 1.25x)
        subagent1hExtraWriteCostUsd +=
          (ev.usage.ephemeral5mInputTokens * (pricing.cacheWrite1h - pricing.cacheWrite5m)) /
          1_000_000;
      }

      // --- Rule S-02: Prefix / Tool Sequence Mutation Cache Bust ---
      if (
        supportsAnthropicEphemeralCache &&
        !hitS01CliffOnTurn &&
        prevUsage &&
        !pendingCompactReset &&
        (!prevModel || !ev.model || prevModel === ev.model)
      ) {
        const gapMs =
          ev.timestampMs !== null && prevTurnTs !== null ? ev.timestampMs - prevTurnTs : 0;
        const within5m = gapMs <= 300_000;
        const prevCachedPrefix =
          prevUsage.cacheReadInputTokens + prevUsage.cacheCreationInputTokens;
        if (
          within5m &&
          prevCachedPrefix >= 3_000 &&
          ev.usage.cacheReadInputTokens < prevCachedPrefix * 0.5 &&
          ev.usage.cacheCreationInputTokens >= 2_000
        ) {
          const bustedTokens = Math.min(prevCachedPrefix, ev.usage.cacheCreationInputTokens);
          const rawBustUsd =
            ((bustedTokens * Math.max(0, pricing.cacheWrite5m - pricing.cacheRead)) / 1_000_000) *
            costScale;
          allocateWaste('S-02', bustedTokens, rawBustUsd, 1);
          if (pendingHarnessEditFile) {
            s02MidSessionClaudeMdBusts++;
            if (rules['S-02'].details.length < MAX_S02_DETAIL_ENTRIES) {
              const editLabel = /(?:^|[\\/])CLAUDE\.md$/i.test(pendingHarnessEditFile)
                ? 'CLAUDE.md Mid-Session Edit Cache Bust'
                : 'Harness Rule Mid-Session Edit Cache Bust';
              rules['S-02'].details.push(
                `${editLabel} (${sanitizeForOutput(pendingHarnessEditFile)} in session ${sanitizeForOutput(session.sessionId)})`
              );
            }
          }
        }
      }

      // --- Rule S-05: Giant Tool Output Replay Waste ---
      if (activeGiantReplayTokens > 0 && !pendingCompactReset) {
        const replayTokens = Math.min(activeGiantReplayTokens, turnTotalInput);
        const effectiveRate =
          ev.usage.cacheReadInputTokens >= replayTokens ? pricing.cacheRead : pricing.input;
        const rawReplayUsd = ((replayTokens * effectiveRate) / 1_000_000) * costScale;
        const creditedReplayUsd = allocateWaste('S-05', replayTokens, rawReplayUsd, 1);
        if (creditedReplayUsd > 0 && activeGiantSources.length > 0) {
          for (const src of activeGiantSources) {
            let entry = s05DriverStats.get(src.label);
            if (!entry) {
              entry = { count: 0, totalChars: 0, replayWeightTokens: 0 };
              s05DriverStats.set(src.label, entry);
            }
            if (!src.recordedInStats) {
              entry.count += 1;
              entry.totalChars += src.charLength;
              src.recordedInStats = true;
            }
            entry.replayWeightTokens += src.tokens;
          }
        }
      }

      // --- Rule S-04: Excess Resident Context Tax (> 3,000 alwaysApply/root tokens) ---
      const excessResidentTokens = Math.max(0, s04Detail.alwaysResidentTokens - 3_000);
      if (excessResidentTokens > 0 && turnTotalInput > excessResidentTokens) {
        const effectiveRate =
          sessionTurnIndex === 1
            ? ev.usage.cacheCreationInputTokens > 0
              ? pricing.cacheWrite5m
              : pricing.input
            : pricing.cacheRead;
        const rawResidentUsd = ((excessResidentTokens * effectiveRate) / 1_000_000) * costScale;
        allocateWaste('S-04', excessResidentTokens, rawResidentUsd, sessionTurnIndex === 1 ? 1 : 0);
      }

      // --- Rule S-06: Error Spin Loops & Long-Session Degradation + Causal Join Attribution ---
      if (pendingErrorsForNextUsage.length > 0) {
        const errCount = pendingErrorsForNextUsage.length;
        const perErrTokens = Math.max(
          500,
          Math.round(
            (ev.usage.inputTokens +
              ev.usage.outputTokens +
              Math.min(4_000, ev.usage.cacheReadInputTokens)) /
              errCount
          )
        );
        const perErrUsd = turnUsd / errCount;
        const perErrResidualUsd = Math.max(0, remainingTurnWasteBudgetUsd) / errCount;
        let turnS06CreditedUsd = 0;
        if (consecutiveErrorTurns >= 2) {
          const spinTokens = Math.round(turnTotalInput * 0.5 + ev.usage.outputTokens);
          turnS06CreditedUsd = allocateWaste('S-06', spinTokens, turnUsd * 0.6, 1);
        }
        const perErrS06Usd = turnS06CreditedUsd / errCount;
        for (const errItem of pendingErrorsForNextUsage) {
          if (failedToolExecutions.length < MAX_RETAINED_FAILED_TOOL_EXECUTIONS) {
            failedToolExecutions.push({
              sessionId: sanitizeForOutput(session.sessionId),
              agent: session.agent,
              toolName: sanitizeForOutput(errItem.toolName),
              command: errItem.command ? sanitizeForOutput(errItem.command) : undefined,
              filePath: errItem.filePath ? sanitizeForOutput(errItem.filePath) : undefined,
              errorSnippet: errItem.errorSnippet
                ? sanitizeForOutput(errItem.errorSnippet)
                : undefined,
              wastedTokens: perErrTokens,
              wastedUsd: perErrUsd,
              residualTurnUsd: perErrResidualUsd,
              s06AttributedUsd: perErrS06Usd,
            });
          }
        }
        pendingErrorsForNextUsage = [];
      } else if (sessionTurnIndex > 40 && turnTotalInput > 100_000) {
        const degTokens = Math.round((turnTotalInput - 80_000) * 0.25);
        const degUsd = ((degTokens * pricing.cacheRead) / 1_000_000) * costScale;
        allocateWaste('S-06', degTokens, degUsd, 1);
      }

      prevTurnTs = ev.timestampMs ?? prevTurnTs;
      prevModel = model;
      prevUsage = ev.usage;
      prevTurnHad5mEphemeral = ev.usage.ephemeral5mInputTokens > 0 || (turn5mTokens > 0 && ev.usage.ephemeral1hInputTokens === 0);
      pendingCompactReset = false;
      pendingHarnessEditFile = undefined;
    }

    // Handle single-sample Codex session where native used_percent > 0 was reported once
    if (
      session.agent === 'codex' &&
      prevCodexPct !== null &&
      prevCodexPct > 0 &&
      codexPctSampleCount === 1
    ) {
      if (
        globalLastCodexPct === null ||
        (firstCodexPctResetsAt !== undefined &&
          globalLastCodexResetsAt !== undefined &&
          firstCodexPctResetsAt !== globalLastCodexResetsAt) ||
        prevCodexPct < globalLastCodexPct
      ) {
        codexNativePrimaryUsedPercent += prevCodexPct;
      } else {
        codexNativePrimaryUsedPercent += Math.max(0, prevCodexPct - globalLastCodexPct);
      }
    }
    if (session.agent === 'codex' && prevCodexPct !== null) {
      globalLastCodexPct = prevCodexPct;
      globalLastCodexResetsAt = prevCodexResetsAt ?? globalLastCodexResetsAt;
    }

    // Record compact ~40B summary for deferred S-03 Dead MCP Schema Tax once all sessions' MCP usage is known
    if (
      (session.agent === 'claude' || session.agent === 'cline' || session.agent === 'roo') &&
      sessionTurnIndex > 0 &&
      firstTurnTotalInputTokens > 0 &&
      mcpServers.length > 0
    ) {
      claudeS03Summaries.push({
        agent: session.agent,
        sessionTurnIndex,
        firstTurnTotalInputTokens,
        prevModel,
        sessionComputeUsd,
        sessionTheoreticalUsd,
        sessionWasteUsd,
      });
    }

    // Memory hygiene: release per-session event buffer immediately after streaming ingestion
    if (params.releaseEventsAfterAnalysis) {
      session.events.length = 0;
    }
  };

  const finalize = (readerStats: ScanReaderStats): SessionForensicsReport => {
    // --- Rule S-03: Dead MCP Schema Tax (exact match to 2-pass using compact summaries) ---
    const deadMcpServers = mcpServers.filter(
      (s) => !usedMcpServerKeys.has(s.serverKey.toLowerCase())
    );
    const rawDeadMcpTokensPerSession = deadMcpServers.reduce(
      (acc, s) => acc + s.estimatedSchemaTokens,
      0
    );

    let appliedToolSearchDiscountOnS03 = false;
    if (rawDeadMcpTokensPerSession > 0) {
      for (const s03 of claudeS03Summaries) {
        // ENABLE_TOOL_SEARCH lazy schema loading is specific to Claude Code (never discount Cline/Roo)
        const useToolSearchDiscount = s03.agent === 'claude' && anyToolSearchDetected;
        const discountFactor = useToolSearchDiscount ? 0.15 : 1.0;
        const cappedFirstTurnMcp = Math.min(
          rawDeadMcpTokensPerSession,
          Math.floor(s03.firstTurnTotalInputTokens * 0.85)
        );
        const effectiveMcpTokensPerTurn = Math.round(cappedFirstTurnMcp * discountFactor);
        if (effectiveMcpTokensPerTurn > 0) {
          const pricing = getPricingForModel(s03.prevModel, s03.agent);
          const s03CostScale =
            s03.sessionTheoreticalUsd > 0 && s03.sessionComputeUsd > 0
              ? s03.sessionComputeUsd / s03.sessionTheoreticalUsd
              : 1;
          const rawMcpUsd =
            ((effectiveMcpTokensPerTurn * pricing.cacheWrite5m +
              Math.max(0, s03.sessionTurnIndex - 1) *
                effectiveMcpTokensPerTurn *
                pricing.cacheRead) /
              1_000_000) *
            s03CostScale;
          const remainingSessionBudget = Math.max(0, s03.sessionComputeUsd - s03.sessionWasteUsd);
          const cappedMcpUsd = Math.min(rawMcpUsd, remainingSessionBudget);
          if (cappedMcpUsd > 0) {
            if (useToolSearchDiscount) appliedToolSearchDiscountOnS03 = true;
            rules['S-03'].wastedApiEqUsd += cappedMcpUsd;
            rules['S-03'].wastedTokens += effectiveMcpTokensPerTurn * s03.sessionTurnIndex;
            rules['S-03'].occurrences += deadMcpServers.length;
            if (s03.agent === 'claude') {
              claudeTotalWasteUsd += cappedMcpUsd;
            }
          }
        }
      }
    }

    // Finalize S-01 counterfactual 1h TTL recommendation (require >= $0.01 net gain to avoid +$0.00 tips)
    s01Detail.netSubagent1hCounterfactualSavingsUsd = Number(
      (subagent1hSavedGrossUsd - subagent1hExtraWriteCostUsd).toFixed(4)
    );
    s01Detail.recommendSubagent1hTtl = s01Detail.netSubagent1hCounterfactualSavingsUsd >= 0.01;
    if (s01Detail.subagent5mCliffCount > 0) {
      rules['S-01'].details.push(
        `Subagent 5m Cliff: ${s01Detail.subagent5mCliffCount} hits ($${s01Detail.subagent5mCliffUsd.toFixed(2)})`
      );
    }
    if (s01Detail.overageApi5mCliffCount > 0) {
      rules['S-01'].details.push(
        `Overage-API 5m Cliff: ${s01Detail.overageApi5mCliffCount} hits ($${s01Detail.overageApi5mCliffUsd.toFixed(2)})`
      );
    }
    if (s01Detail.codexCacheBlackholeCount > 0) {
      rules['S-01'].details.push(
        `Codex Cache Blackhole: ${s01Detail.codexCacheBlackholeCount} hits ($${s01Detail.codexCacheBlackholeUsd.toFixed(2)})`
      );
    }
    if (s01Detail.recommendSubagent1hTtl) {
      rules['S-01'].recommendation = `Set "subagentPromptCacheTtl": "1h" (estimated net savings: +$${s01Detail.netSubagent1hCounterfactualSavingsUsd.toFixed(2)} API-eq)`;
    }

    if (deadMcpServers.length > 0 && rules['S-03'].occurrences > 0) {
      rules['S-03'].details.push(
        `Unused MCP servers (0 calls): ${deadMcpServers.map((d) => d.serverKey).join(', ')}${
          appliedToolSearchDiscountOnS03 ? ' [15% ENABLE_TOOL_SEARCH discount applied]' : ''
        }`
      );
    }

    // Finalize S-05 top burn drivers (up to 3 privacy-safe tool labels)
    let s05TopDrivers: S05TopDriver[] = [];
    if (rules['S-05'].occurrences > 0 && s05DriverStats.size > 0) {
      s05TopDrivers = Array.from(s05DriverStats.entries())
        .sort((a, b) => {
          if (b[1].replayWeightTokens !== a[1].replayWeightTokens) {
            return b[1].replayWeightTokens - a[1].replayWeightTokens;
          }
          return b[1].totalChars - a[1].totalChars;
        })
        .slice(0, 3)
        .map(([label, st]) => ({
          label,
          count: st.count,
          avgChars: Math.round(st.totalChars / Math.max(1, st.count)),
          replayWeightTokens: st.replayWeightTokens,
        }));
      const topDriverLabels = s05TopDrivers.map((d) => {
        const avgK = (d.avgChars / 1_000).toFixed(1);
        return `${d.label} (${d.count}x, avg ${avgK}k chars)`;
      });
      if (topDriverLabels.length > 0) {
        rules['S-05'].details.push(`Top replay sources: ${topDriverLabels.join(', ')}`);
      }
    }

    const rawTotalWasteUsd = Object.values(rules).reduce((acc, r) => acc + r.wastedApiEqUsd, 0);
    const preventableWasteApiEqUsd = Math.min(totalComputeApiEqUsd, rawTotalWasteUsd);
    const wastePercent =
      totalComputeApiEqUsd > 0
        ? Math.min(100, Number(((preventableWasteApiEqUsd / totalComputeApiEqUsd) * 100).toFixed(1)))
        : 0;

    const headlineMetric = `${wastePercent.toFixed(1)}% of Repo AI Compute Burned on Preventable Waste ($${preventableWasteApiEqUsd.toFixed(2)} API-eq)`;

    const claudePeakObserved5hBlockUsd =
      claude5hBuckets.size > 0 ? Math.max(...claude5hBuckets.values()) : 0;
    const claudePeakObservedWeeklyUsd =
      claudeWeeklyBuckets.size > 0 ? Math.max(...claudeWeeklyBuckets.values()) : 0;

    let claudeQuotaReferenceText: string;
    if (claudeSessionsCount === 0 && codexSessionsCount > 0) {
      const codexBurnLabel =
        codexNativePrimaryUsedPercent >= 200
          ? `${(codexNativePrimaryUsedPercent / 100).toFixed(1)}x 5h windows`
          : `${codexNativePrimaryUsedPercent.toFixed(1)}%`;
      claudeQuotaReferenceText = `Codex Primary Window Quota Burn: ${codexBurnLabel} across ${codexSessionsCount} session(s)`;
    } else if (
      claudeSessionsCount === 0 &&
      codexSessionsCount === 0 &&
      clineSessionsCount + rooSessionsCount > 0
    ) {
      claudeQuotaReferenceText = `Direct API / IDE Extension Ledger: $${totalComputeApiEqUsd.toFixed(2)} billed across ${clineSessionsCount + rooSessionsCount} Cline/Roo task(s)`;
    } else if (hide5hBlockMetric) {
      const weeklyPct =
        claudePeakObservedWeeklyUsd > 0
          ? Math.round((claudeTotalWasteUsd / claudePeakObservedWeeklyUsd) * 100)
          : 0;
      claudeQuotaReferenceText = `~${weeklyPct}% of your observed weekly peak (Weekly Quota mode — Claude Ultra has no 5h cap)`;
    } else {
      const block5hPct =
        claudePeakObserved5hBlockUsd > 0
          ? Math.round((claudeTotalWasteUsd / claudePeakObserved5hBlockUsd) * 100)
          : 0;
      claudeQuotaReferenceText = `~${block5hPct}% of your observed peak 5h block (est.)`;
    }

    return {
      repoRoot,
      gitCommonDir,
      plan,
      quotaPerspective,
      hide5hBlockMetric,
      sinceDays,
      matchedSessionsCount,
      claudeSessionsCount,
      codexSessionsCount,
      clineSessionsCount,
      rooSessionsCount,
      totalTurnsCount,
      totalComputeApiEqUsd: Number(totalComputeApiEqUsd.toFixed(4)),
      preventableWasteApiEqUsd: Number(preventableWasteApiEqUsd.toFixed(4)),
      wastePercent,
      headlineMetric,
      codexNativePrimaryUsedPercent: Number(codexNativePrimaryUsedPercent.toFixed(2)),
      claudePeakObserved5hBlockUsd: Number(claudePeakObserved5hBlockUsd.toFixed(4)),
      claudePeakObservedWeeklyUsd: Number(claudePeakObservedWeeklyUsd.toFixed(4)),
      claudeQuotaReferenceText,
      rules,
      s01Detail,
      s02MidSessionClaudeMdBusts,
      s03ToolSearchDiscountApplied:
        claudeSessionsCount > 0 ? anyToolSearchDetected : appliedToolSearchDiscountOnS03,
      s03DeadMcpServers: rules['S-03'].occurrences > 0 ? deadMcpServers : [],
      s04Detail,
      s05TopDrivers,
      failedToolExecutions,
      readerStats,
    };
  };

  return { ingestSession, finalize };
}

export function analyzeMatchedSessions(params: {
  sessions: MatchedSessionLog[];
  readerStats: ScanReaderStats;
  repoRoot: string;
  gitCommonDir: string | null;
  plan: NormalizedBillingPlan;
  sinceDays: number;
  enableToolSearchEnv?: boolean;
  releaseEventsAfterAnalysis?: boolean;
}): SessionForensicsReport {
  const accumulator = createSessionForensicsAccumulator({
    repoRoot: params.repoRoot,
    gitCommonDir: params.gitCommonDir,
    plan: params.plan,
    sinceDays: params.sinceDays,
    enableToolSearchEnv: params.enableToolSearchEnv,
    releaseEventsAfterAnalysis: params.releaseEventsAfterAnalysis,
  });
  for (const session of params.sessions) {
    accumulator.ingestSession(session);
  }
  return accumulator.finalize(params.readerStats);
}
