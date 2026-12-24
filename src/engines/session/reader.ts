import fs from 'node:fs';
import path from 'node:path';
import type { Transform } from 'node:stream';
import zlib from 'node:zlib';
import { openReadNoFollowAsync } from '../../protocol/index.js';
import { doesCwdBelongToRepo, type RepoAttributionTarget } from './worktree.js';

export type AgentKind = 'claude' | 'codex' | 'cline' | 'roo';

export const MAX_FULL_PARSE_LINE_BYTES = 262_144; // 256 KB threshold (v3.2 Spec 2.1.3)
export const HEADER_PROBE_BYTES = 65_536; // 64 KB header cwd probe (v1.1.0)
const STREAM_CHUNK_BYTES = 65_536;
const OVERSIZED_HEAD_KEEP_BYTES = 16_384;

const createZstdDecompressFn: (() => Transform) | undefined = (
  zlib as unknown as { createZstdDecompress?: () => Transform }
).createZstdDecompress;

export interface ExtractedToolCall {
  id?: string;
  name: string;
  command?: string;
  filePath?: string;
}

export interface ExtractedToolResult {
  toolUseId?: string;
  toolName?: string;
  isError: boolean;
  charLength: number;
  command?: string;
  filePath?: string;
  errorSnippet?: string;
}

export interface NormalizedTurnUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  ephemeral5mInputTokens: number;
  ephemeral1hInputTokens: number;
  /** Codex cached_input_tokens maps into cacheReadInputTokens as well */
  codexCachedInputTokens?: number;
}

export interface NormalizedSessionEvent {
  lineNumber: number;
  rawByteLength: number;
  wasOversized: boolean;
  type: string;
  subtype?: string;
  timestampMs: number | null;
  sessionId?: string;
  messageId?: string;
  cwd?: string;
  model?: string;
  isSidechain: boolean;
  isCompactBoundary: boolean;
  usage: NormalizedTurnUsage | null;
  /** Exact provider/extension USD cost recorded in ledger (e.g. Cline/Roo api_req_started.cost) */
  explicitCostUsd?: number;
  codexTotalTokens?: number;
  codexRateLimitPrimaryPct?: number;
  codexRateLimitResetsAt?: number;
  codexWeeklyUsedPct?: number;
  toolSearchDetected: boolean;
  midSessionHarnessEdited?: string;
  toolCalls: ExtractedToolCall[];
  toolResults: ExtractedToolResult[];
}

export interface MatchedSessionLog {
  agent: AgentKind;
  filePath: string;
  sessionId: string;
  cwd: string;
  isSubagentFile: boolean;
  mtimeMs: number;
  events: NormalizedSessionEvent[];
}

export interface ScanReaderStats {
  totalFilesDiscovered: number;
  skippedByMtime: number;
  skippedByHeaderCwd: number;
  matchedRepoSessions: number;
  oversizedLinesStreamed: number;
  totalBytesStreamed: number;
}

// Per-scan reusable buffers allocated inside readRepoSessionsStreaming to avoid concurrent state sharing
const UNUSED_MODULE_MARKER = true;
void UNUSED_MODULE_MARKER;

const SKIPPED_SESSION_SUBDIRS = new Set([
  'node_modules',
  '.git',
  'cache',
  'file-history',
  'plugins',
  'antigravity',
  'downloads',
  'logs',
  'statsig',
  'shell-snapshots',
]);

/**
 * Recursively discover `.jsonl` and `.jsonl.zst` files under a session root directory, skipping symlinks and non-session bulk caches.
 */
export async function discoverJsonlFiles(rootDir: string): Promise<string[]> {
  const results: string[] = [];
  let rootStat: fs.Stats;
  try {
    rootStat = await fs.promises.lstat(rootDir);
  } catch {
    return results;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return results;

  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_SESSION_SUBDIRS.has(entry.name)) {
          stack.push(full);
        }
      } else if (
        entry.isFile() &&
        (entry.name.endsWith('.jsonl') || entry.name.endsWith('.jsonl.zst'))
      ) {
        results.push(full);
      }
    }
  }
  results.sort();
  return results;
}

/**
 * Extract `cwd` from up to the first 64KB of a JSONL session file.
 * Scans complete JSON lines sequentially (handling queue-operation / large early prompts)
 * and falls back to a regex scan across the full 64KB header chunk.
 */
export function extractCwdFromHeaderChunk(buf: Buffer, bytesRead: number): string | null {
  if (bytesRead <= 0) return null;
  const text = buf.subarray(0, bytesRead).toString('utf8');

  let start = 0;
  while (start < text.length) {
    const nlIdx = text.indexOf('\n', start);
    if (nlIdx === -1) break;
    const line = text.slice(start, nlIdx).trim();
    start = nlIdx + 1;
    if (!line.startsWith('{')) continue;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      if (typeof obj.cwd === 'string' && obj.cwd.length > 0) return obj.cwd;
      const payload = obj.payload as Record<string, unknown> | undefined;
      if (payload && typeof payload.cwd === 'string' && payload.cwd.length > 0) {
        return payload.cwd;
      }
    } catch {
      // continue scanning subsequent complete lines / regex fallback
    }
  }

  // Also parse a trailing complete JSON line when the file has no trailing newline
  if (start < text.length) {
    const tailLine = text.slice(start).trim();
    if (tailLine.startsWith('{') && tailLine.endsWith('}')) {
      try {
        const obj = JSON.parse(tailLine) as Record<string, unknown>;
        if (typeof obj.cwd === 'string' && obj.cwd.length > 0) return obj.cwd;
        const payload = obj.payload as Record<string, unknown> | undefined;
        if (payload && typeof payload.cwd === 'string' && payload.cwd.length > 0) {
          return payload.cwd;
        }
      } catch {
        // fall through to regex probe
      }
    }
  }

  // Regex fallback across entire 64KB header text (handles >64KB lines or truncated lines)
  const re = /"cwd"\s*:\s*"((?:\\.|[^"\\])*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (!m[1]) continue;
    try {
      const decoded = JSON.parse(`"${m[1]}"`) as string;
      if (decoded) return decoded;
    } catch {
      return m[1];
    }
  }
  return null;
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string' && raw.length > 0) {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return parsed;
    const asNum = Number(raw);
    if (Number.isFinite(asNum)) return asNum < 1e12 ? asNum * 1000 : asNum;
  }
  return null;
}

function asNonNegInt(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

function extractUsageObject(
  u: Record<string, unknown> | undefined | null,
  agent: AgentKind
): NormalizedTurnUsage | null {
  if (!u || typeof u !== 'object') return null;

  if (agent === 'codex' || 'cached_input_tokens' in u) {
    const totalInput = asNonNegInt(u.input_tokens);
    const cached = asNonNegInt(u.cached_input_tokens);
    const uncachedInput = totalInput >= cached ? totalInput - cached : totalInput;
    const output = asNonNegInt(u.output_tokens);
    if (totalInput === 0 && cached === 0 && output === 0) return null;
    return {
      inputTokens: uncachedInput,
      outputTokens: output,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: cached,
      ephemeral5mInputTokens: 0,
      ephemeral1hInputTokens: 0,
      codexCachedInputTokens: cached,
    };
  }

  const inputTokens = asNonNegInt(u.input_tokens);
  const outputTokens = asNonNegInt(u.output_tokens);
  const cacheCreationObj = u.cache_creation as Record<string, unknown> | undefined;
  const eph5m =
    asNonNegInt(u.ephemeral_5m_input_tokens) ||
    asNonNegInt(cacheCreationObj?.ephemeral_5m_input_tokens);
  const eph1h =
    asNonNegInt(u.ephemeral_1h_input_tokens) ||
    asNonNegInt(cacheCreationObj?.ephemeral_1h_input_tokens);
  const rawCacheCreate = asNonNegInt(u.cache_creation_input_tokens) || eph5m + eph1h;
  const cacheRead = asNonNegInt(u.cache_read_input_tokens);

  if (inputTokens === 0 && outputTokens === 0 && rawCacheCreate === 0 && cacheRead === 0) {
    return null;
  }

  return {
    inputTokens,
    outputTokens,
    cacheCreationInputTokens: rawCacheCreate,
    cacheReadInputTokens: cacheRead,
    ephemeral5mInputTokens: eph5m,
    ephemeral1hInputTokens: eph1h,
  };
}

export const HARNESS_EDIT_RE =
  /(?:^|[\\/])(CLAUDE\.md|AGENTS\.md|GEMINI\.md|\.cursorrules|\.windsurfrules|\.clinerules|\.roorules(?:-[A-Za-z0-9_-]+)?|\.cursor[\\/]rules[\\/](?:[^\\/]+[\\/])*[^\\/]+|\.windsurf[\\/]rules[\\/](?:[^\\/]+[\\/])*[^\\/]+|\.clinerules[\\/](?:[^\\/]+[\\/])*[^\\/]+|\.cline[\\/]rules[\\/](?:[^\\/]+[\\/])*[^\\/]+|\.roo[\\/]rules(?:-[A-Za-z0-9_-]+)?[\\/](?:[^\\/]+[\\/])*[^\\/]+|\.github[\\/]copilot-instructions\.md|\.github[\\/]instructions[\\/](?:[^\\/]+[\\/])*[^\\/]+|\.junie[\\/](?:guidelines|AGENTS)\.md)$/i;

function normalizeParsedEvent(
  obj: Record<string, unknown>,
  agent: AgentKind,
  lineNumber: number,
  rawByteLength: number,
  isSubagentFile: boolean
): NormalizedSessionEvent {
  const type = typeof obj.type === 'string' ? obj.type : 'unknown';
  const subtype = typeof obj.subtype === 'string' ? obj.subtype : undefined;
  const timestampMs = parseTimestampMs(obj.timestamp ?? obj.ts ?? obj.created_at);
  const payload = (obj.payload && typeof obj.payload === 'object' ? obj.payload : undefined) as
    | Record<string, unknown>
    | undefined;
  const message = (obj.message && typeof obj.message === 'object' ? obj.message : undefined) as
    | Record<string, unknown>
    | undefined;

  const sessionId =
    (typeof obj.sessionId === 'string' && obj.sessionId) ||
    (typeof obj.session_id === 'string' && obj.session_id) ||
    (typeof payload?.id === 'string' && payload.id) ||
    undefined;

  const messageId =
    typeof message?.id === 'string' && message.id.length > 0 ? message.id : undefined;

  const cwd =
    (typeof obj.cwd === 'string' && obj.cwd) ||
    (typeof payload?.cwd === 'string' && payload.cwd) ||
    undefined;

  const model =
    (typeof message?.model === 'string' && message.model) ||
    (typeof obj.model === 'string' && obj.model) ||
    (typeof payload?.model === 'string' && payload.model) ||
    undefined;

  const isSidechain =
    isSubagentFile ||
    obj.isSidechain === true ||
    (typeof obj.agentId === 'string' && obj.agentId.length > 0) ||
    obj.parentToolUseID !== undefined;

  // Detect /compact boundary
  let isCompactBoundary =
    subtype === 'compact_boundary' ||
    obj.isCompactSummary === true ||
    type === 'compact' ||
    payload?.type === 'compacted';

  // Extract usage across Claude & Codex shapes
  let usageObj: Record<string, unknown> | undefined;
  let codexTotalTokens: number | undefined;
  if (message?.usage && typeof message.usage === 'object') {
    usageObj = message.usage as Record<string, unknown>;
  } else if (obj.usage && typeof obj.usage === 'object') {
    usageObj = obj.usage as Record<string, unknown>;
  } else if (payload?.type === 'token_count' || payload?.info) {
    const info = payload.info as Record<string, unknown> | undefined;
    const totalUsage =
      info?.total_token_usage && typeof info.total_token_usage === 'object'
        ? (info.total_token_usage as Record<string, unknown>)
        : undefined;
    if (
      totalUsage &&
      typeof totalUsage.total_tokens === 'number' &&
      Number.isFinite(totalUsage.total_tokens)
    ) {
      codexTotalTokens = Math.floor(totalUsage.total_tokens);
    }
    if (info?.last_token_usage && typeof info.last_token_usage === 'object') {
      usageObj = info.last_token_usage as Record<string, unknown>;
    } else if (payload.usage && typeof payload.usage === 'object') {
      usageObj = payload.usage as Record<string, unknown>;
    }
  }
  const usage = extractUsageObject(usageObj, agent);

  // Extract Codex native rate_limits.primary.used_percent
  let codexRateLimitPrimaryPct: number | undefined;
  let codexRateLimitResetsAt: number | undefined;
  let codexWeeklyUsedPct: number | undefined;
  const rl = ((payload?.rate_limits ?? obj.rate_limits) as Record<string, unknown> | undefined);
  if (rl && typeof rl === 'object') {
    const primary = rl.primary as Record<string, unknown> | undefined;
    const secondary = rl.secondary as Record<string, unknown> | undefined;
    if (primary && typeof primary.used_percent === 'number' && Number.isFinite(primary.used_percent)) {
      codexRateLimitPrimaryPct = primary.used_percent;
      if (typeof primary.resets_at === 'number') codexRateLimitResetsAt = primary.resets_at;
    }
    if (secondary && typeof secondary.used_percent === 'number' && Number.isFinite(secondary.used_percent)) {
      codexWeeklyUsedPct = secondary.used_percent;
    }
  }

  const toolCalls: ExtractedToolCall[] = [];
  const toolResults: ExtractedToolResult[] = [];
  let toolSearchDetected = false;
  let midSessionHarnessEdited: string | undefined;

  // Inspect Claude message.content
  const content = message?.content ?? obj.content;
  if (typeof content === 'string') {
    if (content.trim().startsWith('/compact') || content.includes('<command-name>/compact</command-name>')) {
      isCompactBoundary = true;
    }
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const b = block as Record<string, unknown>;
      const bType = typeof b.type === 'string' ? b.type : '';
      if (bType === 'text' && typeof b.text === 'string') {
        if (b.text.trim().startsWith('/compact') || b.text.includes('<command-name>/compact</command-name>')) {
          isCompactBoundary = true;
        }
      } else if (bType === 'tool_use') {
        const name = typeof b.name === 'string' ? b.name : 'unknown';
        if (name === 'ToolSearch' || name === 'tool_search' || name.includes('tool_search')) {
          toolSearchDetected = true;
        }
        const input = (b.input && typeof b.input === 'object' ? b.input : {}) as Record<string, unknown>;
        const command = typeof input.command === 'string' ? input.command : undefined;
        const filePath =
          (typeof input.file_path === 'string' && input.file_path) ||
          (typeof input.path === 'string' && input.path) ||
          undefined;
        if (
          filePath &&
          /^(Edit|MultiEdit|Write|NotebookEdit|write_file|edit_file)$/i.test(name) &&
          HARNESS_EDIT_RE.test(filePath)
        ) {
          midSessionHarnessEdited = filePath;
        }
        toolCalls.push({
          id: typeof b.id === 'string' ? b.id : undefined,
          name,
          command,
          filePath,
        });
      } else if (bType === 'tool_result') {
        const isError = b.is_error === true;
        let textLen = 0;
        let snippet = '';
        if (typeof b.content === 'string') {
          textLen = b.content.length;
          if (isError) snippet = b.content.slice(0, 240);
        } else if (Array.isArray(b.content)) {
          for (const sub of b.content) {
            if (sub && typeof sub === 'object') {
              const s = sub as Record<string, unknown>;
              if (typeof s.text === 'string') {
                textLen += s.text.length;
                if (isError && !snippet) snippet = s.text.slice(0, 240);
              } else if (typeof s.data === 'string') {
                textLen += s.data.length;
              }
            }
          }
        }
        toolResults.push({
          toolUseId: typeof b.tool_use_id === 'string' ? b.tool_use_id : undefined,
          toolName: typeof b.tool_name === 'string' ? b.tool_name : undefined,
          isError,
          charLength: textLen,
          errorSnippet: snippet || undefined,
        });
      }
    }
  }

  // Inspect Codex response_item function_call / function_call_output
  if (payload && typeof payload.type === 'string') {
    const pType = payload.type;
    if (pType === 'function_call' || pType === 'custom_tool_call') {
      const name = typeof payload.name === 'string' ? payload.name : 'codex_tool';
      let command: string | undefined;
      let filePath: string | undefined;
      if (typeof payload.arguments === 'string') {
        try {
          const args = JSON.parse(payload.arguments) as Record<string, unknown>;
          if (typeof args.command === 'string') command = args.command;
          else if (Array.isArray(args.cmd)) command = args.cmd.join(' ');
          if (typeof args.path === 'string') filePath = args.path;
          else if (typeof args.file_path === 'string') filePath = args.file_path;
        } catch {
          // ignore
        }
      }
      toolCalls.push({
        id: typeof payload.call_id === 'string' ? payload.call_id : undefined,
        name,
        command,
        filePath,
      });
    } else if (pType === 'function_call_output' || pType === 'custom_tool_call_output') {
      const outStr = typeof payload.output === 'string' ? payload.output : '';
      const isError =
        payload.is_error === true ||
        /"exit_code"\s*:\s*[1-9]\d*/.test(outStr.slice(0, 300)) ||
        /^Exit code:\s*[1-9]\d*/m.test(outStr.slice(0, 300));
      toolResults.push({
        toolUseId: typeof payload.call_id === 'string' ? payload.call_id : undefined,
        isError,
        charLength: outStr.length,
        errorSnippet: isError ? outStr.slice(0, 240) : undefined,
      });
    }
  }

  return {
    lineNumber,
    rawByteLength,
    wasOversized: false,
    type,
    subtype,
    timestampMs,
    sessionId,
    messageId,
    cwd,
    model,
    isSidechain,
    isCompactBoundary,
    usage,
    codexTotalTokens,
    codexRateLimitPrimaryPct,
    codexRateLimitResetsAt,
    codexWeeklyUsedPct,
    toolSearchDetected,
    midSessionHarnessEdited,
    toolCalls,
    toolResults,
  };
}

interface OversizedAccumulator {
  headText: string;
  rollingTail: string;
  byteLength: number;
  foundFields: {
    type?: string;
    timestamp?: string;
    model?: string;
    isSidechain?: boolean;
    isError?: boolean;
    inputTokens?: number;
    outputTokens?: number;
    cacheCreationInputTokens?: number;
    cacheReadInputTokens?: number;
    cachedInputTokens?: number;
    ephemeral5mInputTokens?: number;
    ephemeral1hInputTokens?: number;
    usedPercent?: number;
  };
}

function scanOversizedSlice(windowText: string, acc: OversizedAccumulator): void {
  const f = acc.foundFields;
  if (!f.type) {
    const m = /"type"\s*:\s*"([^"]+)"/.exec(windowText);
    if (m) f.type = m[1];
  }
  if (!f.timestamp) {
    const m = /"timestamp"\s*:\s*"([^"]+)"/.exec(windowText);
    if (m) f.timestamp = m[1];
  }
  if (!f.model) {
    const m = /"model"\s*:\s*"([^"]+)"/.exec(windowText);
    if (m) f.model = m[1];
  }
  if (!f.isSidechain && /"isSidechain"\s*:\s*true/.test(windowText)) {
    f.isSidechain = true;
  }
  if (!f.isError && /"is_error"\s*:\s*true/.test(windowText)) {
    f.isError = true;
  }

  const numField = (key: string): number | undefined => {
    const re = new RegExp(`"${key}"\\s*:\\s*(\\d+)`);
    const m = re.exec(windowText);
    return m ? Number(m[1]) : undefined;
  };

  f.inputTokens ??= numField('input_tokens');
  f.outputTokens ??= numField('output_tokens');
  f.cacheCreationInputTokens ??= numField('cache_creation_input_tokens');
  f.cacheReadInputTokens ??= numField('cache_read_input_tokens');
  f.cachedInputTokens ??= numField('cached_input_tokens');
  f.ephemeral5mInputTokens ??= numField('ephemeral_5m_input_tokens');
  f.ephemeral1hInputTokens ??= numField('ephemeral_1h_input_tokens');

  if (f.usedPercent === undefined) {
    const m = /"used_percent"\s*:\s*([0-9]+(?:\.[0-9]+)?)/.exec(windowText);
    if (m) f.usedPercent = Number(m[1]);
  }
}

function finalizeOversizedEvent(
  acc: OversizedAccumulator,
  agent: AgentKind,
  lineNumber: number,
  isSubagentFile: boolean
): NormalizedSessionEvent {
  scanOversizedSlice(acc.headText, acc);
  scanOversizedSlice(acc.rollingTail, acc);

  const f = acc.foundFields;
  let usage: NormalizedTurnUsage | null = null;
  if (
    f.inputTokens !== undefined ||
    f.outputTokens !== undefined ||
    f.cacheCreationInputTokens !== undefined ||
    f.cacheReadInputTokens !== undefined ||
    f.cachedInputTokens !== undefined ||
    f.ephemeral5mInputTokens !== undefined
  ) {
    if (agent === 'codex' || f.cachedInputTokens !== undefined) {
      const totalIn = f.inputTokens ?? 0;
      const cached = f.cachedInputTokens ?? 0;
      usage = {
        inputTokens: totalIn >= cached ? totalIn - cached : totalIn,
        outputTokens: f.outputTokens ?? 0,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: cached,
        ephemeral5mInputTokens: 0,
        ephemeral1hInputTokens: 0,
        codexCachedInputTokens: cached,
      };
    } else {
      const e5 = f.ephemeral5mInputTokens ?? 0;
      const e1 = f.ephemeral1hInputTokens ?? 0;
      usage = {
        inputTokens: f.inputTokens ?? 0,
        outputTokens: f.outputTokens ?? 0,
        cacheCreationInputTokens: f.cacheCreationInputTokens ?? e5 + e1,
        cacheReadInputTokens: f.cacheReadInputTokens ?? 0,
        ephemeral5mInputTokens: e5,
        ephemeral1hInputTokens: e1,
      };
    }
  }

  // Approximate content payload bytes by subtracting metadata wrapper (~512B)
  const payloadChars = Math.max(12_001, acc.byteLength - 512);

  return {
    lineNumber,
    rawByteLength: acc.byteLength,
    wasOversized: true,
    type: f.type ?? 'user',
    timestampMs: parseTimestampMs(f.timestamp),
    model: f.model,
    isSidechain: Boolean(isSubagentFile || f.isSidechain),
    isCompactBoundary: false,
    usage,
    codexRateLimitPrimaryPct: f.usedPercent,
    toolSearchDetected: false,
    toolCalls: [],
    toolResults: [
      {
        isError: Boolean(f.isError),
        charLength: payloadChars,
      },
    ],
  };
}

export function mergeDuplicateMessageEvent(
  target: NormalizedSessionEvent,
  incoming: NormalizedSessionEvent
): void {
  target.rawByteLength += incoming.rawByteLength;
  if (incoming.toolCalls.length > 0) {
    target.toolCalls.push(...incoming.toolCalls);
  }
  if (incoming.toolResults.length > 0) {
    target.toolResults.push(...incoming.toolResults);
  }
  if (incoming.toolSearchDetected) target.toolSearchDetected = true;
  if (incoming.midSessionHarnessEdited) {
    target.midSessionHarnessEdited = incoming.midSessionHarnessEdited;
  }
  if (incoming.isCompactBoundary) target.isCompactBoundary = true;
  if (incoming.isSidechain) target.isSidechain = true;
  if (incoming.model && !target.model) target.model = incoming.model;
  if (incoming.timestampMs !== null) target.timestampMs = incoming.timestampMs;
  // Keep usage ONLY ONCE, preferring the latest non-null usage snapshot on this message.id
  if (incoming.usage !== null) {
    target.usage = incoming.usage;
  }
  if (incoming.explicitCostUsd !== undefined) {
    target.explicitCostUsd = incoming.explicitCostUsd;
  }
  if (incoming.codexRateLimitPrimaryPct !== undefined) {
    target.codexRateLimitPrimaryPct = incoming.codexRateLimitPrimaryPct;
  }
  if (incoming.codexRateLimitResetsAt !== undefined) {
    target.codexRateLimitResetsAt = incoming.codexRateLimitResetsAt;
  }
  if (incoming.codexWeeklyUsedPct !== undefined) {
    target.codexWeeklyUsedPct = incoming.codexWeeklyUsedPct;
  }
}

/**
 * Fast Step 2 header probe for `.jsonl.zst` archives: decompresses ONLY up to HEADER_PROBE_BYTES (64KB)
 * and immediately destroys both streams without decompressing the rest of the archive.
 */
async function probeZstdHeaderCwd(
  filePath: string,
  sharedHeaderBuf: Buffer
): Promise<string | null> {
  if (typeof createZstdDecompressFn !== 'function') return null;
  const opened = await openReadNoFollowAsync(filePath);
  if (!opened) return null;

  let fileStream: fs.ReadStream;
  try {
    fileStream = opened.fh.createReadStream({ highWaterMark: 16_384, autoClose: true });
  } catch {
    await opened.fh.close().catch(() => {});
    return null;
  }

  return new Promise<string | null>((resolve) => {
    let settled = false;
    let filled = 0;
    const decompressor = createZstdDecompressFn();

    const finish = (cwd: string | null) => {
      if (settled) return;
      settled = true;
      fileStream.unpipe(decompressor);
      fileStream.destroy();
      decompressor.destroy();
      resolve(cwd);
    };

    fileStream.on('error', () => finish(null));
    decompressor.on('error', () => {
      finish(filled > 0 ? extractCwdFromHeaderChunk(sharedHeaderBuf, filled) : null);
    });
    decompressor.on('data', (chunk: Buffer | Uint8Array) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const toCopy = Math.min(buf.length, HEADER_PROBE_BYTES - filled);
      if (toCopy > 0) {
        buf.copy(sharedHeaderBuf, filled, 0, toCopy);
        filled += toCopy;
      }
      if (filled >= HEADER_PROBE_BYTES) {
        finish(extractCwdFromHeaderChunk(sharedHeaderBuf, filled));
      }
    });
    decompressor.on('end', () => {
      finish(extractCwdFromHeaderChunk(sharedHeaderBuf, filled));
    });
    decompressor.on('close', () => {
      finish(filled > 0 ? extractCwdFromHeaderChunk(sharedHeaderBuf, filled) : null);
    });

    fileStream.pipe(decompressor);
  });
}

function createJsonlLineScanner(params: {
  agent: AgentKind;
  isSubagentFile: boolean;
  stats: ScanReaderStats;
}): {
  pushChunk: (chunkBuf: Buffer, bytesRead: number) => void;
  finish: () => { events: NormalizedSessionEvent[]; detectedSessionId?: string };
} {
  const { agent, isSubagentFile, stats } = params;
  const events: NormalizedSessionEvent[] = [];
  const eventsByMessageId = new Map<string, NormalizedSessionEvent>();
  let detectedSessionId: string | undefined;
  let lastCodexTotalTokens: number | undefined;

  let lineNumber = 0;
  let pendingParts: Buffer[] = [];
  let pendingBytes = 0;
  let oversized: OversizedAccumulator | null = null;

  const ingestEvent = (ev: NormalizedSessionEvent) => {
    if (!detectedSessionId && ev.sessionId) {
      detectedSessionId = ev.sessionId;
    }

    // Codex duplicate token_count snapshot guard: retain rate_limits while suppressing duplicate usage
    if (agent === 'codex' && ev.codexTotalTokens !== undefined) {
      if (lastCodexTotalTokens !== undefined && ev.codexTotalTokens === lastCodexTotalTokens) {
        ev.usage = null;
      } else {
        lastCodexTotalTokens = ev.codexTotalTokens;
      }
    }

    // Claude multi-chunk assistant response deduplication by message.id
    if (ev.messageId) {
      const existing = eventsByMessageId.get(ev.messageId);
      if (existing) {
        mergeDuplicateMessageEvent(existing, ev);
        return;
      }
      eventsByMessageId.set(ev.messageId, ev);
      events.push(ev);
      return;
    }

    // Drop pure no-op log events (progress/queue-operation/file-history-snapshot) to keep Peak RSS low
    const hasSignal =
      ev.usage !== null ||
      ev.toolCalls.length > 0 ||
      ev.toolResults.length > 0 ||
      ev.isCompactBoundary ||
      ev.midSessionHarnessEdited !== undefined ||
      ev.toolSearchDetected ||
      ev.codexRateLimitPrimaryPct !== undefined ||
      ev.wasOversized;
    if (!hasSignal) return;

    events.push(ev);
  };

  const flushNormalLine = (lineBuf: Buffer) => {
    lineNumber++;
    if (lineBuf.length === 0) return;
    const end = lineBuf[lineBuf.length - 1] === 0x0d ? lineBuf.length - 1 : lineBuf.length;
    if (end <= 0) return;
    const str = lineBuf.toString('utf8', 0, end).trim();
    if (!str.startsWith('{')) return;
    try {
      const obj = JSON.parse(str) as Record<string, unknown>;
      ingestEvent(normalizeParsedEvent(obj, agent, lineNumber, end, isSubagentFile));
    } catch {
      // Malformed JSON line -> skip safely
    }
  };

  const promoteToOversized = (extraSlice: Buffer) => {
    if (!oversized) {
      const headBuf = Buffer.concat(pendingParts);
      const headStr = headBuf
        .subarray(0, Math.min(headBuf.length, OVERSIZED_HEAD_KEEP_BYTES))
        .toString('utf8');
      const tailStart = Math.max(0, headBuf.length - 512);
      oversized = {
        headText: headStr,
        rollingTail: headBuf.subarray(tailStart).toString('latin1'),
        byteLength: pendingBytes,
        foundFields: {},
      };
      scanOversizedSlice(headBuf.toString('latin1'), oversized);
      pendingParts = [];
      pendingBytes = 0;
    }
    if (extraSlice.length > 0) {
      oversized.byteLength += extraSlice.length;
      const sliceStr = extraSlice.toString('latin1');
      const combinedWindow = oversized.rollingTail + sliceStr;
      scanOversizedSlice(combinedWindow, oversized);
      oversized.rollingTail = combinedWindow.slice(-512);
    }
  };

  const pushChunk = (chunkBuf: Buffer, bytesRead: number) => {
    let cursor = 0;
    while (cursor < bytesRead) {
      const nlPos = chunkBuf.indexOf(0x0a, cursor);
      const hasNewline = nlPos !== -1 && nlPos < bytesRead;
      const segEnd = hasNewline ? nlPos : bytesRead;
      const segLen = segEnd - cursor;

      if (oversized) {
        if (segLen > 0) {
          promoteToOversized(chunkBuf.subarray(cursor, segEnd));
        }
        if (hasNewline) {
          lineNumber++;
          stats.oversizedLinesStreamed++;
          ingestEvent(finalizeOversizedEvent(oversized, agent, lineNumber, isSubagentFile));
          oversized = null;
        }
      } else if (pendingBytes + segLen > MAX_FULL_PARSE_LINE_BYTES) {
        promoteToOversized(chunkBuf.subarray(cursor, segEnd));
        if (hasNewline && oversized) {
          lineNumber++;
          stats.oversizedLinesStreamed++;
          ingestEvent(finalizeOversizedEvent(oversized, agent, lineNumber, isSubagentFile));
          oversized = null;
        }
      } else {
        if (hasNewline) {
          if (pendingBytes === 0) {
            flushNormalLine(chunkBuf.subarray(cursor, segEnd));
          } else {
            if (segLen > 0) {
              pendingParts.push(Buffer.from(chunkBuf.subarray(cursor, segEnd)));
            }
            const full = Buffer.concat(pendingParts);
            pendingParts = [];
            pendingBytes = 0;
            flushNormalLine(full);
          }
        } else if (segLen > 0) {
          pendingParts.push(Buffer.from(chunkBuf.subarray(cursor, segEnd)));
          pendingBytes += segLen;
        }
      }

      cursor = hasNewline ? nlPos + 1 : bytesRead;
    }
  };

  const finish = () => {
    if (oversized) {
      lineNumber++;
      stats.oversizedLinesStreamed++;
      ingestEvent(finalizeOversizedEvent(oversized, agent, lineNumber, isSubagentFile));
      oversized = null;
    } else if (pendingBytes > 0) {
      flushNormalLine(Buffer.concat(pendingParts));
      pendingParts = [];
      pendingBytes = 0;
    }
    return { events, detectedSessionId };
  };

  return { pushChunk, finish };
}

/**
 * 3-Stage Streaming Anti-OOM JSONL / JSONL.ZST Session Reader (v1.1.0):
 * - Step 1: `fs.stat` filters out files with `mtimeMs < sinceCutoffMs`
 * - Step 2: Reads ONLY first 64KB (or decompresses <=64KB for `.jsonl.zst`), extracts `cwd`,
 *   checks `doesCwdBelongToRepo` with zero subprocesses, and IMMEDIATELY closes/destroys if non-matching!
 * - Step 3: Streams matching logs in 64KB chunks; lines `> 262,144` bytes (256KB) bypass full
 *   `JSON.parse` via lightweight `O(N)` sliding window extractor so Peak RSS stays `< 64MB`!
 */
export async function readRepoSessionsStreaming(params: {
  files: Array<{ agent: AgentKind; filePath: string }>;
  target: RepoAttributionTarget;
  sinceCutoffMs: number;
  /** Optional streaming callback invoked as each matched session finishes; avoids retaining all sessions in memory. */
  onSession?: (session: MatchedSessionLog) => void;
  onProgress?: (info: {
    probedFiles: number;
    totalFiles: number;
    matchedSessions: number;
    bytesStreamed: number;
  }) => void;
}): Promise<{ sessions: MatchedSessionLog[]; stats: ScanReaderStats }> {
  const sessions: MatchedSessionLog[] = [];
  const sharedHeaderBuf = Buffer.allocUnsafe(HEADER_PROBE_BYTES);
  const sharedChunkBuf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
  const stats: ScanReaderStats = {
    totalFilesDiscovered: params.files.length,
    skippedByMtime: 0,
    skippedByHeaderCwd: 0,
    matchedRepoSessions: 0,
    oversizedLinesStreamed: 0,
    totalBytesStreamed: 0,
  };

  let probedCount = 0;
  let lastProgressTs = 0;
  const emitProgress = (force = false) => {
    if (!params.onProgress) return;
    const now = performance.now();
    if (force || now - lastProgressTs >= 100) {
      lastProgressTs = now;
      params.onProgress({
        probedFiles: probedCount,
        totalFiles: params.files.length,
        matchedSessions: stats.matchedRepoSessions,
        bytesStreamed: stats.totalBytesStreamed,
      });
    }
  };

  for (const item of params.files) {
    probedCount++;
    emitProgress(false);
    let st: fs.Stats;
    try {
      st = await fs.promises.lstat(item.filePath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) continue;

    // Step 1: mtime cutoff filter
    if (st.mtimeMs < params.sinceCutoffMs) {
      stats.skippedByMtime++;
      continue;
    }

    const isZstd = item.filePath.endsWith('.jsonl.zst');
    const isSubagentFile =
      /[\\/]subagents[\\/]/i.test(item.filePath) ||
      /^agent-/i.test(path.basename(item.filePath));

    if (isZstd) {
      // Gracefully skip .zst on older Node runtimes without built-in zstd support
      if (typeof createZstdDecompressFn !== 'function') {
        continue;
      }

      // Step 2: Decompress ONLY up to first 64KB to verify repo ownership
      const headerCwd = await probeZstdHeaderCwd(item.filePath, sharedHeaderBuf);
      if (!doesCwdBelongToRepo(headerCwd, params.target)) {
        stats.skippedByHeaderCwd++;
        continue;
      }

      stats.matchedRepoSessions++;
      const scanner = createJsonlLineScanner({
        agent: item.agent,
        isSubagentFile,
        stats,
      });

      // Step 3: Stream decompressed chunks through identical line/oversized state machine (O_NOFOLLOW)
      const openedZst = await openReadNoFollowAsync(item.filePath);
      if (!openedZst) continue;
      let fileStream: fs.ReadStream;
      try {
        fileStream = openedZst.fh.createReadStream({
          highWaterMark: STREAM_CHUNK_BYTES,
          autoClose: true,
        });
      } catch {
        await openedZst.fh.close().catch(() => {});
        continue;
      }
      const decompressor = createZstdDecompressFn();
      fileStream.on('error', (err) => decompressor.destroy(err));
      fileStream.pipe(decompressor);

      try {
        for await (const rawChunk of decompressor) {
          const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
          stats.totalBytesStreamed += buf.length;
          scanner.pushChunk(buf, buf.length);
        }
      } catch {
        // Corrupted/truncated zstd archive -> preserve valid events already parsed
      } finally {
        fileStream.unpipe(decompressor);
        fileStream.destroy();
        decompressor.destroy();
      }

      const { events, detectedSessionId } = scanner.finish();
      const sessionId =
        detectedSessionId ?? path.basename(item.filePath).replace(/\.jsonl(?:\.zst)?$/i, '');

      const sessionLog: MatchedSessionLog = {
        agent: item.agent,
        filePath: item.filePath,
        sessionId,
        cwd: headerCwd!,
        isSubagentFile,
        mtimeMs: st.mtimeMs,
        events,
      };
      if (params.onSession) {
        params.onSession(sessionLog);
      } else {
        sessions.push(sessionLog);
      }
      continue;
    }

    const opened = await openReadNoFollowAsync(item.filePath);
    if (!opened) continue;
    const fd = opened.fh;
    try {
      // Step 2: Read ONLY first 64KB to verify repo ownership
      const { bytesRead: headerBytes } = await fd.read(sharedHeaderBuf, 0, HEADER_PROBE_BYTES, 0);
      const headerCwd = extractCwdFromHeaderChunk(sharedHeaderBuf, headerBytes);
      if (!doesCwdBelongToRepo(headerCwd, params.target)) {
        stats.skippedByHeaderCwd++;
        continue;
      }

      stats.matchedRepoSessions++;
      const scanner = createJsonlLineScanner({
        agent: item.agent,
        isSubagentFile,
        stats,
      });

      // Step 3: Serial chunked streaming line scanner from byte 0
      let fileOffset = 0;
      while (true) {
        const { bytesRead } = await fd.read(sharedChunkBuf, 0, STREAM_CHUNK_BYTES, fileOffset);
        if (bytesRead <= 0) break;
        fileOffset += bytesRead;
        stats.totalBytesStreamed += bytesRead;
        scanner.pushChunk(sharedChunkBuf, bytesRead);
      }

      const { events, detectedSessionId } = scanner.finish();
      const sessionId =
        detectedSessionId ?? path.basename(item.filePath).replace(/\.jsonl(?:\.zst)?$/i, '');

      const sessionLog: MatchedSessionLog = {
        agent: item.agent,
        filePath: item.filePath,
        sessionId,
        cwd: headerCwd!,
        isSubagentFile,
        mtimeMs: st.mtimeMs,
        events,
      };
      if (params.onSession) {
        params.onSession(sessionLog);
      } else {
        sessions.push(sessionLog);
      }
    } finally {
      await fd.close();
    }
  }

  return { sessions, stats };
}
