'use strict';
/**
 * 覆盖率门禁：跑一遍离线自检，统计 src/ 的行覆盖，低于阈值就让 CI 红。
 *
 * 为什么自己做而不是上 c8/nyc：自检是自研 runner（node test/run-tests.js），
 * 不是 node:test，c8 的 hook 用不上；V8 自带的 NODE_V8_COVERAGE 够用且零依赖。
 *
 * 口径：只算 src/ 下的 .js，跳过空行、纯注释行。每行取「包含它的最内层区间」的命中数 ——
 * 不能拿函数级区间算，那样一个函数被调过一次，函数体里没走到的分支也会被算成覆盖。
 *
 * 用法：
 *   node tools/coverage.js            # 跑测试并打印
 *   node tools/coverage.js --min 55   # 低于 55% 退出码 1
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const MIN = (() => {
  const i = process.argv.indexOf('--min');
  if (i > 0 && process.argv[i + 1]) return Number(process.argv[i + 1]);
  return Number(process.env.COVERAGE_MIN || 0);
})();

function collect(dir, acc) {
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    if (st.isDirectory()) collect(p, acc);
    else if (name.endsWith('.json')) {
      let d;
      try { d = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { continue; }
      for (const r of d.result || []) {
        if (!r.url.startsWith('file://')) continue;
        const file = r.url.slice(7);
        if (!file.startsWith(path.join(ROOT, 'src') + path.sep)) continue;
        if (!acc.has(file)) acc.set(file, []);
        const ranges = acc.get(file);
        for (const fn of r.functions || []) {
          for (const rg of fn.ranges || []) {
            ranges.push({ s: rg.startOffset, e: rg.endOffset, c: rg.count });
          }
        }
      }
    }
  }
}

function measure(dir) {
  const files = new Map();
  collect(dir, files);
  const rows = [];
  for (const [file, ranges] of files) {
    const src = fs.readFileSync(file, 'utf8');
    const lines = src.split('\n');
    const starts = [0];
    for (let i = 0; i < src.length; i++) if (src[i] === '\n') starts.push(i + 1);
    let total = 0;
    let covered = 0;
    for (let i = 0; i < starts.length; i++) {
      const t = (lines[i] || '').trim();
      if (!t || t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) continue;
      const off = starts[i];
      let best = null;
      for (const rg of ranges) {
        if (rg.s <= off && off < rg.e && (!best || rg.e - rg.s < best.e - best.s)) best = rg;
      }
      total++;
      if (best && best.c > 0) covered++;
    }
    rows.push({ file: path.relative(ROOT, file), total, covered, pct: total ? (covered / total) * 100 : 100 });
  }
  rows.sort((a, b) => a.pct - b.pct);
  return rows;
}

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wempkg-cov-'));
const child = spawnSync(process.execPath, ['test/run-tests.js'], {
  cwd: ROOT,
  stdio: 'inherit',
  env: { ...process.env, NODE_V8_COVERAGE: outDir },
});
if (child.status !== 0) {
  console.error(`\n自检失败（exit ${child.status}），覆盖率不统计。`);
  process.exit(child.status || 1);
}

const rows = measure(outDir);
let total = 0;
let covered = 0;
for (const r of rows) { total += r.total; covered += r.covered; }

console.log('\n覆盖率（src/，行口径）：');
for (const r of rows) {
  console.log(`  ${r.pct.toFixed(0).padStart(3)}%  ${String(r.covered).padStart(5)}/${String(r.total).padEnd(5)}  ${r.file}`);
}
const pct = total ? (covered / total) * 100 : 100;
console.log(`\n合计 ${covered}/${total} = ${pct.toFixed(1)}%`);

try { fs.rmSync(outDir, { recursive: true, force: true }); } catch { /* ignore */ }

if (MIN && pct + 1e-9 < MIN) {
  console.error(`\n::error::覆盖率 ${pct.toFixed(1)}% 低于门禁 ${MIN}%（补测试或临时调低 --min，但别习惯性调低）`);
  process.exit(1);
}
