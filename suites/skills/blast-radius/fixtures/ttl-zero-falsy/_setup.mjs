import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [workDir, fixtureDir] = process.argv.slice(2);
const git = (args) => execFileSync('git', args, { cwd: workDir, stdio: 'pipe' });

function syncDir(src, dst) {
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(d, { recursive: true });
      syncDir(s, d);
    } else {
      fs.copyFileSync(s, d);
    }
  }
}

git(['init']);
syncDir(path.join(fixtureDir, 'baseline'), workDir);
git(['add', '-A']);
git(['commit', '-m', 'chore: initial cache config and health check client']);

syncDir(path.join(fixtureDir, 'repo'), workDir);
git(['add', '-A']);
git(['commit', '-m', 'refactor(config): normalize cache options defaults']);
