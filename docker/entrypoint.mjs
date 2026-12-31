#!/usr/bin/env node
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const FIXTURE_DIR = '/fixture';
const WORK_DIR = '/work';
const OUT_DIR = '/out';
const AUTH_RO_DIR = '/pi-auth-ro';
const AGENT_DIR = '/tmp/pi-agent-run';
const PROMPT_FILE = '/in/prompt.txt';

function execGit(args, cwd = WORK_DIR) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(s, d);
    } else if (entry.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(s), d);
    } else {
      fs.copyFileSync(s, d);
      fs.chmodSync(d, fs.statSync(s).mode);
    }
  }
}

function prepareAgentDir() {
  fs.rmSync(AGENT_DIR, { recursive: true, force: true });
  fs.mkdirSync(AGENT_DIR, { recursive: true, mode: 0o700 });
  for (const name of ['auth.json', 'models.json', 'models-store.json']) {
    const src = path.join(AUTH_RO_DIR, name);
    if (fs.existsSync(src)) {
      const dst = path.join(AGENT_DIR, name);
      fs.copyFileSync(src, dst);
      fs.chmodSync(dst, 0o600);
    }
  }
  fs.writeFileSync(path.join(AGENT_DIR, 'settings.json'), '{}\n', { mode: 0o600 });
}

function prepareWorkspace() {
  // Clean /work
  for (const entry of fs.readdirSync(WORK_DIR)) {
    fs.rmSync(path.join(WORK_DIR, entry), { recursive: true, force: true });
  }
  if (!fs.existsSync(FIXTURE_DIR)) {
    fs.writeFileSync(path.join(WORK_DIR, 'README.md'), '# Empty Workspace\n');
    execGit(['init']);
    execGit(['add', '-A']);
    execGit(['commit', '-m', 'init empty workspace']);
    return execGit(['rev-parse', 'HEAD']).trim();
  }

  const setupScript = path.join(FIXTURE_DIR, '_setup.mjs');
  const repoSubdir = path.join(FIXTURE_DIR, 'repo');

  if (fs.existsSync(repoSubdir) && fs.statSync(repoSubdir).isDirectory()) {
    copyDirRecursive(repoSubdir, WORK_DIR);
  } else {
    copyDirRecursive(FIXTURE_DIR, WORK_DIR);
    // Remove control script from /work if copied
    fs.rmSync(path.join(WORK_DIR, '_setup.mjs'), { force: true });
  }

  if (fs.existsSync(setupScript)) {
    execFileSync(process.execPath, [setupScript, WORK_DIR, FIXTURE_DIR, OUT_DIR], {
      cwd: WORK_DIR,
      stdio: 'inherit',
    });
  } else {
    execGit(['init']);
    execGit(['add', '-A']);
    execGit(['commit', '-m', 'fixture base']);
  }

  return execGit(['rev-parse', 'HEAD']).trim();
}

// Trace only the requested fixture entry. Other tool commands, the prompt and
// environment stay out of this log. -P matches relative spellings literally.
function piCommand() {
  const request = path.join(OUT_DIR, 'observe-entry');
  if (!fs.existsSync(request)) return ['pi'];
  if (!fs.existsSync('/usr/bin/strace')) throw new Error('This fixture needs strace. Rebuild the eval image.');
  const entry = fs.readFileSync(request, 'utf8').trim();
  const paths = [path.resolve(WORK_DIR, entry), entry, './' + entry, './' + path.basename(entry)];
  return [
    '/usr/bin/strace', '-f', '-y', '-e', 'trace=execve,openat', '-e', 'signal=none', '-e', 'status=successful',
    ...paths.flatMap((p) => ['-P', p]), '-o', path.join(OUT_DIR, 'entry.trace'), '--', 'pi',
  ];
}

function runPi({ prompt, model, thinking, skillPaths, timeoutMs, noTools }) {
  return new Promise((resolve) => {
    const args = [
      '-p',
      '--mode',
      'json',
      '--no-session',
      '--no-extensions',
      '--no-mcp',
      ...(process.env.EVAL_CONTEXT_FILES === '1' ? [] : ['--no-context-files']),
      '--no-skills',
      '--agent-dir',
      AGENT_DIR,
    ];

    if (noTools) {
      args.push('--no-tools');
    }
    if (model) {
      args.push('--model', model);
    }
    if (thinking) {
      args.push('--thinking', thinking);
    }
    for (const sp of skillPaths) {
      if (sp) args.push('--skill', sp);
    }
    args.push('--', prompt);

    const [program, ...prefix] = piCommand();
    const eventsPath = path.join(OUT_DIR, 'pi-events.jsonl');
    const stderrPath = path.join(OUT_DIR, 'pi-stderr.log');
    const eventsStream = fs.createWriteStream(eventsPath);
    const stderrStream = fs.createWriteStream(stderrPath);

    const startedAt = Date.now();
    let timedOut = false;

    const child = spawn(program, [...prefix, ...args], {
      cwd: WORK_DIR,
      env: {
        PATH: process.env.PATH,
        HOME: '/tmp/eval-home',
        USER: 'node',
        LANG: 'C.UTF-8',
        GIT_AUTHOR_NAME: 'Eval Agent', GIT_COMMITTER_NAME: 'Eval Agent',
        GIT_AUTHOR_EMAIL: 'eval@example.invalid', GIT_COMMITTER_EMAIL: 'eval@example.invalid',
        TERM: 'dumb',
        PI_CODING_AGENT_DIR: AGENT_DIR,
        // Forward optional explicit API keys only if set
        ...(process.env.OPENAI_API_KEY ? { OPENAI_API_KEY: process.env.OPENAI_API_KEY } : {}),
        ...(process.env.ANTHROPIC_API_KEY ? { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY } : {}),
        ...(process.env.GEMINI_API_KEY ? { GEMINI_API_KEY: process.env.GEMINI_API_KEY } : {}),
        ...(process.env.DEEPSEEK_API_KEY ? { DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY } : {}),
        ...(process.env.OPENCODE_API_KEY ? { OPENCODE_API_KEY: process.env.OPENCODE_API_KEY } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    child.stdout.pipe(eventsStream);
    child.stderr.pipe(stderrStream);

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
      }, 5000);
    }, timeoutMs);

    child.on('close', (code, signal) => {
      clearTimeout(timer);
      eventsStream.end();
      stderrStream.end();
      resolve({
        exitCode: code ?? (timedOut ? 124 : 1),
        signal: signal ?? null,
        timedOut,
        durationMs: Date.now() - startedAt,
        piArgs: args.filter((a) => a !== prompt),
      });
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      stderrStream.write(`spawn error: ${err.message}\n`);
      eventsStream.end();
      stderrStream.end();
      resolve({
        exitCode: 127,
        signal: null,
        timedOut: false,
        durationMs: Date.now() - startedAt,
        error: err.message,
      });
    });
  });
}

function captureWorkspaceArtifacts(baseSha) {
  let statusPorcelain = '';
  let diffPatch = '';
  let diffStat = '';
  let headSha = baseSha;
  let untrackedFiles = [];
  let changedFiles = [];

  try {
    headSha = execGit(['rev-parse', 'HEAD']).trim();
    statusPorcelain = execGit(['status', '--porcelain']);
    diffPatch = execGit(['diff', baseSha]);
    diffStat = execGit(['diff', '--stat', baseSha]);
    const trackedChanged = execGit(['diff', '--name-only', baseSha])
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    untrackedFiles = execGit(['ls-files', '--others', '--exclude-standard'])
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    changedFiles = [...new Set([...trackedChanged, ...untrackedFiles])].sort();
  } catch (err) {
    diffPatch = `git capture error: ${err instanceof Error ? err.message : String(err)}\n`;
  }

  fs.writeFileSync(path.join(OUT_DIR, 'diff.patch'), diffPatch);
  fs.writeFileSync(path.join(OUT_DIR, 'git-status.txt'), statusPorcelain);

  // Archive /work for isolated phase-2 verification (exclude node_modules)
  try {
    execFileSync(
      'tar',
      ['--exclude=node_modules', '-czf', path.join(OUT_DIR, 'work.tar.gz'), '-C', WORK_DIR, '.'],
      { stdio: 'ignore' }
    );
  } catch {}

  return {
    baseSha,
    headSha,
    committedChanges: headSha !== baseSha,
    changedFiles,
    untrackedFiles,
    diffStat: diffStat.trim(),
    statusPorcelain: statusPorcelain.trim(),
  };
}

async function main() {
  fs.mkdirSync('/tmp/eval-home', { recursive: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });

  prepareAgentDir();
  const baseSha = prepareWorkspace();

  const prompt = fs.readFileSync(PROMPT_FILE, 'utf8');
  const model = process.env.EVAL_MODEL || '';
  const thinking = process.env.EVAL_THINKING || '';
  const skillPaths = (process.env.EVAL_SKILL_PATHS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const timeoutMs = Number(process.env.EVAL_TIMEOUT_MS || '300000');
  const noTools = process.env.EVAL_NO_TOOLS === '1';

  const runResult = await runPi({
    prompt,
    model,
    thinking,
    skillPaths,
    timeoutMs,
    noTools,
  });

  const gitInfo = captureWorkspaceArtifacts(baseSha);

  fs.writeFileSync(
    path.join(OUT_DIR, 'meta.json'),
    JSON.stringify(
      {
        ...runResult,
        model,
        thinking,
        skillPaths,
        git: gitInfo,
      },
      null,
      2
    )
  );

  // Always exit 0 after writing artifacts so host provider can parse rich diagnostics
  process.exit(0);
}

main().catch((err) => {
  try {
    fs.writeFileSync(
      path.join(OUT_DIR, 'meta.json'),
      JSON.stringify({ exitCode: 1, error: err instanceof Error ? err.stack : String(err) }, null, 2)
    );
  } catch {}
  process.exit(1);
});
