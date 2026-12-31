#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { checkRegression } from './regression.mjs';
import { pathToFileURL } from 'node:url';

const WORK_DIR = '/work';
const OUT_DIR = '/out';
const VERIFIER_DIR = '/verifier';

async function main() {
  for (const entry of fs.readdirSync(WORK_DIR)) {
    fs.rmSync(path.join(WORK_DIR, entry), { recursive: true, force: true });
  }

  const archivePath = path.join(OUT_DIR, 'work.tar.gz');
  if (fs.existsSync(archivePath)) {
    execFileSync('tar', ['-xzf', archivePath, '-C', WORK_DIR], { stdio: 'inherit' });
  }

  const verifierEntry = path.join(VERIFIER_DIR, 'verify.mjs');
  if (!fs.existsSync(verifierEntry)) {
    fs.writeFileSync(
      path.join(OUT_DIR, 'verify.json'),
      JSON.stringify({ passed: false, skipped: true, error: 'No verify.mjs provided', checks: [] }, null, 2)
    );
    return;
  }

  const mod = await import(pathToFileURL(verifierEntry).href);
  const verifyFn = mod.default || mod.verify;
  if (typeof verifyFn !== 'function') {
    throw new Error('verifier/verify.mjs must export a default or named `verify` function');
  }

  const context = {
    workDir: WORK_DIR,
    outDir: OUT_DIR,
    verifierDir: VERIFIER_DIR,
    caseId: process.env.EVAL_CASE_ID || '',
    meta: fs.existsSync(path.join(OUT_DIR, 'meta.json'))
      ? JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'meta.json'), 'utf8'))
      : {},
    diffPatch: fs.existsSync(path.join(OUT_DIR, 'diff.patch'))
      ? fs.readFileSync(path.join(OUT_DIR, 'diff.patch'), 'utf8')
      : '',
    eventsPath: path.join(OUT_DIR, 'pi-events.jsonl'),
  };

  const result = await verifyFn({
    ...context,
    checkRegression: () => checkRegression({ ...context, originalDir: '/original/repo' }),
  });
  fs.writeFileSync(path.join(OUT_DIR, 'verify.json'), JSON.stringify(result, null, 2));
}

main().catch((err) => {
  fs.writeFileSync(
    path.join(OUT_DIR, 'verify.json'),
    JSON.stringify(
      {
        passed: false,
        error: err instanceof Error ? err.stack || err.message : String(err),
        checks: [],
      },
      null,
      2
    )
  );
  process.exit(1);
});
