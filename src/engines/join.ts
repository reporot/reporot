import { toPosixRelPath, type Finding } from '../protocol/index.js';
import type { FailedToolExecution } from './session/forensics.js';

export interface ProvenCausalBurnEntry {
  finding: Finding;
  matchedEntity: string;
  failedCallsCount: number;
  affectedSessionsCount: number;
  burnedTokens: number;
  burnedApiEqUsd: number;
  sampleToolNames: string[];
}

export interface CausalWasteJoinReport {
  entries: ProvenCausalBurnEntry[];
  totalProvenBurnTokens: number;
  totalProvenBurnUsd: number;
  /** Per-turn budget-deduplicated causal USD (excludes S-01..S-05 spend already allocated on the same turn). */
  dedupedProvenBurnUsd?: number;
  /** Exact S-06 spin-loop USD already allocated on the matched causal error turns. */
  overlappingS06BurnUsd?: number;
  uniqueFailedCallsCount: number;
}

/**
 * Causal Waste Join (v3.2 Spec 2.1.5 & v3.1 Blueprint 2.2.B):
 * Intersects Engine 1 `is_error === true` failed `Bash` / `Read` / `Edit` tool calls
 * (across the repo and all its worktrees) with Engine 2 `D-01` / `D-02` / `D-07a` findings
 * to produce `Proven Harness-to-Quota Burn` forensic proof.
 */
export function computeCausalWasteJoin(params: {
  findings: Finding[];
  failedToolExecutions: FailedToolExecution[];
}): CausalWasteJoinReport {
  const { findings, failedToolExecutions } = params;
  if (findings.length === 0 || failedToolExecutions.length === 0) {
    return {
      entries: [],
      totalProvenBurnTokens: 0,
      totalProvenBurnUsd: 0,
      dedupedProvenBurnUsd: 0,
      overlappingS06BurnUsd: 0,
      uniqueFailedCallsCount: 0,
    };
  }

  const entries: ProvenCausalBurnEntry[] = [];
  const uniqueMatchedFailures = new Set<FailedToolExecution>();

  for (const f of findings) {
    if (f.ruleId !== 'D-01' && f.ruleId !== 'D-02' && f.ruleId !== 'D-07a') continue;

    let rawTarget = f.entity;
    let kind: 'script' | 'path' | 'symbol' = 'path';
    if (rawTarget.startsWith('script:')) {
      kind = 'script';
      rawTarget = rawTarget.slice('script:'.length);
    } else if (rawTarget.startsWith('path:')) {
      kind = 'path';
      rawTarget = toPosixRelPath(rawTarget.slice('path:'.length));
    } else if (rawTarget.startsWith('link:')) {
      kind = 'path';
      rawTarget = toPosixRelPath(rawTarget.slice('link:'.length));
    } else if (rawTarget.startsWith('symbol:')) {
      kind = 'symbol';
      rawTarget = rawTarget.slice('symbol:'.length);
    }

    if (!rawTarget) continue;

    const matchedFailures: FailedToolExecution[] = [];
    for (const err of failedToolExecutions) {
      const cmd = err.command ?? '';
      const fp = err.filePath ? toPosixRelPath(err.filePath) : '';
      const snip = err.errorSnippet ?? '';

      if (kind === 'script') {
        // Match npm/pnpm/yarn/bun script invocation in failed Bash command
        const escaped = rawTarget.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const scriptCmdRe = new RegExp(`\\b(?:npm|pnpm|yarn|bun)\\b[^;&|]*\\b${escaped}\\b`);
        if (scriptCmdRe.test(cmd)) {
          matchedFailures.push(err);
        }
      } else if (kind === 'path') {
        if (
          (fp && (fp === rawTarget || fp.endsWith(`/${rawTarget}`))) ||
          (cmd && cmd.includes(rawTarget)) ||
          (snip && snip.includes(rawTarget))
        ) {
          matchedFailures.push(err);
        }
      } else if (kind === 'symbol') {
        if (
          (cmd && cmd.includes(rawTarget)) ||
          (snip && snip.includes(rawTarget))
        ) {
          matchedFailures.push(err);
        }
      }
    }

    if (matchedFailures.length > 0) {
      const sessionSet = new Set(matchedFailures.map((m) => m.sessionId));
      const toolSet = new Set(matchedFailures.map((m) => m.toolName));
      const burnedTokens = matchedFailures.reduce((acc, m) => acc + m.wastedTokens, 0);
      const burnedUsd = matchedFailures.reduce((acc, m) => acc + m.wastedUsd, 0);

      for (const m of matchedFailures) {
        uniqueMatchedFailures.add(m);
      }

      entries.push({
        finding: f,
        matchedEntity: rawTarget,
        failedCallsCount: matchedFailures.length,
        affectedSessionsCount: sessionSet.size,
        burnedTokens,
        burnedApiEqUsd: Number(burnedUsd.toFixed(4)),
        sampleToolNames: Array.from(toolSet),
      });
    }
  }

  let totalProvenBurnTokens = 0;
  let totalProvenBurnUsd = 0;
  let dedupedProvenBurnUsd = 0;
  let overlappingS06BurnUsd = 0;
  for (const m of uniqueMatchedFailures) {
    totalProvenBurnTokens += m.wastedTokens;
    totalProvenBurnUsd += m.wastedUsd;
    dedupedProvenBurnUsd += m.residualTurnUsd ?? m.wastedUsd;
    overlappingS06BurnUsd += m.s06AttributedUsd ?? 0;
  }

  entries.sort((a, b) => b.burnedApiEqUsd - a.burnedApiEqUsd);

  return {
    entries,
    totalProvenBurnTokens,
    totalProvenBurnUsd: Number(totalProvenBurnUsd.toFixed(4)),
    dedupedProvenBurnUsd: Number(dedupedProvenBurnUsd.toFixed(4)),
    overlappingS06BurnUsd: Number(overlappingS06BurnUsd.toFixed(4)),
    uniqueFailedCallsCount: uniqueMatchedFailures.size,
  };
}
