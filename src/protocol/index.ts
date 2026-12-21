import crypto from 'node:crypto';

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
 * between public L1 (`reporot`) and closed-source L2 (`@reporot/pro`).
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
    generatedBy: 'reporot@1.2.0',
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
