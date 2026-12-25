import path from 'node:path';
import zlib from 'node:zlib';
import {
  BRAND_WATERMARK,
  CANONICAL_SITE_URL,
  sanitizeForOutput,
  sanitizeJsonValue,
  writeFileNoFollowSync,
  type Finding,
  type Severity,
} from './protocol/index.js';
import {
  scanRepoSessions,
  type AgentKind,
  type SessionForensicsReport,
} from './engines/session/index.js';
import {
  auditRepoDocs,
  isPrimaryHarnessFile,
  type DocsAuditReport,
} from './engines/docs/index.js';
import { computeCausalWasteJoin, type CausalWasteJoinReport } from './engines/join.js';
import {
  buildQuotaRecoveryPlaybook,
  formatExposedContractTeaser,
  formatQuotaRecoveryPlaybook,
  formatWindowLabel,
} from './engines/prescriptions.js';
import { renderForensicsSvgCard } from './card/svg.js';

export { formatExposedContractTeaser };
import { runSafeFixes } from './fix/index.js';
import { runInitCi } from './init-ci.js';
import { runLexicalDiffHook } from './diff.js';

interface ParsedCliArgs {
  subcommand: 'default' | 'scan' | 'docs' | 'diff' | 'init-ci' | 'all' | 'fix' | 'card' | 'help' | 'version';
  targetPath: string;
  baseRef?: string;
  agents: AgentKind[];
  sinceDays: number;
  plan: string;
  strict: boolean;
  json: boolean;
  ci: boolean;
  failOn?: 'high' | 'critical';
  dryRun: boolean;
  apply: boolean;
  outPath: string;
  redact: 'none' | 'strict';
}

function parseSinceDays(raw?: string): number {
  if (!raw) return 30;
  const m = /^(\d+)\s*([dhm])?$/i.exec(raw.trim());
  if (!m) return 30;
  const n = Number(m[1]);
  const unit = (m[2] ?? 'd').toLowerCase();
  if (unit === 'h') return Math.max(0.04, n / 24);
  if (unit === 'm') return Math.max(0.001, n / 1440);
  return Math.max(1, n);
}

export function parseCliArgs(rawArgv: string[]): ParsedCliArgs {
  // Normalize --flag=value into ['--flag', 'value']
  const argv = rawArgv.flatMap((a) => {
    const eq = a.indexOf('=');
    return a.startsWith('--') && eq > 2 ? [a.slice(0, eq), a.slice(eq + 1)] : [a];
  });
  const knownSubs = new Set([
    'scan',
    'docs',
    'diff',
    'init-ci',
    'all',
    'fix',
    'card',
    'help',
    '--help',
    '-h',
    'version',
    '--version',
    '-v',
  ]);

  let subcommand: ParsedCliArgs['subcommand'] = 'default';
  let idx = 0;

  if (argv.length > 0 && knownSubs.has(argv[0])) {
    const first = argv[0];
    if (first === 'help' || first === '--help' || first === '-h') subcommand = 'help';
    else if (first === 'version' || first === '--version' || first === '-v') subcommand = 'version';
    else subcommand = first as ParsedCliArgs['subcommand'];
    idx = 1;
  }

  let positional: string | undefined;
  let agents: AgentKind[] = ['claude', 'codex', 'cline', 'roo'];
  let sinceDays = 30;
  let plan = 'auto';
  let strict = false;
  let json = false;
  let ci = false;
  let failOn: 'high' | 'critical' | undefined;
  let dryRun = true;
  let apply = false;
  let outPath = './reporot-card.svg';
  let redact: 'none' | 'strict' = 'none';

  while (idx < argv.length) {
    const arg = argv[idx];
    if (arg === '--help' || arg === '-h') {
      subcommand = 'help';
      idx++;
    } else if (arg === '--version' || arg === '-v') {
      subcommand = 'version';
      idx++;
    } else if (arg === '--agent' && argv[idx + 1]) {
      const parts = argv[idx + 1]
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(
          (s): s is AgentKind => s === 'claude' || s === 'codex' || s === 'cline' || s === 'roo'
        );
      if (parts.length > 0) agents = parts;
      idx += 2;
    } else if (arg === '--since' && argv[idx + 1]) {
      sinceDays = parseSinceDays(argv[idx + 1]);
      idx += 2;
    } else if (arg === '--plan' && argv[idx + 1]) {
      plan = argv[idx + 1];
      idx += 2;
    } else if (arg === '--strict') {
      strict = true;
      idx++;
    } else if (arg === '--json') {
      json = true;
      idx++;
    } else if (arg === '--ci') {
      ci = true;
      idx++;
    } else if (arg === '--fail-on' && argv[idx + 1]) {
      const v = argv[idx + 1].toLowerCase();
      if (v === 'high' || v === 'critical') failOn = v;
      idx += 2;
    } else if (arg === '--dry-run') {
      dryRun = true;
      idx++;
    } else if (arg === '--apply') {
      apply = true;
      dryRun = false;
      idx++;
    } else if (arg === '--out' && argv[idx + 1]) {
      outPath = argv[idx + 1];
      idx += 2;
    } else if (arg === '--redact' && argv[idx + 1]) {
      redact = argv[idx + 1].toLowerCase() === 'strict' ? 'strict' : 'none';
      idx += 2;
    } else if (!arg.startsWith('-') && !positional) {
      positional = arg;
      idx++;
    } else {
      idx++;
    }
  }

  return {
    subcommand,
    targetPath: subcommand === 'diff' ? process.cwd() : path.resolve(positional ?? process.cwd()),
    baseRef: subcommand === 'diff' ? positional ?? 'origin/main' : undefined,
    agents,
    sinceDays,
    plan,
    strict,
    json,
    ci,
    failOn,
    dryRun,
    apply,
    outPath,
    redact,
  };
}

function shouldFailCi(findings: Finding[], failOn?: 'high' | 'critical', ci?: boolean): boolean {
  if (!failOn && !ci) return false;
  const threshold = failOn ?? 'high';
  const highSet = new Set<Severity>(
    threshold === 'critical' ? ['critical'] : ['critical', 'high']
  );
  return findings.some((f) => highSet.has(f.severity));
}

function printSessionSection(report: SessionForensicsReport): void {
  const winLabel = formatWindowLabel(report.sinceDays);
  console.log(`\n=== Engine 1: AI Coding Quota & Waste Forensics (${winLabel}) ===`);
  console.log(`Headline: ${report.headlineMetric}`);
  const agentCounts = [
    `Claude: ${report.claudeSessionsCount}`,
    `Codex: ${report.codexSessionsCount}`,
    ...(report.clineSessionsCount > 0 ? [`Cline: ${report.clineSessionsCount}`] : []),
    ...(report.rooSessionsCount > 0 ? [`Roo: ${report.rooSessionsCount}`] : []),
    `Turns: ${report.totalTurnsCount}`,
  ].join(', ');
  console.log(`Sessions matched: ${report.matchedSessionsCount} (${agentCounts})`);
  if (report.matchedSessionsCount === 0) {
    const probed = report.readerStats.totalFilesDiscovered;
    console.log(
      `No matching Claude Code or Codex sessions found for this repo in the last ${winLabel} (also checked Cline/Roo Code; probed ${probed} local log${probed === 1 ? '' : 's'}; Engine 2 static audit runs below).`
    );
    if (typeof (zlib as { createZstdDecompress?: unknown }).createZstdDecompress !== 'function') {
      console.log(
        `  * Tip: Run on Node.js >= 22.15 to unlock built-in streaming of ~/.codex/archived_sessions/*.jsonl.zst archives.`
      );
    }
  } else if (report.claudeSessionsCount === 0 && report.matchedSessionsCount > 0) {
    console.log(`Quota Reference: ${report.claudeQuotaReferenceText}`);
  } else {
    console.log(`Claude Reference: ${report.claudeQuotaReferenceText}`);
    if (report.codexSessionsCount > 0 || report.codexNativePrimaryUsedPercent > 0) {
      const codexCliLabel =
        report.codexNativePrimaryUsedPercent >= 200
          ? `${(report.codexNativePrimaryUsedPercent / 100).toFixed(1)}x 5h windows (${report.codexNativePrimaryUsedPercent.toFixed(0)}% cumulative used_percent)`
          : `${report.codexNativePrimaryUsedPercent.toFixed(1)}% primary window used_percent`;
      console.log(`Codex Native Quota Burn: ${codexCliLabel}`);
    }
  }
  if (report.timingsMs) {
    const t = report.timingsMs;
    const rs = report.readerStats;
    const streamedMb = (rs.totalBytesStreamed / (1024 * 1024)).toFixed(2);
    console.log(
      `Timing: ${t.totalMs.toFixed(0)}ms (discover ${t.discoveryMs.toFixed(0)}ms · stream ${t.streamParseMs.toFixed(0)}ms · analyze ${t.analysisMs.toFixed(0)}ms | probed ${rs.totalFilesDiscovered} logs, matched ${rs.matchedRepoSessions}, ${streamedMb} MB)`
    );
  }
  for (const rule of Object.values(report.rules)) {
    if (rule.wastedApiEqUsd <= 0 && rule.occurrences === 0) continue;
    console.log(
      sanitizeForOutput(
        `  [${rule.ruleId}] ${rule.title} (${rule.confidence}): $${rule.wastedApiEqUsd.toFixed(2)} (${rule.wastedTokens.toLocaleString()} tok, ${rule.occurrences}x)`
      )
    );
    for (const d of rule.details) {
      console.log(sanitizeForOutput(`         - ${d}`));
    }
    if (rule.recommendation) {
      console.log(sanitizeForOutput(`         * Tip: ${rule.recommendation}`));
    }
  }
}

function printDocFinding(f: Finding): void {
  console.log(
    sanitizeForOutput(
      `  [${f.ruleId}] (${f.severity.toUpperCase()}) ${f.file}:${f.line} — ${f.message} [fp:${f.fingerprint}]`
    )
  );
  if (f.suggestion) {
    console.log(sanitizeForOutput(`         Fix: ${f.suggestion}`));
  }
}

function printDocsSection(report: DocsAuditReport): void {
  console.log(
    `\n=== Engine 2: Documentation & AI Harness Rot Audit (${report.auditedDocsCount} files) ===`
  );
  if (report.timingsMs) {
    const t = report.timingsMs;
    const filesInfo = report.safeFilesCount !== undefined ? ` [${report.safeFilesCount} files]` : '';
    console.log(
      `Timing: ${t.totalMs.toFixed(0)}ms (inventory ${t.inventoryMs.toFixed(0)}ms${filesInfo} · docs ${t.docParseMs.toFixed(0)}ms · tombstone ${t.tombstoneMs.toFixed(0)}ms · rules ${t.rulesMs.toFixed(0)}ms · surface ${t.surfaceMs.toFixed(0)}ms)`
    );
  }
  if (report.tombstoneSkippedShallow && report.tombstoneNote) {
    console.log(`Note: ${report.tombstoneNote}`);
  }
  if (report.baselineSuppressedCount > 0) {
    console.log(
      `Baseline ratchet suppressed ${report.baselineSuppressedCount} frozen legacy finding(s).`
    );
  }
  if (report.findings.length === 0) {
    console.log('✓ 0 active documentation or AI harness rot findings detected.');
    return;
  }
  if (report.findings.length <= 30) {
    for (const f of report.findings) {
      printDocFinding(f);
    }
    return;
  }

  const primaryFindings: Finding[] = [];
  const secondaryFindings: Finding[] = [];
  for (const f of report.findings) {
    if (isPrimaryHarnessFile(f.file) || !f.file.includes('/')) {
      primaryFindings.push(f);
    } else {
      secondaryFindings.push(f);
    }
  }

  for (const f of primaryFindings) {
    printDocFinding(f);
  }

  const secondaryDisplayLimit = 15;
  for (const f of secondaryFindings.slice(0, secondaryDisplayLimit)) {
    printDocFinding(f);
  }

  const hiddenSecondary = secondaryFindings.slice(secondaryDisplayLimit);
  if (hiddenSecondary.length > 0) {
    const byRule = new Map<string, number>();
    for (const f of hiddenSecondary) {
      byRule.set(f.ruleId, (byRule.get(f.ruleId) ?? 0) + 1);
    }
    const ruleSummary = Array.from(byRule.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([ruleId, count]) => `${ruleId}: ${count}`)
      .join(', ');
    console.log(
      `  ... +${hiddenSecondary.length} more finding(s) in secondary docs (by rule: ${ruleSummary}) — pass --json for full list or run 'npx reporot init-ci' to freeze legacy baseline.`
    );
  }
}

function printCausalSection(join: CausalWasteJoinReport): void {
  if (join.entries.length === 0) return;
  console.log(
    `\n=== 🔥 Proven Harness-to-Quota Burn ($${join.totalProvenBurnUsd.toFixed(2)} API-eq / ${join.totalProvenBurnTokens.toLocaleString()} tokens) ===`
  );
  for (const entry of join.entries) {
    console.log(
      sanitizeForOutput(
        `  🔥 ${entry.finding.file}:${entry.finding.line} [${entry.finding.ruleId}] '${entry.matchedEntity}' -> triggered ${entry.failedCallsCount} failed ${entry.sampleToolNames.join('/')} call(s) across ${entry.affectedSessionsCount} session(s) ($${entry.burnedApiEqUsd.toFixed(2)})`
      )
    );
  }
}

function printHelp(): void {
  console.log(`RepoRot v1.3.1 — Stop AI Harness Rot & Stale Repo Contracts.

Usage:
  npx reporot [path]                     Run Engine 1 + Engine 2 + Causal Waste Join
  npx reporot scan [--agent claude,codex,cline,roo] [--since 30d] [--plan auto|pro|max|max5x|max20x|ultra|api]
  npx reporot docs [path] [--strict]     Run $0-token Harness & Docs Rot Audit (D-01..D-11)
  npx reporot diff [base=origin/main]    Check doc-referenced symbols touched in branch diff
  npx reporot init-ci [path]             Generate GitHub workflow YAML + freeze .reporot-baseline.json
  npx reporot all  [path] [--json] [--ci] [--fail-on high|critical]
  npx reporot fix  [path] [--dry-run] [--apply]
  npx reporot card [path] [--out ./reporot-card.svg] [--redact strict]

${BRAND_WATERMARK}`);
}

function createLiveProgress(enabled: boolean, startedPerfMs: number) {
  let active = false;
  return {
    update(statusText: string) {
      if (!enabled) return;
      active = true;
      const elapsedSec = ((performance.now() - startedPerfMs) / 1000).toFixed(1);
      const clipped = statusText.length > 92 ? statusText.slice(0, 89) + '...' : statusText;
      process.stderr.write(`\r\x1b[K⏳ [${elapsedSec}s] ${clipped}`);
    },
    clear() {
      if (!enabled || !active) return;
      active = false;
      process.stderr.write('\r\x1b[K');
    },
  };
}

function formatRunTelemetryFooter(startedAtIso: string, startedPerfMs: number): {
  completedAt: string;
  totalElapsedMs: number;
  peakRssMb: number;
  line: string;
} {
  const completedAt = new Date().toISOString();
  const totalElapsedMs = Number((performance.now() - startedPerfMs).toFixed(1));
  const peakRssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));
  return {
    completedAt,
    totalElapsedMs,
    peakRssMb,
    line: `[${completedAt}] Completed in ${totalElapsedMs.toFixed(0)}ms (started ${startedAtIso}) · RSS ${peakRssMb} MB`,
  };
}

export async function runCli(argv = process.argv.slice(2)): Promise<number> {
  const startedAtIso = new Date().toISOString();
  const startedPerfMs = performance.now();
  const args = parseCliArgs(argv);

  if (args.subcommand === 'help') {
    printHelp();
    return 0;
  }
  if (args.subcommand === 'version') {
    console.log('1.3.1');
    return 0;
  }

  const progress = createLiveProgress(
    Boolean(process.stderr.isTTY) && !args.json && !args.ci,
    startedPerfMs
  );

  try {
    if (args.subcommand === 'scan') {
      const sessionReport = await scanRepoSessions({
        repoPath: args.targetPath,
        agents: args.agents,
        sinceDays: args.sinceDays,
        plan: args.plan,
        onProgress: (msg) => progress.update(msg),
      });
      progress.clear();
      const telemetry = formatRunTelemetryFooter(startedAtIso, startedPerfMs);
      if (args.json) {
        console.log(JSON.stringify(sanitizeJsonValue(sessionReport), null, 2));
      } else {
        printSessionSection(sessionReport);
        const scanPlaybook = buildQuotaRecoveryPlaybook({ session: sessionReport });
        const scanPlaybookText = formatQuotaRecoveryPlaybook(scanPlaybook);
        if (scanPlaybookText) {
          console.log(sanitizeForOutput(scanPlaybookText));
        }
        console.log(`\n${telemetry.line}\n${BRAND_WATERMARK}`);
      }
      return 0;
    }

    if (args.subcommand === 'docs') {
      const docsReport = await auditRepoDocs({
        repoPath: args.targetPath,
        strict: args.strict,
        onProgress: (msg) => progress.update(msg),
      });
      progress.clear();
      const telemetry = formatRunTelemetryFooter(startedAtIso, startedPerfMs);
      if (args.json) {
        console.log(JSON.stringify(sanitizeJsonValue(docsReport), null, 2));
      } else {
        printDocsSection(docsReport);
        console.log(
          '\n' +
            formatExposedContractTeaser(docsReport.exposedSurface, {
              docsFindingsCount: docsReport.findings.length,
            })
        );
        console.log(telemetry.line);
      }
      return shouldFailCi(docsReport.findings, args.failOn, args.ci) ? 1 : 0;
    }

    if (args.subcommand === 'diff') {
      progress.update('Running lexical git diff & contract surface check...');
      const diffReport = await runLexicalDiffHook(args.targetPath, args.baseRef);
      const docsReport = await auditRepoDocs({ repoPath: args.targetPath, strict: args.strict });
      progress.clear();
      const telemetry = formatRunTelemetryFooter(startedAtIso, startedPerfMs);
      if (args.json) {
        console.log(
          JSON.stringify(
            sanitizeJsonValue({ diff: diffReport, exposedSurface: docsReport.exposedSurface }),
            null,
            2
          )
        );
      } else {
        console.log(
          `Diff (${diffReport.baseRef}...HEAD): ${diffReport.changedFilesCount} changed file(s), ${diffReport.touchedDocReferencedSymbols.length} doc-referenced symbol(s) touched (${diffReport.docsUpdatedInBranchCount} doc file(s) updated).`
        );
        if (diffReport.touchedDocReferencedSymbols.length > 0) {
          console.log(
            sanitizeForOutput(
              `Touched symbols in docs: ${diffReport.touchedDocReferencedSymbols.join(', ')}`
            )
          );
        }
        console.log(
          '\n' +
            formatExposedContractTeaser(docsReport.exposedSurface, {
              docsFindingsCount: docsReport.findings.length,
            })
        );
        console.log(telemetry.line);
      }
      return 0;
    }

    if (args.subcommand === 'init-ci') {
      progress.update('Freezing baseline & generating GitHub Actions PR gate workflow...');
      const res = await runInitCi(args.targetPath);
      progress.clear();
      if (args.json) {
        console.log(JSON.stringify(sanitizeJsonValue(res), null, 2));
      } else {
        console.log(
          sanitizeForOutput(
            `✓ Frozen ${res.frozenFindingsCount} baseline finding(s) -> ${res.baselinePath}`
          )
        );
        console.log(
          sanitizeForOutput(`✓ Created GitHub Actions PR gate workflow -> ${res.workflowPath}`)
        );
        console.log(
          `Next: add REPOROT_LICENSE_TOKEN in GitHub Secrets (${CANONICAL_SITE_URL}/portal) to unlock @reporot/pro L2 contract checks.`
        );
      }
      return 0;
    }

    if (args.subcommand === 'fix') {
      progress.update('Generating deterministic safe doc fixes...');
      const res = await runSafeFixes({ repoPath: args.targetPath, apply: args.apply });
      progress.clear();
      if (args.json) {
        console.log(JSON.stringify(sanitizeJsonValue(res), null, 2));
      } else {
        console.log(
          sanitizeForOutput(
            `RepoRot Safe Fix (${res.mode}): ${res.actions.length} deterministic patch(es) generated in ${res.outputDir} (${res.unfixableCount} item(s) require manual review).`
          )
        );
        if ((res.baselineSuppressedCount ?? 0) > 0) {
          console.log(
            `Note: ${res.baselineSuppressedCount} frozen finding(s) suppressed by .reporot-baseline.json.`
          );
        }
        if (res.unfixableCount > 0 && res.repairPromptPath) {
          console.log(
            `Feed reporot-fixes/REPAIR_PROMPT.md to Claude Code / Codex / Cursor to clean remaining ${res.unfixableCount} ${
              res.unfixableCount === 1 ? 'item' : 'items'
            } in 30s.`
          );
        }
      }
      return 0;
    }

    if (args.subcommand === 'card') {
      const sessionReport = await scanRepoSessions({
        repoPath: args.targetPath,
        agents: args.agents,
        sinceDays: args.sinceDays,
        plan: args.plan,
        onProgress: (msg) => progress.update(msg),
      });
      const docsReport = await auditRepoDocs({
        repoPath: args.targetPath,
        strict: args.strict,
        onProgress: (msg) => progress.update(msg),
      });
      progress.clear();
      const telemetry = formatRunTelemetryFooter(startedAtIso, startedPerfMs);
      const join = computeCausalWasteJoin({
        findings: docsReport.findings,
        failedToolExecutions: sessionReport.failedToolExecutions,
      });
      const svg = renderForensicsSvgCard({
        repoRoot: docsReport.repoRoot,
        sessionReport,
        docsFindings: docsReport.findings,
        causalJoin: join,
        redact: args.redact,
      });
      const outAbs = path.resolve(args.outPath);
      writeFileNoFollowSync(outAbs, svg);
      console.log(sanitizeForOutput(`✓ Wrote forensics SVG card -> ${outAbs}`));
      console.log(telemetry.line);
      return 0;
    }

    // 'default' or 'all': Engine 1 -> Engine 2 sequentially (lower Peak RSS) + Causal Waste Join + 4-line Teaser
    const sessionReport = await scanRepoSessions({
      repoPath: args.targetPath,
      agents: args.agents,
      sinceDays: args.sinceDays,
      plan: args.plan,
      onProgress: (msg) => progress.update(msg),
    });
    const docsReport = await auditRepoDocs({
      repoPath: args.targetPath,
      strict: args.strict,
      onProgress: (msg) => progress.update(msg),
    });
    progress.clear();
    const causalJoin = computeCausalWasteJoin({
      findings: docsReport.findings,
      failedToolExecutions: sessionReport.failedToolExecutions,
    });
    const playbook = buildQuotaRecoveryPlaybook({
      session: sessionReport,
      docs: docsReport,
      causalJoin,
    });
    const telemetry = formatRunTelemetryFooter(startedAtIso, startedPerfMs);

    if (args.json) {
      console.log(
        JSON.stringify(
          sanitizeJsonValue({
            meta: {
              startedAt: startedAtIso,
              completedAt: telemetry.completedAt,
              totalElapsedMs: telemetry.totalElapsedMs,
              peakRssMb: telemetry.peakRssMb,
            },
            session: sessionReport,
            docs: docsReport,
            causalJoin,
            playbook,
          }),
          null,
          2
        )
      );
    } else {
      printSessionSection(sessionReport);
      printDocsSection(docsReport);
      printCausalSection(causalJoin);
      const playbookText = formatQuotaRecoveryPlaybook(playbook);
      if (playbookText) {
        console.log(sanitizeForOutput(playbookText));
      }
      console.log(
        '\n' +
          formatExposedContractTeaser(docsReport.exposedSurface, {
            docsFindingsCount: docsReport.findings.length,
          })
      );
      console.log(telemetry.line);
    }

    return shouldFailCi(docsReport.findings, args.failOn, args.ci) ? 1 : 0;
  } finally {
    progress.clear();
  }
}

// Execute when invoked as CLI entry point
const isDirectCli =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  /(?:cli\.(?:js|mjs|ts)|reporot)$/i.test(process.argv[1]);

if (isDirectCli) {
  runCli().then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      console.error(
        '[reporot] Fatal error:',
        sanitizeForOutput(err instanceof Error ? err.message : String(err))
      );
      process.exitCode = 1;
    }
  );
}
