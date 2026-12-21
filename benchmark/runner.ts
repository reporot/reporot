import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  auditRepoDocs,
  buildBaselineFile,
  filterFindingsByBaseline,
  type BaselineFile,
  type Finding,
} from '../dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface BenchmarkCaseSpec {
  id: string;
  title: string;
  kind: 'positive' | 'negative' | 'ratchet';
  layer: 'L1' | 'L2' | 'control';
  expectedRules: string[];
  expectedDocFile: string;
  notes?: string;
}

export interface BenchmarkManifest {
  schemaVersion: 1;
  cases: BenchmarkCaseSpec[];
}

export interface ProBenchmarkAdapter {
  runProOnGitRepo(params: {
    repoPath: string;
    baseRef: string;
    baselineOverride?: BaselineFile | null;
  }): Promise<{ findings: Finding[]; elapsedMs: number }>;
}

export interface LayerMetrics {
  tp: number;
  fp: number;
  fn: number;
  tn: number;
  negativeFp: number;
  precisionPct: number;
  recallPct: number;
  ratchetPassed: boolean;
  maxCaseElapsedMs: number;
  failures: string[];
}

export interface BenchmarkSuiteResult {
  totalCases: number;
  l1: LayerMetrics;
  l2?: LayerMetrics;
  recallGainPct?: number;
}

function copyDirRecursiveSync(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursiveSync(s, d);
    } else if (entry.isFile()) {
      fs.copyFileSync(s, d);
    }
  }
}

function clearWorktreeExceptGit(repoDir: string): void {
  for (const entry of fs.readdirSync(repoDir)) {
    if (entry === '.git') continue;
    fs.rmSync(path.join(repoDir, entry), { recursive: true, force: true });
  }
}

/**
 * Materialize a clean 2-commit temporary Git repository (`base` -> `HEAD`) so both
 * `git log --min-parents=1` (`D-02`) and `git diff base...HEAD` (`C-01..C-04`) run realistically.
 */
function buildTempTwoCommitRepo(caseDir: string): { tempRepoDir: string; cleanup: () => void } {
  const rawTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reporot-bench-'));
  const tempRepoDir = fs.realpathSync.native(rawTmp);
  const baseDir = path.join(caseDir, 'base');
  const headDir = path.join(caseDir, 'head');

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Benchmark',
    GIT_AUTHOR_EMAIL: 'bench@reporot.com',
    GIT_COMMITTER_NAME: 'Benchmark',
    GIT_COMMITTER_EMAIL: 'bench@reporot.com',
    GIT_CONFIG_NOSYSTEM: '1',
  };

  const git = (args: string[]) =>
    execFileSync('git', args, {
      cwd: tempRepoDir,
      env: gitEnv,
      stdio: 'pipe',
      timeout: 8000,
    });

  git(['init', '-b', 'main']);
  git(['config', '--local', 'commit.gpgsign', 'false']);

  copyDirRecursiveSync(baseDir, tempRepoDir);
  git(['add', '-A']);
  git(['commit', '--allow-empty', '-m', 'chore: base snapshot']);

  clearWorktreeExceptGit(tempRepoDir);
  copyDirRecursiveSync(headDir, tempRepoDir);
  git(['add', '-A']);
  git(['commit', '--allow-empty', '-m', 'feat: head snapshot']);

  return {
    tempRepoDir,
    cleanup: () => {
      fs.rmSync(tempRepoDir, { recursive: true, force: true });
    },
  };
}

function evaluateCaseFindings(
  spec: BenchmarkCaseSpec,
  findings: Finding[],
  metrics: LayerMetrics,
  enforceLayerOnly: 'L1' | 'ALL'
): void {
  if (spec.kind === 'negative') {
    if (findings.length === 0) {
      metrics.tn++;
    } else {
      metrics.fp += findings.length;
      metrics.negativeFp += findings.length;
      metrics.failures.push(
        `[${spec.id}] Expected 0 findings on negative control, got ${findings.length}: ${findings
          .map((f) => `${f.ruleId}@${f.file}:${f.line}(${f.entity})`)
          .join(', ')}`
      );
    }
    return;
  }

  if (spec.kind === 'positive') {
    const expectedSet = new Set(spec.expectedRules);
    let matchedExpected = false;

    for (const f of findings) {
      if (expectedSet.has(f.ruleId) && f.file === spec.expectedDocFile) {
        matchedExpected = true;
      } else {
        metrics.fp++;
        metrics.failures.push(
          `[${spec.id}] Unexpected extra finding: ${f.ruleId}@${f.file}:${f.line} (${f.entity})`
        );
      }
    }

    if (matchedExpected) {
      metrics.tp++;
    } else {
      metrics.fn++;
      if (enforceLayerOnly === 'ALL' || spec.layer === 'L1') {
        metrics.failures.push(
          `[${spec.id}] Missed expected ${spec.expectedRules.join(',')} in ${spec.expectedDocFile}`
        );
      }
    }
  }
}

function finalizeLayerMetrics(m: LayerMetrics): void {
  const denomP = m.tp + m.fp;
  const denomR = m.tp + m.fn;
  m.precisionPct = denomP > 0 ? Number(((m.tp / denomP) * 100).toFixed(2)) : 100;
  m.recallPct = denomR > 0 ? Number(((m.tp / denomR) * 100).toFixed(2)) : 0;
}

export async function evaluateGoldenBenchmark(options?: {
  proAdapter?: ProBenchmarkAdapter;
}): Promise<BenchmarkSuiteResult> {
  const manifestPath = path.join(__dirname, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as BenchmarkManifest;
  const casesRoot = path.join(__dirname, 'cases');

  const l1: LayerMetrics = {
    tp: 0,
    fp: 0,
    fn: 0,
    tn: 0,
    negativeFp: 0,
    precisionPct: 0,
    recallPct: 0,
    ratchetPassed: true,
    maxCaseElapsedMs: 0,
    failures: [],
  };

  const l2: LayerMetrics | undefined = options?.proAdapter
    ? {
        tp: 0,
        fp: 0,
        fn: 0,
        tn: 0,
        negativeFp: 0,
        precisionPct: 0,
        recallPct: 0,
        ratchetPassed: true,
        maxCaseElapsedMs: 0,
        failures: [],
      }
    : undefined;

  for (const spec of manifest.cases) {
    const caseDir = path.join(casesRoot, spec.id);
    const { tempRepoDir, cleanup } = buildTempTwoCommitRepo(caseDir);

    try {
      if (spec.kind === 'ratchet') {
        // Freeze baseline on base/ directory, then evaluate head/ after +110 top lines inserted!
        const baseReport = await auditRepoDocs({
          repoPath: path.join(caseDir, 'base'),
          respectBaseline: false,
        });
        const baseline = buildBaselineFile(baseReport.allFindingsBeforeBaseline);
        const headReport = await auditRepoDocs({
          repoPath: tempRepoDir,
          respectBaseline: false,
        });
        const { active } = filterFindingsByBaseline(headReport.allFindingsBeforeBaseline, baseline);
        if (baseReport.allFindingsBeforeBaseline.length === 0 || active.length !== 0) {
          l1.ratchetPassed = false;
          l1.failures.push(
            `[${spec.id}] Ratchet drift failure: base=${baseReport.allFindingsBeforeBaseline.length}, activeAfterTopInsert=${active.length}`
          );
        }
        if (l2 && options?.proAdapter) {
          const proRes = await options.proAdapter.runProOnGitRepo({
            repoPath: tempRepoDir,
            baseRef: 'HEAD~1',
            baselineOverride: baseline,
          });
          if (proRes.findings.length !== 0) {
            l2.ratchetPassed = false;
            l2.failures.push(
              `[${spec.id}] L2 Ratchet drift failure: active=${proRes.findings.length}`
            );
          }
        }
        continue;
      }

      const t0 = performance.now();
      const l1Report = await auditRepoDocs({ repoPath: tempRepoDir, respectBaseline: true });
      const l1Ms = performance.now() - t0;
      if (l1Ms > l1.maxCaseElapsedMs) l1.maxCaseElapsedMs = Number(l1Ms.toFixed(2));

      evaluateCaseFindings(spec, l1Report.findings, l1, 'L1');

      if (l2 && options?.proAdapter) {
        const proRes = await options.proAdapter.runProOnGitRepo({
          repoPath: tempRepoDir,
          baseRef: 'HEAD~1',
        });
        if (proRes.elapsedMs > l2.maxCaseElapsedMs) {
          l2.maxCaseElapsedMs = proRes.elapsedMs;
        }
        evaluateCaseFindings(spec, proRes.findings, l2, 'ALL');
      }
    } finally {
      cleanup();
    }
  }

  finalizeLayerMetrics(l1);
  let recallGainPct: number | undefined;
  if (l2) {
    finalizeLayerMetrics(l2);
    recallGainPct = Number((l2.recallPct - l1.recallPct).toFixed(2));
  }

  return {
    totalCases: manifest.cases.length,
    l1,
    l2,
    recallGainPct,
  };
}

async function loadOptionalProAdapterFromEnv(): Promise<ProBenchmarkAdapter | undefined> {
  const proEntry = process.env.REPOROT_PRO_ENTRY;
  if (!proEntry) return undefined;
  const modUrl = pathToFileURL(path.resolve(proEntry)).href;
  const mod = (await import(modUrl)) as {
    runProRepoAudit: (opts: {
      repoPath: string;
      baseRef?: string;
      baselineOverride?: BaselineFile | null;
    }) => Promise<{ findings: Finding[]; elapsedMs: number }>;
  };
  return {
    async runProOnGitRepo({ repoPath, baseRef, baselineOverride }) {
      return mod.runProRepoAudit({ repoPath, baseRef, baselineOverride });
    },
  };
}

const isDirectMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectMain) {
  (async () => {
    const proAdapter = await loadOptionalProAdapterFromEnv();
    const res = await evaluateGoldenBenchmark({ proAdapter });

    console.log(`\n=== RepoRot Golden Benchmark (${res.totalCases} cases) ===`);
    console.log(
      `L1 (Default-ON): Precision=${res.l1.precisionPct}% | Recall=${res.l1.recallPct}% | Negative_FP=${res.l1.negativeFp} | Ratchet=${res.l1.ratchetPassed ? 'PASS' : 'FAIL'} (TP=${res.l1.tp}, FP=${res.l1.fp}, FN=${res.l1.fn}, TN=${res.l1.tn})`
    );
    if (res.l1.failures.length > 0) {
      for (const f of res.l1.failures) console.error('  L1 FAIL:', f);
    }

    let failedGate =
      res.totalCases < 24 ||
      res.l1.precisionPct < 92 ||
      res.l1.negativeFp !== 0 ||
      !res.l1.ratchetPassed ||
      res.l1.failures.length > 0;

    if (res.l2) {
      console.log(
        `L2 (Pro Gate)  : Precision=${res.l2.precisionPct}% | Recall=${res.l2.recallPct}% | Negative_FP=${res.l2.negativeFp} | Ratchet=${res.l2.ratchetPassed ? 'PASS' : 'FAIL'} | Recall Gain=+${res.recallGainPct}% (TP=${res.l2.tp}, FP=${res.l2.fp}, FN=${res.l2.fn}, TN=${res.l2.tn})`
      );
      if (res.l2.failures.length > 0) {
        for (const f of res.l2.failures) console.error('  L2 FAIL:', f);
      }
      if (
        res.l2.precisionPct < 92 ||
        res.l2.negativeFp !== 0 ||
        !res.l2.ratchetPassed ||
        (res.recallGainPct ?? 0) < 25 ||
        res.l2.failures.length > 0
      ) {
        failedGate = true;
      }
    }

    if (failedGate) {
      console.error('\n❌ Golden Benchmark Gate FAILED.');
      process.exitCode = 1;
    } else {
      console.log('\n✅ Golden Benchmark Hard Gate PASSED.');
    }
  })();
}
