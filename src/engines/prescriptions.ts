import { CANONICAL_SITE_URL } from '../protocol/index.js';
import type { DocsAuditReport, ExposedContractSurface } from './docs/index.js';
import type { CausalWasteJoinReport } from './join.js';
import type { SessionForensicsReport } from './session/forensics.js';
import { classifyFixableFindings } from '../fix/index.js';

export type PrescriptionId =
  | 'RX-S05-COMPACT'
  | 'RX-S01-S02-CACHE'
  | 'RX-S03-MCP'
  | 'RX-S04-D09-SLIM'
  | 'RX-DOCS-REPAIR'
  | 'RX-S06-SPIN';

export interface QuotaRecoveryPrescription {
  id: PrescriptionId;
  ruleIds: string[];
  title: string;
  /**
   * Honest 2-decimal recoverable USD strictly bounded by observed session ledgers
   * (0 when static-only with 0 matched sessions; never guessed from char counts).
   */
  recoverableUsd: number;
  action: string;
  evidence: string;
}

export interface QuotaRecoveryPlaybook {
  windowLabel: string;
  /** Exact sum of displayed `prescriptions[i].recoverableUsd` (guaranteed <= totalComputeApiEqUsd). */
  totalRecoverableUsd: number;
  includesCausalDocFailuresBeyondS06: boolean;
  autoFixableDocsCount: number;
  repairPromptDocsCount: number;
  prescriptions: QuotaRecoveryPrescription[];
}

export function formatWindowLabel(sinceDays: number): string {
  if (!Number.isFinite(sinceDays) || sinceDays <= 0) return '30d';
  const totalMinutes = sinceDays * 1440;
  if (totalMinutes < 60) {
    return `${Math.max(1, Math.round(totalMinutes))}m`;
  }
  if (sinceDays < 1) {
    const hours = Math.max(1, Math.round(sinceDays * 24));
    return `${hours}h`;
  }
  if (Math.abs(sinceDays - Math.round(sinceDays)) < 0.05) {
    return `${Math.round(sinceDays)}d`;
  }
  return `${Number(sinceDays.toFixed(1))}d`;
}

function roundCents(usd: number): number {
  if (!Number.isFinite(usd) || usd <= 0) return 0;
  return Math.round(usd * 100) / 100;
}

function formatCompactSurfaceCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n < 10_000) return String(Math.floor(n));
  if (n < 1_000_000) return `${Math.round(n / 1_000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

function buildS05PaginationAdvice(labels: string[], pureIdeExtensionScan = false): string {
  const joined = labels.join(' ').toLowerCase();
  const ruleTarget = pureIdeExtensionScan
    ? '`.clinerules` / `.roo/rules` / `AGENTS.md`'
    : '`CLAUDE.md`';
  const hints: string[] = [];
  if (/\bgit\s+(?:diff|log|show)\b/.test(joined)) {
    hints.push(`enforce \`git diff --stat\` / scoped pathspecs in ${ruleTarget}`);
  }
  if (/\b(?:test|pytest|vitest|jest|cargo|go)\b/.test(joined)) {
    hints.push('pipe test suites through quiet/failure-only flags');
  }
  if (/\b(?:read|cat|head|tail)\b/.test(joined)) {
    hints.push('read large files by bounded line ranges');
  }
  if (hints.length === 0) {
    hints.push('cap verbose CLI/file dumps (`--stat` / `--max-lines` / bounded line reads)');
  }
  const compactVerb = pureIdeExtensionScan
    ? 'Condense context (or start a fresh task)'
    : 'Run `/compact`';
  return `${compactVerb} immediately after >12k-char tool outputs and ${hints.join(' + ')}.`;
}

/**
 * Compute Top 3-4 ranked, forensically honest Quota Recovery Prescriptions from
 * Engine 1 (`SessionForensicsReport`), Engine 2 (`DocsAuditReport`), and `CausalWasteJoinReport`.
 *
 * Mathematical honesty invariants:
 * 1. Returns 0 prescriptions when `preventableWasteApiEqUsd === 0` and `docs.findings.length === 0`
 *    (and `dedupedProvenBurnUsd === 0`).
 * 2. Never fabricates dollar estimates when `matchedSessionsCount === 0` (Anti-Bloat C-4).
 * 3. `S-01` subagent 5m cliff recovery is continuous & monotonic across `netSubagent1hCounterfactualSavingsUsd`:
 *    100% of positive net `1h` TTL config savings (after `2.0x` write cost) + conservative 50% workflow
 *    recovery on remaining un-TTL-able `>5m` subagent cliffs (strictly `<= subagent5mCliffUsd`).
 * 4. Per-turn compute conservation: `CausalWasteJoin` uses `dedupedProvenBurnUsd` (residual per-turn budget
 *    after `S-01..S-05`) and `S-06` subtracts `overlappingS06BurnUsd` on matched causal error turns so no turn's
 *    prescriptions ever sum above `turnUsd`.
 * 5. `totalRecoverableUsd` equals the exact sum of the displayed prescriptions' 2-decimal amounts.
 */
export function buildQuotaRecoveryPlaybook(params: {
  session: SessionForensicsReport;
  docs?: DocsAuditReport;
  causalJoin?: CausalWasteJoinReport;
}): QuotaRecoveryPlaybook {
  const { session, docs, causalJoin } = params;
  const windowLabel = formatWindowLabel(session.sinceDays);
  const docsFindings = docs?.findings ?? [];
  const causalEntries = causalJoin?.entries ?? [];
  const dedupedCausalUsd =
    causalJoin?.dedupedProvenBurnUsd ?? causalJoin?.totalProvenBurnUsd ?? 0;
  const overlappingS06Usd = causalJoin?.overlappingS06BurnUsd ?? 0;

  let autoFixableDocsCount = 0;
  let repairPromptDocsCount = 0;
  if (docs && docsFindings.length > 0) {
    const classified = classifyFixableFindings({
      repoRoot: docs.repoRoot,
      findings: docsFindings,
      renamedFiles: docs.renamedFiles,
    });
    autoFixableDocsCount = classified.autoFixableFindings.length;
    repairPromptDocsCount = classified.manualFindings.length;
  }

  if (
    session.preventableWasteApiEqUsd <= 0 &&
    docsFindings.length === 0 &&
    dedupedCausalUsd <= 0
  ) {
    return {
      windowLabel,
      totalRecoverableUsd: 0,
      includesCausalDocFailuresBeyondS06: false,
      autoFixableDocsCount: 0,
      repairPromptDocsCount: 0,
      prescriptions: [],
    };
  }

  const rS01 = session.rules['S-01'];
  const rS02 = session.rules['S-02'];
  const rS03 = session.rules['S-03'];
  const rS04 = session.rules['S-04'];
  const rS05 = session.rules['S-05'];
  const rS06 = session.rules['S-06'];
  const pureIdeExtensionScan =
    session.claudeSessionsCount === 0 &&
    session.codexSessionsCount === 0 &&
    (session.clineSessionsCount ?? 0) + (session.rooSessionsCount ?? 0) > 0;

  const candidates: QuotaRecoveryPrescription[] = [];

  // 1. S-05: Giant Tool Output Replay Prescription
  if (rS05.wastedApiEqUsd >= 0.01) {
    const topDrivers =
      session.s05TopDrivers && session.s05TopDrivers.length > 0
        ? session.s05TopDrivers
        : [];
    const driverText =
      topDrivers.length > 0
        ? `Top replay drivers: ${topDrivers
            .map((d) => `${d.label} (${d.count}x, avg ${(d.avgChars / 1000).toFixed(1)}k chars)`)
            .join(', ')}`
        : `${rS05.occurrences} replayed giant tool_result turn(s) (${rS05.wastedTokens.toLocaleString()} tok)`;

    candidates.push({
      id: 'RX-S05-COMPACT',
      ruleIds: ['S-05'],
      title: 'Compact & Paginate Giant Tool Outputs',
      recoverableUsd: roundCents(rS05.wastedApiEqUsd),
      action: buildS05PaginationAdvice(
        topDrivers.map((d) => d.label),
        pureIdeExtensionScan
      ),
      evidence: driverText,
    });
  }

  // 2. S-03: Zero-Call Dead MCP Unmount / Lazy-Load Prescription
  if (session.matchedSessionsCount > 0 && rS03.wastedApiEqUsd >= 0.01) {
    const deadList =
      session.s03DeadMcpServers && session.s03DeadMcpServers.length > 0
        ? session.s03DeadMcpServers
        : [];
    const names =
      deadList.length > 0 ? deadList.map((d) => d.serverKey).join(', ') : 'unused .mcp.json servers';
    const perSessionTok = deadList.reduce((acc, d) => acc + d.estimatedSchemaTokens, 0);
    const lazyHint = pureIdeExtensionScan
      ? `Disable or remove unused [${names}] in Cline / Roo Code MCP settings or \`.mcp.json\` (recovers 100% of idle tool-schema tokens).`
      : session.s03ToolSearchDiscountApplied
        ? 'Remove 0-call server(s) from `.mcp.json` (`ENABLE_TOOL_SEARCH` is already active, so remaining tax is residual metadata).'
        : `Remove [${names}] from \`.mcp.json\` (recovers 100%), or set \`ENABLE_TOOL_SEARCH=1\` to lazy-load schemas (~85% cut, ~\$${(rS03.wastedApiEqUsd * 0.85).toFixed(2)}).`;

    const mcpCapableSessionsCount =
      session.claudeSessionsCount +
      (session.clineSessionsCount ?? 0) +
      (session.rooSessionsCount ?? 0);
    candidates.push({
      id: 'RX-S03-MCP',
      ruleIds: ['S-03'],
      title: 'Unmount or Lazy-Load 0-Call MCP Servers',
      recoverableUsd: roundCents(rS03.wastedApiEqUsd),
      action: lazyHint,
      evidence: `0 calls across ${mcpCapableSessionsCount} session(s): ${names}${
        perSessionTok > 0 ? ` (~${perSessionTok.toLocaleString()} schema tok/session)` : ''
      }`,
    });
  }

  // 3. S-04 / D-09: Oversized Resident Rules Slimming Prescription
  const hasD09 = docsFindings.some((f) => f.ruleId === 'D-09');
  const onlyD09DocsFindings =
    docsFindings.length > 0 && docsFindings.every((f) => f.ruleId === 'D-09');
  if (rS04.wastedApiEqUsd >= 0.01 || hasD09) {
    const topResidentFiles = session.s04Detail.files
      .filter((f) => f.mode === 'full-always-apply')
      .slice()
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, 3);
    const filesSummary =
      topResidentFiles.length > 0
        ? topResidentFiles
            .map((f) => `${f.file} (~${f.tokens.toLocaleString()} tok)`)
            .join(', ')
        : `resident harness (${session.s04Detail.alwaysResidentTokens.toLocaleString()} tok)`;

    const activeRules: string[] = [];
    if (rS04.wastedApiEqUsd >= 0.01) activeRules.push('S-04');
    if (hasD09) activeRules.push('D-09');

    const repairSuffix =
      onlyD09DocsFindings && dedupedCausalUsd < 0.01
        ? ' Run `npx reporot fix .` to emit `reporot-fixes/REPAIR_PROMPT.md` for guided extraction.'
        : '';

    candidates.push({
      id: 'RX-S04-D09-SLIM',
      ruleIds: activeRules,
      title: 'Slim Always-On Resident Rulebooks (<3,000 tok)',
      recoverableUsd: roundCents(rS04.wastedApiEqUsd),
      action:
        'Move low-frequency domain playbooks out of root `CLAUDE.md` / `AGENTS.md` into on-demand `.claude/skills/<topic>/SKILL.md` or `alwaysApply: false` `.cursor/rules/*.mdc`.' +
        repairSuffix,
      evidence: `Heaviest resident files: ${filesSummary} (total ${session.s04Detail.alwaysResidentTokens.toLocaleString()} resident tok)`,
    });
  }

  // 4. S-01 / S-02: Prompt Cache Protection Prescription (continuous & monotonic subagent 1h math)
  const s01d = session.s01Detail;
  const configNet1hUsd = Math.min(
    s01d.subagent5mCliffUsd,
    Math.max(0, s01d.netSubagent1hCounterfactualSavingsUsd)
  );
  // Continuous, strictly monotonic formula: 100% of net 1h config savings + conservative 50% workflow discipline
  // on remaining un-TTL-able >5m subagent cliffs (never jumps across net1h = 0, never vanishes on positive S-01).
  const subagentRecoverable =
    s01d.subagent5mCliffUsd > 0
      ? Math.min(
          s01d.subagent5mCliffUsd,
          Math.max(
            s01d.subagent5mCliffUsd >= 0.01 ? 0.01 : 0,
            configNet1hUsd + 0.5 * Math.max(0, s01d.subagent5mCliffUsd - configNet1hUsd)
          )
        )
      : 0;
  const cacheRecoverableRaw =
    subagentRecoverable +
    s01d.overageApi5mCliffUsd +
    s01d.codexCacheBlackholeUsd +
    rS02.wastedApiEqUsd;

  if (cacheRecoverableRaw >= 0.01) {
    const activeCacheRules: string[] = [];
    if (rS01.wastedApiEqUsd >= 0.01) activeCacheRules.push('S-01');
    if (rS02.wastedApiEqUsd >= 0.01) activeCacheRules.push('S-02');

    const actionSteps: string[] = [];
    const evidenceParts: string[] = [];

    if (s01d.subagent5mCliffCount > 0) {
      if (s01d.recommendSubagent1hTtl && configNet1hUsd >= 0.01) {
        actionSteps.push(
          `set \`"subagentPromptCacheTtl": "1h"\` (auto-recovers +\$${configNet1hUsd.toFixed(
            2
          )} net after 2.0x 1h write cost)`
        );
      } else {
        actionSteps.push(
          'avoid resuming >5m-idle subagents (keep 5m default TTL — global 1h TTL is net-negative after 2.0x write cost or >1h gaps)'
        );
      }
      evidenceParts.push(`${s01d.subagent5mCliffCount} subagent 5m cliff(s)`);
    }
    if (s01d.overageApi5mCliffCount > 0) {
      actionSteps.push(
        pureIdeExtensionScan
          ? 'condense context or finish subtasks before >5m idle pauses to avoid 5m prompt-cache expiry'
          : 'run `/compact` before >5m idle breaks on deep main sessions'
      );
      evidenceParts.push(`${s01d.overageApi5mCliffCount} main-session >5m cliff(s)`);
    }
    if (s01d.codexCacheBlackholeCount > 0) {
      actionSteps.push('avoid mid-rollout Codex prompt/tool changes and split unrelated tasks');
      evidenceParts.push(`${s01d.codexCacheBlackholeCount} Codex cache miss turn(s)`);
    }
    if (rS02.wastedApiEqUsd >= 0.01) {
      actionSteps.push(
        pureIdeExtensionScan
          ? 'never edit `.clinerules` / `.roo/rules` / `AGENTS.md` or toggle MCP servers mid-task (batch rule edits between tasks)'
          : 'never edit `CLAUDE.md` / `AGENTS.md` or toggle MCP tools mid-session (batch edits before `/clear`)'
      );
      evidenceParts.push(
        session.s02MidSessionClaudeMdBusts > 0
          ? `${session.s02MidSessionClaudeMdBusts} mid-session harness edit bust(s)`
          : `${rS02.occurrences} prefix mutation bust(s)`
      );
    }

    const formattedAction =
      actionSteps.length > 0
        ? actionSteps[0].charAt(0).toUpperCase() +
          actionSteps[0].slice(1) +
          (actionSteps.length > 1 ? '; ' + actionSteps.slice(1).join('; ') : '') +
          '.'
        : 'Protect prompt cache prefixes across >5m pauses and avoid mid-session `CLAUDE.md` edits.';

    candidates.push({
      id: 'RX-S01-S02-CACHE',
      ruleIds: activeCacheRules.length > 0 ? activeCacheRules : ['S-01'],
      title: 'Protect Prompt Cache Against 5m Cliffs & Prefix Busts',
      recoverableUsd: roundCents(cacheRecoverableRaw),
      action: formattedAction,
      evidence: evidenceParts.join(' · '),
    });
  }

  // 5. Per-Turn Budget-Deduplicated Error Allocation for Engine 2 + Causal Burn AND S-06 Spin Loops
  const nonErrorAllocatedUsd =
    rS01.wastedApiEqUsd +
    rS02.wastedApiEqUsd +
    rS03.wastedApiEqUsd +
    rS04.wastedApiEqUsd +
    rS05.wastedApiEqUsd;
  const maxRemainingErrorBudgetUsd = Math.max(
    0,
    session.totalComputeApiEqUsd - nonErrorAllocatedUsd
  );
  const cappedCausalUsd = Math.min(dedupedCausalUsd, maxRemainingErrorBudgetUsd);
  const nonOverlappingS06Raw = Math.max(0, rS06.wastedApiEqUsd - overlappingS06Usd);
  const residualS06Usd = Math.min(
    nonOverlappingS06Raw,
    Math.max(0, maxRemainingErrorBudgetUsd - cappedCausalUsd)
  );

  let docsRepairCandidate: QuotaRecoveryPrescription | undefined;
  const skipDuplicateD09OnlyCard = onlyD09DocsFindings && cappedCausalUsd < 0.01;
  if (!skipDuplicateD09OnlyCard && (docsFindings.length > 0 || cappedCausalUsd >= 0.01)) {
    const docRuleSet = Array.from(new Set(docsFindings.map((f) => f.ruleId)));
    const fixParts: string[] = [];
    if (autoFixableDocsCount > 0) {
      fixParts.push(
        `run \`npx reporot fix . --apply\` to auto-patch ${autoFixableDocsCount} deterministic item${
          autoFixableDocsCount === 1 ? '' : 's'
        } (\`git mv\` paths / \`.mdc\`)`
      );
    }
    if (repairPromptDocsCount > 0) {
      fixParts.push(
        `${
          autoFixableDocsCount > 0 ? 'then ' : 'run `npx reporot fix .` and '
        }feed \`reporot-fixes/REPAIR_PROMPT.md\` to your coding agent to clear remaining ${repairPromptDocsCount} stale item${
          repairPromptDocsCount === 1 ? '' : 's'
        } in 30s`
      );
    }
    const actionSentence =
      fixParts.length > 0
        ? fixParts[0].charAt(0).toUpperCase() +
          fixParts[0].slice(1) +
          (fixParts[1] ? `, ${fixParts[1]}` : '') +
          '.'
        : 'Run `npx reporot docs .` and clean stale harness references.';

    const evParts: string[] = [
      `${docsFindings.length} active doc/rule finding${docsFindings.length === 1 ? '' : 's'} (${autoFixableDocsCount} auto-fixable, ${repairPromptDocsCount} via REPAIR_PROMPT.md)`,
    ];
    if (causalEntries.length > 0 && cappedCausalUsd >= 0.01) {
      evParts.push(
        `linked to ${causalJoin?.uniqueFailedCallsCount ?? causalEntries.length} failed tool call(s)`
      );
    }

    docsRepairCandidate = {
      id: 'RX-DOCS-REPAIR',
      ruleIds: docRuleSet.length > 0 ? docRuleSet.slice(0, 4) : ['D-01'],
      title: 'Eliminate Stale Harness Rules & Failed Tool Retries',
      recoverableUsd: roundCents(cappedCausalUsd),
      action: actionSentence,
      evidence: evParts.join(' · '),
    };
    candidates.push(docsRepairCandidate);
  }

  // 6. Residual S-06 Error Spin Loops / >40-Turn Session Drag (not already attributed to Causal Doc Burn)
  if (residualS06Usd >= 0.01) {
    candidates.push({
      id: 'RX-S06-SPIN',
      ruleIds: ['S-06'],
      title: 'Break Error Spin Loops & Cap >40-Turn Sessions',
      recoverableUsd: roundCents(residualS06Usd),
      action: pureIdeExtensionScan
        ? 'Halt after 2 consecutive identical tool failures to inspect ground truth, and condense context or start a fresh task before exceeding 40 turns / 100k tokens.'
        : 'Halt after 2 consecutive identical tool failures to inspect ground truth, and run `/compact` or `/clear` before sessions exceed 40 turns / 100k context tokens.',
      evidence: `${rS06.occurrences} spin-loop / deep-session drag turn(s)`,
    });
  }

  // Sort strictly by recoverableUsd descending, breaking ties deterministically by priority order
  candidates.sort((a, b) => b.recoverableUsd - a.recoverableUsd);

  // Select up to Top 4 prescriptions; if docs have active findings, guarantee the Docs + REPAIR_PROMPT bridge occupies at least slot #4
  let selected = candidates.slice(0, 4);
  if (
    docsRepairCandidate &&
    docsFindings.length > 0 &&
    !selected.some((p) => p.id === 'RX-DOCS-REPAIR')
  ) {
    selected = [...candidates.slice(0, 3), docsRepairCandidate];
  }

  // Final strict cent-level cap against totalComputeApiEqUsd so rounded sum never exceeds total spend
  const maxTotalCents =
    session.matchedSessionsCount > 0 ? roundCents(session.totalComputeApiEqUsd) : 0;
  let runningCents = 0;
  for (const item of selected) {
    if (session.matchedSessionsCount === 0) {
      item.recoverableUsd = 0;
      continue;
    }
    const allowed = roundCents(Math.max(0, maxTotalCents - runningCents));
    if (item.recoverableUsd > allowed) {
      item.recoverableUsd = allowed;
    }
    runningCents = roundCents(runningCents + item.recoverableUsd);
  }

  // Re-sort selected in case capping adjusted relative order
  selected.sort((a, b) => b.recoverableUsd - a.recoverableUsd);

  const totalRecoverableUsd = roundCents(
    selected.reduce((acc, item) => acc + item.recoverableUsd, 0)
  );
  const includesCausalDocFailuresBeyondS06 =
    totalRecoverableUsd > roundCents(session.preventableWasteApiEqUsd);

  return {
    windowLabel,
    totalRecoverableUsd,
    includesCausalDocFailuresBeyondS06,
    autoFixableDocsCount,
    repairPromptDocsCount,
    prescriptions: selected,
  };
}

/**
 * Format the terminal `Actionable Quota Recovery Playbook` section.
 * Returns empty string `""` when `playbook.prescriptions.length === 0`.
 */
export function formatQuotaRecoveryPlaybook(playbook: QuotaRecoveryPlaybook): string {
  if (playbook.prescriptions.length === 0) return '';

  const headerSuffix =
    playbook.totalRecoverableUsd >= 0.01
      ? `Est. ~$${playbook.totalRecoverableUsd.toFixed(2)} / ${playbook.windowLabel} recoverable${
          playbook.includesCausalDocFailuresBeyondS06 ? ' incl. causal doc retries' : ''
        }`
      : '0-Token Static Remediation';

  const lines: string[] = [
    `\n=== Actionable Quota Recovery Playbook (${headerSuffix}) ===`,
  ];

  playbook.prescriptions.forEach((p, idx) => {
    const usdBadge =
      p.recoverableUsd >= 0.01 ? ` — ~$${p.recoverableUsd.toFixed(2)} / ${playbook.windowLabel}` : '';
    const rulesTag = `[${p.ruleIds.join('/')}]`;
    lines.push(`  ${idx + 1}. ${rulesTag} ${p.title}${usdBadge}`);
    lines.push(`     Why: ${p.evidence}`);
    lines.push(`     Fix: ${p.action}`);
  });

  return lines.join('\n');
}

/**
 * Render the exact 3-line read-only Pro Contract Bleeding Preview at the end of CLI output.
 * Strictly read-only counts (no L2 blocking ratchet or C-01..C-04 lexing in MIT L1),
 * `<100` cols per line (even on million-symbol monorepos), with evergreen pricing attribution URL.
 */
export function formatExposedContractTeaser(
  surface: ExposedContractSurface,
  options?: { docsFindingsCount?: number }
): string {
  const isCleanToday = options?.docsFindingsCount === 0;
  const recentCommits = Math.max(0, Math.floor(surface.recentCodeOnlyContractCommits ?? 0));
  const headerLine =
    recentCommits > 0
      ? isCleanToday
        ? `✓ L1 Clean Today · Pro Contract Preview: ${recentCommits}/20 recent src/schema commits w/ 0 doc edits`
        : `Pro Contract Preview: ${recentCommits}/20 recent src/schema commits w/ 0 doc edits (unguarded by L1)`
      : isCleanToday
        ? '✓ L1 Clean Today · Pro Contract Preview (read-only surface unguarded by L1)'
        : 'Pro Contract Preview (read-only contract surface unguarded by L1)';

  const expText = formatCompactSurfaceCount(surface.exportedSymbolsCount);
  const docSymText = formatCompactSurfaceCount(surface.docReferencedSymbolsCount);
  const envText = formatCompactSurfaceCount(surface.envVarsCount);
  const flagText = formatCompactSurfaceCount(surface.cliFlagsAndRoutesCount);
  const schemaText = formatCompactSurfaceCount(surface.typedSchemaFieldsCount);
  const mcpText = formatCompactSurfaceCount(surface.mcpServersCount ?? 0);
  const envLabel = `${envText} env ${surface.envVarsCount === 1 ? 'var' : 'vars'}`;
  return [
    headerLine,
    `Surface: ${expText} exports (${docSymText} in docs) · ${envLabel} · ${flagText} flags/routes · ${schemaText} schema · ${mcpText} MCP`,
    `Offline PR gate (1-time, $0/seat · \`init-ci\`): ${CANONICAL_SITE_URL}/?utm_source=cli_report#pricing`,
  ].join('\n');
}
