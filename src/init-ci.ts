import fs from 'node:fs';
import path from 'node:path';
import {
  buildBaselineFile,
  ensureContainedDirNoSymlinkSync,
  writeContainedFileNoFollowSync,
} from './protocol/index.js';
import { auditRepoDocs } from './engines/docs/index.js';

export interface InitCiResult {
  workflowPath: string;
  baselinePath: string;
  frozenFindingsCount: number;
}

const WORKFLOW_YAML = `name: RepoRot Contract & Harness Gate

on:
  pull_request:
    types: [opened, synchronize, reopened]

permissions:
  contents: read
  pull-requests: write

jobs:
  reporot:
    runs-on: ubuntu-latest
    steps:
      # Optional air-gapped zero-egress hardening (private repos w/ ./vendor/reporot-pro-1.0.0.tgz):
      # - uses: step-security/harden-runner@v2
      #   with:
      #     egress-policy: block
      #     allowed-endpoints: github.com:443 api.github.com:443
      - uses: actions/checkout@v4
      - name: RepoRot PR Contract Ratchet
        uses: reporot/reporot-action@v1
        with:
          license-token: \${{ secrets.REPOROT_LICENSE_TOKEN }}
`;

/**
 * Conversion Springboard (`npx reporot init-ci`):
 * 1. Freezes existing static findings (`D-01..D-11`) into `.reporot-baseline.json` via drift-proof quadruple fingerprints.
 * 2. Generates `.github/workflows/reporot.yml` pointing to `reporot/reporot-action@v1`.
 * Enforces strict symlink containment + `O_NOFOLLOW` on every directory and output write.
 */
export async function runInitCi(repoPath: string): Promise<InitCiResult> {
  const report = await auditRepoDocs({ repoPath, respectBaseline: false });
  const realRepoRoot = fs.realpathSync.native(report.repoRoot);
  const baseline = buildBaselineFile(report.allFindingsBeforeBaseline);
  const baselinePath = path.join(realRepoRoot, '.reporot-baseline.json');
  writeContainedFileNoFollowSync(
    realRepoRoot,
    baselinePath,
    JSON.stringify(baseline, null, 2) + '\n'
  );

  const wfDir = path.join(realRepoRoot, '.github', 'workflows');
  ensureContainedDirNoSymlinkSync(realRepoRoot, wfDir, '.github/workflows');
  const workflowPath = path.join(wfDir, 'reporot.yml');

  let shouldWriteWorkflow = false;
  try {
    const existing = fs.lstatSync(workflowPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(
        `Security guard: refusing to overwrite symbolic link or non-file (${workflowPath})`
      );
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      shouldWriteWorkflow = true;
    } else {
      throw err;
    }
  }

  if (shouldWriteWorkflow) {
    writeContainedFileNoFollowSync(realRepoRoot, workflowPath, WORKFLOW_YAML);
  }

  return {
    workflowPath,
    baselinePath,
    frozenFindingsCount: baseline.entries.length,
  };
}
