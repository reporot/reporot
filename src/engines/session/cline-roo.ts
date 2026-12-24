import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openReadNoFollowAsync } from '../../protocol/index.js';
import {
  HARNESS_EDIT_RE,
  type ExtractedToolCall,
  type ExtractedToolResult,
  type MatchedSessionLog,
  type NormalizedSessionEvent,
  type NormalizedTurnUsage,
  type ScanReaderStats,
} from './reader.js';
import { doesCwdBelongToRepo, type RepoAttributionTarget } from './worktree.js';

export type IdeExtensionAgentKind = 'cline' | 'roo';

const EXT_ID_BY_AGENT: Record<IdeExtensionAgentKind, string> = {
  cline: 'saoudrizwan.claude-dev',
  roo: 'rooveterinaryinc.roo-cline',
};

const VSCODE_FORK_EDITORS = ['Code', 'Code - Insiders', 'Cursor', 'Windsurf', 'VSCodium'] as const;
const REMOTE_SERVER_DIRS = ['.vscode-server', '.cursor-server', '.windsurf-server'] as const;

const MAX_INDEX_JSON_BYTES = 16 * 1024 * 1024; // 16 MB cap for state/taskHistory.json
const MAX_UI_MESSAGES_BYTES = 16 * 1024 * 1024; // 16 MB cap for ui_messages.json
const MAX_METADATA_BYTES = 4 * 1024 * 1024; // 4 MB cap for task_metadata.json / history_item.json
const MAX_API_HISTORY_BYTES = 32 * 1024 * 1024; // 32 MB cap for api_conversation_history.json
const CWD_PROBE_BYTES = 131_072; // 128 KB fast prefix probe for <environment_details>

const CWD_HEADER_RE = /# Current Work(?:ing|space) Directory \(([^)\r\n"]+)\)\s*Files/;
const USER_DENIAL_RE =
  /\bThe user (?:denied|rejected|skipped|cancelled) this (?:operation|command|tool|action)\b/i;
const OPENAI_MODEL_FAMILY_RE = /\b(?:openai|gpt-|o1|o3|o4|codex)\b/i;

function asNonNegInt(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    return Math.floor(v);
  }
  return 0;
}

/**
 * O(N) linear stripper for `<environment_details>...</environment_details>` blocks
 * (zero regex backtracking even on multi-MB strings with thousands of unclosed tags).
 */
export function stripEnvironmentDetailsLinear(text: string): string {
  const OPEN = '<environment_details>';
  const CLOSE = '</environment_details>';
  const firstIdx = text.indexOf(OPEN);
  if (firstIdx === -1) return text;

  const parts: string[] = [];
  let cursor = 0;
  let openIdx = firstIdx;

  while (openIdx !== -1) {
    const closeIdx = text.indexOf(CLOSE, openIdx + OPEN.length);
    if (closeIdx === -1) {
      // No closing tag exists anywhere in the remainder -> stop immediately in O(1)!
      break;
    }
    if (openIdx > cursor) {
      parts.push(text.slice(cursor, openIdx));
    }
    cursor = closeIdx + CLOSE.length;
    openIdx = text.indexOf(OPEN, cursor);
  }

  if (cursor === 0) return text;
  if (cursor < text.length) {
    parts.push(text.slice(cursor));
  }
  return parts.join('');
}

/**
 * Decode single- or double-JSON-escaped Windows/UNC/`\\?\`/POSIX workspace paths extracted
 * from raw `ui_messages.json` bytes or parsed `api_req_started` payloads.
 */
export function normalizeExtractedTaskCwd(raw: string | undefined | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s) return null;

  // Unescape up to 2 levels of JSON backslash doubling (`\\\\\\\\` -> `\\\\` -> `\\`, `C:\\\\` -> `C:\`)
  // while preserving valid 2-backslash UNC / extended-length prefixes (`\\wsl.localhost\...`, `\\?\C:\...`).
  for (let pass = 0; pass < 2; pass++) {
    const needsUnescape =
      s.includes('\\\\\\\\') ||
      /^[A-Za-z]:\\\\/.test(s) ||
      s.includes(':\\\\') ||
      (!s.startsWith('\\\\') && s.includes('\\\\'));
    if (!needsUnescape) break;
    s = s.replace(/\\\\/g, '\\');
  }

  // Strip accidental leading slash before Windows drive letter (e.g. /C:/Users/... from .toPosix())
  s = s.replace(/^\/([A-Za-z]:[\\/])/, '$1');
  return s;
}

async function safeLstatNonSymlink(p: string): Promise<fs.Stats | null> {
  try {
    const st = await fs.promises.lstat(p);
    if (st.isSymbolicLink()) return null;
    return st;
  } catch {
    return null;
  }
}

async function readBoundedJsonNonSymlink(filePath: string, maxBytes: number): Promise<{
  parsed: unknown;
  bytesRead: number;
  mtimeMs: number;
} | null> {
  const opened = await openReadNoFollowAsync(filePath);
  if (!opened) return null;
  const { fh, stat } = opened;
  try {
    if (stat.size <= 0 || stat.size > maxBytes) return null;
    const buf = await fh.readFile();
    if (buf.length > maxBytes) return null;
    return {
      parsed: JSON.parse(buf.toString('utf8')),
      bytesRead: buf.length,
      mtimeMs: stat.mtimeMs,
    };
  } catch {
    return null;
  } finally {
    await fh.close().catch(() => {});
  }
}

async function probeFilePrefixForCwd(
  filePath: string,
  probeBuf: Buffer
): Promise<{ cwd: string | null; bytesProbed: number }> {
  const opened = await openReadNoFollowAsync(filePath);
  if (!opened) return { cwd: null, bytesProbed: 0 };
  const fd = opened.fh;
  try {
    const { bytesRead } = await fd.read(probeBuf, 0, Math.min(CWD_PROBE_BYTES, probeBuf.length), 0);
    if (bytesRead <= 0) return { cwd: null, bytesProbed: 0 };
    const text = probeBuf.toString('utf8', 0, bytesRead);
    const m = CWD_HEADER_RE.exec(text);
    return {
      cwd: m ? normalizeExtractedTaskCwd(m[1]) : null,
      bytesProbed: bytesRead,
    };
  } catch {
    return { cwd: null, bytesProbed: 0 };
  } finally {
    await fd.close().catch(() => {});
  }
}

/**
 * Resolve existing non-symlink extension storage directories for Cline (`saoudrizwan.claude-dev`)
 * or Roo Code (`rooveterinaryinc.roo-cline`) across macOS, Linux, WSL/Remote, and Windows.
 */
export function getIdeAgentStorageRoots(
  agent: IdeExtensionAgentKind,
  overrideDir?: string,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const extId = EXT_ID_BY_AGENT[agent];
  const envVal =
    agent === 'cline' ? env.CLINE_STORAGE_DIR?.trim() : env.ROO_STORAGE_DIR?.trim();
  const explicitRaw = overrideDir?.trim() || envVal;

  const candidates: string[] = [];
  if (explicitRaw) {
    for (const part of explicitRaw.split(path.delimiter)) {
      const trimmed = part.trim();
      if (trimmed) candidates.push(path.resolve(trimmed));
    }
  } else {
    const home = os.homedir();
    if (process.platform === 'darwin') {
      const base = path.join(home, 'Library', 'Application Support');
      for (const ed of VSCODE_FORK_EDITORS) {
        candidates.push(path.join(base, ed, 'User', 'globalStorage', extId));
      }
    } else if (process.platform === 'win32') {
      const appData = env.APPDATA?.trim() || path.join(home, 'AppData', 'Roaming');
      for (const ed of VSCODE_FORK_EDITORS) {
        candidates.push(path.join(appData, ed, 'User', 'globalStorage', extId));
      }
    } else {
      const xdg = env.XDG_CONFIG_HOME?.trim() || path.join(home, '.config');
      for (const ed of VSCODE_FORK_EDITORS) {
        candidates.push(path.join(xdg, ed, 'User', 'globalStorage', extId));
      }
    }
    for (const srv of REMOTE_SERVER_DIRS) {
      candidates.push(path.join(home, srv, 'data', 'User', 'globalStorage', extId));
    }
  }

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const cand of candidates) {
    if (seen.has(cand)) continue;
    seen.add(cand);
    try {
      const st = fs.lstatSync(cand);
      if (!st.isSymbolicLink() && st.isDirectory()) {
        unique.push(cand);
      }
    } catch {
      // Directory not installed on this machine
    }
  }
  return unique;
}

interface DiscoveredExtensionRoot {
  extRoot: string;
  tasksDir: string;
}

async function normalizeToTasksRoots(
  agent: IdeExtensionAgentKind,
  rawDir: string
): Promise<DiscoveredExtensionRoot[]> {
  const extId = EXT_ID_BY_AGENT[agent];
  const rootSt = await safeLstatNonSymlink(rawDir);
  if (!rootSt || !rootSt.isDirectory()) return [];

  const directTasks = path.join(rawDir, 'tasks');
  const directTasksSt = await safeLstatNonSymlink(directTasks);
  if (directTasksSt && directTasksSt.isDirectory()) {
    return [{ extRoot: rawDir, tasksDir: directTasks }];
  }

  const nestedExt = path.join(rawDir, extId);
  const nestedTasks = path.join(nestedExt, 'tasks');
  const nestedExtSt = await safeLstatNonSymlink(nestedExt);
  const nestedTasksSt = nestedExtSt?.isDirectory() ? await safeLstatNonSymlink(nestedTasks) : null;
  if (nestedTasksSt && nestedTasksSt.isDirectory()) {
    return [{ extRoot: nestedExt, tasksDir: nestedTasks }];
  }

  return [{ extRoot: path.dirname(rawDir), tasksDir: rawDir }];
}

async function loadTaskHistoryCwdMap(extRoot: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const historyPath = path.join(extRoot, 'state', 'taskHistory.json');
  const stateDirSt = await safeLstatNonSymlink(path.join(extRoot, 'state'));
  if (!stateDirSt || !stateDirSt.isDirectory()) return map;

  const loaded = await readBoundedJsonNonSymlink(historyPath, MAX_INDEX_JSON_BYTES);
  if (!loaded || !Array.isArray(loaded.parsed)) return map;

  for (const item of loaded.parsed) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' || typeof rec.id === 'number' ? String(rec.id) : '';
    if (!id) continue;
    const rawCwd =
      (typeof rec.cwdOnTaskInitialization === 'string' && rec.cwdOnTaskInitialization) ||
      (typeof rec.shadowGitConfigWorkTree === 'string' && rec.shadowGitConfigWorkTree) ||
      (typeof rec.workspace === 'string' && rec.workspace) ||
      '';
    const norm = normalizeExtractedTaskCwd(rawCwd);
    if (norm) map.set(id, norm);
  }
  return map;
}

async function loadPerTaskHistoryItemCwd(taskDir: string): Promise<string | null> {
  const itemPath = path.join(taskDir, 'history_item.json');
  const loaded = await readBoundedJsonNonSymlink(itemPath, MAX_METADATA_BYTES);
  if (!loaded || !loaded.parsed || typeof loaded.parsed !== 'object') return null;
  const rec = loaded.parsed as Record<string, unknown>;
  const rawCwd =
    (typeof rec.workspace === 'string' && rec.workspace) ||
    (typeof rec.cwdOnTaskInitialization === 'string' && rec.cwdOnTaskInitialization) ||
    (typeof rec.shadowGitConfigWorkTree === 'string' && rec.shadowGitConfigWorkTree) ||
    '';
  return normalizeExtractedTaskCwd(rawCwd);
}

interface ModelTimelineEntry {
  ts: number;
  modelId: string;
  providerId?: string;
}

async function loadTaskModelTimeline(taskDir: string): Promise<ModelTimelineEntry[]> {
  const metaPath = path.join(taskDir, 'task_metadata.json');
  const loaded = await readBoundedJsonNonSymlink(metaPath, MAX_METADATA_BYTES);
  if (!loaded || !loaded.parsed || typeof loaded.parsed !== 'object') return [];
  const rec = loaded.parsed as Record<string, unknown>;
  if (!Array.isArray(rec.model_usage)) return [];

  const entries: ModelTimelineEntry[] = [];
  for (const raw of rec.model_usage) {
    if (!raw || typeof raw !== 'object') continue;
    const m = raw as Record<string, unknown>;
    const modelId = typeof m.model_id === 'string' ? m.model_id.trim() : '';
    if (!modelId) continue;
    const ts = typeof m.ts === 'number' && Number.isFinite(m.ts) ? m.ts : 0;
    const providerId =
      typeof m.model_provider_id === 'string' ? m.model_provider_id.trim() : undefined;
    entries.push({ ts, modelId, providerId });
  }
  entries.sort((a, b) => a.ts - b.ts);
  return entries;
}

function resolveModelAtTimestamp(
  timeline: ModelTimelineEntry[],
  ts: number | null
): { modelId?: string; providerId?: string } {
  if (timeline.length === 0) return {};
  if (ts === null) {
    const last = timeline[timeline.length - 1];
    return { modelId: last.modelId, providerId: last.providerId };
  }
  let chosen = timeline[0];
  for (const item of timeline) {
    if (item.ts <= ts) chosen = item;
    else break;
  }
  return { modelId: chosen.modelId, providerId: chosen.providerId };
}

function isTrueToolErrorText(text: string, isShellCommand: boolean): boolean {
  if (!text) return false;
  if (USER_DENIAL_RE.test(text)) return false;
  const head = text.slice(0, 1200);
  if (
    /The tool execution failed with the following error:|<error>|\bError:\s|<tool_use_error>|^\[ERROR\]\s|^Error (?:reading|writing|executing|applying|searching|listing)\b/im.test(
      head
    ) &&
    (/The tool execution failed with the following error:|<error>|<tool_use_error>|^\[ERROR\]\s|^Error (?:reading|writing|executing|applying|searching|listing)\b/im.test(
      head
    ))
  ) {
    return true;
  }
  if (
    isShellCommand &&
    (/^Exit code:\s*[1-9]\d*/m.test(head) ||
      /"exit_code"\s*:\s*[1-9]\d*/.test(head) ||
      /\b(?:ERR_PNPM_NO_SCRIPT|Missing script:|command not found|ENOENT|No such file or directory)\b/i.test(
        head
      ))
  ) {
    return true;
  }
  return false;
}

interface ParsedAssistantExchange {
  toolCalls: ExtractedToolCall[];
  midSessionHarnessEdited?: string;
  followingToolResults: ExtractedToolResult[];
}

const KNOWN_XML_FILE_TOOLS = new Set([
  'read_file',
  'write_to_file',
  'replace_in_file',
  'apply_diff',
  'insert_content',
  'search_and_replace',
  'list_files',
  'list_code_definition_names',
  'search_files',
]);

const KNOWN_XML_WRITE_TOOLS = new Set([
  'write_to_file',
  'replace_in_file',
  'apply_diff',
  'insert_content',
  'search_and_replace',
]);

const ALL_KNOWN_XML_TOOLS = new Set([
  'execute_command',
  'use_mcp_tool',
  'access_mcp_resource',
  ...KNOWN_XML_FILE_TOOLS,
]);

function extractChildXmlTagLinear(blockBody: string, childTag: string): string | undefined {
  const openToken = `<${childTag}>`;
  const closeToken = `</${childTag}>`;
  const s = blockBody.indexOf(openToken);
  if (s === -1) return undefined;
  const valStart = s + openToken.length;
  const e = blockBody.indexOf(closeToken, valStart);
  if (e === -1) return undefined;
  return blockBody.slice(valStart, e).trim();
}

/**
 * Strictly O(N) linear XML tool-call scanner without nested `[\s\S]*?` regexes.
 * Guarantees zero catastrophic backtracking even on 32 MB of unclosed tags, and
 * isolates each tag body so `<access_mcp_resource>` never bridges across into `<use_mcp_tool>`.
 */
export function extractXmlToolCallsFromText(text: string): {
  toolCalls: ExtractedToolCall[];
  midSessionHarnessEdited?: string;
} {
  const toolCalls: ExtractedToolCall[] = [];
  let midSessionHarnessEdited: string | undefined;
  if (!text || text.indexOf('<') === -1) {
    return { toolCalls };
  }

  const deadUnclosedTags = new Set<string>();
  let cursor = 0;

  while (cursor < text.length) {
    const lt = text.indexOf('<', cursor);
    if (lt === -1 || lt + 2 >= text.length) break;

    if (text.charCodeAt(lt + 1) === 47 /* '/' */) {
      cursor = lt + 2;
      continue;
    }

    // Read candidate ASCII tag name
    let nameEnd = lt + 1;
    const maxNameEnd = Math.min(text.length, lt + 36);
    while (nameEnd < maxNameEnd) {
      const c = text.charCodeAt(nameEnd);
      const isTagChar =
        (c >= 97 && c <= 122) || // a-z
        (c >= 65 && c <= 90) || // A-Z
        (c >= 48 && c <= 57) || // 0-9
        c === 95; // _
      if (!isTagChar) break;
      nameEnd++;
    }

    const tagName = text.slice(lt + 1, nameEnd);
    if (!ALL_KNOWN_XML_TOOLS.has(tagName) || deadUnclosedTags.has(tagName)) {
      cursor = Math.max(lt + 1, nameEnd);
      continue;
    }

    const nextChar = text[nameEnd];
    if (nextChar !== '>' && nextChar !== ' ' && nextChar !== '\t' && nextChar !== '\n' && nextChar !== '\r') {
      cursor = nameEnd;
      continue;
    }

    const openEnd = nextChar === '>' ? nameEnd : text.indexOf('>', nameEnd);
    if (openEnd === -1) break;

    const closeToken = `</${tagName}>`;
    const closeIdx = text.indexOf(closeToken, openEnd + 1);
    if (closeIdx === -1) {
      // Zero closing tag exists anywhere in the remaining string -> mark dead so we never rescan for it!
      deadUnclosedTags.add(tagName);
      cursor = openEnd + 1;
      continue;
    }

    const body = text.slice(openEnd + 1, closeIdx);
    cursor = closeIdx + closeToken.length;

    if (tagName === 'execute_command') {
      const cmd = extractChildXmlTagLinear(body, 'command');
      if (cmd !== undefined) {
        toolCalls.push({ name: 'execute_command', command: cmd });
      }
    } else if (tagName === 'use_mcp_tool' || tagName === 'access_mcp_resource') {
      const srv = extractChildXmlTagLinear(body, 'server_name');
      const tName = extractChildXmlTagLinear(body, 'tool_name') || 'tool';
      if (srv) {
        toolCalls.push({ name: `mcp__${srv}__${tName}` });
      }
    } else if (KNOWN_XML_FILE_TOOLS.has(tagName)) {
      const fp = extractChildXmlTagLinear(body, 'path');
      if (fp !== undefined) {
        if (fp && KNOWN_XML_WRITE_TOOLS.has(tagName) && HARNESS_EDIT_RE.test(fp)) {
          midSessionHarnessEdited = fp;
        }
        toolCalls.push({ name: tagName, filePath: fp || undefined });
      }
    }
  }

  return { toolCalls, midSessionHarnessEdited };
}

function extractToolCallsFromAssistantMessage(content: unknown): {
  toolCalls: ExtractedToolCall[];
  midSessionHarnessEdited?: string;
} {
  if (typeof content === 'string') {
    return extractXmlToolCallsFromText(content);
  }
  if (!Array.isArray(content)) {
    return { toolCalls: [] };
  }

  const toolCalls: ExtractedToolCall[] = [];
  let midSessionHarnessEdited: string | undefined;

  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    const bType = typeof b.type === 'string' ? b.type : '';
    if (bType === 'tool_use') {
      let name = typeof b.name === 'string' ? b.name : 'unknown';
      const input =
        b.input && typeof b.input === 'object' ? (b.input as Record<string, unknown>) : {};
      if (
        (name === 'use_mcp_tool' || name === 'access_mcp_resource') &&
        typeof input.server_name === 'string' &&
        input.server_name.trim()
      ) {
        const subTool =
          typeof input.tool_name === 'string' && input.tool_name.trim()
            ? input.tool_name.trim()
            : 'tool';
        name = `mcp__${input.server_name.trim()}__${subTool}`;
      }
      const command = typeof input.command === 'string' ? input.command : undefined;
      const filePath =
        (typeof input.path === 'string' && input.path) ||
        (typeof input.file_path === 'string' && input.file_path) ||
        undefined;
      if (
        filePath &&
        /^(?:write_to_file|replace_in_file|apply_diff|insert_content|search_and_replace|edit_file|write_file|Edit|Write)$/i.test(
          name
        ) &&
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
    } else if (bType === 'text' && typeof b.text === 'string') {
      const xmlExtracted = extractXmlToolCallsFromText(b.text);
      if (xmlExtracted.toolCalls.length > 0) {
        toolCalls.push(...xmlExtracted.toolCalls);
      }
      if (xmlExtracted.midSessionHarnessEdited) {
        midSessionHarnessEdited = xmlExtracted.midSessionHarnessEdited;
      }
    }
  }

  return { toolCalls, midSessionHarnessEdited };
}

function extractToolResultsFromUserMessage(
  content: unknown,
  precedingCalls: ExtractedToolCall[]
): ExtractedToolResult[] {
  const results: ExtractedToolResult[] = [];
  const callById = new Map<string, ExtractedToolCall>();
  for (const c of precedingCalls) {
    if (c.id) callById.set(c.id, c);
  }

  const parseXmlTextBlocks = (texts: string[]) => {
    const headerLineRe = /^\[([A-Za-z0-9_:-]+)(?:\s+for\s+'([^']*)')?\]\s*Result:(.*)$/;
    let active: {
      toolName: string;
      target?: string;
      bodyLines: string[];
    } | null = null;

    const flushActive = () => {
      if (!active) return;
      const joined = active.bodyLines.join('\n').trim();
      const isShell = active.toolName === 'execute_command';
      const fallbackCall = precedingCalls.find((c) => c.name === active!.toolName);
      const command = isShell ? active.target || fallbackCall?.command : undefined;
      const filePath = !isShell ? active.target || fallbackCall?.filePath : undefined;
      const isError = isTrueToolErrorText(joined, isShell);
      results.push({
        toolName: active.toolName,
        isError,
        charLength: joined.length,
        command,
        filePath,
        errorSnippet: isError ? joined.slice(0, 240) : undefined,
      });
      active = null;
    };

    for (const rawBlock of texts) {
      const stripped = stripEnvironmentDetailsLinear(rawBlock).trim();
      if (!stripped) continue;

      const lines = stripped.split(/\r?\n/);
      let matchedHeaderInBlock = false;
      for (const line of lines) {
        const hm = headerLineRe.exec(line);
        if (hm) {
          matchedHeaderInBlock = true;
          flushActive();
          active = {
            toolName: hm[1],
            target: hm[2] || undefined,
            bodyLines: [line],
          };
        } else if (active) {
          active.bodyLines.push(line);
        }
      }

      if (
        !matchedHeaderInBlock &&
        !active &&
        !stripped.startsWith('<task>') &&
        precedingCalls.length === 1 &&
        isTrueToolErrorText(stripped, precedingCalls[0].name === 'execute_command')
      ) {
        const only = precedingCalls[0];
        results.push({
          toolName: only.name,
          isError: true,
          charLength: stripped.length,
          command: only.command,
          filePath: only.filePath,
          errorSnippet: stripped.slice(0, 240),
        });
      }
    }
    flushActive();
  };

  if (typeof content === 'string') {
    parseXmlTextBlocks([content]);
    return results;
  }
  if (!Array.isArray(content)) return results;

  const xmlTexts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    const bType = typeof b.type === 'string' ? b.type : '';
    if (bType === 'tool_result') {
      const toolUseId = typeof b.tool_use_id === 'string' ? b.tool_use_id : undefined;
      const linked = toolUseId ? callById.get(toolUseId) : undefined;
      const toolName =
        (typeof b.tool_name === 'string' && b.tool_name) || linked?.name || 'Tool';
      let rawText = '';
      if (typeof b.content === 'string') {
        rawText = b.content;
      } else if (Array.isArray(b.content)) {
        const parts: string[] = [];
        for (const sub of b.content) {
          if (sub && typeof sub === 'object' && typeof (sub as { text?: unknown }).text === 'string') {
            parts.push((sub as { text: string }).text);
          }
        }
        rawText = parts.join('\n');
      }
      const cleaned = stripEnvironmentDetailsLinear(rawText);
      const denied = USER_DENIAL_RE.test(cleaned);
      const isShell = /^(?:execute_command|bash|shell)$/i.test(toolName);
      const isError =
        !denied && (b.is_error === true || isTrueToolErrorText(cleaned, isShell));
      results.push({
        toolUseId,
        toolName,
        isError,
        charLength: cleaned.length,
        command: linked?.command,
        filePath: linked?.filePath,
        errorSnippet: isError ? cleaned.trim().slice(0, 240) : undefined,
      });
    } else if (bType === 'text' && typeof b.text === 'string') {
      xmlTexts.push(b.text);
    }
  }

  if (xmlTexts.length > 0) {
    parseXmlTextBlocks(xmlTexts);
  }
  return results;
}

function parseApiConversationExchanges(rawHistory: unknown): ParsedAssistantExchange[] {
  if (!Array.isArray(rawHistory)) return [];
  const exchanges: ParsedAssistantExchange[] = [];

  for (let i = 0; i < rawHistory.length; i++) {
    const item = rawHistory[i];
    if (!item || typeof item !== 'object') continue;
    const msg = item as Record<string, unknown>;
    // Skip Roo Code non-destructive condense summary assistant entries (`isSummary: true`)
    if (msg.role !== 'assistant' || msg.isSummary === true) continue;

    const { toolCalls, midSessionHarnessEdited } = extractToolCallsFromAssistantMessage(
      msg.content
    );
    let followingToolResults: ExtractedToolResult[] = [];

    if (i + 1 < rawHistory.length && rawHistory[i + 1] && typeof rawHistory[i + 1] === 'object') {
      const nextMsg = rawHistory[i + 1] as Record<string, unknown>;
      if (nextMsg.role === 'user') {
        followingToolResults = extractToolResultsFromUserMessage(nextMsg.content, toolCalls);
      }
    }

    exchanges.push({
      toolCalls,
      midSessionHarnessEdited,
      followingToolResults,
    });
  }

  return exchanges;
}

const UI_FILE_TOOL_MAP: Record<string, { name: string; isWrite: boolean }> = {
  readFile: { name: 'read_file', isWrite: false },
  editedExistingFile: { name: 'replace_in_file', isWrite: true },
  newFileCreated: { name: 'write_to_file', isWrite: true },
  appliedDiff: { name: 'apply_diff', isWrite: true },
  listFilesTopLevel: { name: 'list_files', isWrite: false },
  listFilesRecursive: { name: 'list_files', isWrite: false },
  searchFiles: { name: 'search_files', isWrite: false },
};

interface BilledUiReqTurn {
  ts: number | null;
  lineNumber: number;
  rawByteLength: number;
  model?: string;
  usage: NormalizedTurnUsage;
  explicitCostUsd?: number;
  wasFailedStream: boolean;
  hadCondenseBefore: boolean;
  uiFallbackCalls: ExtractedToolCall[];
  uiFallbackResults: ExtractedToolResult[];
  uiFallbackHarnessEdit?: string;
}

function buildNormalizedTaskEvents(params: {
  taskId: string;
  cwd: string;
  uiMessages: unknown[];
  modelTimeline: ModelTimelineEntry[];
  apiExchanges: ParsedAssistantExchange[] | null;
}): NormalizedSessionEvent[] {
  const { taskId, cwd, uiMessages, modelTimeline, apiExchanges } = params;
  const billedTurns: BilledUiReqTurn[] = [];

  let pendingCondense = false;
  let pendingUiCalls: ExtractedToolCall[] = [];
  let pendingUiResults: ExtractedToolResult[] = [];
  let pendingUiHarnessEdit: string | undefined;
  let lastPendingCommand: string | undefined;
  let lastPendingFileTool: { name: string; path?: string } | undefined;
  const seenPendingMcp = new Set<string>();

  for (let idx = 0; idx < uiMessages.length; idx++) {
    const raw = uiMessages[idx];
    if (!raw || typeof raw !== 'object') continue;
    const msg = raw as Record<string, unknown>;
    const ts = typeof msg.ts === 'number' && Number.isFinite(msg.ts) ? msg.ts : null;
    const mType = typeof msg.type === 'string' ? msg.type : '';
    const say = typeof msg.say === 'string' ? msg.say : '';
    const ask = typeof msg.ask === 'string' ? msg.ask : '';
    const text = typeof msg.text === 'string' ? msg.text : '';

    if (
      say === 'condense_context' ||
      say === 'context_condensed' ||
      ask === 'condense' ||
      say === 'condense'
    ) {
      pendingCondense = true;
      continue;
    }

    // Always collect UI tool/MCP/command/error telemetry so pre-condense or missing-history turns stay complete
    if ((mType === 'ask' || mType === 'say') && (ask === 'command' || say === 'command') && text.trim()) {
      const cmd = text.trim();
      if (cmd !== lastPendingCommand) {
        lastPendingCommand = cmd;
        pendingUiCalls.push({ name: 'execute_command', command: cmd });
      }
    } else if (mType === 'say' && say === 'command_output' && text) {
      const isErr = isTrueToolErrorText(text, true);
      pendingUiResults.push({
        toolName: 'execute_command',
        isError: isErr,
        charLength: text.length,
        command: lastPendingCommand,
        errorSnippet: isErr ? text.trim().slice(0, 240) : undefined,
      });
    } else if (
      (mType === 'ask' || mType === 'say') &&
      (ask === 'use_mcp_server' || say === 'use_mcp_server') &&
      text.startsWith('{')
    ) {
      try {
        const mcpObj = JSON.parse(text) as Record<string, unknown>;
        const srv =
          (typeof mcpObj.serverName === 'string' && mcpObj.serverName.trim()) ||
          (typeof mcpObj.server_name === 'string' && mcpObj.server_name.trim()) ||
          '';
        const tName =
          (typeof mcpObj.toolName === 'string' && mcpObj.toolName.trim()) ||
          (typeof mcpObj.tool_name === 'string' && mcpObj.tool_name.trim()) ||
          'tool';
        if (srv) {
          const mcpCallName = `mcp__${srv}__${tName}`;
          if (!seenPendingMcp.has(mcpCallName)) {
            seenPendingMcp.add(mcpCallName);
            pendingUiCalls.push({ name: mcpCallName });
          }
        }
      } catch {
        // ignore malformed UI MCP payload
      }
    } else if ((mType === 'ask' || mType === 'say') && (ask === 'tool' || say === 'tool') && text.startsWith('{')) {
      try {
        const tObj = JSON.parse(text) as Record<string, unknown>;
        const mapped = typeof tObj.tool === 'string' ? UI_FILE_TOOL_MAP[tObj.tool] : undefined;
        const filePath = typeof tObj.path === 'string' ? tObj.path : undefined;
        if (mapped) {
          const prevSame =
            lastPendingFileTool &&
            lastPendingFileTool.name === mapped.name &&
            lastPendingFileTool.path === filePath;
          lastPendingFileTool = { name: mapped.name, path: filePath };
          if (!prevSame) {
            pendingUiCalls.push({ name: mapped.name, filePath });
          }
          if (mapped.isWrite && filePath && HARNESS_EDIT_RE.test(filePath)) {
            pendingUiHarnessEdit = filePath;
          }
          if (typeof tObj.content === 'string' && tObj.content.length > 12_000) {
            pendingUiResults.push({
              toolName: mapped.name,
              isError: false,
              charLength: tObj.content.length,
              filePath,
            });
          }
        }
      } catch {
        // ignore malformed UI tool payload
      }
    } else if (mType === 'say' && say === 'error' && text && !USER_DENIAL_RE.test(text)) {
      pendingUiResults.push({
        toolName: lastPendingCommand
          ? 'execute_command'
          : lastPendingFileTool?.name ?? 'Tool',
        isError: true,
        charLength: text.length,
        command: lastPendingCommand,
        filePath: lastPendingFileTool?.path,
        errorSnippet: text.trim().slice(0, 240),
      });
    }

    if (mType !== 'say' || say !== 'api_req_started' || !text.startsWith('{')) continue;

    let info: Record<string, unknown>;
    try {
      info = JSON.parse(text) as Record<string, unknown>;
    } catch {
      continue;
    }

    const rawIn = asNonNegInt(info.tokensIn);
    const outTok = asNonNegInt(info.tokensOut);
    const cacheW = asNonNegInt(info.cacheWrites);
    const cacheR = asNonNegInt(info.cacheReads);
    const explicitCostUsd =
      typeof info.cost === 'number' && Number.isFinite(info.cost) && info.cost > 0
        ? info.cost
        : undefined;

    // Hard Anti-Guessing Rule: NEVER estimate tokens from prompt character length when ledger usage is absent!
    if (rawIn === 0 && outTok === 0 && cacheW === 0 && cacheR === 0 && explicitCostUsd === undefined) {
      continue;
    }

    const resolvedModel = resolveModelAtTimestamp(modelTimeline, ts);
    const modelStr =
      (typeof info.model === 'string' && info.model.trim()) || resolvedModel.modelId;
    const providerHint = `${resolvedModel.providerId ?? ''} ${modelStr ?? ''}`;
    const isOpenAiFamily = cacheW === 0 && OPENAI_MODEL_FAMILY_RE.test(providerHint);
    const uncachedInput = isOpenAiFamily && rawIn >= cacheR ? rawIn - cacheR : rawIn;

    if (typeof info.request === 'string' && pendingUiResults.length === 0) {
      const reqResults = extractToolResultsFromUserMessage(info.request, pendingUiCalls);
      if (reqResults.length > 0) {
        pendingUiResults.push(...reqResults);
      }
    }

    const wasFailedStream =
      info.cancelReason === 'streaming_failed' ||
      (typeof info.streamingFailedMessage === 'string' && info.streamingFailedMessage.length > 0);

    billedTurns.push({
      ts,
      lineNumber: idx + 1,
      rawByteLength: Buffer.byteLength(text, 'utf8'),
      model: modelStr,
      usage: {
        inputTokens: uncachedInput,
        outputTokens: outTok,
        cacheCreationInputTokens: cacheW,
        cacheReadInputTokens: cacheR,
        ephemeral5mInputTokens: cacheW,
        ephemeral1hInputTokens: 0,
      },
      explicitCostUsd,
      wasFailedStream,
      hadCondenseBefore: pendingCondense,
      uiFallbackCalls: pendingUiCalls,
      uiFallbackResults: pendingUiResults,
      uiFallbackHarnessEdit: pendingUiHarnessEdit,
    });

    pendingCondense = false;
    pendingUiCalls = [];
    pendingUiResults = [];
    pendingUiHarnessEdit = undefined;
    lastPendingCommand = undefined;
    lastPendingFileTool = undefined;
    seenPendingMcp.clear();
  }

  // Align completed non-failed billedTurns against apiExchanges without dropping pre-condense or trailing MCP calls
  const completedTurnIndices: number[] = [];
  for (let i = 0; i < billedTurns.length; i++) {
    if (!billedTurns[i].wasFailedStream) {
      completedTurnIndices.push(i);
    }
  }
  const activeIndices =
    completedTurnIndices.length > 0
      ? completedTurnIndices
      : billedTurns.map((_, idx) => idx);

  const exchangeByTurnIndex = new Map<number, ParsedAssistantExchange>();
  const leftoverExchanges: ParsedAssistantExchange[] = [];

  if (apiExchanges !== null && apiExchanges.length > 0) {
    if (apiExchanges.length <= activeIndices.length) {
      const startSlot = activeIndices.length - apiExchanges.length;
      for (let j = 0; j < apiExchanges.length; j++) {
        exchangeByTurnIndex.set(activeIndices[startSlot + j], apiExchanges[j]);
      }
    } else {
      for (let j = 0; j < activeIndices.length; j++) {
        exchangeByTurnIndex.set(activeIndices[j], apiExchanges[j]);
      }
      for (let j = activeIndices.length; j < apiExchanges.length; j++) {
        leftoverExchanges.push(apiExchanges[j]);
      }
    }
  }

  const events: NormalizedSessionEvent[] = [];

  for (let i = 0; i < billedTurns.length; i++) {
    const turn = billedTurns[i];
    if (turn.hadCondenseBefore) {
      events.push({
        lineNumber: turn.lineNumber,
        rawByteLength: 0,
        wasOversized: false,
        type: 'compact',
        timestampMs: turn.ts,
        sessionId: taskId,
        cwd,
        model: turn.model,
        isSidechain: false,
        isCompactBoundary: true,
        usage: null,
        toolSearchDetected: false,
        toolCalls: [],
        toolResults: [],
      });
    }

    const matchedEx = exchangeByTurnIndex.get(i);

    // When this turn is NOT covered by api_conversation_history.json (missing file or pre-condense turn),
    // use its UI fallback calls/results so zero MCP usage, giant outputs, or failed tools are lost!
    if (!matchedEx && (turn.uiFallbackCalls.length > 0 || turn.uiFallbackResults.length > 0)) {
      events.push({
        lineNumber: turn.lineNumber,
        rawByteLength: 0,
        wasOversized: false,
        type: 'user',
        timestampMs: turn.ts,
        sessionId: taskId,
        cwd,
        model: turn.model,
        isSidechain: false,
        isCompactBoundary: false,
        usage: null,
        toolSearchDetected: false,
        midSessionHarnessEdited: turn.uiFallbackHarnessEdit,
        toolCalls: turn.uiFallbackCalls,
        toolResults: turn.uiFallbackResults,
      });
    }

    // Merge any UI MCP calls into matchedEx.toolCalls so usedMcpServerKeys never misses UI-logged MCP servers
    const mergedCalls: ExtractedToolCall[] = matchedEx ? [...matchedEx.toolCalls] : [];
    for (const uiCall of turn.uiFallbackCalls) {
      if (
        uiCall.name.startsWith('mcp__') &&
        !mergedCalls.some((c) => c.name === uiCall.name)
      ) {
        mergedCalls.push(uiCall);
      }
    }

    events.push({
      lineNumber: turn.lineNumber,
      rawByteLength: turn.rawByteLength,
      wasOversized: false,
      type: 'assistant',
      timestampMs: turn.ts,
      sessionId: taskId,
      cwd,
      model: turn.model,
      isSidechain: false,
      isCompactBoundary: false,
      usage: turn.usage,
      explicitCostUsd: turn.explicitCostUsd,
      toolSearchDetected: false,
      midSessionHarnessEdited: matchedEx?.midSessionHarnessEdited ?? turn.uiFallbackHarnessEdit,
      toolCalls: mergedCalls,
      toolResults: [],
    });

    if (matchedEx && matchedEx.followingToolResults.length > 0) {
      events.push({
        lineNumber: turn.lineNumber,
        rawByteLength: 0,
        wasOversized: false,
        type: 'user',
        timestampMs: turn.ts,
        sessionId: taskId,
        cwd,
        model: turn.model,
        isSidechain: false,
        isCompactBoundary: false,
        usage: null,
        toolSearchDetected: false,
        toolCalls: [],
        toolResults: matchedEx.followingToolResults,
      });
    }
  }

  // Flush any trailing unbilled exchanges or trailing UI MCP/tool calls after the last api_req_started
  const trailingCalls: ExtractedToolCall[] = [...pendingUiCalls];
  for (const ex of leftoverExchanges) {
    trailingCalls.push(...ex.toolCalls);
  }
  if (trailingCalls.length > 0) {
    events.push({
      lineNumber: uiMessages.length,
      rawByteLength: 0,
      wasOversized: false,
      type: 'assistant',
      timestampMs: billedTurns.length > 0 ? billedTurns[billedTurns.length - 1].ts : null,
      sessionId: taskId,
      cwd,
      isSidechain: false,
      isCompactBoundary: false,
      usage: null,
      toolSearchDetected: false,
      midSessionHarnessEdited: pendingUiHarnessEdit,
      toolCalls: trailingCalls,
      toolResults: [],
    });
  }

  return events;
}

/**
 * Discover and stream Cline (`saoudrizwan.claude-dev`) or Roo Code (`rooveterinaryinc.roo-cline`)
 * local pure-JSON task ledgers matching the target repository (and all its Git worktrees).
 * Zero SQLite / native binary dependencies; strict `fs.lstat` anti-symlink & bounded size caps.
 */
export async function readIdeAgentTasksStreaming(params: {
  agent: IdeExtensionAgentKind;
  storageRoots: string[];
  target: RepoAttributionTarget;
  sinceCutoffMs: number;
  stats: ScanReaderStats;
  onSession: (session: MatchedSessionLog) => void;
}): Promise<void> {
  const { agent, storageRoots, target, sinceCutoffMs, stats, onSession } = params;
  if (storageRoots.length === 0) return;

  const probeBuf = Buffer.allocUnsafe(CWD_PROBE_BYTES);
  const visitedTasksDirs = new Set<string>();

  for (const rawRoot of storageRoots) {
    const resolvedRoots = await normalizeToTasksRoots(agent, rawRoot);
    for (const { extRoot, tasksDir } of resolvedRoots) {
      if (visitedTasksDirs.has(tasksDir)) continue;
      visitedTasksDirs.add(tasksDir);

      const historyCwdMap = await loadTaskHistoryCwdMap(extRoot);

      let taskEntries: fs.Dirent[];
      try {
        taskEntries = await fs.promises.readdir(tasksDir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of taskEntries) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        const taskId = entry.name;
        const taskDir = path.join(tasksDir, taskId);
        const taskDirSt = await safeLstatNonSymlink(taskDir);
        if (!taskDirSt || !taskDirSt.isDirectory()) continue;

        const uiPath = path.join(taskDir, 'ui_messages.json');
        const uiSt = await safeLstatNonSymlink(uiPath);
        if (!uiSt || !uiSt.isFile() || uiSt.size <= 0 || uiSt.size > MAX_UI_MESSAGES_BYTES) {
          continue;
        }

        stats.totalFilesDiscovered++;

        const apiPath = path.join(taskDir, 'api_conversation_history.json');
        const apiSt = await safeLstatNonSymlink(apiPath);
        const latestMtimeMs = Math.max(
          uiSt.mtimeMs,
          apiSt && apiSt.isFile() ? apiSt.mtimeMs : 0
        );

        // Stage 1: mtime cutoff filter
        if (latestMtimeMs < sinceCutoffMs) {
          stats.skippedByMtime++;
          continue;
        }

        // Stage 2: 2-tier deterministic workspace / cwd attribution (zero SQLite)
        let resolvedCwd: string | null =
          historyCwdMap.get(taskId) ?? (await loadPerTaskHistoryItemCwd(taskDir));

        if (resolvedCwd !== null) {
          if (!doesCwdBelongToRepo(resolvedCwd, target)) {
            stats.skippedByHeaderCwd++;
            continue;
          }
        } else {
          const uiProbe = await probeFilePrefixForCwd(uiPath, probeBuf);
          stats.totalBytesStreamed += uiProbe.bytesProbed;
          resolvedCwd = uiProbe.cwd;

          if (!resolvedCwd && apiSt && apiSt.isFile()) {
            const apiProbe = await probeFilePrefixForCwd(apiPath, probeBuf);
            stats.totalBytesStreamed += apiProbe.bytesProbed;
            resolvedCwd = apiProbe.cwd;
          }

          if (resolvedCwd && !doesCwdBelongToRepo(resolvedCwd, target)) {
            stats.skippedByHeaderCwd++;
            continue;
          }
        }

        // Read ui_messages.json (bounded <= 16 MB)
        const uiLoaded = await readBoundedJsonNonSymlink(uiPath, MAX_UI_MESSAGES_BYTES);
        if (!uiLoaded || !Array.isArray(uiLoaded.parsed)) {
          stats.skippedByHeaderCwd++;
          continue;
        }
        stats.totalBytesStreamed += uiLoaded.bytesRead;

        if (!resolvedCwd) {
          for (const rawMsg of uiLoaded.parsed) {
            if (!rawMsg || typeof rawMsg !== 'object') continue;
            const txt = (rawMsg as { text?: unknown }).text;
            if (typeof txt !== 'string') continue;
            const m = CWD_HEADER_RE.exec(txt);
            if (m) {
              resolvedCwd = normalizeExtractedTaskCwd(m[1]);
              if (resolvedCwd) break;
            }
          }
        }

        if (!resolvedCwd || !doesCwdBelongToRepo(resolvedCwd, target)) {
          stats.skippedByHeaderCwd++;
          continue;
        }

        // Stage 3: Matched target repository!
        stats.matchedRepoSessions++;
        const modelTimeline = await loadTaskModelTimeline(taskDir);

        let apiExchanges: ParsedAssistantExchange[] | null = null;
        if (apiSt && apiSt.isFile() && apiSt.size > 0 && apiSt.size <= MAX_API_HISTORY_BYTES) {
          const apiLoaded = await readBoundedJsonNonSymlink(apiPath, MAX_API_HISTORY_BYTES);
          if (apiLoaded && Array.isArray(apiLoaded.parsed)) {
            stats.totalBytesStreamed += apiLoaded.bytesRead;
            apiExchanges = parseApiConversationExchanges(apiLoaded.parsed);
          }
        }

        const events = buildNormalizedTaskEvents({
          taskId,
          cwd: resolvedCwd,
          uiMessages: uiLoaded.parsed,
          modelTimeline,
          apiExchanges,
        });

        onSession({
          agent,
          filePath: uiPath,
          sessionId: `${agent}-${taskId}`,
          cwd: resolvedCwd,
          isSubagentFile: false,
          mtimeMs: latestMtimeMs,
          events,
        });
      }
    }
  }
}
