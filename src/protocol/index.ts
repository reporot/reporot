import crypto from 'node:crypto';
import os from 'node:os';

export * from './safe-fs.js';

/**
 * Hardened global flags prepended to every local read-only `git` subprocess call to prevent
 * untrusted `.git/config` RCE via `core.fsmonitor`, `core.hooksPath`, `diff.external`,
 * `core.sshCommand`, `core.alternateRefsCommand`, `protocol.file`, `protocol.ext`, or pagers.
 */
export const SAFE_GIT_FLAGS: readonly string[] = [
  '--no-pager',
  '-c',
  'core.fsmonitor=',
  '-c',
  `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`,
  '-c',
  'protocol.file.allow=never',
  '-c',
  'protocol.ext.allow=never',
  '-c',
  'diff.external=',
  '-c',
  'core.sshCommand=false',
  '-c',
  'core.alternateRefsCommand=',
] as const;

/**
 * Subcommand-scoped safety flags appended directly after `git diff` / `git log` to block
 * external diff drivers and textconv filters defined in untrusted repositories.
 */
export const SAFE_GIT_DIFF_FLAGS: readonly string[] = ['--no-ext-diff', '--no-textconv'] as const;

const INVISIBLE_SMUGGLING_RE =
  /[\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/gu;

const UNIX_GENERIC_HOME_RE = /(?<![A-Za-z0-9_.:/-])\/(?:Users|home)\/[A-Za-z0-9._-]+(?=[/\\]|$)/g;
const WIN_GENERIC_HOME_RE = /(?<![A-Za-z0-9_.:\\/-])[A-Za-z]:\\Users\\[A-Za-z0-9._-]+(?=[\\/]|$)/gi;

const SECRET_TOKEN_RE =
  /(?<![A-Za-z0-9_-])(?:sk-(?:ant-[A-Za-z0-9_-]{12,}|proj-[A-Za-z0-9_-]{16,}|[A-Za-z0-9]{20,})|sk_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|creem_(?:live|test)_[A-Za-z0-9_-]{8,}|rprot_v1_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]*)?)/g;

const BEARER_TOKEN_RE = /(?<![A-Za-z0-9_-])(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/g;

function escapeRegexLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileHomeDirRegexes(rawHome: string): RegExp[] {
  const trimmed = rawHome.trim().replace(/[\\/]+$/, '');
  if (trimmed.length <= 3 || trimmed === '/' || /^[A-Za-z]:$/.test(trimmed)) {
    return [];
  }
  const variants = new Set<string>([trimmed]);
  const posixForm = trimmed.replace(/\\/g, '/');
  variants.add(posixForm);
  const out: RegExp[] = [];
  for (const v of variants) {
    if (v.length <= 3) continue;
    out.push(new RegExp(`(?<![A-Za-z0-9_.:/-])${escapeRegexLiteral(v)}(?=[/\\\\]|$)`, 'g'));
  }
  return out;
}

const DEFAULT_HOME_DIR = (() => {
  try {
    return os.homedir();
  } catch {
    return '';
  }
})();
const DEFAULT_HOME_REGEXES = compileHomeDirRegexes(DEFAULT_HOME_DIR);

/**
 * Strip invisible Unicode Tag (`U+E0000–U+E007F`), Variation Selector Supplement (`U+E0100–U+E01EF`),
 * zero-width / BiDi trojan-source characters, mask host `$HOME` paths to `~`, and redact common API/token secrets.
 */
export function sanitizeForOutput(raw: string, homeDir?: string): string {
  if (!raw) return '';
  let out = raw.replace(INVISIBLE_SMUGGLING_RE, '');

  const homeRegexes =
    homeDir === undefined ? DEFAULT_HOME_REGEXES : compileHomeDirRegexes(homeDir);
  for (const re of homeRegexes) {
    re.lastIndex = 0;
    out = out.replace(re, '~');
  }

  out = out.replace(UNIX_GENERIC_HOME_RE, '~');
  out = out.replace(WIN_GENERIC_HOME_RE, '~');
  out = out.replace(SECRET_TOKEN_RE, '[REDACTED]');
  out = out.replace(BEARER_TOKEN_RE, '$1[REDACTED]');
  return out;
}

/**
 * Recursively sanitize every string leaf inside a JSON-serializable value via `sanitizeForOutput`
 * so `--json` CLI outputs and remediation manifests never leak `$HOME`, secrets, or `U+E0000` tags.
 */
export function sanitizeJsonValue<T>(value: T, homeDir?: string): T {
  if (typeof value === 'string') {
    return sanitizeForOutput(value, homeDir) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item, homeDir)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeJsonValue(v, homeDir);
    }
    return out as T;
  }
  return value;
}

export type SessionRuleId = 'S-01' | 'S-02' | 'S-03' | 'S-04' | 'S-05' | 'S-06';

export type DocsRuleId =
  | 'D-01'
  | 'D-02'
  | 'D-05'
  | 'D-07a'
  | 'D-08a'
  | 'D-09'
  | 'D-10'
  | 'D-11';

export type ContractRuleId = 'C-01' | 'C-02' | 'C-03' | 'C-04';

export type RuleId = SessionRuleId | DocsRuleId | ContractRuleId;

export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export type ConfidenceMode = 'Exact Measured' | 'Conservative Est.';

export interface Finding {
  ruleId: RuleId;
  severity: Severity;
  /** POSIX-normalized path relative to repo root (e.g. "docs/auth.md", "CLAUDE.md") */
  file: string;
  /** 1-based line number for display / annotation ONLY — never part of fingerprint */
  line: number;
  column?: number;
  /** Nearest enclosing Markdown heading slug, or "root" if before any heading */
  headingSlug: string;
  /** Canonical normalized entity identifier (e.g. "script:build:old", "fn:createOrder") */
  entity: string;
  /** 0-based ordinal index of (ruleId, entity) within the same (file, headingSlug) */
  ordinalWithinHeading: number;
  /** Line-number-free 16-hex drift-resistant ratchet fingerprint */
  fingerprint: string;
  title: string;
  message: string;
  suggestion?: string;
  fixable?: boolean;
  docTier?: 'harness' | 'secondary';
  defaultOn: boolean;
}

export interface BaselineEntry {
  fingerprint: string;
  ruleId: RuleId;
  file: string;
  headingSlug: string;
  entity: string;
  ordinalWithinHeading: number;
}

export interface BaselineFile {
  schemaVersion: 1;
  generatedBy: string;
  createdAt: string;
  entries: BaselineEntry[];
}

export const BRAND_WATERMARK = 'npx reporot · reporot.com';
export const CANONICAL_SITE_URL = 'https://reporot.com';
export const CANONICAL_PORTAL_URL = 'https://reporot.com/portal';
export const CANONICAL_API_URL = 'https://api.reporot.com';
export const SUPPORT_EMAIL = 'support@reporot.com';

/**
 * Normalize a relative file path to clean POSIX form (no leading "./" or "/").
 */
export function toPosixRelPath(relPath: string): string {
  return relPath
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/');
}

/**
 * Convert a Markdown heading raw title into a stable lowercase slug.
 */
export function slugifyHeading(rawHeading: string | undefined | null): string {
  if (!rawHeading) return 'root';
  const cleaned = rawHeading
    .replace(/^#+\s*/, '')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'root';
}

/**
 * Authoritative line-number-free quadruple (+ ordinal) fingerprint shared unidirectionally
 * between public L1 (`reporot`) and Source-Available L2 (`@reporot/pro`).
 *
 * Formula (v3.2 Spec 2.2.1):
 * sha256("${ruleId}|${posixRelDocPath}|${nearestHeadingSlug}|${canonicalEntity}|${ordinalWithinHeading}").slice(0, 16)
 */
export function computeFindingFingerprint(params: {
  ruleId: string;
  posixRelDocPath: string;
  nearestHeadingSlug: string;
  canonicalEntity: string;
  ordinalWithinHeading: number;
}): string {
  const posixPath = toPosixRelPath(params.posixRelDocPath);
  const slug = params.nearestHeadingSlug ? slugifyHeading(params.nearestHeadingSlug) : 'root';
  const entity = params.canonicalEntity.trim();
  const ordinal = Number.isInteger(params.ordinalWithinHeading) && params.ordinalWithinHeading >= 0
    ? params.ordinalWithinHeading
    : 0;
  const payload = `${params.ruleId}|${posixPath}|${slug}|${entity}|${ordinal}`;
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Assign ordinalWithinHeading and deterministic fingerprints to an ordered list of raw findings.
 */
export function finalizeFindings<
  T extends Omit<Finding, 'ordinalWithinHeading' | 'fingerprint'>
>(rawFindings: T[]): Finding[] {
  const counters = new Map<string, number>();
  return rawFindings.map((item) => {
    const posixFile = toPosixRelPath(item.file);
    const slug = slugifyHeading(item.headingSlug);
    const key = `${item.ruleId}|${posixFile}|${slug}|${item.entity.trim()}`;
    const ordinal = counters.get(key) ?? 0;
    counters.set(key, ordinal + 1);
    const fingerprint = computeFindingFingerprint({
      ruleId: item.ruleId,
      posixRelDocPath: posixFile,
      nearestHeadingSlug: slug,
      canonicalEntity: item.entity,
      ordinalWithinHeading: ordinal,
    });
    return {
      ...item,
      file: posixFile,
      headingSlug: slug,
      ordinalWithinHeading: ordinal,
      fingerprint,
    };
  });
}

/**
 * Build a .reporot-baseline.json object from findings.
 */
export function buildBaselineFile(findings: Finding[], nowIso = new Date().toISOString()): BaselineFile {
  const seen = new Set<string>();
  const entries: BaselineEntry[] = [];
  for (const f of findings) {
    if (seen.has(f.fingerprint)) continue;
    seen.add(f.fingerprint);
    entries.push({
      fingerprint: f.fingerprint,
      ruleId: f.ruleId,
      file: f.file,
      headingSlug: f.headingSlug,
      entity: f.entity,
      ordinalWithinHeading: f.ordinalWithinHeading,
    });
  }
  entries.sort((a, b) => a.fingerprint.localeCompare(b.fingerprint));
  return {
    schemaVersion: 1,
    generatedBy: 'reporot@1.3.1',
    createdAt: nowIso,
    entries,
  };
}

/**
 * Filter findings against a loaded BaselineFile.
 */
export function filterFindingsByBaseline(
  findings: Finding[],
  baseline: BaselineFile | null | undefined
): { active: Finding[]; suppressedCount: number } {
  if (!baseline || !Array.isArray(baseline.entries) || baseline.entries.length === 0) {
    return { active: findings, suppressedCount: 0 };
  }
  const frozen = new Set(baseline.entries.map((e) => e.fingerprint));
  const active: Finding[] = [];
  let suppressedCount = 0;
  for (const f of findings) {
    if (frozen.has(f.fingerprint)) {
      suppressedCount++;
    } else {
      active.push(f);
    }
  }
  return { active, suppressedCount };
}

/**
 * Check inline HTML comment suppression on current or immediately preceding line:
 * <!-- reporot-ignore --> or <!-- reporot-ignore: C-01, D-01 -->
 */
export function isLineIgnoredByComment(lines: string[], zeroBasedLineIdx: number, ruleId: string): boolean {
  const candidates = [lines[zeroBasedLineIdx] ?? '', zeroBasedLineIdx > 0 ? lines[zeroBasedLineIdx - 1] ?? '' : ''];
  const re = /<!--\s*reporot-ignore(?:-next-line)?(?:\s*:\s*([^-]*?))?\s*-->/gi;
  for (let i = 0; i < candidates.length; i++) {
    const line = candidates[i];
    if (i === 1 && !/reporot-ignore/i.test(line)) continue;
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      // On previous line, accept either reporot-ignore-next-line or standalone comment-only reporot-ignore line
      if (i === 1 && !/reporot-ignore-next-line/i.test(m[0]) && line.trim() !== m[0].trim()) {
        continue;
      }
      const listRaw = (m[1] ?? '').trim();
      if (!listRaw) return true;
      const ids = listRaw.split(/[\s,]+/).map((s) => s.trim().toUpperCase()).filter(Boolean);
      if (ids.includes(ruleId.toUpperCase()) || ids.includes('ALL') || ids.includes('*')) {
        return true;
      }
    }
  }
  return false;
}
