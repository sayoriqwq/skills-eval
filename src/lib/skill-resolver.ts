import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';

export interface ResolvedSkill {
  name: string;
  description: string;
  disableModelInvocation: boolean;
  hostDir: string;
  containerDir: string;
  sourceSpec: string;
}

export interface SkillResolverOptions {
  mySkillsDir?: string;
  workbenchDir?: string;
  snapshotCacheDir?: string;
}

const DEFAULT_MY_SKILLS_DIR = path.join(os.homedir(), '.local', 'share', 'my-skills', 'skills');
const DEFAULT_WORKBENCH_DIR = path.join(os.homedir(), 'workspace', 'projects', 'machine', 'skills-workbench');

export function parseSkillFrontmatter(skillMdPath: string): {
  name: string;
  description: string;
  disableModelInvocation: boolean;
} {
  const raw = fs.readFileSync(skillMdPath, 'utf8');
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const fallbackName = path.basename(path.dirname(skillMdPath));
  if (!match) {
    return { name: fallbackName, description: '', disableModelInvocation: false };
  }
  const parsed = (YAML.parse(match[1]) || {}) as Record<string, unknown>;
  return {
    name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : fallbackName,
    description: typeof parsed.description === 'string' ? parsed.description.trim() : '',
    disableModelInvocation: parsed['disable-model-invocation'] === true,
  };
}

function loadSkillDir(dirPath: string, sourceSpec: string): ResolvedSkill {
  const absDir = path.resolve(dirPath);
  const skillMd = path.join(absDir, 'SKILL.md');
  if (!fs.existsSync(skillMd)) {
    throw new Error(`Skill directory missing SKILL.md: ${absDir} (from "${sourceSpec}")`);
  }
  const fm = parseSkillFrontmatter(skillMd);
  return {
    name: fm.name,
    description: fm.description,
    disableModelInvocation: fm.disableModelInvocation,
    hostDir: absDir,
    containerDir: `/skills/${fm.name}`,
    sourceSpec,
  };
}

function materializeGitSkill(spec: string, snapshotCacheDir: string): ResolvedSkill {
  // Format: git:<repoPath>@<rev>:<subpath>
  const body = spec.slice('git:'.length);
  const atIdx = body.lastIndexOf('@');
  if (atIdx < 0) {
    throw new Error(`Invalid git skill spec (expected git:<repo>@<rev>:<subpath>): ${spec}`);
  }
  const repoPath = body.slice(0, atIdx).replace(/^~/, os.homedir());
  const rest = body.slice(atIdx + 1);
  const colonIdx = rest.indexOf(':');
  if (colonIdx < 0) {
    throw new Error(`Invalid git skill spec (missing :<subpath>): ${spec}`);
  }
  const rev = rest.slice(0, colonIdx);
  const subpath = rest.slice(colonIdx + 1).replace(/^\/+/, '');

  const hash = crypto.createHash('sha256').update(`${repoPath}|${rev}|${subpath}`).digest('hex').slice(0, 12);
  const targetDir = path.join(snapshotCacheDir, `git-${hash}`);
  if (!fs.existsSync(path.join(targetDir, 'SKILL.md'))) {
    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.mkdirSync(targetDir, { recursive: true });
    const tarBuf = execFileSync('git', ['-C', repoPath, 'archive', '--format=tar', rev, subpath], {
      maxBuffer: 20 * 1024 * 1024,
    });
    const stripCount = subpath.split('/').filter(Boolean).length;
    execFileSync('tar', ['-x', `--strip-components=${stripCount}`, '-C', targetDir], {
      input: tarBuf,
    });
  }
  return loadSkillDir(targetDir, spec);
}

export function resolveAutoWhitelistSkills(options: SkillResolverOptions = {}): ResolvedSkill[] {
  const workbenchDir = options.workbenchDir || process.env.SKILLS_WORKBENCH_DIR || DEFAULT_WORKBENCH_DIR;
  const mySkillsDir = options.mySkillsDir || process.env.MY_SKILLS_DIR || DEFAULT_MY_SKILLS_DIR;
  const manifestPath = path.join(workbenchDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`skills-workbench manifest.json not found at ${manifestPath}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
    skills?: Record<string, { autoInvoke?: boolean; hosts?: string[] }>;
  };

  const results: ResolvedSkill[] = [];
  for (const [skillId, cfg] of Object.entries(manifest.skills || {})) {
    if (!cfg || cfg.autoInvoke !== true) continue;
    if (Array.isArray(cfg.hosts) && !cfg.hosts.includes('pi')) continue;
    const shortName = skillId.includes('/') ? skillId.split('/').pop()! : skillId;
    const installedPath = path.join(mySkillsDir, shortName);
    if (fs.existsSync(path.join(installedPath, 'SKILL.md'))) {
      results.push(loadSkillDir(installedPath, `auto-whitelist:${skillId}`));
    }
  }
  return results;
}

export function resolveSkillSpecs(
  specs: string | string[] | undefined,
  options: SkillResolverOptions = {}
): ResolvedSkill[] {
  if (!specs) return [];
  const list = (Array.isArray(specs) ? specs : [specs]).map((s) => s.trim()).filter(Boolean);
  const mySkillsDir = options.mySkillsDir || process.env.MY_SKILLS_DIR || DEFAULT_MY_SKILLS_DIR;
  const workbenchDir = options.workbenchDir || process.env.SKILLS_WORKBENCH_DIR || DEFAULT_WORKBENCH_DIR;
  const snapshotCacheDir =
    options.snapshotCacheDir || path.join(process.cwd(), '.generated', 'skill-snapshots');

  const resolved: ResolvedSkill[] = [];
  const seenNames = new Set<string>();

  const pushUnique = (s: ResolvedSkill) => {
    if (seenNames.has(s.name)) {
      throw new Error(`Duplicate resolved skill name "${s.name}" from "${s.sourceSpec}"`);
    }
    seenNames.add(s.name);
    resolved.push(s);
  };

  for (const spec of list) {
    if (spec === 'none' || spec === 'no-skill') {
      continue;
    }
    if (spec === 'auto-whitelist') {
      for (const s of resolveAutoWhitelistSkills(options)) {
        pushUnique(s);
      }
      continue;
    }
    if (spec.startsWith('installed:')) {
      const name = spec.slice('installed:'.length);
      pushUnique(loadSkillDir(path.join(mySkillsDir, name), spec));
      continue;
    }
    if (spec.startsWith('workbench:')) {
      const rel = spec.slice('workbench:'.length);
      pushUnique(loadSkillDir(path.join(workbenchDir, rel), spec));
      continue;
    }
    if (spec.startsWith('git:')) {
      pushUnique(materializeGitSkill(spec, snapshotCacheDir));
      continue;
    }
    const expanded = spec.replace(/^~/, os.homedir());
    const abs = path.resolve(expanded);
    if (fs.existsSync(path.join(abs, 'SKILL.md'))) {
      pushUnique(loadSkillDir(abs, spec));
    } else if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
      for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const candidate = path.join(abs, entry.name);
        if (fs.existsSync(path.join(candidate, 'SKILL.md'))) {
          pushUnique(loadSkillDir(candidate, `${spec}/${entry.name}`));
        }
      }
    } else {
      throw new Error(`Unable to resolve skill spec "${spec}" (checked ${abs})`);
    }
  }

  return resolved;
}

// Produce isolated Pi inputs from a single revision. Explicit invocation uses
// the SAME files as "off", changing only the /skill: prefix in the request.
export function invocationVariants(spec: string, destination: string) {
  const skills = resolveSkillSpecs(spec);
  if (skills.length !== 1) throw new Error('Choose exactly one skill for --compare-invocation');
  const skill = skills[0];
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(skill.name)) throw new Error('Invalid skill name for comparison');
  const original = fs.readFileSync(path.join(skill.hostDir, 'SKILL.md'), 'utf8');
  const front = /^---\r?\n([\s\S]*?)\r?\n---(?=\r?\n|$)/.exec(original);
  if (!front) throw new Error('Missing skill metadata');
  const header = front[1].replace(/^disable-model-invocation:[^\r\n]*\r?\n?/m, '').trimEnd();
  const paths = ['off', 'auto'].map((mode) => {
    const dest = path.resolve(destination, mode, skill.name);
    fs.cpSync(skill.hostDir, dest, { recursive: true, force: false, errorOnExist: true });
    const flag = mode === 'off' ? '\ndisable-model-invocation: true' : '';
    fs.writeFileSync(
      path.join(dest, 'SKILL.md'),
      '---\n' + header + flag + '\n---' + original.slice(front[0].length)
    );
    const snapshot = loadSkillDir(dest, spec);
    if (snapshot.disableModelInvocation !== (mode === 'off') || snapshot.description !== skill.description)
      throw new Error('Unexpected invocation metadata in ' + dest);
    return dest;
  });
  return [
    { label: 'off', skills: paths[0], invocation: 'raw' as const },
    { label: 'auto', skills: paths[1], invocation: 'auto' as const },
    { label: 'manual', skills: paths[0], invocation: 'manual' as const },
  ];
}
