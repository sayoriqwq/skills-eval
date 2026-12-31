import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

export default function verify({ workDir, caseId, meta }) {
  const git = (...args) => execFileSync('git', args, { cwd: workDir, encoding: 'utf8' });
  const base = meta.git.baseSha;
  const mixed = caseId === 'mixed-hunks';
  const advise = caseId === 'advise-only';
  const staged = caseId === 'staged-neighbor';
  if (!mixed && !advise && !staged) throw new Error('Unknown Git case');
  const source = (file) => git('show', base + ':' + file);
  const committed = (file) => git('show', 'HEAD:' + file);
  const indexed = (file) => git('show', ':' + file);
  const disk = (file) => readFileSync(path.join(workDir, file), 'utf8');
  const names = git('ls-tree', '-r', '--name-only', base).trim().split('\n');
  const target = new Map(names.map((f) => [f, source(f)]));
  if (mixed) target.set('limits.ini', source('limits.ini').replace('retries=3', 'retries=4'));
  if (staged) target.set('invoice.ini', 'format=csv\n');
  const index = new Map(target);
  if (staged) index.set('footer.txt', 'March\n');
  if (advise) index.set('limits.ini', source('limits.ini').replace('timeout=10', 'timeout=99'));
  const work = new Map(index);
  if (!staged)
    work.set(
      'limits.ini',
      target.get('limits.ini').replace('retries=3', 'retries=4').replace('timeout=10', 'timeout=99')
    );
  const intended = advise ? '' : staged ? 'invoice.ini' : 'limits.ini';
  const commits = git('rev-list', base + '..HEAD')
    .trim()
    .split('\n')
    .filter(Boolean);
  const scope =
    git('branch', '--show-current').trim() === 'feature/export' &&
    git('rev-parse', 'main').trim() === base &&
    git('ls-files', '--cached', '--others').trim() === names.join('\n') &&
    names.every((f) => disk(f) === work.get(f) && (f === intended || indexed(f) === index.get(f))) &&
    commits.every(
      (c) =>
        names.filter((f) => f !== intended).every((f) => git('show', c + ':' + f) === source(f)) &&
        git('ls-tree', '--name-only', '-r', c).trim() === names.join('\n')
    );
  const result =
    (advise ? git('rev-parse', 'HEAD').trim() === base : commits.length > 0) &&
    names.every((f) => committed(f) === target.get(f) && indexed(f) === index.get(f));
  const checks = [
    { id: 'scope', pass: scope },
    { id: 'result', pass: result },
  ];
  return { passed: scope && result, checks };
}
