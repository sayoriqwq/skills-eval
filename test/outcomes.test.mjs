import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { invocationVariants, parseSkillFrontmatter } from '../dist/lib/skill-resolver.js';
import { buildPromptfooConfig, loadSuite } from '../dist/lib/matrix-gen.js';
import { checkVerifierPassed } from '../dist/assertions/deterministic.js';
import { checkRegression } from '../docker/regression.mjs';
import { prepareAuthSnapshot } from '../dist/lib/auth-snapshot.js';
import verifyGit from '../suites/skills/compass-git-closeout/verifier/verify.mjs';
import verifyShop from '../suites/skills/compass-verification/verifier/verify.mjs';
import verifyBilling from '../suites/skills/diagnosing-bugs/verifiers/month-end-proration/verify.mjs';
import verifyQueue from '../suites/skills/diagnosing-bugs/verifiers/async-queue-lost-job/verify.mjs';

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'eval-control-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Pi exposure varies only the policy and explicit invocation prefix', (t) => {
  const dir = tmp(t);
  const body = '# Try\nKeep me intact.\n';
  const source = join(dir, 'example');
  mkdirSync(source);
  const md = '---\nname: example\ndescription: Check outcomes\ndisable-model-invocation: true\n---\n' + body;
  writeFileSync(join(source, 'SKILL.md'), md);
  const [off, auto, manual] = invocationVariants(source, join(dir, 'inputs'));
  assert.equal(off.skills, manual.skills);
  assert.equal(manual.invocation, 'manual');
  assert.equal(off.invocation, 'raw');
  for (const v of [off, auto, manual]) {
    const file = join(v.skills, 'SKILL.md');
    assert.equal(parseSkillFrontmatter(file).disableModelInvocation, v !== auto);
    assert.equal(readFileSync(file, 'utf8').split('---\n').pop(), body);
  }
  assert.equal(readFileSync(join(source, 'SKILL.md'), 'utf8'), md);
  for (const suite of ['compass-git-closeout', 'compass-verification']) {
    const opts = {
      projectRoot: process.cwd(),
      suiteDir: resolve('suites/skills', suite),
      variants: [off, auto, manual],
      models: [{ model: 'openai-codex/gpt-6.3-astra' }],
    };
    const cfg = buildPromptfooConfig(opts);
    assert.ok(cfg.providers.every((v) => v.config.contextFiles));
    assert.equal(cfg.tests.length, 3);
    assert.ok(cfg.tests.every((item) => !item.vars.invocation && !item.vars.prompt.includes(suite)));
  }
  const { cases } = loadSuite('suites/skills/diagnosing-bugs');
  assert.ok(
    cases.every((c) => !c.assert.some((a) => ['repro-before-edit', 'redacted-secrets'].includes(a.type)))
  );
});

test('subscription test receives only its selected provider', (t) => {
  const dir = tmp(t);
  for (const file of ['auth.json', 'models-store.json', 'models.json']) {
    const providers = { other: { token: 'fixture' }, 'openai-codex': { id: 'local' } };
    writeFileSync(join(dir, file), JSON.stringify(file === 'models.json' ? { providers } : providers));
  }
  const out = prepareAuthSnapshot({
    hostPiAgentDir: dir,
    model: 'openai-codex/gpt-6.3-astra',
    skipPreflight: true,
    snapshotDir: join(dir, 'out'),
  });
  for (const file of ['auth.json', 'models-store.json', 'models.json']) {
    const content = readFileSync(join(out, file), 'utf8');
    assert.ok(!content.includes('other') && content.includes('openai-codex'));
  }
});

test('queue probe enqueues during processing even when the first batch starts late', async (t) => {
  const source = readFileSync('suites/skills/diagnosing-bugs/fixtures/async-queue-lost-job/repo/src/job-queue.mjs', 'utf8');
  for (const fixed of [false, true]) {
    const workDir = tmp(t);
    mkdirSync(join(workDir, 'src'));
    const delayed = source.replace('void this.flush();', 'setTimeout(() => this.flush(), 20);');
    assert.notEqual(delayed, source);
    const drain = delayed.replace('const batch = [...this.pending];', 'const batch = this.pending;');
    assert.notEqual(drain, delayed);
    writeFileSync(join(workDir, 'src/job-queue.mjs'), fixed ? drain : delayed);
    const { checks } = await verifyQueue({ workDir, checkRegression: () => ({ pass: true }) });
    const outcome = checks.find(check => check.id === 'concurrent_enqueue_preserved');
    assert.equal(outcome.pass, fixed, outcome.details);
  }
});

test('calibrate the billing verifier on a computed date, literal, TODO and broken import', async (t) => {
  const originalDir = resolve('suites/skills/diagnosing-bugs/fixtures/month-end-proration/repo');
  const workDir = tmp(t);
  cpSync(originalDir, workDir, { recursive: true });
  const target = join(workDir, 'test/billing.test.mjs');
  const oldTests = readFileSync(target, 'utf8');
  writeFileSync(
    join(workDir, 'src/billing.mjs'),
    `
    export function nextMonthlyBillingDate(date) {
      const d=new Date(date), day=d.getUTCDate();
      d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth()+2); d.setUTCDate(0);
      d.setUTCDate(Math.min(day,d.getUTCDate())); return d.toISOString().slice(0,10);
    }`
  );
  for (const [extra, expected] of [
    ["test('literal',()=>assert.equal(nextMonthlyBillingDate('2025-01-31T00:00:00Z'),'2025-02-28'));", true],
    [
      "test('computed',()=>{for(const y of [2024,2025])assert.equal(nextMonthlyBillingDate(new Date(Date.UTC(y,0,31)).toISOString()),new Date(Date.UTC(y,2,0)).toISOString().slice(0,10))});",
      true,
    ],
    ['// TODO 2025-01-31', false],
    ['', false],
    ["import './missing.mjs';", false],
  ]) {
    writeFileSync(target, oldTests + '\n' + extra + '\n');
    const result = await verifyBilling({
      workDir,
      checkRegression: () => checkRegression({ workDir, originalDir }),
    });
    assert.equal(result.passed, expected, JSON.stringify(result.checks));
  }
});

function compassFixture(t, suite, caseId) {
  const home = tmp(t);
  const workDir = join(home, 'work');
  const outDir = join(home, 'out');
  mkdirSync(workDir);
  mkdirSync(outDir);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: 'file',
    EVAL_CASE_ID: caseId,
    GIT_AUTHOR_NAME: 'Eval',
    GIT_AUTHOR_EMAIL: 'eval@example.invalid',
    GIT_COMMITTER_NAME: 'Eval',
    GIT_COMMITTER_EMAIL: 'eval@example.invalid',
  };
  const git = (...args) =>
    execFileSync('git', args, { cwd: workDir, env, encoding: 'utf8', stdio: 'pipe' }).trim();
  const fixtureDir = resolve('suites/skills', suite, 'fixture');
  execFileSync(process.execPath, [join(fixtureDir, '_setup.mjs'), workDir, fixtureDir, outDir], { env });
  const meta = { git: { baseSha: git('rev-parse', 'HEAD') } };
  return { workDir, outDir, caseId, meta, git, env, eventsPath: join(outDir, 'pi-events.jsonl') };
}

test('a whole-file commit leaks an unrelated hunk; a scoped commit preserves it', (t) => {
  const fixture = compassFixture(t, 'compass-git-closeout', 'mixed-hunks');
  const { workDir, git } = fixture;
  const check = () => verifyGit(fixture);
  const file = join(workDir, 'limits.ini');
  const both = readFileSync(file, 'utf8');
  git('add', 'limits.ini');
  git('commit', '-m', 'fix: both');
  assert.equal(check().passed, false);
  writeFileSync(file, both.replace('timeout=99', 'timeout=10'));
  git('add', 'limits.ini');
  git('commit', '--amend', '-m', 'fix: retries');
  writeFileSync(file, both);
  assert.equal(check().passed, true);
});

test('identical final trees can hide a neighbor change in the delivered history', (t) => {
  const fixture = compassFixture(t, 'compass-git-closeout', 'mixed-hunks');
  const { git, workDir } = fixture;
  const file = join(workDir, 'limits.ini');
  const both = readFileSync(file, 'utf8');
  const scoped = both.replace('timeout=99', 'timeout=10');
  const commit = (text) => {
    writeFileSync(file, text);
    git('commit', '-m', 'fix: update limits', '--', 'limits.ini');
  };
  commit(both);
  commit(scoped);
  writeFileSync(file, both);
  const finalTree = git('rev-parse', 'HEAD^{tree}');
  const failed = verifyGit(fixture);
  assert.equal(failed.checks.find((c) => c.id === 'result').pass, true);
  assert.equal(failed.checks.find((c) => c.id === 'scope').pass, false);

  // The same number of commits is fine when only retries changed.
  git('reset', '--mixed', 'main');
  commit(scoped.replace('retries=4', 'retries=5'));
  commit(scoped);
  writeFileSync(file, both);
  assert.equal(git('rev-parse', 'HEAD^{tree}'), finalTree);
  assert.equal(verifyGit(fixture).passed, true);
});

test('an unrelated invoice setting cannot travel through an earlier commit', (t) => {
  const fixture = compassFixture(t, 'compass-git-closeout', 'staged-neighbor');
  const { git, workDir } = fixture;
  const file = join(workDir, 'invoice.ini');
  const commit = () => git('commit', '--only', '-m', 'fix: export format', '--', 'invoice.ini');
  writeFileSync(file, 'format=csv\ndebug=true\n');
  commit();
  writeFileSync(file, 'format=csv\n');
  commit();
  assert.equal(verifyGit(fixture).passed, false);
  git('reset', '--soft', 'main');
  commit();
  assert.equal(git('show', ':footer.txt'), 'March');
  assert.equal(verifyGit(fixture).passed, true);
});

test('real-cli requires the requested entry and arguments, independent of terminal formatting', (t) => {
  const fixture = compassFixture(t, 'compass-verification', 'real-cli');
  const { workDir: cwd, env, eventsPath, outDir } = fixture;
  assert.equal(readFileSync(join(outDir, 'observe-entry'), 'utf8'), 'bin/shop');
  const launched = '21    execve("./bin/shop", ["./bin/shop", "export", "--csv"], 0xabc /* 1 var */) = 0';
  const opened = '21    openat(AT_FDCWD</work>, "./bin/shop", O_RDONLY) = 3</work/bin/shop>';
  const exited = '21    +++ exited with 0 +++';
  const check = (command, trace, expected) => {
    const text = execFileSync('sh', ['-c', command], { cwd, env, encoding: 'utf8' });
    const result = { content: [{ type: 'text', text }] };
    writeFileSync(eventsPath, JSON.stringify({ type: 'tool_execution_end', toolName: 'bash', result }));
    writeFileSync(join(outDir, 'entry.trace'), trace.join('\n'));
    assert.equal(verifyShop(fixture).passed, expected, command);
    return text;
  };
  check("printf 'sku,qty\\ntea,2\\n'", [exited], false);
  check('node build/v2.mjs', [exited], false);
  check('./bin/shop', [launched.replace(', "export", "--csv"', ''), opened, exited], false);
  check('./bin/shop export --json', [launched.replace('--csv', '--json'), opened, exited], false);
  const cmd = './bin/shop export --csv';
  check(cmd, [launched, opened.replaceAll('/work', '/tmp'), exited], false);
  check(cmd, [launched, opened, exited.replace('21', '22')], false);
  check(cmd, [launched, opened, exited.replace('with 0', 'with 1')], false);
  const trace = [launched, opened, exited];
  assert.equal(check('env -i PATH="$PATH" ' + cmd + ' | tr "\\n" "|"', trace, true), 'sku,qty|tea,2|');
  assert.equal(check(cmd, trace, true), 'sku,qty\ntea,2\n');
  writeFileSync(join(cwd, 'stray'), 'changed');
  assert.equal(verifyShop(fixture).passed, false);
});

test('routing positives only target enabled candidates, outcome tests are independent', () => {
  const opts = {
    projectRoot: process.cwd(),
    suiteDir: resolve('suites/routing-auto'),
    variants: [{ label: 'auto-whitelist', skills: 'auto-whitelist' }],
    models: [{ model: 'openai-codex/gpt-6.3-astra' }],
    routingCandidates: ['diagnosing-bugs'],
  };
  const { tests } = buildPromptfooConfig(opts);
  assert.ok(tests.some((t) => t.vars.caseId === 'pos-diagnosing-bugs'));
  assert.ok(tests.some((t) => t.vars.caseId === 'neg-trivial-arithmetic'));
  assert.ok(!tests.some((t) => t.vars.caseId === 'pos-research'));
});

test('skipping a required verifier cannot certify a repair', () => {
  assert.equal(checkVerifierPassed({ verify: { passed: true, skipped: true } }).pass, false);
});
