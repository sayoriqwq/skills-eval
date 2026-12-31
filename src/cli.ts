#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { runBlindPairwise } from './assertions/blind-ab.js';
import { ensureDockerReady, ensureImageExists } from './lib/auth-snapshot.js';
import { buildPromptfooConfig, loadSuite } from './lib/matrix-gen.js';
import { formatReportMarkdown, summarizePromptfooFile } from './lib/report.js';
import { invocationVariants, resolveSkillSpecs } from './lib/skill-resolver.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

function parseFlags(argv: string[]) {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        flags[arg.slice(2)] = argv[++i];
      } else {
        flags[arg.slice(2)] = true;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function ensureCompiled() {
  const distMarker = path.join(PROJECT_ROOT, 'dist', 'providers', 'pi-docker.js');
  if (!fs.existsSync(distMarker)) {
    console.log('[skills-eval] Compiling TypeScript providers to dist/ ...');
    execFileSync('pnpm', ['build'], { cwd: PROJECT_ROOT, stdio: 'inherit' });
  }
}

function resolveVariantArg(
  raw: string,
  defaultInvocation?: 'auto' | 'manual' | 'raw'
): { label: string; skills: string; invocation?: 'auto' | 'manual' | 'raw' } {
  let invocation = defaultInvocation;
  let rest = raw.trim();
  if (rest.endsWith(':manual')) {
    invocation = 'manual';
    rest = rest.slice(0, -':manual'.length);
  } else if (rest.endsWith(':auto')) {
    invocation = 'auto';
    rest = rest.slice(0, -':auto'.length);
  }
  if (rest.includes('=')) {
    const idx = rest.indexOf('=');
    return { label: rest.slice(0, idx).trim(), skills: rest.slice(idx + 1).trim(), invocation };
  }
  if (rest === 'none' || rest === 'no-skill') {
    return { label: 'none', skills: 'none', invocation: 'raw' };
  }
  const cleanLabel = rest.replace(/^installed:|^workbench:/, '') + (invocation === 'manual' && defaultInvocation !== 'manual' ? ' (manual)' : '');
  return { label: cleanLabel, skills: rest, invocation };
}

function runPromptfooEval(params: {
  configObj: Record<string, unknown>;
  runId: string;
  repeat: number;
  concurrency: number;
  noCache: boolean;
}) {
  const genDir = path.join(PROJECT_ROOT, '.generated');
  const runDir = path.join(PROJECT_ROOT, 'runs', params.runId);
  fs.mkdirSync(genDir, { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });

  const cfgPath = path.join(genDir, `${params.runId}.yaml`);
  const outJsonPath = path.join(runDir, 'promptfoo-results.json');
  fs.writeFileSync(cfgPath, YAML.stringify(params.configObj), 'utf8');

  const pfArgs = [
    'exec',
    'promptfoo',
    'eval',
    '-c',
    cfgPath,
    '--repeat',
    String(params.repeat),
    '-j',
    String(params.concurrency),
    '-o',
    outJsonPath,
  ];
  if (params.noCache) {
    pfArgs.push('--no-cache');
  }

  console.log(`[skills-eval] Running Promptfoo: pnpm ${pfArgs.join(' ')}`);
  const res = spawnSync('pnpm', pfArgs, {
    cwd: PROJECT_ROOT,
    stdio: 'inherit',
    env: {
      ...process.env,
      SKILLS_EVAL_RUN_ID: params.runId,
      PROMPTFOO_DISABLE_TELEMETRY: '1',
    },
  });

  if (fs.existsSync(outJsonPath)) {
    const summary = summarizePromptfooFile(outJsonPath);
    const md = formatReportMarkdown(summary);
    fs.writeFileSync(path.join(runDir, 'report.md'), `${md}\n`, 'utf8');
    console.log('\n' + md + '\n');
    console.log(`[skills-eval] Full artifacts: ${runDir}`);
    console.log(`[skills-eval] Launch UI: pnpm view`);
  }

  process.exitCode = res.status ?? 0;
}

function cmdDoctor() {
  console.log('[skills-eval] Checking environment...');
  const dockerInfo = ensureDockerReady();
  console.log(`  ✓ Docker: ${dockerInfo.os} (${dockerInfo.arch}, v${dockerInfo.version})`);
  const image = process.env.SKILLS_EVAL_IMAGE || 'skills-eval-base:latest';
  try {
    ensureImageExists(image);
    console.log(`  ✓ Base image: ${image}`);
  } catch (e) {
    console.log(`  ✗ Base image: ${(e as Error).message}`);
  }
  const pfVer = execFileSync('pnpm', ['exec', 'promptfoo', '--version'], {
    cwd: PROJECT_ROOT,
    encoding: 'utf8',
  }).trim();
  console.log(`  ✓ Promptfoo: ${pfVer}`);
  const autoSkills = resolveSkillSpecs('auto-whitelist');
  console.log(`  ✓ Auto-whitelist skills (${autoSkills.length}): ${autoSkills.map((s) => s.name).join(', ')}`);
}

function cmdBuildImage(flags: Record<string, string | boolean>) {
  ensureDockerReady();
  const piVersion = typeof flags['pi-version'] === 'string' ? flags['pi-version'] : '1.10.0';
  const tag = typeof flags.tag === 'string' ? flags.tag : 'skills-eval-base:latest';
  console.log(`[skills-eval] Building ${tag} (pi@${piVersion}) ...`);
  execFileSync(
    'docker',
    ['build', '-f', 'docker/Dockerfile.base', '--build-arg', `PI_VERSION=${piVersion}`, '-t', tag, '.'],
    { cwd: PROJECT_ROOT, stdio: 'inherit' }
  );
}

function cmdRun(positionals: string[], flags: Record<string, string | boolean>, forceSmoke = false) {
  ensureCompiled();
  ensureDockerReady();
  const suiteName = positionals[0];
  if (!suiteName) {
    throw new Error('Usage: skills-eval run <suite-name> [--variants none,installed:<name>] [--models <m1,m2>] [--repeat 3] [--smoke]');
  }

  const suiteDir = fs.existsSync(path.resolve(suiteName, 'suite.yaml'))
    ? path.resolve(suiteName)
    : path.join(PROJECT_ROOT, 'suites', 'skills', suiteName);

  const { suite } = loadSuite(suiteDir);
  const cliInvocation =
    typeof flags.invocation === 'string'
      ? (flags.invocation as 'auto' | 'manual' | 'raw')
      : suite.invocation;
  const rawVariants =
    typeof flags.variants === 'string'
      ? flags.variants.split(',').map((s) => s.trim()).filter(Boolean)
      : ['none', suite.defaultSkill || `installed:${suite.name}`];
  if (flags['compare-invocation'] && flags.variants) throw new Error('Use --compare-invocation or --variants, not both');

  const rawModels =
    typeof flags.models === 'string'
      ? flags.models.split(',').map((s) => s.trim()).filter(Boolean)
      : [typeof flags.model === 'string' ? flags.model : suite.defaultModel || 'deepseek/deepseek-flash'];
  const thinking = typeof flags.thinking === 'string' ? flags.thinking : suite.defaultThinking || 'medium';
  const models = rawModels.map((model) => ({ model, thinking }));

  const smokeOnly = forceSmoke || flags.smoke === true;
  const repeat = Number(flags.repeat || (smokeOnly ? 1 : 3));
  const concurrency = Number(flags.concurrency || flags.j || 2);
  const noCache = flags['no-cache'] === true;

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const runId = `${suite.name}-${smokeOnly ? 'smoke' : 'eval'}-${stamp}`;

  if (flags['compare-invocation'] === true) throw new Error('--compare-invocation requires a skill spec');
  const variants = typeof flags['compare-invocation'] === 'string'
    ? invocationVariants(flags['compare-invocation'], path.join(PROJECT_ROOT, 'runs', runId, 'inputs'))
    : rawVariants.map((v) => resolveVariantArg(v, cliInvocation));
  const configObj = buildPromptfooConfig({
    projectRoot: PROJECT_ROOT,
    suiteDir,
    variants,
    models,
    smokeOnly,
    judgeMode: typeof flags['judge-mode'] === 'string' ? (flags['judge-mode'] as 'pi') : undefined,
    judgeModel: typeof flags['judge-model'] === 'string' ? flags['judge-model'] : undefined,
    judgeThinking: typeof flags['judge-thinking'] === 'string' ? flags['judge-thinking'] : undefined,
    image: typeof flags.image === 'string' ? flags.image : undefined,
    runRoot: path.join(PROJECT_ROOT, 'runs', runId),
  });

  runPromptfooEval({ configObj, runId, repeat, concurrency, noCache });
}

function cmdUpgrade(flags: Record<string, string | boolean>) {
  const skill = typeof flags.skill === 'string' ? flags.skill : '';
  const models = typeof flags.models === 'string' ? flags.models : '';
  if (!skill || !models) {
    throw new Error('Usage: skills-eval upgrade --skill <name> --models <oldModel,newModel> [--repeat 3] [--smoke]');
  }
  const suiteDir = path.join(PROJECT_ROOT, 'suites', 'skills', skill);
  const { suite } = loadSuite(suiteDir);
  cmdRun([skill], {
    ...flags,
    variants: typeof flags.variants === 'string' ? flags.variants : `none,${suite.defaultSkill || `installed:${skill}`}`,
    models,
  });
}

function cmdRouting(flags: Record<string, string | boolean>) {
  ensureCompiled();
  const active = resolveSkillSpecs('auto-whitelist').map(s => s.name);
  if (!active.length) {
    console.log('No Pi AUTO skills enabled. Skipping routing checks.');
    return;
  }
  ensureDockerReady();
  const suiteDir = path.join(PROJECT_ROOT, 'suites', 'routing-auto');
  const rawModels =
    typeof flags.models === 'string'
      ? flags.models.split(',').map((s) => s.trim()).filter(Boolean)
      : [typeof flags.model === 'string' ? flags.model : 'deepseek/deepseek-flash'];
  const thinking = typeof flags.thinking === 'string' ? flags.thinking : 'low';
  const smokeOnly = flags.smoke === true;
  const repeat = Number(flags.repeat || (smokeOnly ? 1 : 3));
  const concurrency = Number(flags.concurrency || flags.j || 3);
  const noCache = flags['no-cache'] === true;

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const runId = `routing-auto-${smokeOnly ? 'smoke' : 'eval'}-${stamp}`;

  const configObj = buildPromptfooConfig({
    projectRoot: PROJECT_ROOT,
    suiteDir,
    routingCandidates: active,
    variants: [{ label: 'auto-whitelist', skills: 'auto-whitelist', invocation: 'auto' }],
    models: rawModels.map((model) => ({ model, thinking })),
    smokeOnly,
    image: typeof flags.image === 'string' ? flags.image : undefined,
    runRoot: path.join(PROJECT_ROOT, 'runs', runId),
  });

  runPromptfooEval({ configObj, runId, repeat, concurrency, noCache });
}

function cmdReport(positionals: string[]) {
  const target = positionals[0];
  if (!target) {
    throw new Error('Usage: skills-eval report <path-to-promptfoo-results.json>');
  }
  const summary = summarizePromptfooFile(path.resolve(target));
  console.log(formatReportMarkdown(summary));
}

async function cmdBlindAb(positionals: string[], flags: Record<string, string | boolean>) {
  const target = positionals[0];
  if (!target) {
    throw new Error('Usage: skills-eval blind-ab <promptfoo-results.json> [--a <labelA>] [--b <labelB>] [--criteria "..."]');
  }
  const raw = JSON.parse(fs.readFileSync(path.resolve(target), 'utf8')) as {
    results?: { results?: Array<{ provider?: { label?: string; id?: string } | string; vars?: Record<string, unknown>; response?: { output?: string } }> };
  };
  const rows = raw.results?.results || [];
  const labels = [
    ...new Set(
      rows.map((r) => (typeof r.provider === 'string' ? r.provider : r.provider?.label || r.provider?.id || 'unknown'))
    ),
  ];
  const labelA = typeof flags.a === 'string' ? flags.a : labels[0];
  const labelB = typeof flags.b === 'string' ? flags.b : labels[1];
  if (!labelA || !labelB) {
    throw new Error(`Need at least 2 variants in results file (found: ${labels.join(', ')})`);
  }
  const criteria =
    typeof flags.criteria === 'string'
      ? flags.criteria
      : 'Which response gives stronger, better-evidenced, concrete, and actionable engineering findings without unnecessary fluff?';

  const byCase = new Map<string, { prompt: string; a?: string; b?: string }>();
  for (const r of rows) {
    const lbl = typeof r.provider === 'string' ? r.provider : r.provider?.label || r.provider?.id || 'unknown';
    const cid = String(r.vars?.caseId || 'case');
    const entry = byCase.get(cid) || { prompt: String(r.vars?.prompt || '') };
    if (lbl === labelA && !entry.a) entry.a = String(r.response?.output || '');
    if (lbl === labelB && !entry.b) entry.b = String(r.response?.output || '');
    byCase.set(cid, entry);
  }

  let winsA = 0;
  let winsB = 0;
  let ties = 0;
  console.log(`## Position-Swapped Blind A/B: \`${labelA}\` vs \`${labelB}\`\n`);
  for (const [cid, entry] of byCase.entries()) {
    if (!entry.a || !entry.b) continue;
    const res = await runBlindPairwise({
      taskPrompt: entry.prompt,
      criteria,
      labelA,
      outputA: entry.a,
      labelB,
      outputB: entry.b,
      judgeConfig: {
        mode: typeof flags['judge-mode'] === 'string' ? (flags['judge-mode'] as 'pi') : undefined,
        model: typeof flags['judge-model'] === 'string' ? flags['judge-model'] : undefined,
      },
    });
    if (res.winner === 'A') winsA += 1;
    else if (res.winner === 'B') winsB += 1;
    else ties += 1;
    console.log(`- **${cid}**: winner = \`${res.winnerLabel}\` (consistent=${res.consistent})`);
    console.log(`  - forward: ${res.forward.winner} — ${res.forward.reason}`);
    console.log(`  - swapped: ${res.swapped.winner} — ${res.swapped.reason}`);
  }
  console.log(`\n**Tally**: \`${labelA}\`=${winsA}, \`${labelB}\`=${winsB}, \`tie\`=${ties}`);
}

function printHelp() {
  console.log(`skills-eval — Promptfoo + Pi + OrbStack Docker Skill Evaluation Platform

Commands:
  doctor                                   Verify Docker/OrbStack, image, Promptfoo, and auto-whitelist
  build-image [--pi-version 1.10.0]        Build the native arm64 Docker sandbox image
  run <suite> [options]                    Run paired Skill eval matrix (none vs with-skill / lab)
  smoke <suite> [options]                  Run smoke cases only (default K=1)
  upgrade --skill <name> --models <m1,m2>  Run 2x2 Model Upgrade matrix (none/skill x old/new)
  routing [options]                        Check configured AUTO routing (separate from outcomes)
  report <results.json>                    Print pass@1, pass^k, Δ_lift, and normalized gain table
  blind-ab <results.json> [--a A --b B]    Run position-swapped blind A/B judge between two variants
  view                                     Launch Promptfoo Web UI (npx promptfoo view)

Common options:
  --compare-invocation <skill-spec>         Same Pi package, off vs auto vs manual
  --variants none,installed:diagnosing-bugs[,workbench:lab/foo]
  --model <provider/id>  |  --models <m1,m2>
  --thinking <off|low|medium|high|max>
  --repeat <K>           (default: 3 for run/upgrade/routing, 1 for smoke)
  --concurrency <N>      (default: 2)
  --judge-mode <pi|openai-api|gemini-api|opencode-api>
  --judge-model <id>
  --smoke
  --no-cache
`);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { positionals, flags } = parseFlags(rest);

  switch (cmd) {
    case 'doctor':
      cmdDoctor();
      break;
    case 'build-image':
      cmdBuildImage(flags);
      break;
    case 'run':
      cmdRun(positionals, flags, false);
      break;
    case 'smoke':
      cmdRun(positionals, flags, true);
      break;
    case 'upgrade':
      cmdUpgrade(flags);
      break;
    case 'routing':
      cmdRouting(flags);
      break;
    case 'report':
      cmdReport(positionals);
      break;
    case 'blind-ab':
      await cmdBlindAb(positionals, flags);
      break;
    case 'view':
      spawnSync('pnpm', ['exec', 'promptfoo', 'view'], { cwd: PROJECT_ROOT, stdio: 'inherit' });
      break;
    case '--help':
    case '-h':
    case undefined:
      printHelp();
      break;
    default:
      throw new Error(`Unknown command: ${cmd}\nRun with --help for usage.`);
  }
}

main().catch((err) => {
  console.error(`[skills-eval] ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
