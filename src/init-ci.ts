import fs from 'node:fs';
import path from 'node:path';
import { buildBaselineFile } from './protocol/index.js';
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
      - uses: actions/checkout@v4
      - name: RepoRot PR Contract Ratchet
        uses: reporot/reporot-action@v1
        with:
          license-token: \${{ secrets.REPOROT_LICENSE_TOKEN }}
`;

/**
 * `<60 LoC` Conversion Springboard (`npx reporot init-ci`):
 * 1. Freezes existing static findings (`D-01..D-11`) into `.reporot-baseline.json` via drift-proof quadruple fingerprints.
 * 2. Generates `.github/workflows/reporot.yml` pointing to `reporot/reporot-action@v1`.
 */
export async function runInitCi(repoPath: string): Promise<InitCiResult> {
  const report = await auditRepoDocs({ repoPath, respectBaseline: false });
  const baseline = buildBaselineFile(report.allFindingsBeforeBaseline);
  const baselinePath = path.join(report.repoRoot, '.reporot-baseline.json');
  fs.writeFileSync(baselinePath, JSON.stringify(baseline, null, 2) + '\n', 'utf8');

  const wfDir = path.join(report.repoRoot, '.github', 'workflows');
  fs.mkdirSync(wfDir, { recursive: true });
  const workflowPath = path.join(wfDir, 'reporot.yml');
  if (!fs.existsSync(workflowPath)) {
    fs.writeFileSync(workflowPath, WORKFLOW_YAML, 'utf8');
  }

  return {
    workflowPath,
    baselinePath,
    frozenFindingsCount: baseline.entries.length,
  };
}
