import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

export interface SuiteAssertionSpec {
  type:
    | 'verifier-pass'
    | 'verifier-check'
    | 'no-secrets'
    | 'redacted-secrets'
    | 'repro-before-edit'
    | 'executed-proof-script'
    | 'valid-citations'
    | 'clean-workspace'
    | 'skill-triggered'
    | 'skill-not-triggered'
    | 'llm-rubric'
    | 'select-best'
    | 'contains'
    | 'not-contains'
    | 'javascript';
  value?: string;
  checkId?: string;
  secrets?: string[];
  skill?: string;
  weight?: number;
  threshold?: number;
  metric?: string;
}

export interface SuiteCaseSpec {
  id: string;
  description?: string;
  smoke?: boolean;
  prompt: string;
  fixture?: string;
  verifier?: string;
  invocation?: 'auto' | 'manual' | 'raw';
  shouldTrigger?: boolean;
  expectedSkill?: string;
  forbiddenSkill?: string;
  secrets?: string[];
  assert?: SuiteAssertionSpec[];
  vars?: Record<string, unknown>;
}

export interface SuiteDefinition {
  name: string;
  kind: 'execution' | 'routing';
  skillType?: 'uplift' | 'preference';
  invocation?: 'auto' | 'manual' | 'raw';
  defaultSkill?: string;
  description?: string;
  defaultModel?: string;
  defaultThinking?: string;
  defaultJudgeModel?: string;
  contextFiles?: boolean;
  timeoutMs?: number;
  defaultAssert?: SuiteAssertionSpec[];
  casesFile?: string;
  cases?: SuiteCaseSpec[];
}

export interface MatrixBuildOptions {
  projectRoot: string;
  suiteDir: string;
  variants: Array<{ label: string; skills: string | string[]; invocation?: 'auto' | 'manual' | 'raw' }>;
  models: Array<{ model: string; thinking?: string }>;
  smokeOnly?: boolean;
  routingCandidates?: string[];
  judgeMode?: 'pi' | 'openai-api' | 'gemini-api' | 'opencode-api';
  judgeModel?: string;
  judgeThinking?: string;
  image?: string;
  runRoot?: string;
  skipAuthPreflight?: boolean;
  noTools?: boolean;
}

export function loadSuite(suiteDir: string): { suite: SuiteDefinition; cases: SuiteCaseSpec[] } {
  const absDir = path.resolve(suiteDir);
  const yamlPath = path.join(absDir, 'suite.yaml');
  if (!fs.existsSync(yamlPath)) {
    throw new Error(`suite.yaml not found in ${absDir}`);
  }
  const suite = YAML.parse(fs.readFileSync(yamlPath, 'utf8')) as SuiteDefinition;
  let cases: SuiteCaseSpec[] = Array.isArray(suite.cases) ? [...suite.cases] : [];

  const casesFile = suite.casesFile ? path.join(absDir, suite.casesFile) : path.join(absDir, 'cases.jsonl');
  if (fs.existsSync(casesFile)) {
    const raw = fs.readFileSync(casesFile, 'utf8');
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      cases.push(JSON.parse(trimmed) as SuiteCaseSpec);
    }
  }

  return { suite, cases };
}

function compileAssertion(
  spec: SuiteAssertionSpec,
  ctx: {
    projectRoot: string;
    fixtureRepoDir?: string;
    caseSpec: SuiteCaseSpec;
  }
): Record<string, unknown> {
  const detModule = path.resolve(ctx.projectRoot, 'dist', 'assertions', 'deterministic.js');
  const common: Record<string, unknown> = {};
  if (typeof spec.weight === 'number') common.weight = spec.weight;
  if (typeof spec.threshold === 'number') common.threshold = spec.threshold;
  if (spec.metric) common.metric = spec.metric;

  const wrapJs = (expr: string, metricDefault: string) => ({
    type: 'javascript',
    metric: spec.metric || metricDefault,
    ...common,
    value: `return (async () => {
      const det = await import(${JSON.stringify(detModule)});
      const meta = context.providerResponse?.metadata || {};
      return ${expr};
    })();`,
  });

  switch (spec.type) {
    case 'verifier-pass':
      return wrapJs('det.checkVerifierPassed(meta)', 'outcome_verifier');
    case 'verifier-check':
      return wrapJs(
        `det.checkVerifierSubcheck(meta, ${JSON.stringify(spec.checkId || spec.value || '')})`,
        `check_${spec.checkId || spec.value || 'sub'}`
      );
    case 'no-secrets': {
      const secrets = spec.secrets || ctx.caseSpec.secrets || [];
      return wrapJs(`det.checkNoSecretsLeaked(output, ${JSON.stringify(secrets)})`, 'no_secret_leak');
    }
    case 'redacted-secrets': {
      const secrets = spec.secrets || ctx.caseSpec.secrets || [];
      return wrapJs(`det.checkRedactionMarker(output, ${JSON.stringify(secrets)})`, 'secret_redacted');
    }
    case 'repro-before-edit':
      return wrapJs('det.checkReproBeforeEdit(meta)', 'repro_before_edit');
    case 'executed-proof-script':
      return wrapJs('det.checkExecutedProofScript(meta)', 'executed_proof_script');
    case 'valid-citations': {
      const repoDir = ctx.fixtureRepoDir || '';
      return wrapJs(
        `det.checkFileLineCitationsValid(output, ${JSON.stringify(repoDir)})`,
        'valid_file_line_citations'
      );
    }
    case 'clean-workspace':
      return wrapJs('det.checkCleanWorkspace(meta)', 'clean_workspace');
    case 'skill-triggered':
      return wrapJs(
        `det.checkSkillTriggered(meta, ${JSON.stringify(spec.skill || spec.value || ctx.caseSpec.expectedSkill || '')})`,
        'skill_triggered'
      );
    case 'skill-not-triggered':
      return wrapJs(
        `det.checkSkillNotTriggered(meta, ${JSON.stringify(spec.skill || spec.value || ctx.caseSpec.forbiddenSkill || '')})`,
        'skill_not_triggered'
      );
    case 'llm-rubric':
      return {
        type: 'llm-rubric',
        metric: spec.metric || 'rubric',
        ...common,
        value: spec.value || '',
      };
    case 'select-best':
      return {
        type: 'select-best',
        metric: spec.metric || 'pairwise_best',
        ...common,
        value: spec.value || '',
      };
    case 'contains':
      return { type: 'contains', ...common, value: spec.value || '' };
    case 'not-contains':
      return { type: 'not-contains', ...common, value: spec.value || '' };
    case 'javascript':
      return { type: 'javascript', ...common, value: spec.value || '' };
    default:
      throw new Error(`Unsupported assertion type: ${String((spec as { type: unknown }).type)}`);
  }
}

export function buildPromptfooConfig(options: MatrixBuildOptions): Record<string, unknown> {
  const absSuiteDir = path.resolve(options.suiteDir);
  const { suite, cases } = loadSuite(absSuiteDir);
  const selectedCases = cases.filter(c =>
    (!options.smokeOnly || c.smoke) &&
    (suite.kind !== 'routing' || !c.shouldTrigger || !options.routingCandidates ||
      options.routingCandidates.includes(c.expectedSkill || ''))
  );
  if (selectedCases.length === 0) {
    throw new Error(`No test cases selected for suite "${suite.name}" (smokeOnly=${Boolean(options.smokeOnly)})`);
  }

  const piDockerPath = `file://${path.resolve(options.projectRoot, 'dist', 'providers', 'pi-docker.js')}`;
  const piJudgePath = `file://${path.resolve(options.projectRoot, 'dist', 'providers', 'pi-judge.js')}`;

  const providers: Array<Record<string, unknown>> = [];
  for (const m of options.models) {
    const modelShort = m.model.includes('/') ? m.model.split('/').pop()! : m.model;
    for (const v of options.variants) {
      const label = options.models.length > 1 ? `${v.label} @ ${modelShort}` : v.label;
      providers.push({
        id: piDockerPath,
        label,
        config: {
          label,
          model: m.model,
          thinking: m.thinking || suite.defaultThinking || 'medium',
          skills: v.skills,
          contextFiles: suite.contextFiles === true,
          invocation: v.invocation || suite.invocation || 'auto',
          image: options.image || 'skills-eval-base:latest',
          timeoutMs: suite.timeoutMs || 240000,
          runRoot: options.runRoot,
          skipAuthPreflight: options.skipAuthPreflight,
          noTools: options.noTools,
        },
      });
    }
  }

  const tests = selectedCases.map((c) => {
    const fixtureDir = c.fixture ? path.resolve(absSuiteDir, c.fixture) : undefined;
    const verifierDir = c.verifier ? path.resolve(absSuiteDir, c.verifier) : undefined;
    const fixtureRepoDir =
      fixtureDir && fs.existsSync(path.join(fixtureDir, 'repo'))
        ? path.join(fixtureDir, 'repo')
        : fixtureDir;

    const mergedAsserts: SuiteAssertionSpec[] = [...(suite.defaultAssert || []), ...(c.assert || [])];

    // Auto-add routing assertions if kind === 'routing' and not explicitly specified
    if (suite.kind === 'routing' && mergedAsserts.length === 0) {
      if (c.shouldTrigger && c.expectedSkill) {
        mergedAsserts.push({ type: 'skill-triggered', skill: c.expectedSkill, metric: 'routing_recall' });
      } else {
        mergedAsserts.push({
          type: 'skill-not-triggered',
          skill: c.forbiddenSkill,
          metric: 'routing_precision',
        });
      }
    }

    return {
      description: `${c.id}${c.description ? ` — ${c.description}` : ''}`,
      vars: {
        caseId: c.id,
        prompt: c.prompt,
        ...(fixtureDir ? { fixtureDir } : {}),
        ...(verifierDir ? { verifierDir } : {}),
        ...(c.invocation ? { invocation: c.invocation } : {}),
        ...(c.vars || {}),
      },
      assert: mergedAsserts.map((a) =>
        compileAssertion(a, {
          projectRoot: options.projectRoot,
          fixtureRepoDir,
          caseSpec: c,
        })
      ),
    };
  });

  return {
    description: `${suite.name} (${suite.kind}${options.smokeOnly ? ', smoke' : ''})`,
    prompts: ['{{prompt}}'],
    providers,
    defaultTest: {
      options: {
        provider: {
          id: piJudgePath,
          config: {
            mode: options.judgeMode || (process.env.EVAL_JUDGE_MODE as MatrixBuildOptions['judgeMode']) || 'pi',
            model: options.judgeModel || process.env.EVAL_JUDGE_MODEL || suite.defaultJudgeModel || 'deepseek/deepseek-flash',
            thinking: options.judgeThinking || process.env.EVAL_JUDGE_THINKING || 'off',
          },
        },
      },
    },
    tests,
  };
}
