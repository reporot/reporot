import crypto from 'node:crypto';
import path from 'node:path';
import { BRAND_WATERMARK, sanitizeForOutput, type Finding } from '../protocol/index.js';
import type { CausalWasteJoinReport } from '../engines/join.js';
import type { SessionForensicsReport } from '../engines/session/forensics.js';

/**
 * Mandatory XML escaping on every dynamic string embedded into SVG to prevent XSS
 * via crafted repo names, branch names, file paths, or rule entities.
 */
export function escapeXml(unsafe: string | number | undefined | null): string {
  const s = sanitizeForOutput(String(unsafe ?? ''));
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface RenderCardOptions {
  repoName?: string;
  repoRoot: string;
  sessionReport?: SessionForensicsReport | null;
  docsFindings: Finding[];
  causalJoin?: CausalWasteJoinReport | null;
  redact?: 'none' | 'strict';
}

export function renderForensicsSvgCard(options: RenderCardOptions): string {
  const rawName = options.repoName ?? path.basename(options.repoRoot || 'repository');
  const displayRepo =
    options.redact === 'strict'
      ? `repo-${crypto.createHash('sha256').update(rawName).digest('hex').slice(0, 8)}`
      : rawName;

  const s = options.sessionReport;
  const wastePct = s ? s.wastePercent.toFixed(1) : '0.0';
  const wasteUsd = s ? s.preventableWasteApiEqUsd.toFixed(2) : '0.00';
  const totalUsd = s ? s.totalComputeApiEqUsd.toFixed(2) : '0.00';
  const sinceDaysLabel = s ? s.sinceDays : 30;
  const sessionsCount = s ? s.matchedSessionsCount : 0;
  const docsCount = options.docsFindings.length;
  const causalCount = options.causalJoin ? options.causalJoin.entries.length : 0;
  const causalUsd = options.causalJoin ? options.causalJoin.totalProvenBurnUsd.toFixed(2) : '0.00';

  const quotaLine = s
    ? s.claudeQuotaReferenceText
    : 'Local $0-token AI Harness & Quota Forensics';

  const topFindings = options.docsFindings.slice(0, 3).map((f) => {
    const fileLabel =
      options.redact === 'strict'
        ? `doc-${f.fingerprint.slice(0, 6)}.md`
        : `${f.file}:${f.line}`;
    return `[${f.ruleId}] ${fileLabel} — ${f.title}`;
  });

  const accentColor =
    (s && s.wastePercent >= 25) || docsCount >= 3
      ? '#f97316'
      : docsCount > 0 || (s && s.wastePercent >= 10)
        ? '#eab308'
        : '#22c55e';

  const codexCardQuota =
    s && s.codexNativePrimaryUsedPercent > 0
      ? s.codexNativePrimaryUsedPercent >= 200
        ? ` · Codex: ${escapeXml((s.codexNativePrimaryUsedPercent / 100).toFixed(1))}x 5h win`
        : ` · Codex: ${escapeXml(Math.round(s.codexNativePrimaryUsedPercent))}%`
      : '';

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="760" height="400" viewBox="0 0 760 400" role="img" aria-label="RepoRot Forensics Card for ${escapeXml(displayRepo)}">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#0b0f19"/>
      <stop offset="100%" stop-color="#111827"/>
    </linearGradient>
  </defs>
  <rect width="760" height="400" rx="16" fill="url(#bg)" stroke="#1f2937" stroke-width="2"/>
  <rect x="24" y="24" width="8" height="36" rx="4" fill="${escapeXml(accentColor)}"/>

  <text x="44" y="44" fill="#f9fafb" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="20" font-weight="700">RepoRot Forensics · ${escapeXml(displayRepo)}</text>
  <text x="44" y="64" fill="#9ca3af" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12">${escapeXml(quotaLine)}</text>

  <rect x="24" y="84" width="344" height="112" rx="10" fill="#161f30" stroke="#263248"/>
  <text x="42" y="110" fill="#94a3b8" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12">PREVENTABLE AI COMPUTE WASTE</text>
  <text x="42" y="152" fill="${escapeXml(accentColor)}" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="34" font-weight="700">${escapeXml(wastePct)}%</text>
  <text x="164" y="150" fill="#e2e8f0" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="14">$${escapeXml(wasteUsd)} / $${escapeXml(totalUsd)} API-eq</text>
  <text x="42" y="180" fill="#64748b" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11.5">Sessions (${escapeXml(sinceDaysLabel)}d): ${escapeXml(sessionsCount)}${codexCardQuota}</text>

  <rect x="392" y="84" width="344" height="112" rx="10" fill="#161f30" stroke="#263248"/>
  <text x="410" y="110" fill="#94a3b8" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12">HARNESS &amp; DOC ROT + CAUSAL BURN</text>
  <text x="410" y="152" fill="#f8fafc" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="34" font-weight="700">${escapeXml(docsCount)}</text>
  <text x="475" y="150" fill="#cbd5e1" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="15">active rot findings</text>
  <text x="410" y="180" fill="#fb923c" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12">Proven Harness-to-Quota Burn: ${escapeXml(causalCount)} items ($${escapeXml(causalUsd)})</text>

  <rect x="24" y="214" width="712" height="128" rx="10" fill="#0f172a" stroke="#1e293b"/>
  <text x="42" y="240" fill="#94a3b8" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12">TOP DETERMINISTIC FINDINGS (0 TOKENS SENT TO CLOUD)</text>
  <text x="42" y="268" fill="#e2e8f0" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13">${escapeXml(topFindings[0] ?? '✓ Zero active Default-ON documentation or AI harness rot detected.')}</text>
  <text x="42" y="294" fill="#cbd5e1" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13">${escapeXml(topFindings[1] ?? '')}</text>
  <text x="42" y="320" fill="#cbd5e1" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13">${escapeXml(topFindings[2] ?? '')}</text>

  <text x="24" y="374" fill="#64748b" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12">100% Local Deterministic Forensics</text>
  <text x="736" y="374" text-anchor="end" fill="#38bdf8" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13" font-weight="600">${escapeXml(BRAND_WATERMARK)}</text>
</svg>
`;
}
