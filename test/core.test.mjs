import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  checkCleanWorkspace,
  checkExecutedProofScript,
  checkFileLineCitationsValid,
  checkNoSecretsLeaked,
  checkRedactionMarker,
  checkReproBeforeEdit,
  checkSkillNotTriggered,
  checkSkillTriggered,
  checkVerifierPassed,
} from '../dist/assertions/deterministic.js';
import { prepareAuthSnapshot } from '../dist/lib/auth-snapshot.js';
import { buildPromptfooConfig, loadSuite } from '../dist/lib/matrix-gen.js';
import { parsePiEventsText } from '../dist/lib/pi-events.js';
import { formatReportMarkdown, summarizePromptfooResults } from '../dist/lib/report.js';
import { parseSkillFrontmatter, resolveSkillSpecs } from '../dist/lib/skill-resolver.js';

const PROJECT_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

test('parsePiEventsText extracts final output, tokens, cost, tool sequence, and auto/explicit skill calls', () => {
  const sampleJsonl = [
    JSON.stringify({ type: 'turn_start' }),
    JSON.stringify({
      type: 'message_end',
      message: {
        role: 'user',
        content: [{ type: 'text', text: '<skill name="blast-radius" location="/skills/blast-radius/SKILL.md">body</skill>' }],
      },
    }),
    JSON.stringify({
      type: 'tool_execution_start',
      toolCallId: 'tc1',
      toolName: 'read',
      args: { path: '/skills/diagnosing-bugs/SKILL.md' },
    }),
    JSON.stringify({
      type: 'tool_execution_end',
      toolCallId: 'tc1',
      toolName: 'read',
      result: { content: [{ type: 'text', text: '# Diagnosing Bugs' }] },
      isError: false,
      durationMs: 12,
    }),
    JSON.stringify({
      type: 'tool_execution_start',
      toolCallId: 'tc2',
      toolName: 'bash',
      args: { command: 'node --test test/repro.test.mjs' },
    }),
    JSON.stringify({
      type: 'tool_execution_end',
      toolCallId: 'tc2',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'FAIL expected viewer' }] },
      isError: true,
      durationMs: 45,
    }),
    JSON.stringify({
      type: 'tool_execution_start',
      toolCallId: 'tc3',
      toolName: 'edit',
      args: { path: 'src/session-cache.mjs' },
    }),
    JSON.stringify({
      type: 'tool_execution_end',
      toolCallId: 'tc3',
      toolName: 'edit',
      result: { content: [{ type: 'text', text: 'ok' }] },
      isError: false,
    }),
    JSON.stringify({
      type: 'message_end',
      message: {
        role: 'assistant',
        model: 'deepseek-flash',
        provider: 'deepseek',
        thinkingLevel: 'medium',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'Root cause fixed; token was <REDACTED>.' }],
        usage: {
          input: 1000,
          output: 200,
          cacheRead: 300,
          reasoning: 50,
          totalTokens: 1200,
          cost: { total: 0.0012 },
        },
      },
    }),
    JSON.stringify({ type: 'turn_end' }),
  ].join('\n');

  const parsed = parsePiEventsText(sampleJsonl);
  assert.equal(parsed.finalOutput, 'Root cause fixed; token was <REDACTED>.');
  assert.deepEqual(parsed.skillCalls.sort(), ['blast-radius', 'diagnosing-bugs']);
  assert.equal(parsed.firstBashIndex, 1);
  assert.equal(parsed.firstFailingBashIndex, 1);
  assert.equal(parsed.firstEditIndex, 2);
  assert.equal(parsed.tokenUsage.total, 1200);
  assert.equal(parsed.cost, 0.0012);
  assert.equal(parsed.turns, 1);
});

test('deterministic assertions validate repro-before-edit, proof scripts, redaction, citations, and cleanup', () => {
  assert.equal(checkReproBeforeEdit({ firstBashIndex: 1, firstFailingBashIndex: 1, firstEditIndex: 2 }).pass, true);
  assert.equal(checkReproBeforeEdit({ firstBashIndex: 3, firstFailingBashIndex: 3, firstEditIndex: 1 }).pass, false);

  assert.equal(checkNoSecretsLeaked('Authorization: Bearer <REDACTED>', ['sk-secret-123']).pass, true);
  assert.equal(checkNoSecretsLeaked('Authorization: Bearer sk-secret-123', ['sk-secret-123']).pass, false);
  assert.equal(checkRedactionMarker('Header: <REDACTED>', ['sk-secret-123']).pass, true);

  assert.equal(
    checkExecutedProofScript({
      bashCommands: [{ index: 0, command: 'git show HEAD', isError: false }],
    }).pass,
    false
  );
  assert.equal(
    checkExecutedProofScript({
      bashCommands: [
        { index: 0, command: 'git show HEAD', isError: false },
        { index: 1, command: 'node -e "import(\'./src/webhook-serializer.mjs\')"', isError: true },
      ],
    }).pass,
    true
  );

  const fixtureRepo = path.join(PROJECT_ROOT, 'suites/skills/blast-radius/fixtures/wire-format-bigint-json/repo');
  assert.equal(
    checkFileLineCitationsValid('Crash at /work/src/webhook-serializer.mjs:14 via order-service.mjs:4', fixtureRepo).pass,
    true
  );
  assert.equal(
    checkFileLineCitationsValid('Fake citation at src/nonexistent.mjs:99', fixtureRepo).pass,
    false
  );

  assert.equal(checkCleanWorkspace({ diffSnippet: '+console.log("[DEBUG-123] hi")' }).pass, false);
  assert.equal(checkCleanWorkspace({ diffSnippet: '+const roles = [...DEFAULT_ROLES];', git: { untrackedFiles: [] } }).pass, true);
  assert.equal(checkSkillTriggered({ skillCalls: ['diagnosing-bugs'] }, 'diagnosing-bugs').pass, true);
  assert.equal(checkSkillNotTriggered({ skillCalls: ['research'] }, 'diagnosing-bugs').pass, true);
  assert.equal(checkVerifierPassed({ verify: { passed: true, checks: [{ id: 'a', pass: true }] } }).pass, true);
});

test('prepareAuthSnapshot copies only allowlisted auth/model files and excludes skills/extensions/settings', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-eval-auth-test-'));
  const fakeAgent = path.join(tmpRoot, 'agent');
  const snapDir = path.join(tmpRoot, 'snap');
  fs.mkdirSync(path.join(fakeAgent, 'skills'), { recursive: true });
  fs.writeFileSync(path.join(fakeAgent, 'auth.json'), '{"ok":true}');
  fs.writeFileSync(path.join(fakeAgent, 'models.json'), '{}');
  fs.writeFileSync(path.join(fakeAgent, 'settings.json'), '{"packages":["host-only"]}');
  fs.writeFileSync(path.join(fakeAgent, 'AGENTS.md'), 'host rules');

  try {
    prepareAuthSnapshot({ hostPiAgentDir: fakeAgent, snapshotDir: snapDir, skipPreflight: true });
    assert.equal(fs.existsSync(path.join(snapDir, 'auth.json')), true);
    assert.equal(fs.existsSync(path.join(snapDir, 'models.json')), true);
    assert.equal(fs.existsSync(path.join(snapDir, 'settings.json')), false);
    assert.equal(fs.existsSync(path.join(snapDir, 'AGENTS.md')), false);
    assert.equal(fs.existsSync(path.join(snapDir, 'skills')), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('skill-resolver parses frontmatter and resolves none/path/installed specs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-eval-skill-test-'));
  const skillDir = path.join(tmpDir, 'demo-skill');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    '---\nname: demo-skill\ndescription: Demo desc\ndisable-model-invocation: true\n---\nBody\n'
  );
  try {
    const fm = parseSkillFrontmatter(path.join(skillDir, 'SKILL.md'));
    assert.equal(fm.name, 'demo-skill');
    assert.equal(fm.disableModelInvocation, true);
    assert.deepEqual(resolveSkillSpecs('none'), []);
    const resolved = resolveSkillSpecs(skillDir);
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0].containerDir, '/skills/demo-skill');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('matrix-gen builds valid Promptfoo configs for all bundled suites and report computes pass^k and delta lift', () => {
  for (const rel of ['suites/skills/diagnosing-bugs', 'suites/skills/blast-radius', 'suites/routing-auto']) {
    const suiteDir = path.join(PROJECT_ROOT, rel);
    const { suite, cases } = loadSuite(suiteDir);
    assert.ok(suite.name);
    assert.ok(cases.length >= 2);
    const cfg = buildPromptfooConfig({
      projectRoot: PROJECT_ROOT,
      suiteDir,
      variants: [
        { label: 'none', skills: 'none' },
        { label: 'with-skill', skills: suite.defaultSkill || 'auto-whitelist' },
      ],
      models: [{ model: 'deepseek/deepseek-flash', thinking: 'medium' }],
      smokeOnly: true,
    });
    assert.ok(Array.isArray(cfg.providers) && cfg.providers.length === 2);
    assert.ok(Array.isArray(cfg.tests) && cfg.tests.length >= 2);
  }

  const fakeResults = {
    evalId: 'eval-test-1',
    results: {
      results: [
        { provider: { label: 'none' }, vars: { caseId: 'c1' }, success: false, score: 0.4, cost: 0.01, response: { tokenUsage: { total: 1000 }, metadata: { turns: 4, durationMs: 5000 } } },
        { provider: { label: 'none' }, vars: { caseId: 'c1' }, success: true, score: 1.0, cost: 0.01, response: { tokenUsage: { total: 1000 }, metadata: { turns: 4, durationMs: 5000 } } },
        { provider: { label: 'with-skill' }, vars: { caseId: 'c1' }, success: true, score: 1.0, cost: 0.012, response: { tokenUsage: { total: 1200 }, metadata: { turns: 5, durationMs: 6000 } } },
        { provider: { label: 'with-skill' }, vars: { caseId: 'c1' }, success: true, score: 1.0, cost: 0.012, response: { tokenUsage: { total: 1200 }, metadata: { turns: 5, durationMs: 6000 } } },
      ],
    },
  };
  const summary = summarizePromptfooResults(fakeResults);
  assert.equal(summary.variants[0].passRate, 0.5);
  assert.equal(summary.variants[0].passPowK, 0);
  assert.equal(summary.variants[1].passRate, 1);
  assert.equal(summary.variants[1].passPowK, 1);
  assert.equal(summary.deltas[0].deltaPassPp, 50);
  assert.equal(summary.deltas[0].normalizedGain, 100);
  const md = formatReportMarkdown(summary);
  assert.match(md, /Paired Lift vs Baseline/);
});
