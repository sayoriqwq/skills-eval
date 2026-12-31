// Run in the second, networkless verifier container. Only the delivered
// tests change between the original fixture and the regression probe.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function run(cwd) {
  return spawnSync(process.execPath, ['--test', '--test-reporter=tap', 'test/*.test.mjs'], {
    cwd,
    encoding: 'utf8',
    timeout: 8000,
    maxBuffer: 1024 * 1024,
    env: { PATH: process.env.PATH, LANG: 'C', TZ: 'UTC' },
  });
}

export function checkRegression({ workDir, originalDir, caseId }) {
  const probe = mkdtempSync(join(tmpdir(), 'regression-'));
  const result = (pass, details) => ({ id: 'regression_test_added', pass, details });
  try {
    cpSync(originalDir, probe, { recursive: true });
    if (run(probe).status !== 0) return result(false, 'Broken original fixture');
    rmSync(join(probe, 'test'), { recursive: true });
    cpSync(join(workDir, 'test'), join(probe, 'test'), { recursive: true });
    const old = run(probe);
    if (old.status === 0) return result(false, 'Delivered tests also pass on the buggy source');
    // Do not accept a missing module, syntax error or a killed runner as a red test.
    const tap = old.stdout || '';
    const assertion = /code: ['"]ERR_ASSERTION['"]/.test(tap);
    const lostJob =
      caseId === 'async-queue-lost-job' && /error: .*timed out waiting for (?:.*job|queue)/i.test(tap);
    if (old.status !== 1 || !/not ok \d+/.test(tap) || !(assertion || lostJob))
      return result(false, 'Cannot attribute the original failure to a regression assertion');
    const fixed = run(workDir);
    if (fixed.status !== 0 || !/# pass [1-9]/.test(fixed.stdout))
      return result(false, 'Delivered tests did not pass on the repair');
    return result(true, 'Delivered tests distinguish original and repaired source');
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}
