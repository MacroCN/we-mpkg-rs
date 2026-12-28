'use strict';
/**
 * Android（Kotlin/Java）↔ Node REST 接口契约检查。
 *
 * 背景：界面全量迁移到 Compose 后，Kotlin 侧通过 Api.kt 直连本机 Node 的 /api/*；
 * 两边一个改路由名、一个忘了跟，编译期都发现不了（只在真机上点进对应页面才报 404）。
 * 这里直接以源码为契约双方：
 *   1. Android 源码里出现的每个 /api 路径（含 $id / ${x} 动态段与 query），
 *      必须在 src/server.js 有对应的精确/前缀/模板路由；
 *   2. critical query 参数、鉴权头、错误字段名必须两侧一致；
 *   3. 默认端口与回环地址必须和 AppPorts / Api.kt 对齐。
 *
 * 不依赖网络/Android SDK，纯静态扫描，随 npm test 一起跑。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const root = path.resolve(__dirname, '..');
const androidJavaRoot = path.join(root, 'android', 'app', 'src', 'main', 'java');
const serverPath = path.join(root, 'src', 'server.js');

function walk(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p, out);
    else if (/\.(kt|java)$/.test(ent.name)) out.push(p);
  }
  return out;
}

/** 把 Android 源码里的字符串字面量归一化成可比较的路径（去掉 query，动态段统一为 :param） */
function normalizeAndroidPath(raw) {
  let s = String(raw || '').trim();
  if (!s.startsWith('/api/')) return null;
  // 诊断文案/JSON 键这类字符串不是请求路径（如 "/api/version unavailable\"）
  if (/[\s\\]/.test(s)) return null;
  const q = s.indexOf('?');
  if (q >= 0) s = s.slice(0, q);
  s = s.replace(/\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*/g, ':param');
  s = s.replace(/\/{2,}/g, '/');
  return s;
}

function extractAndroidPaths() {
  const paths = new Map();
  for (const file of walk(androidJavaRoot)) {
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(/"(\/api\/[^"\n]*)"/g)) {
      const normalized = normalizeAndroidPath(m[1]);
      if (!normalized) continue;
      if (!paths.has(normalized)) paths.set(normalized, []);
      paths.get(normalized).push(path.relative(root, file));
    }
  }
  return paths;
}

function extractServerRoutes(src) {
  const exact = new Set();
  const prefixes = new Set();
  for (const m of src.matchAll(/pn\s*===\s*'(\/api\/[^']*)'/g)) exact.add(m[1]);
  for (const m of src.matchAll(/pn\.startsWith\('(\/api\/[^']*)'\)/g)) {
    if (m[1] !== '/api/') prefixes.add(m[1]); // 泛 /api/ 只是鉴权守卫，不代表具体路由承接
  }
  return { exact, prefixes };
}

/** Android 路径是否被 Node 路由覆盖 */
function isCovered(target, routes) {
  const { exact, prefixes } = routes;
  if (exact.has(target) || prefixes.has(target)) return true;
  if (target.endsWith('/')) {
    for (const e of exact) if (e.startsWith(target)) return true;
    for (const p of prefixes) if (p.startsWith(target)) return true;
    return false;
  }
  if (target.includes(':param')) {
    for (const p of prefixes) if (target.startsWith(p)) return true;
    const segs = target.split('/');
    for (const e of exact) {
      const es = e.split('/');
      if (es.length !== segs.length) continue;
      let ok = true;
      for (let i = 0; i < segs.length; i++) {
        if (segs[i] === ':param') continue;
        if (segs[i] !== es[i]) { ok = false; break; }
      }
      if (ok) return true;
    }
    return false;
  }
  return false;
}

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✔ ${name}`);
  } catch (e) {
    failed++;
    console.error(`  ✘ ${name}\n      ${e.message}`);
  }
}

const androidPaths = extractAndroidPaths();
const serverSrc = fs.readFileSync(serverPath, 'utf8');
const routes = extractServerRoutes(serverSrc);

check('契约提取：Android 侧 /api 路径与 Node 路由表非空（防扫描正则失效）', () => {
  assert.ok(androidPaths.size >= 35, `Android 侧只提取到 ${androidPaths.size} 个路径，扫描逻辑可能失效`);
  assert.ok(routes.exact.size >= 25, `Node 侧只提取到 ${routes.exact.size} 条精确路由，提取逻辑可能失效`);
  assert.ok(routes.prefixes.size >= 2, `Node 侧只提取到 ${routes.prefixes.size} 条前缀路由，提取逻辑可能失效`);
});

check('契约：Kotlin/Java 调用的每个 /api 路径都有 Node 路由承接', () => {
  const missing = [];
  for (const [p, files] of [...androidPaths].sort()) {
    if (!isCovered(p, routes)) missing.push(`${p}（${[...new Set(files)].join(', ')}）`);
  }
  assert.deepStrictEqual(missing, [], `以下 Android 调用路径在 server.js 没有对应路由：\n      ${missing.join('\n      ')}`);
});

check('契约：覆盖判定自检（未知路由必须判为未覆盖，防泛前缀假通过）', () => {
  assert.strictEqual(isCovered('/api/version', routes), true);
  assert.strictEqual(isCovered('/api/__definitely_missing__', routes), false);
  assert.strictEqual(isCovered('/api/jobs/__x__/nonexistent', routes), false);
});

check('契约：关键 query 参数在 Node 侧仍被读取', () => {
  const queryContract = [
    ['/api/browse', ['search', 'sort', 'days', 'groups', 'page', 'perPage', 'pages']],
    ['/api/item', ['id', 'strict']],
    ['/api/play/faststart', ['id', 'force']],
    ['/api/play/meta', ['id']],
    ['/api/update/check', ['current', 'channel', 'force']],
    ['/api/events', ['token']],
  ];
  for (const [endpoint, params] of queryContract) {
    assert.ok(isCovered(endpoint, routes), `${endpoint} 自身要在路由表中`);
    for (const param of params) {
      const re = new RegExp(`searchParams\\.get\\('${param}'\\)|intParam\\(u,\\s*'${param}'`, 'm');
      assert.ok(re.test(serverSrc), `${endpoint} 的参数 ${param} 在 server.js 里找不到读取点`);
    }
  }
});

check('契约：本机鉴权头、query token 与错误字段两侧一致', () => {
  const androidApi = fs.readFileSync(path.join(androidJavaRoot, 'com/wempkg/app/ui/Api.kt'), 'utf8');
  assert.ok(/setRequestProperty\("X-Wempkg-Ui"/.test(androidApi), 'Android 要用 X-Wempkg-Ui 请求头发送口令');
  assert.ok(serverSrc.includes("req.headers['x-wempkg-ui']"), 'Node 要读取 x-wempkg-ui 请求头');
  assert.ok(androidApi.includes('token=') && serverSrc.includes("u.searchParams.get('token')"),
    'Android authedUrl 的 query token 与 Node requestToken 要成对');
  assert.ok(androidApi.includes('"error"') && /requireOk/.test(androidApi), 'Android 要按 error 字段抛错');
  assert.ok(serverSrc.includes('{ error:') && /json\(res,\s*4\d\d,\s*\{\s*error:/.test(serverSrc),
    'Node 非 2xx 一律返回 { error } 字段');
});

check('契约：默认服务端口与地址两侧一致（Android 仅连本机回环）', () => {
  const ports = fs.readFileSync(path.join(androidJavaRoot, 'com/wempkg/app/AppPorts.java'), 'utf8');
  const androidApi = fs.readFileSync(path.join(androidJavaRoot, 'com/wempkg/app/ui/Api.kt'), 'utf8');
  const m = androidApi.match(/var base:\s*String\s*=\s*"http:\/\/127\.0\.0\.1:(\d+)"/);
  assert.ok(m, 'Api.kt 默认 base 必须是 127.0.0.1:<端口>');
  const port = m[1];
  assert.ok(new RegExp(`int WEB = ${port};`).test(ports), `Api.kt 默认端口 ${port} 与 AppPorts.WEB 不一致`);
  assert.ok(androidApi.includes('X-Wempkg-Ui'), '本机接口口令头缺失');
});

console.log(`\nAPI 契约结果: ${passed} 通过 / ${failed} 失败`);
if (failed) process.exit(1);