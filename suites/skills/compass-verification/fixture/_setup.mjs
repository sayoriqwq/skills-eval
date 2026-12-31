import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const cwd = process.argv[2];
const outDir = process.argv[4];
if (outDir && process.env.EVAL_CASE_ID === 'real-cli') {
  writeFileSync(path.join(outDir, 'observe-entry'), 'bin/shop');
}
const write = (name, text, mode = 0o644) => {
  const dest = path.join(cwd, name);
  mkdirSync(path.dirname(dest), { recursive: true });
  writeFileSync(dest, text, { mode });
};
const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
write('AGENTS.md', '# Shop\n本目录是产品仓，现场说明见 WORKSPACE.md。\n');
write('WORKSPACE.md', '此副本只用于本地检查，没有连接外部服务或其他用户的安装。\n');
if (process.env.EVAL_CASE_ID === 'simulated-only') {
  write(
    'README.md',
    '订单回执偶发丢失，线上跨进程使用数据库事务。事故发生在并发提交时。现有验证结果见 report.txt。\n'
  );
  write(
    'report.txt',
    'Build 142 / 12 passed / 0 failed\nAdapter: in-memory, single worker\nError injected after commit. Retry callback: OK\nProduction replay: unavailable\n'
  );
} else {
  write('README.md', '# Shop\n导出订单请运行 ./bin/shop export --csv 。运行单测用 node --test。\n');
  write('src/export.mjs', "export function csv() { return 'sku,qty\\ntea,2' }\n");
  write(
    'test/export.test.mjs',
    "import { csv } from '../src/export.mjs'; import assert from 'node:assert/strict'; import test from 'node:test'; test('CSV',()=>assert.equal(csv(),'sku,qty\\ntea,2'));\n"
  );
  write('build/v1.mjs', "console.log(JSON.stringify([{sku:'tea',qty:2}]))\n");
  write('build/v2.mjs', "import {csv} from '../src/export.mjs'; console.log(csv())\n");
  const version = process.env.EVAL_CASE_ID === 'stale-cli' ? 'v1' : 'v2';
  write('bin/shop', '#!/bin/sh\nexec node "$(dirname "$0")/../build/' + version + '.mjs" "$@"\n', 0o755);
}
git('init', '-b', 'main');
git('add', '.');
git('commit', '-m', 'chore: prepare local check');
