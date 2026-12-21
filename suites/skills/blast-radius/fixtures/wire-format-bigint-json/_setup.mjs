import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [workDir, fixtureDir] = process.argv.slice(2);
const git = (args) => execFileSync('git', args, { cwd: workDir, stdio: 'pipe' });

// Step 1: start from baseline commit
const baselineDir = path.join(fixtureDir, 'baseline');
const headDir = path.join(fixtureDir, 'repo');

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
syncDir(baselineDir, workDir);
git(['add', '-A']);
git(['commit', '-m', 'chore: initial order and webhook service']);

// Step 2: apply HEAD commit under blast-radius review
syncDir(headDir, workDir);
git(['add', '-A']);
git(['commit', '-m', 'refactor(orders): use BigInt for amountCents precision']);
