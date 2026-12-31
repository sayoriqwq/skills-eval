import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface AuthSnapshotOptions {
  hostPiAgentDir?: string;
  snapshotDir?: string;
  model?: string;
  skipPreflight?: boolean;
}

const AUTH_FILES = ['auth.json', 'models.json', 'models-store.json'] as const;
const preflightDone = new Set<string>();

export function ensureDockerReady(): { os: string; arch: string; version: string } {
  try {
    const out = execFileSync(
      'docker',
      ['info', '--format', '{{.OperatingSystem}}|{{.Architecture}}|{{.ServerVersion}}'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 8000 }
    ).trim();
    const [osName, arch, version] = out.split('|');
    return { os: osName || 'unknown', arch: arch || 'unknown', version: version || 'unknown' };
  } catch (err) {
    throw new Error(
      `Docker daemon is unreachable. Start OrbStack first (\`orb start\`). Details: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}

export function ensureImageExists(image: string): void {
  try {
    execFileSync('docker', ['image', 'inspect', image], { stdio: 'ignore', timeout: 5000 });
  } catch {
    throw new Error(
      `Docker image "${image}" not found. Build it first with: pnpm build-image`
    );
  }
}

export function prepareAuthSnapshot(options: AuthSnapshotOptions = {}): string {
  const hostAgentDir =
    options.hostPiAgentDir ||
    process.env.PI_CODING_AGENT_DIR ||
    path.join(os.homedir(), '.pi', 'agent');
  const snapshotDir =
    options.snapshotDir ||
    path.join(process.cwd(), '.generated', 'auth-snapshot');

  const preflightKey = `${hostAgentDir}|${options.model || 'default'}`;
  if (!options.skipPreflight && !preflightDone.has(preflightKey)) {
    try {
      const checkArgs = ['auth', 'check', '--json'];
      if (options.model) {
        checkArgs.push('--model', options.model);
      }
      execFileSync('pi', checkArgs, {
        stdio: 'ignore',
        timeout: 15000,
        env: {
          ...process.env,
          PI_CODING_AGENT_DIR: hostAgentDir,
        },
      });
    } catch {
      // Non-fatal: models using env API keys or offline tests may not need pi auth check
    }
    preflightDone.add(preflightKey);
  }

  fs.mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });
  for (const file of AUTH_FILES) {
    const src = path.join(hostAgentDir, file);
    const dst = path.join(snapshotDir, file);
    if (fs.existsSync(src)) {
      if (options.model?.startsWith('openai-codex/')) {
        const data = JSON.parse(fs.readFileSync(src, 'utf8'));
        const source = file === 'models.json' ? data.providers : data;
        const entry = { 'openai-codex': source?.['openai-codex'] };
        fs.writeFileSync(dst, JSON.stringify(file === 'models.json' ? { providers: entry } : entry), { mode: 0o600 });
      } else {
        fs.copyFileSync(src, dst);
      }
      fs.chmodSync(dst, 0o600);
    } else if (fs.existsSync(dst)) {
      fs.rmSync(dst, { force: true });
    }
  }

  return snapshotDir;
}
