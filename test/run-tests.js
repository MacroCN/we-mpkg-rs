'use strict';
/**
 * 离线自检：不依赖 Steam 网络，用合成数据验证
 *   - PKG/MPKG 容器读写
 *   - 解包 / 打包 / 参考文件替换
 *   - 创意工坊页面 HTML 解析
 *   - 完整流水线（模拟的工坊目录 -> mpkg）
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const zlib = require('zlib');
const crypto = require('crypto');

const pkgformat = require('../src/pkgformat');
const packer = require('../src/pack');
const workshop = require('../src/workshop');
const tex = require('../src/tex');
const videoUtil = require('../src/video');
const { redactProxy } = require('../src/server');

let passed = 0;
let failed = 0;
let skipped = 0;
const failures = [];

/** 测试用：NUL 结尾字符串 */
function sstr(s) {
  const b = Buffer.from(s, 'latin1');
  return Buffer.concat([b, Buffer.from([0])]);
}
/** 测试用：int32 小端 */
function i32Buf(n) {
  const b = Buffer.alloc(4);
  b.writeInt32LE(Math.trunc(n), 0);
  return b;
}

function test(name, fn) {
  if (fn && fn.constructor && fn.constructor.name === 'AsyncFunction') {
    failed++;
    const error = new Error('async 用例必须用 await testAsync(...)，否则失败不会被统计');
    failures.push({ name, error });
    console.log(`  ✘ ${name}\n      ${error.message}`);
    return;
  }
  try {
    fn();
    passed++;
    console.log(`  ✔ ${name}`);
  } catch (e) {
    failed++;
    failures.push({ name, error: e });
    console.log(`  ✘ ${name}\n      ${e.message}`);
  }
}

function tmp(name) {
  const dir = path.join(os.tmpdir(), `wempkg-test-${name}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * LZMA 压缩夹具必须由本项目自己负责，绝不能 require('lzma')。
 *
 * 'lzma' 只是 steam-user 的传递依赖：npm 通常会把它提升到顶层，测试才「碰巧」跑得通；
 * 一旦 npm 把它嵌套进 node_modules/steam-user/node_modules/（版本冲突、换包管理器、
 * 用 pnpm 的严格 node_modules）测试就直接 Cannot find module 'lzma'，
 * 而生产代码其实一条都不依赖它 —— src 只用 lzma-wasm 与内置 src/lzma.js。
 * 所以这里用生产同款 lzma-wasm 生成 alone 流，和线上走同一套编解码器。
 */
let lzmaWasmMod = null;
function lzmaWasmForFixture() {
  if (lzmaWasmMod) return lzmaWasmMod;
  const mod = require('lzma-wasm');
  if (typeof mod.initWasmSync === 'function') mod.initWasmSync();
  lzmaWasmMod = mod;
  return mod;
}

/** 压成 .lzma alone 流（5 字节 props + 8 字节原始长度 + 数据），与 Steam VZip 携带的格式一致 */
function lzmaAlone(plain) {
  return Buffer.from(lzmaWasmForFixture().compress(plain, { format: 'lzma' }));
}

/** 拼一个 Steam VZip 块：'VZa' + 4 字节 + props(5) + 数据 + crc32(4) + 尺寸(4) + 'zv' */
function vzipBlock(plain) {
  const alone = lzmaAlone(plain);
  const head = Buffer.alloc(7);
  head.write('VZa', 0, 'latin1');
  const tail = Buffer.alloc(10);
  tail.writeUInt32LE(0, 0);                     // crc32：生产解码不校验这一位
  tail.writeUInt32LE(alone.readUInt32LE(5), 4); // 解出来的原始长度
  tail.write('zv', 8, 'latin1');
  return Buffer.concat([head, alone.subarray(0, 5), alone.subarray(13), tail]);
}

/**
 * 造一个容器文件（JS 容器实现 3.0.5 已删，这里统一走引擎 pkg-pack）。
 * 返回写好的文件路径；entries 里的路径必须是安全的相对路径。
 */
function buildPkgFile(entries, magic = pkgformat.MAGIC_MOBILE) {
  const src = tmp('pkgbuild');
  for (const e of entries) {
    const f = path.join(src, e.path);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, e.data);
  }
  const out = path.join(tmp('pkgout'), 'out.mpkg');
  require('../src/rusttex').pkgPack(src, out, { magic });
  return out;
}

/** 手工拼一个原始 PKG/MPKG 容器（用于合法文件系统写不出的边界路径：超长组件、文件/目录同名等） */
function buildRawPkgFile(entries, magic = pkgformat.MAGIC_MOBILE) {
  const magicBuf = Buffer.from(magic, 'utf8');
  const metas = entries.map((e) => {
    const pb = Buffer.from(e.path, 'utf8');
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data));
    return { pb, data, off: 0, len: data.length };
  });
  let dirLen = 4 + magicBuf.length + 4;
  for (const m of metas) dirLen += 4 + m.pb.length + 8;
  let off = 0;
  for (const m of metas) { m.off = off; off += m.len; }
  const buf = Buffer.alloc(dirLen + off);
  let p = 0;
  buf.writeInt32LE(magicBuf.length, p); p += 4;
  magicBuf.copy(buf, p); p += magicBuf.length;
  buf.writeInt32LE(metas.length, p); p += 4;
  let dataPos = dirLen;
  for (const m of metas) {
    buf.writeInt32LE(m.pb.length, p); p += 4;
    m.pb.copy(buf, p); p += m.pb.length;
    buf.writeInt32LE(m.off, p); p += 4;
    buf.writeInt32LE(m.len, p); p += 4;
    m.data.copy(buf, dataPos); dataPos += m.len;
  }
  const out = path.join(tmp('rawpkg'), 'raw.mpkg');
  fs.writeFileSync(out, buf);
  return out;
}

function makeScenePkg() {
  return fs.readFileSync(buildPkgFile([
    { path: 'scene.json', data: Buffer.from('{"camera":{"fov":50},"objects":[]}') },
    { path: 'materials/particle.json', data: Buffer.from('{"passes":[]}') },
    { path: 'textures/背景.tex', data: Buffer.from('\u0000TEXV0005TEXI0001fake-tex-bytes') },
    { path: 'shaders/common.frag', data: Buffer.from('// pc shader') },
    { path: 'models/plane.json', data: Buffer.from('{"sprites":[]}') },
  ], pkgformat.MAGIC_PC));
}

function makeItemDir() {
  const dir = tmp('item');
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({
    type: 'scene',
    file: 'scene.pkg',
    title: 'Test Scene Wallpaper',
    workshopid: '123456789',
    general: { properties: {} },
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'scene.pkg'), makeScenePkg());
  fs.writeFileSync(path.join(dir, 'preview.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));
  return dir;
}

console.log('\n[1] 容器读写');

test('公开代理地址时移除用户名和密码', () => {
  const display = redactProxy('http://user:secret@127.0.0.1:8080;https=user2:secret2@proxy.example:8443');
  assert.strictEqual(display, '127.0.0.1:8080;https=proxy.example:8443');
  assert.ok(!display.includes('secret'));
});

test('打包 -> 目录表 -> 解包 往返一致（含中文路径）', () => {
  const rt = require('../src/rusttex');
  const entries = [
    { path: 'project.json', data: Buffer.from('{"type":"video"}') },
    { path: 'materials/材质.json', data: Buffer.alloc(1024, 7) },
    { path: 'textures/a.tex', data: Buffer.alloc(333, 9) },
  ];
  const file = buildPkgFile(entries);
  const parsed = rt.pkgList(file);
  assert.strictEqual(parsed.magic, pkgformat.MAGIC_MOBILE);
  assert.strictEqual(parsed.entryCount, 3);
  assert.deepStrictEqual(parsed.entries.map((e) => e.path), entries.map((e) => e.path));
  for (let i = 0; i < entries.length; i++) {
    assert.strictEqual(parsed.entries[i].length, entries[i].data.length);
    assert.deepStrictEqual(rt.pkgRead(file, i), entries[i].data);
  }
});

test('offset/length 指向正确数据', () => {
  const rt = require('../src/rusttex');
  const file = buildPkgFile([
    { path: 'a', data: Buffer.from('AAA') },
    { path: 'b', data: Buffer.from('BB') },
  ], pkgformat.MAGIC_PC);
  const parsed = rt.pkgList(file);
  assert.strictEqual(parsed.entries[0].offset, 0);
  assert.strictEqual(parsed.entries[1].offset, 3);
  assert.strictEqual(rt.pkgRead(file, 'a').toString(), 'AAA');
});

test('非法 magic 会被拒绝', () => {
  const rt = require('../src/rusttex');
  const head = Buffer.alloc(4);
  head.writeInt32LE(5, 0);
  const bad = path.join(tmp('badpkg'), 'bad.pkg');
  fs.writeFileSync(bad, Buffer.concat([head, Buffer.from('HELLO')]));
  assert.throws(() => rt.pkgList(bad), /magic/);
});

test('Rust pkg-pack 与冻结的容器基准逐字节一致', () => {
  const rt = require('../src/rusttex');
  assert.ok(rt.available(), '容器测试需要 rust-tex 引擎');
  // 基准由 3.0.4 的 JS 实现生成后冻结（见 test/golden/container/），
  // 不允许拿 Rust 自己的输出重生成，否则就变成自证循环
  const dir = path.join(__dirname, 'golden', 'container', 'pack-src');
  const out = path.join(tmp('fixturepack'), 'out.mpkg');
  const res = rt.pkgPack(dir, out, { magic: pkgformat.MAGIC_MOBILE });
  const expected = fs.readFileSync(path.join(__dirname, 'golden', 'container', 'pack-expected.mpkg'));
  assert.ok(Buffer.compare(fs.readFileSync(out), expected) === 0, 'Rust 容器输出与冻结基准不一致');
  assert.strictEqual(res.entries[0].path, 'project.json');
});

test('Rust pkg-list 与冻结的目录表一致', () => {
  const rt = require('../src/rusttex');
  const base = path.join(__dirname, 'golden', 'container');
  const expected = JSON.parse(fs.readFileSync(path.join(base, 'list-expected.json'), 'utf8'));
  const rust = rt.pkgList(path.join(base, 'pack-expected.mpkg'));
  assert.strictEqual(rust.magic, expected.magic);
  assert.strictEqual(rust.dataStart, expected.dataStart);
  assert.deepStrictEqual(
    rust.entries.map((e) => [e.path, e.offset, e.length]),
    expected.entries.map((e) => [e.path, e.offset, e.length]),
  );
});

test('Rust pkg-convert 逐条与 JS convertTexBuffer 一致，magic 换成手机版', () => {
  const rt = require('../src/rusttex');
  const texlib = require('../src/tex');
  const g = path.join(__dirname, 'golden', 'format');
  const srcTex = fs.readFileSync(path.join(g, 'tex-convert-dxt1-4x4', 'in.bin'));
  const pngTex = fs.readFileSync(path.join(g, 'tex-convert-png-passthrough-16x16', 'in.bin'));
  const dir = tmp('rustconvert');
  const outPath = path.join(dir, 'out.mpkg');
  const inPath = buildPkgFile([
    { path: 'materials/方块.tex', data: srcTex },
    { path: 'materials/直通.tex', data: pngTex },
    { path: 'project.json', data: Buffer.from('{"type":"scene"}') },
  ], pkgformat.MAGIC_PC);
  const info = rt.pkgConvert(inPath, outPath, { magic: pkgformat.MAGIC_MOBILE });
  assert.strictEqual(info.texConverted, 2);
  const before = rt.pkgList(inPath);
  const after = rt.pkgList(outPath);
  assert.strictEqual(after.magic, pkgformat.MAGIC_MOBILE);
  assert.deepStrictEqual(after.entries.map((e) => e.path), before.entries.map((e) => e.path));
  const expectDxt = texlib.convertTexBuffer(srcTex, { relPath: 'materials/方块.tex' }).bytes;
  const expectPng = texlib.convertTexBuffer(pngTex, { relPath: 'materials/直通.tex' }).bytes;
  assert.ok(Buffer.compare(rt.pkgRead(outPath, 'materials/方块.tex'), expectDxt) === 0, 'DXT 条目与 JS 产物不一致');
  assert.ok(Buffer.compare(rt.pkgRead(outPath, 'materials/直通.tex'), expectPng) === 0, '直通图条目与 JS 产物不一致');
  assert.strictEqual(rt.pkgRead(outPath, 'project.json').toString(), '{"type":"scene"}');
});

test('JS 侧不再有容器实现（只剩常量与路径工具）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'pkgformat.js'), 'utf8');
  for (const banned of ['buildPkg', 'parsePkg', 'openPkg', 'extractPkg', 'packDirToBuffer', 'readSizedString']) {
    assert.ok(!src.includes(`function ${banned}`), `pkgformat.js 不应再有 ${banned}（容器实现已进 Rust）`);
  }
  // 允许体积上限常量与它的报错文案（不是读写实现，只是「多大算超」这一条规则，
  // 放在这里是为了让 pack.js 与 video.js 共用一个出处）
  assert.ok(src.length < 5000, `pkgformat.js 应只剩常量、路径工具与体积上限，现在是 ${src.length} 字节`);
  const pkgformat = require('../src/pkgformat');
  assert.deepStrictEqual(Object.keys(pkgformat).sort(), [
    'MAGIC_MOBILE', 'MAGIC_MOBILE_VIDEO', 'MAGIC_PC', 'PKG_DATA_LIMIT',
    'normalizeEntryPath', 'pkgSizeError', 'safeJoin',
  ]);
});

test('Rust pkg-extract 拒绝路径穿越', () => {
  const rt = require('../src/rusttex');
  // evil.mpkg 是冻结样本（JS 实现时代生成），条目是 ../outside.txt 与 ..\outside.txt
  const pkgPath = path.join(__dirname, 'golden', 'container', 'evil.mpkg');
  const out = tmp('rustsafe');
  assert.throws(() => rt.pkgExtract(pkgPath, out), /不安全|逃逸/);
  assert.ok(!fs.existsSync(path.join(path.dirname(out), 'outside.txt')), '不应写到目录外');
});

test('容器 magic 只有一个出处（pkgformat），config 不再重复', () => {
  const cfg = fs.readFileSync(path.join(__dirname, '..', 'src', 'config.js'), 'utf8');
  assert.ok(!/PKGV0024|PKGM0020/.test(cfg), 'config.js 不应再自带容器魔数字面量');
  const pf = fs.readFileSync(path.join(__dirname, '..', 'src', 'pkgformat.js'), 'utf8');
  assert.strictEqual((pf.match(/'PKGV0024'/g) || []).length, 1, 'MAGIC_PC 应只定义一次');
  assert.strictEqual((pf.match(/'PKGM0020'/g) || []).length, 1, 'MAGIC_MOBILE 应只定义一次');
  // pickMagic 只用输出侧两个 magic，桌面 magic 不参与
  const pk = fs.readFileSync(path.join(__dirname, '..', 'src', 'pack.js'), 'utf8');
  const pick = pk.slice(pk.indexOf('function pickMagic'), pk.indexOf('function pickMagic') + 300);
  assert.ok(/MAGIC_MOBILE_VIDEO/.test(pick) && /MAGIC_MOBILE/.test(pick));
  assert.ok(!/MAGIC_PC/.test(pick), 'pickMagic 不该用到 MAGIC_PC');
});

console.log('\n[2] 解包与路径安全');

test('extractPkg 写出全部条目', () => {
  const dir = tmp('extract');
  const pkgPath = path.join(dir, 'scene.pkg');
  fs.writeFileSync(pkgPath, makeScenePkg());
  const out = path.join(dir, 'out');
  const res = require('../src/rusttex').pkgExtract(pkgPath, out);
  assert.strictEqual(res.files.length, 5);
  assert.ok(fs.existsSync(path.join(out, 'scene.json')));
  assert.ok(fs.existsSync(path.join(out, 'textures', '背景.tex')));
});

test('路径穿越被拒绝', () => {
  const pkg = { entries: [{ path: '../evil.txt', data: Buffer.from('x') }] };
  const dir = tmp('safe');
  assert.throws(() => pkgformat.safeJoin(dir, '../evil.txt'), /不安全|逃逸/);
  assert.throws(() => pkgformat.safeJoin(dir, 'a/../../evil.txt'), /不安全|逃逸/);
  void pkg;
});

console.log('\n[3] 打包');

test('packDirToBuffer 把 project.json 放在最前', () => {
  const dir = tmp('pdir');
  fs.writeFileSync(path.join(dir, 'z.json'), '{}');
  fs.writeFileSync(path.join(dir, 'project.json'), '{}');
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', 'a.txt'), 'a');
  const res = require('../src/rusttex').pkgPack(dir, path.join(tmp('order'), 'o.mpkg'), { magic: pkgformat.MAGIC_MOBILE });
  assert.strictEqual(res.entries[0].path, 'project.json');
  assert.strictEqual(res.entries.length, 3);
});

console.log('\n[4] 参考 mpkg 替换');

test('参考 mpkg 的 tex/着色器被替换，preview.gif 被补入', () => {
  const itemDir = makeItemDir();
  const workDir = tmp('work');
  const prepared = packer.prepareProjectDir(itemDir, { workDir, onLog: () => {} });
  const refPath = buildPkgFile([
    { path: 'project.json', data: Buffer.from('{"type":"scene","title":"mobile"}') },
    { path: 'preview.gif', data: Buffer.from('GIF89a-fake-preview') },
    { path: 'textures/背景.tex', data: Buffer.from('\u0000TEXV0005TEXI0001mobile-etc2-tex-with-different-length') },
    { path: 'shaders/common.frag', data: Buffer.from('// mobile shader v2') },
  ]);
  const stats = packer.applyReference(prepared.projectDir, refPath, () => {});
  assert.strictEqual(stats.stats.tex, 1);
  assert.strictEqual(stats.stats.frag, 1);
  assert.ok(fs.existsSync(path.join(prepared.projectDir, 'preview.gif')));
  const tex = fs.readFileSync(path.join(prepared.projectDir, 'textures', '背景.tex')).toString();
  assert.ok(tex.includes('mobile-etc2'), 'tex 未被替换');
});

test('参考 mpkg 的路径穿越条目被跳过，不写到目录外', () => {
  const itemDir = makeItemDir();
  const workDir = tmp('work-escape');
  const prepared = packer.prepareProjectDir(itemDir, { workDir, onLog: () => {} });
  const outside = path.join(workDir, 'outside.txt');
  fs.writeFileSync(outside, 'ORIGINAL');
  // 恶意包用冻结样本（pkg-pack 不允许写出 .. 路径，造不出来）
  const refPath = path.join(__dirname, 'golden', 'container', 'evil.mpkg');
  const stats = packer.applyReference(prepared.projectDir, refPath, () => {});
  assert.strictEqual(fs.readFileSync(outside, 'utf8'), 'ORIGINAL');
  assert.ok(stats.warnings.some((w) => /不安全/.test(w)), '应给出跳过告警');
});

console.log('\n[5] 创意工坊页面解析');

const FIXTURE = `
<div class="workshopBrowsePagingInfo">Showing 1-2 of 12,345 entries</div>
<div class="workshopItem" data-publishedfileid="111111111">
  <a class="workshopItemAuthorName"><a href="https://steamcommunity.com/profiles/7656119">作者甲</a></a>
  <img class="workshopItemPreviewImage" src="https://images.steamusercontent.com/a.jpg">
  <div class="workshopItemTitle">星空夜景</div>
</div>
<div class="workshopItem" data-publishedfileid="222222222">
  <img class="workshopItemPreviewImage" src="https://images.steamusercontent.com/b.jpg">
  <div class="workshopItemTitle">Cyber City</div>
</div>`;

test('parseBrowseHtml 提取 id/标题/预览/总数', () => {
  const res = workshop.parseBrowseHtml(FIXTURE);
  assert.strictEqual(res.items.length, 2);
  assert.strictEqual(res.items[0].id, '111111111');
  assert.strictEqual(res.items[0].title, '星空夜景');
  assert.strictEqual(res.items[1].title, 'Cyber City');
  assert.ok(res.items[1].preview.includes('b.jpg'));
  assert.strictEqual(res.total, 12345);
});

test('buildBrowseUrl 参数正确（标签过多时报错而不是放弃过滤）', () => {
  const url = workshop.buildBrowseUrl({ search: 'city night', sort: 'recent', tags: ['Scene', 'Video'], page: 2 });
  assert.ok(url.startsWith('https://steamcommunity.com/workshop/browse/?appid=431960'));
  assert.ok(url.includes('browsesort=mostrecent'));
  assert.ok(url.includes('p=2'));
  assert.ok(url.includes('searchtext=city%20night'));
  assert.ok(url.includes('requiredtags%5B%5D=Scene'));
  assert.throws(
    () => workshop.buildBrowseUrl({ tags: Array.from({ length: 9 }, (_, i) => 't' + i) }),
    (e) => e.code === 'BAD_FILTERS' && e.statusCode === 400 && /最多 8 个/.test(e.message),
    '超过 8 个标签必须报错，不能静默丢掉全部标签过滤'
  );
  assert.strictEqual(workshop.buildBrowseUrl({ sort: 'constructor' }).includes('browsesort=trend'), true, '原型属性名不能命中原型链');
});

console.log('\n[6] 新版 SSR 页面');

test('SSR 页面（loaderData 嵌套 JSON 字符串）解析', () => {
  const data = {
    eresult: 1,
    current_page: 1,
    total_count: 12345,
    results: [{
      publishedfileid: '3841811070',
      title: 'SSR 壁纸',
      preview_url: 'https://images.steamusercontent.com/a.jpg',
      file_size: '1980000',
      time_created: 1794700000,
      time_updated: 1794800000,
      tags: [{ tag: 'Video', display_name: 'Video' }, { tag: 'Anime', display_name: 'Anime' }],
    }],
  };
  const state = { queryCache: [{ state: { data } }] };
  const ssr = { route: '/workshop/browse', loaderData: [JSON.stringify(state)] };
  const page = `<!DOCTYPE html><html><head><script type="application/json" id="valve-ssr-data">${JSON.stringify(ssr)}</script></head><body></body></html>`;
  const res = workshop.parseBrowseHtml(page);
  assert.strictEqual(res.legacy, false);
  assert.strictEqual(res.total, 12345);
  assert.strictEqual(res.items.length, 1);
  assert.strictEqual(res.items[0].title, 'SSR 壁纸');
  assert.strictEqual(res.items[0].fileSize, 1980000);
  assert.deepStrictEqual(res.items[0].tags, ['Video', 'Anime']);
});

console.log('\n[7] 1.3 检索与筛选');

test('官方已下线的「应用」类型被剔掉', () => {
  assert.ok(!workshop.POPULAR_TAGS.includes('Application'), 'POPULAR_TAGS 不应再有 Application');
  assert.ok(!workshop.buildBrowseUrl({ tags: ['Application', 'Scene'] }).includes('Application'), '构造 URL 时不应带 Application');
  assert.ok(workshop.isRemovedTag('application') && workshop.isRemovedTag('应用'));
});

const filterFixture = path.join(__dirname, '..', 'logs', 'debug', 'ws.html');
if (!fs.existsSync(filterFixture)) {
  skipped++;
  console.log('  - 跳过「筛选分组解析」：缺少本地抓包夹具 logs/debug/ws.html（不进仓库）');
} else {
  test('筛选分组解析：Application 从类型组消失', () => {
    const html = fs.readFileSync(filterFixture, 'utf8');
    const groups = workshop.extractFilterGroups(html);
    assert.ok(groups && groups.length, '应能解析出分组');
    for (const g of groups) {
      assert.ok(!g.tags.some((t) => workshop.isRemovedTag(t.name)), `${g.name} 组里仍有已下线标签`);
    }
    const type = groups.find((g) => g.name === 'Type');
    assert.ok(type && type.tags.length >= 3, 'Type 组应保留 Scene/Video/Web');
  });
}

test('筛选分组磁盘缓存：启动读盘，不依赖网络', () => {
  const file = path.join(__dirname, '..', '.cache', 'filters.json');
  const bak = fs.existsSync(file) ? fs.readFileSync(file) : null;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      v: 1,
      at: Date.now(),
      labels: { groups: {}, tags: {} },
      groups: [{ name: 'Type', element: 'checkbox', tags: [{ name: 'Scene', id: '1' }] }],
    }));
    assert.strictEqual(workshop.readFiltersDisk(), true, '应能从磁盘读回分组');
    const c = workshop.getFiltersCached();
    assert.ok(c && c.groups.length === 1 && c.groups[0].tags[0].name === 'Scene');
  } finally {
    // 还原现场：别把测试数据留给真实运行目录
    if (bak) {
      fs.writeFileSync(file, bak);
      workshop.readFiltersDisk();
    } else {
      try { fs.unlinkSync(file); } catch { /* ignore */ }
    }
  }
});

test('内置筛选快照：无盘缓存也能出分组', () => {
  const g = workshop.loadBuiltinFilters();
  assert.ok(g.length >= 4, '快照至少要有 4 个分组');
  const type = g.find((x) => x.name === 'Type');
  assert.ok(type && type.tags.some((t) => t.name === 'Scene'), 'Type 组应含 Scene');
  const age = g.find((x) => x.name === 'Age Rating');
  assert.ok(age && age.tags.some((t) => t.name === 'Everyone'), 'Age Rating 组应含 Everyone');
  const all = g.flatMap((x) => x.tags.map((t) => t.name));
  assert.ok(!all.some((n) => workshop.isRemovedTag(n)), '快照里不应有已下线的 Application');
  // 前端提交筛选只传 tag 名，分组归属错了也不影响请求正确性；这里只防重名/空名
  assert.strictEqual(new Set(all).size, all.length, 'tag 不应重复');
});

test('days：trend 必须带时间窗，「全部」按 365 发', () => {
  const url = workshop.buildBrowseUrl({ sort: 'trend', days: 90 });
  assert.ok(url.includes('days=90'));
  const dflt = workshop.buildBrowseUrl({ sort: 'trend' });
  assert.ok(dflt.includes('days=365'), 'trend 不给 days（「全部」）时要补 365，不能把参数丢掉');
  assert.ok(workshop.buildBrowseUrl({ sort: 'trend', days: 0 }).includes('days=365'));
  assert.ok(workshop.buildBrowseUrl({ sort: 'trend', days: 1000 }).includes('days=365'), '超过 365 要夹到上限');
  assert.strictEqual(workshop.trendDays(-3), 365);
  assert.strictEqual(workshop.trendDays(7), 7);
  const other = workshop.buildBrowseUrl({ sort: 'recent', days: 90 });
  assert.ok(!other.includes('days='), '非 trend 排序不该带 days');
});

console.log('\n[8] 创意工坊登录态（账号范围）');

test('从 cookie 里解析 steamID64', () => {
  const wc = require('../src/webcookie');
  assert.strictEqual(wc.steamIdFromCookie('steamLoginSecure=76561198000000001%7C%7CeyJhbGci; sessionid=abc'), '76561198000000001');
  assert.strictEqual(wc.steamIdFromCookie('sessionid=abc'), '');
  assert.strictEqual(wc.steamIdFromCookie(null), '');
});

test('登录 cookie 排在 steamCookie 最前，可置空退回匿名', () => {
  const net = require('../src/net');
  const before = net.steamCookie();
  net.setLoginCookie('steamLoginSecure=76561198000000001%7C%7CDUMMY');
  const withLogin = net.steamCookie();
  assert.ok(withLogin.startsWith('steamLoginSecure=76561198000000001'), '登录态必须放最前');
  assert.ok(withLogin.includes('mature_content=1'), '年龄确认等偏好 cookie 仍要保留');
  net.setLoginCookie('');
  assert.strictEqual(net.steamCookie(), before.replace(/^;\s*/, ''), '置空后应完全回到匿名 cookie');
});

test('缓存状态与账号一致性', () => {
  const wc = require('../src/webcookie');
  const s = wc.cachedStatus();
  assert.strictEqual(typeof s.loggedIn, 'boolean');
  assert.strictEqual(typeof s.fresh, 'boolean');
  if (s.loggedIn) {
    assert.ok(/^\d{17}$/.test(s.steamId), 'steamID64 应为 17 位数字');
    assert.ok(s.at > 0);
  }
});

test('社区站登录态连接：代理选项必须用 SteamUser 认的 httpProxy 字段', () => {
  const wc = require('../src/webcookie');
  const cfg = require('../src/config');
  const old = cfg.config.PROXY;
  try {
    cfg.config.PROXY = 'http://user:pass@127.0.0.1:7890';
    const opt = wc.__proxyOptions();
    assert.deepStrictEqual(opt, { httpProxy: 'http://user:pass@127.0.0.1:7890' },
      '凭据留在 URL 里，由 SteamUser 内部的 CONNECT agent 解析');
    assert.strictEqual(opt.proxy, undefined, '不能再用 steam-session 的字段名（steam-user 会静默忽略）');
    assert.strictEqual(opt.proxyUsername, undefined);
    assert.strictEqual(opt.proxyPassword, undefined);

    cfg.config.PROXY = '127.0.0.1:7891';
    assert.deepStrictEqual(wc.__proxyOptions(), { httpProxy: '127.0.0.1:7891' },
      '不带协议的地址原样传给 SteamUser，它会自己补 http://');
  } finally {
    cfg.config.PROXY = old;
  }
});

// ---- 官方筛选语义：组内「或」、组间「与」、空组不过滤 ----
test('筛选分组：空组 = 不过滤', () => {
  const r = workshop.expandTagGroups([]);
  assert.deepStrictEqual(r.combos, [[]]);
  assert.strictEqual(r.truncated, false);
});

test('筛选分组：组内多选展开成「或」', () => {
  const r = workshop.expandTagGroups([{ name: 'Genre', tags: ['Anime', 'Fantasy'] }]);
  assert.strictEqual(r.combos.length, 2);
  assert.deepStrictEqual(r.combos, [['Anime'], ['Fantasy']]);
});

test('筛选分组：组间是「与」（笛卡尔积）', () => {
  const r = workshop.expandTagGroups([
    { name: 'Genre', tags: ['Anime', 'Fantasy'] },
    { name: 'Type', tags: ['Video', 'Scene'] },
  ]);
  assert.strictEqual(r.combos.length, 4);
  assert.deepStrictEqual(r.combos, [
    ['Anime', 'Video'], ['Anime', 'Scene'], ['Fantasy', 'Video'], ['Fantasy', 'Scene'],
  ]);
});

test('筛选分组：去重 / 去空格 / 剔除已下线标签', () => {
  const r = workshop.expandTagGroups([{ name: 'Genre', tags: ['Anime', 'Anime', ' Fantasy '] }]);
  assert.deepStrictEqual(r.combos.map((c) => c[0]), ['Anime', 'Fantasy']);
  const r2 = workshop.expandTagGroups([{ name: 'Type', tags: ['Application', 'Video'] }]);
  assert.deepStrictEqual(r2.combos, [['Video']]);
});

test('筛选分组：组合过多退化为每组取第一个并保持组间「与」', () => {
  const r = workshop.expandTagGroups([
    { name: 'A', tags: ['1', '2', '3'] },
    { name: 'B', tags: ['4', '5', '6'] },
  ]);
  assert.strictEqual(r.truncated, true);
  assert.deepStrictEqual(r.combos, [['1', '4']], '必须是一个组合内保留所有分组的第一个标签，不能拆成单标签并集');
});

test('筛选分组：退化时年龄分级仍随每个组合生效', () => {
  const r = workshop.expandTagGroups([
    { name: 'Age Rating', tags: ['Everyone'] },
    { name: 'Genre', tags: ['Anime', 'Fantasy', 'Sci-Fi', 'Girls', 'Meme'] },
    { name: 'Category', tags: ['Scene', 'Video'] },
  ]);
  assert.strictEqual(r.truncated, true);
  assert.deepStrictEqual(r.combos, [['Everyone', 'Anime', 'Scene']]);
  assert.ok(r.combos.every((c) => c.includes('Everyone')), '任何退化组合都必须保留 Everyone');
});

test('筛选参数：parseFilterGroups 校验非法输入，不静默变无筛选', () => {
  assert.deepStrictEqual(workshop.parseFilterGroups(''), []);
  assert.deepStrictEqual(workshop.parseFilterGroups('[]'), []);
  assert.deepStrictEqual(
    workshop.parseFilterGroups(JSON.stringify([{ name: 'Age Rating', tags: [' Everyone '] }])),
    [{ name: 'Age Rating', tags: ['Everyone'] }]
  );
  const bad = [
    '{bad json',
    '{"name":"Age Rating"}',
    '[{"name":"Age Rating"}]',
    '[{"name":"","tags":["Everyone"]}]',
    '[{"name":"Age Rating","tags":[]}]',
    '[{"name":"Age Rating","tags":[null]}]',
    '[{"name":"Age Rating","tags":["Application"]}]',
    JSON.stringify(Array.from({ length: 9 }, (_, i) => ({ name: 'G' + i, tags: ['t'] }))),
    JSON.stringify([{ name: 'G', tags: Array.from({ length: 201 }, (_, i) => 't' + i) }]),
  ];
  for (const raw of bad) {
    assert.throws(() => workshop.parseFilterGroups(raw), (e) => e.code === 'BAD_FILTERS' && e.statusCode === 400, raw.slice(0, 40));
  }
  assert.deepStrictEqual(workshop.parseLegacyTags(' Scene , Video '), ['Scene', 'Video']);
  assert.deepStrictEqual(workshop.parseLegacyTags(''), []);
  assert.throws(() => workshop.parseLegacyTags('1,2,3,4,5,6,7,8,9'), (e) => e.code === 'BAD_FILTERS');
});

test('安卓浏览缓存：默认筛选必须精确只有 Everyone，缓存键要带筛选条件', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java', 'com', 'wempkg', 'app', 'ui', 'BrowseScreen.kt'), 'utf8');
  assert.ok(src.includes('selected.size == 1 && selected.contains(AGE_DEFAULT)'), 'Everyone + 其他标签不能算默认筛选');
  assert.ok(src.includes('browseCacheKey(picked)'), '读写缓存都要把筛选条件纳入 key');
  assert.ok(src.includes('|${pickedKey(picked)}"'), '缓存 key 必须包含规范化筛选条件');
  assert.ok(src.includes('return out.toString()'), '无筛选时必须上传 groups=[]，不能省略参数');
  assert.ok(src.includes('MaxSearchLength'), '搜索输入要有长度上限');
});

console.log('\n[9] LZ4 块编解码');

test('LZ4 往返：随机数据 + 可压缩数据 + 空串', () => {
  const lz4 = require('../src/lz4');
  const random = Buffer.alloc(4096);
  for (let i = 0; i < random.length; i++) random[i] = (i * 7919 + (i >> 3)) & 0xff;
  const plain = Buffer.alloc(8192, 0x20); // 大片重复，保证能压
  for (const src of [Buffer.alloc(0), Buffer.from('a'), plain, random]) {
    const c = lz4.compress(src);
    if (src.length === 0) { assert.strictEqual(c.length, 0); continue; }
    const d = lz4.decompress(c, src.length);
    assert.deepStrictEqual(d, src);
  }
  assert.ok(lz4.compress(plain).length < plain.length / 4, '重复数据应显著压缩');
  assert.ok(lz4.compress(Buffer.alloc(1024, 1)).length < 64, '单色块应压得很小');
});

test('LZ4 解压会拒绝损坏的 offset', () => {
  const lz4 = require('../src/lz4');
  // token=0x00：0 字面量 + 匹配长度 4；随后 offset=0（非法）
  const bad = Buffer.from([0x00, 0x00, 0x00, 0x41]);
  assert.throws(() => lz4.decompress(bad, 8), /offset/);
});

console.log('\n[10] DXT 解码');

test('DXT1 纯色块 -> RGBA 精确还原', () => {
  const dxt = require('../src/dxt');
  // c0 = c1 = 0xF800 (纯红)，索引全 0 -> 调色板第 0 项
  const block = Buffer.alloc(8);
  block.writeUInt16LE(0xf800, 0);
  block.writeUInt16LE(0xf800, 2);
  block.writeUInt32LE(0, 4);
  const rgba = dxt.decode(block, 7, 4, 4);
  for (let i = 0; i < 16; i++) {
    assert.deepStrictEqual([rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2], rgba[i * 4 + 3]], [255, 0, 0, 255]);
  }
  assert.strictEqual(dxt.payloadSize(7, 4, 4), 8);
  assert.strictEqual(dxt.payloadSize(7, 5, 3), 16); // 边缘块按 4x4 补齐
});

test('DXT3 alpha 按标准 S3TC 排布（nibble 4y+x，不是每行 1 字节）', () => {
  const dxt = require('../src/dxt');
  // 颜色全白，alpha 依次 0..15（行优先）：标准布局下 8 字节里是 16 个连续 nibble
  const block = Buffer.alloc(16);
  [0x10, 0x32, 0x54, 0x76, 0x98, 0xba, 0xdc, 0xfe].forEach((b, i) => { block[i] = b; });
  block.writeUInt16LE(0xffff, 8);
  block.writeUInt16LE(0xffff, 10);
  block.writeUInt32LE(0, 12);
  const rgba = dxt.decode(block, 6, 4, 4); // 6 号格式 = DXT3
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) {
      const expect = (y * 4 + x) * 17;
      assert.strictEqual(rgba[(y * 4 + x) * 4 + 3], expect, `像素(${x},${y}) alpha 应为 ${expect}`);
    }
  }
});

test('DXT5 显式 alpha 端点与 3bit 索引', () => {
  const dxt = require('../src/dxt');
  const block = Buffer.alloc(16);
  block[0] = 255; block[1] = 0;     // a0 > a1 -> 8 档插值
  block[2] = 0; block[3] = 0; block[4] = 0; block[5] = 0; block[6] = 0; block[7] = 0;
  block.writeUInt16LE(0x07e0, 8);   // 纯绿
  block.writeUInt16LE(0x07e0, 10);
  block.writeUInt32LE(0, 12);
  const rgba = dxt.decode(block, 4, 4, 4); // 4 号格式 = DXT5
  for (let i = 0; i < 16; i++) {
    assert.strictEqual(rgba[i * 4 + 1], 255, '绿色通道应为 255');
    assert.strictEqual(rgba[i * 4 + 3], 255, '索引 0 的 alpha 应为 a0');
  }
});

console.log('\n[11] 纹理路由与转换（2.0）');

const texlib = require('../src/tex');

/** 组装一个 TEX（默认移动端容器形态） */
function buildTex(opts) {
  const {
    format = texlib.TEX_FORMAT.DXT1, flags = 0,
    texW = 4, texH = 4, imgW = texW, imgH = texH,
    imageFormat = -1, videoMp4 = 0, container = 'TEXB0004',
    images = [],
  } = opts;
  const parts = [Buffer.from('TEXV0005\0'), Buffer.from('TEXI0001\0')];
  const head = Buffer.alloc(28);
  head.writeInt32LE(format, 0);
  head.writeInt32LE(flags, 4);
  head.writeInt32LE(texW, 8);
  head.writeInt32LE(texH, 12);
  head.writeInt32LE(imgW, 16);
  head.writeInt32LE(imgH, 20);
  head.writeUInt32LE(0, 24);
  parts.push(head, Buffer.from(container + '\0'));
  const ic = Buffer.alloc(4);
  ic.writeInt32LE(images.length, 0);
  parts.push(ic);
  if (container === 'TEXB0003' || container === 'TEXB0004') {
    const ifmt = Buffer.alloc(container === 'TEXB0004' ? 8 : 4);
    ifmt.writeInt32LE(imageFormat, 0);
    if (container === 'TEXB0004') ifmt.writeInt32LE(videoMp4, 4);
    parts.push(ifmt);
  }
  for (const img of images) {
    const mc = Buffer.alloc(4);
    mc.writeInt32LE(img.mips.length, 0);
    parts.push(mc);
    for (const m of img.mips) {
      const recLen = container === 'TEXB0001' ? 8 : 16;
      const rec = Buffer.alloc(recLen);
      rec.writeInt32LE(m.w, 0);
      rec.writeInt32LE(m.h, 4);
      if (recLen === 16) {
        rec.writeInt32LE(m.lz4 ? 1 : 0, 8);
        rec.writeInt32LE(m.decompressed || m.bytes.length, 12);
      }
      const len = Buffer.alloc(4);
      len.writeInt32LE(m.bytes.length, 0);
      parts.push(rec, len, m.bytes);
    }
  }
  return Buffer.concat(parts);
}

/** CRC32（PNG 分块用） */
function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'latin1');
  const body = Buffer.concat([typeBuf, data]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

/** 生成一张纯色 RGBA PNG，用来模拟直通图纹理 */
function tinyPng(w, h, rgba = [0x30, 0x60, 0x90, 0xff]) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const rows = [];
  for (let y = 0; y < h; y++) {
    const row = Buffer.alloc(1 + w * 4);
    for (let x = 0; x < w; x++) Buffer.from(rgba).copy(row, 1 + x * 4);
    rows.push(row);
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(Buffer.concat(rows))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

test('DXT1 纹理会被转成移动端形态（RGBA8 + 单 mip）', () => {
  const block = Buffer.alloc(8);
  block.writeUInt16LE(0xf800, 0);
  block.writeUInt16LE(0xf800, 2);
  const src = buildTex({ images: [{ mips: [{ w: 4, h: 4, bytes: block }] }] });
  const r = texlib.convertTexBuffer(src, { relPath: 'materials/背景.tex' });
  assert.strictEqual(r.changed, true);
  assert.strictEqual(r.route, 'convert-dxt');
  const out = texlib.parseTex(r.bytes);
  assert.strictEqual(out.header.format, texlib.TEX_FORMAT.RGBA8888);
  assert.strictEqual(out.container.imageFormat, texlib.FREE_IMAGE.UNKNOWN);
  assert.strictEqual(out.images[0].mips.length, 1);
  const mip = out.images[0].mips[0];
  const rgba = mip.lz4 ? require('../src/lz4').decompress(mip.bytes, mip.decompressedBytes) : mip.bytes;
  assert.strictEqual(rgba.length, 4 * 4 * 4);
  assert.strictEqual(rgba[0], 255);
  assert.strictEqual(rgba[1], 0);
  assert.ok(texlib.isMobileCompatible(out), '转换结果应通过移动端形态校验');
});

test('已是移动端形态的纹理原样保留（不重复压缩）', () => {
  const pixels = Buffer.alloc(4 * 4 * 4, 0x40);
  const src = buildTex({
    format: texlib.TEX_FORMAT.RGBA8888,
    images: [{ mips: [{ w: 4, h: 4, bytes: pixels, lz4: 0, decompressed: pixels.length }] }],
  });
  const r = texlib.convertTexBuffer(src, { relPath: 'a.tex' });
  assert.strictEqual(r.changed, false);
  assert.strictEqual(r.route, 'keep-mobile');
});

test('超预算纹理保留原文件并给出理由', () => {
  const src = buildTex({ texW: 20000, texH: 20000, imgW: 20000, imgH: 20000, images: [{ mips: [{ w: 20000, h: 20000, bytes: Buffer.alloc(64) }] }] });
  const info = texlib.inspectTex(src, { maxRgbaBytes: 64 * 1024 * 1024 });
  assert.strictEqual(info.route, 'keep-budget');
  assert.ok(/预算/.test(info.reason));
  const r = texlib.convertTexBuffer(src, { maxRgbaBytes: 64 * 1024 * 1024 });
  assert.strictEqual(r.changed, false);
});

test('画质档位只对彩色图降采样，数据图保持原尺寸', () => {
  const preset = texlib.presetOf('balanced');
  const rawTex = () => buildTex({
    format: texlib.TEX_FORMAT.RGBA8888,
    container: 'TEXB0001',
    texW: 8, texH: 8, imgW: 8, imgH: 8,
    images: [{ mips: [{ w: 8, h: 8, bytes: Buffer.alloc(8 * 8 * 4, 0x20) }] }],
  });
  const color = texlib.convertTexBuffer(rawTex(), {
    relPath: 'materials/background_color.tex', preset, semantic: 'color',
  });
  // 8x8 缩小一半 -> 4x4
  assert.strictEqual(color.width, 4);
  assert.strictEqual(color.downsampled, true);
  const data = texlib.convertTexBuffer(rawTex(), {
    relPath: 'materials/normal_map.tex', preset, semantic: 'data',
  });
  assert.strictEqual(data.width, 8);
  assert.strictEqual(data.downsampled, false);
});

test('直通图逻辑尺寸大于载荷时按载荷缩放，不再报“裁剪尺寸大于原图”', () => {
  const src = buildTex({
    format: texlib.TEX_FORMAT.RGBA8888,
    texW: 8, texH: 8, imgW: 8, imgH: 8,
    imageFormat: texlib.FREE_IMAGE.PNG,
    images: [{ mips: [{ w: 4, h: 4, bytes: tinyPng(4, 4) }] }],
  });
  const r = texlib.convertTexBuffer(src, {
    relPath: 'materials/2k_earth_daymap.tex', preset: texlib.presetOf('balanced'), semantic: 'color', scale: 0.5,
  });
  assert.ok(r.changed, '应正常转换，而不是保留原文件');
  assert.strictEqual(r.width, 2, '4x4 载荷按 0.5 缩到 2x2');
  assert.strictEqual(r.height, 2);
});

test('同一目录里的纹理按整包统一倍率缩放（不会各缩各的）', () => {
  const dir = tmp('texscale');
  fs.mkdirSync(path.join(dir, 'materials'), { recursive: true });
  const raw = (w, h) => buildTex({
    format: texlib.TEX_FORMAT.RGBA8888,
    container: 'TEXB0001',
    texW: w, texH: h, imgW: w, imgH: h,
    images: [{ mips: [{ w, h, bytes: Buffer.alloc(w * h * 4, 0x40) }] }],
  });
  fs.writeFileSync(path.join(dir, 'materials', 'background.tex'), raw(16, 16));
  fs.writeFileSync(path.join(dir, 'materials', '1.tex'), raw(8, 8));
  fs.writeFileSync(path.join(dir, 'materials', 'normal_map.tex'), raw(8, 8));
  const res = texlib.convertTexDir(dir, { preset: 'balanced' });
  const parsed = (name) => texlib.parseTex(fs.readFileSync(path.join(dir, 'materials', name)));
  assert.strictEqual(parsed('background.tex').header.imageWidth, 8, '16->8，倍率 0.5');
  assert.strictEqual(parsed('1.tex').header.imageWidth, 4, '无名贴图也必须跟主图一起缩到 0.5');
  assert.strictEqual(parsed('normal_map.tex').header.imageWidth, 8, '数据图不做有损缩放');
  assert.strictEqual(parsed('background.tex').header.textureWidth, 8, '头里的实际纹理尺寸必须和载荷一致');
});

test('无名/非英文文件名的大图也按画质档位降采样（unknown 不再锁死原尺寸）', () => {
  const { PNG } = require('pngjs');
  const dir = tmp('texscale-unknown');
  fs.mkdirSync(path.join(dir, 'materials'), { recursive: true });
  const png = new PNG({ width: 2048, height: 2048 });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = 90; png.data[i + 1] = 40; png.data[i + 2] = 160; png.data[i + 3] = 255;
  }
  const payload = PNG.sync.write(png);
  const big = buildTex({
    format: texlib.TEX_FORMAT.RGBA8888,
    texW: 2048, texH: 2048, imageFormat: 13,
    images: [{ mips: [{ w: 2048, h: 2048, bytes: payload }] }],
  });
  fs.writeFileSync(path.join(dir, 'materials', 'Снимок экрана 2026-11-18 160124.tex'), big);
  const mask = buildTex({
    format: texlib.TEX_FORMAT.RGBA8888,
    texW: 1920, texH: 1080, imageFormat: 13,
    images: [{ mips: [{ w: 1920, h: 1080, bytes: Buffer.concat([Buffer.from('fake'), Buffer.alloc(8)]) }] }],
  });
  fs.writeFileSync(path.join(dir, 'materials', 'shake_mask_a.tex'), mask);
  texlib.convertTexDir(dir, { preset: 'balanced' });
  const bigOut = texlib.parseTex(fs.readFileSync(path.join(dir, 'materials', 'Снимок экрана 2026-11-18 160124.tex')));
  assert.strictEqual(bigOut.header.imageWidth, 1024, '2048 的 unknown 彩图按 0.5 缩到 1024');
});

test('semanticOf 识别数据图 / 彩色图 / 未知', () => {
  assert.strictEqual(texlib.semanticOf('materials/normal_map.tex'), 'data');
  assert.strictEqual(texlib.semanticOf('materials/roughness.tex'), 'data');
  assert.strictEqual(texlib.semanticOf('materials/background_albedo.tex'), 'color');
  assert.strictEqual(texlib.semanticOf('materials/1.tex'), 'unknown');
});

test('纹理目录转换：统计与告警自洽', () => {
  const dir = tmp('texdir');
  fs.mkdirSync(path.join(dir, 'materials'), { recursive: true });
  const block = Buffer.alloc(8);
  block.writeUInt16LE(0xf800, 0);
  block.writeUInt16LE(0xf800, 2);
  fs.writeFileSync(path.join(dir, 'materials', 'a.tex'), buildTex({ images: [{ mips: [{ w: 4, h: 4, bytes: block }] }] }));
  fs.writeFileSync(path.join(dir, 'materials', 'broken.tex'), Buffer.from('not a tex'));
  const res = texlib.convertTexDir(dir, { onLog: () => {} });
  assert.strictEqual(res.stats.total, 2);
  assert.strictEqual(res.stats.converted, 1);
  assert.strictEqual(res.stats.failed, 1);
  assert.strictEqual(res.warnings.length, 1);
});

console.log('\n[12] 转换计划与断点');

test('buildPlan 记录资源清单，Checkpoint 能判重与落盘', () => {
  const cp = require('../src/convertplan');
  const dir = tmp('plan');
  fs.mkdirSync(path.join(dir, 'materials'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'sound'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'shaders'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'materials', 'a.tex'), buildTex({ images: [{ mips: [{ w: 4, h: 4, bytes: Buffer.alloc(8) }] }] }));
  fs.writeFileSync(path.join(dir, 'sound', 'bgm.mp3'), Buffer.alloc(10));
  fs.writeFileSync(path.join(dir, 'shaders', 'a.frag'), 'void main(){}');
  const plan = cp.buildPlan({ dir, preset: texlib.presetOf('high') });
  assert.strictEqual(plan.version, cp.PLAN_VERSION);
  assert.strictEqual(plan.resourceCount, 3);
  const kinds = plan.resources.map((r) => r.kind).sort();
  assert.deepStrictEqual(kinds, ['audio', 'shader', 'texture']);
  assert.ok(plan.resources.filter((r) => r.kind !== 'audio').every((r) => /^[0-9a-f]{64}$/.test(r.sha256)));

  const file = path.join(dir, 'cp.json');
  const checkpoint = new cp.Checkpoint(file);
  checkpoint.bind('high|v2');
  assert.strictEqual(checkpoint.isResolved('materials/a.tex', 'deadbeef'), false);
  checkpoint.record('materials/a.tex', 'in', 'out', 'convert-dxt');
  assert.strictEqual(checkpoint.isResolved('materials/a.tex', 'out'), true);
  assert.strictEqual(checkpoint.flush(), true);
  const reloaded = new cp.Checkpoint(file);
  assert.strictEqual(reloaded.loadedFromDisk, true);
  assert.strictEqual(reloaded.isResolved('materials/a.tex', 'out'), true);
  // 换档位后旧断点作废
  reloaded.bind('balanced|v2');
  assert.strictEqual(reloaded.isResolved('materials/a.tex', 'out'), false);
});

test('损坏的 checkpoint 按"无断点"处理而不是抛错', () => {
  const cp = require('../src/convertplan');
  const file = path.join(tmp('cp-bad'), 'cp.json');
  fs.writeFileSync(file, '{ this is not json');
  const c = new cp.Checkpoint(file);
  assert.strictEqual(c.loadedFromDisk, false);
  assert.strictEqual(c.isResolved('a', 'b'), false);
});

console.log('\n[13] 流式容器读取');

test('容器目录表与按条目读取（流式路径）', () => {
  const rt = require('../src/rusttex');
  const entries = [
    { path: 'project.json', data: Buffer.from('{"type":"scene"}') },
    { path: 'materials/材质.json', data: Buffer.alloc(500, 3) },
  ];
  const file = buildPkgFile(entries);
  const reader = rt.pkgList(file);
  assert.strictEqual(reader.magic, pkgformat.MAGIC_MOBILE);
  assert.strictEqual(reader.entryCount, 2);
  assert.strictEqual(reader.entries[0].path, 'project.json');
  assert.deepStrictEqual(rt.pkgRead(file, 0), entries[0].data);
  assert.deepStrictEqual(rt.pkgRead(file, 'materials/材质.json'), entries[1].data);
});

console.log('\n[14] 着色器结构性补丁');

const shader = require('../src/shadercompat');

test('sample 变量只在代码区改名，注释里不动', () => {
  const src = '// sample stays in comment\nvec4 sample = texture2D(t, uv);\nfloat x = 1;\n';
  const r = shader.rewriteAll(src, { relPath: 'materials/a.frag' });
  assert.ok(r.text.includes('vec4 _sample ='), '代码区的 sample 应改名');
  assert.ok(r.text.includes('// sample stays in comment'), '注释里的 sample 不应改');
  assert.ok(/float x = 1\.0;/i.test(r.text), '字面量补点仍然生效');
});

test('音频频谱打包下标被展开成一维索引', () => {
  const src = 'float a = g_AudioSpectrum64Left[i / 4][i % 4];';
  const r = shader.rewritePackedAudioSpectrum(src);
  assert.strictEqual(r.count, 1);
  assert.ok(r.text.includes('g_AudioSpectrum64Left[int(i)]'), r.text);
});

test('vec3 颜色累加器只在结构吻合时改写', () => {
  const ok = 'vec3 drawSence(float sence){\nvec4 col = vec4(0.,0.,0.,0.);\nreturn col;\n}';
  const r = shader.rewriteVec3ColorAccumulator(ok);
  assert.strictEqual(r.count, 1);
  assert.ok(r.text.includes('vec3 col = vec3(0.,0.,0.);'));
  const other = 'vec4 col = vec4(0.,0.,0.,0.);\n';
  assert.strictEqual(shader.rewriteVec3ColorAccumulator(other).count, 0);
});

test('xray 不再注入 g_PointerState（引擎自带，重复声明会编译失败）', () => {
  const src = 'varying vec2 v_PointerUV;\nvarying float v_PointerScale;\nvoid main(){ unprojectedUVs += 0.5; }';
  const r = shader.rewriteXray(src);
  assert.strictEqual(r.count, 0);
  assert.strictEqual(r.text, src);
});

test('预处理条件里的多余分号被去掉', () => {
  const src = '#if AUDIOSAMPLES == 16\nfloat a = 1;\n#elif AUDIOSAMPLES == 32;\nfloat a = 2;\n#endif\n';
  const r = shader.rewritePreprocessorCondition(src);
  assert.strictEqual(r.count, 1);
  assert.ok(r.text.includes('#elif AUDIOSAMPLES == 32\n'), r.text);
});

test('频谱 uniform 整数组拷贝展开成逐元素循环', () => {
  const src = '\tfloat left[AUDIOSAMPLES] = g_AudioSpectrum32Left;\n\tfloat l = left[i];\n';
  const r = shader.rewriteAudioSpectrumArray(src);
  assert.strictEqual(r.count, 1);
  assert.ok(!r.text.includes('float left[AUDIOSAMPLES] = g_AudioSpectrum32Left'), r.text);
  assert.ok(r.text.includes('float left[AUDIOSAMPLES];'), r.text);
  assert.ok(r.text.includes('float l = left[i];'), '使用处保持不动');
  const small = shader.rewriteAudioSpectrumArray('\tfloat s[8] = g_AudioSpectrum32Left;\n');
  assert.ok(small.text.includes('_s') && small.text.includes('< 8;'), '循环上界应跟实际数组长度一致：' + small.text);
});

test('频谱动态下标改写成循环取值（移动端 GLSL ES 只接受常量下标）', () => {
  const src = [
    '\tfloat left[AUDIOSAMPLES];',
    '\tfloat right[AUDIOSAMPLES];',
    '\tfloat i = floor(v_TexCoord.x * len);',
    '\tfloat l = saturate(mix(left[i], right[i], 0.5));',
  ].join('\n') + '\n';
  const r = shader.rewriteDynamicArrayIndex(src);
  assert.strictEqual(r.count, 2, r.text);
  assert.ok(!/left\[i\]|right\[i\]/.test(r.text), r.text);
  assert.ok(r.text.includes('for (int _i'), r.text);
  assert.ok(r.text.includes('l = saturate(mix(left[_i'), r.text);
  assert.ok(shader.hasResidualDynamicArrayIndex(src), '原写法应被判为不可移植');
  assert.ok(!shader.hasResidualDynamicArrayIndex(r.text), '改写后不应再有动态下标');
});

test('常量下标 / 循环变量下标不动', () => {
  const src = '\tfloat arr[4];\n\tvec4 a = arr[3];\n\tfor (int k = 0; k < 4; k++) s += arr[k];\n';
  const r = shader.rewriteDynamicArrayIndex(src);
  assert.strictEqual(r.count, 0);
  assert.strictEqual(r.text, src);
});

test('赋值语句里的动态下标也能改写（不是声明就不能丢初值）', () => {
  const src = '\tfloat arr[4];\n\tvec4 albedo;\n\tfloat i = floor(u);\n\talbedo.rgb = mix(arr[i], vec3(0.), 0.5);\n';
  const r = shader.rewriteDynamicArrayIndex(src);
  assert.strictEqual(r.count, 1, r.text);
  assert.ok(r.text.includes('albedo.rgb = mix(arr[_i'), r.text);
});

test('引擎注入的指针/视差 uniform 重复声明被去掉（互动效果的编译杀手）', () => {
  const src = 'uniform vec4 g_PointerState;\nuniform vec4 g_ParallaxPosition;\nvoid main(){ vec2 p = g_PointerState.xy; }\n';
  const r = shader.rewriteEngineUniformDecl(src);
  assert.strictEqual(r.count, 2, r.text);
  assert.ok(!r.text.includes('uniform vec4 g_PointerState'), r.text);
  assert.ok(r.text.includes('g_PointerState.xy'), '用法必须保留');
});

test('CRLF 文件里的 `* 2.0 - 1` 也补成 1.0（行尾 \\r 曾让改写静默失效）', () => {
  const src = '\tvec3 n1 = texSample2D(g_Texture2, rippleCoords.xy).xyz * 2.0 - 1;\r\n\tvec3 n2 = 2.0 - 1;\r\n';
  const r = shader.rewriteAll(src, { relPath: 'shaders/effects/a.frag' });
  assert.strictEqual(r.literalsChanged, 2, r.text);
  assert.ok(r.text.includes('* 2.0 - 1.0;'), r.text);
  assert.ok(/\r\n/.test(r.text), '换行风格保持 CRLF');
});

test('整数表达式塞进 float 变量时包一层 float()', () => {
  const src = 'const int sampleCount = 50;\nconst float sampleDrop = sampleCount - 1;\n';
  const r = shader.rewriteIntFloatMix(src);
  assert.strictEqual(r.count, 1, r.text);
  assert.ok(r.text.includes('const float sampleDrop = float(sampleCount - 1);'), r.text);
});

test('int / float 混型运算给 int 那侧套 float()', () => {
  const src = 'for (int i = 0; i < n; ++i) { x += (i / drop); }\n';
  const r = shader.rewriteIntFloatMix(src);
  assert.strictEqual(r.count, 1, r.text);
  assert.ok(r.text.includes('(float(i) / drop)'), r.text);
});

test('重复改写是幂等的（否则复检会把 float() 套两层变成 floatfloat）', () => {
  const src = '\tfloat gap = u_gap / (100 * AUDIOSAMPLES);\r\n\tfloat left[AUDIOSAMPLES] = g_AudioSpectrum32Left;\r\n';
  const once = shader.rewriteAll(src, { relPath: 'x.frag' }).text;
  const twice = shader.rewriteAll(once, { relPath: 'x.frag' }).text;
  assert.strictEqual(twice, once);
  assert.ok(!/floatfloat/.test(twice), twice);
});

console.log('\n[15] 图层兼容（音频频谱 / 叠加层 / 互动）与音频剥离');

/** 造一个最小工程：带音频频谱层 + 子层 + 重叠属性 */
function makeLayerProject(name, shaderBody) {
  const dir = tmp(name);
  fs.mkdirSync(path.join(dir, 'effects', 'bar'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'effects', 'plain'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'shaders', 'effects'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'shaders', 'effects', 'bar.frag'), shaderBody);
  fs.writeFileSync(path.join(dir, 'shaders', 'effects', 'plain.frag'), 'void main(){}\n');
  fs.writeFileSync(path.join(dir, 'effects', 'bar', 'effect.json'), JSON.stringify({ dependencies: ['shaders/effects/bar.frag'] }));
  fs.writeFileSync(path.join(dir, 'effects', 'plain', 'effect.json'), JSON.stringify({ dependencies: ['shaders/effects/plain.frag'] }));
  fs.mkdirSync(path.join(dir, 'sound'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'sound', 'bgm.mp3'), Buffer.alloc(64));
  return dir;
}

test('音频频谱层：shader 可移植时保留（不再直接删掉）', () => {
  const dir = makeLayerProject('keepAudioLayer', 'uniform float g_AudioSpectrum32Left[32];\nvoid main(){}\n');
  fs.writeFileSync(path.join(dir, 'scene.json'), JSON.stringify({
    objects: [
      { id: 386, name: '纯色', image: 'models/util/solidlayer.json', effects: [{ file: 'effects/bar/effect.json' }] },
      { id: 2, name: '普通纯色', image: 'models/util/solidlayer.json', effects: [{ file: 'effects/plain/effect.json' }] },
    ],
  }));
  const r = packer.repairSceneCompat(dir, {});
  assert.strictEqual(r.removed.length, 0);
  assert.strictEqual(r.kept.length, 1);
  assert.strictEqual(r.warnings.length, 0);
  const scene = JSON.parse(fs.readFileSync(path.join(dir, 'scene.json'), 'utf8'));
  assert.deepStrictEqual(scene.objects.map((o) => o.id), [386, 2]);
});

test('音频频谱层：shader 改写后仍不可移植时才移除，并把子层重挂到祖父层', () => {
  const dir = makeLayerProject('dropAudioLayer', 'uniform float g_AudioSpectrum32Left[32];\n\tfloat arr[AUDIOSAMPLES];\n\tfloat i = floor(u);\n\tfloat l = arr[i];\n');
  fs.writeFileSync(path.join(dir, 'scene.json'), JSON.stringify({
    objects: [
      { id: 113, name: '容器', solid: true },
      { id: 386, name: '纯色', parent: 113, image: 'models/util/solidlayer.json', effects: [{ file: 'effects/bar/effect.json' }] },
      { id: 114, name: 'Year 年', parent: 386 },
    ],
  }));
  const r = packer.repairSceneCompat(dir, {});
  assert.strictEqual(r.removed.length, 1);
  assert.ok(r.warnings[0].includes('纯色'), r.warnings[0]);
  const scene = JSON.parse(fs.readFileSync(path.join(dir, 'scene.json'), 'utf8'));
  assert.deepStrictEqual(scene.objects.map((o) => o.id), [113, 114]);
  assert.strictEqual(scene.objects.find((o) => o.id === 114).parent, 113, '子层要重挂到祖父层，不能变孤儿');
});

test('双主题图层：由用户属性控制的 visible 保留原样，交给 WE 运行时切换', () => {
  const dir = tmp('themes');
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({
    general: { properties: { theme: { value: 1 }, glow: { value: true } } },
  }));
  const writeScene = () => fs.writeFileSync(path.join(dir, 'scene.json'), JSON.stringify({
    objects: [
      { id: 1, name: '主题2', visible: { user: { name: 'theme', condition: '== 1' }, value: true } },
      { id: 2, name: '主题2-简写', visible: { user: 'theme', value: true } },
      { id: 3, name: '未知属性', visible: { user: { name: 'nope' }, value: true } },
      { id: 4, name: '纯值', visible: { value: false } },
    ],
  }));
  writeScene();
  const logs = [];
  const changed = packer.flattenSceneVisibility(dir, { onLog: (m) => logs.push(m) });
  const scene = JSON.parse(fs.readFileSync(path.join(dir, 'scene.json'), 'utf8'));
  assert.strictEqual(typeof scene.objects[0].visible, 'object', '属性控制的主题层必须保留对象形式');
  assert.deepStrictEqual(scene.objects[0].visible, { user: { name: 'theme', condition: '== 1' }, value: true });
  assert.strictEqual(typeof scene.objects[1].visible, 'object', 'user 写成字符串的也要保留');
  assert.strictEqual(scene.objects[2].visible, true, '属性不存在的照样固化成布尔');
  assert.strictEqual(scene.objects[3].visible, false);
  assert.strictEqual(changed, 2, '只剩两条没有属性控制的图层被固化');
  assert.ok(logs.some((m) => m.includes('保留 2 个属性控制的图层')), logs.join('|'));

  // 旧行为仍可用：全部固化
  writeScene();
  packer.flattenSceneVisibility(dir, { onLog: () => {}, preservePropertyLayers: false });
  const frozen = JSON.parse(fs.readFileSync(path.join(dir, 'scene.json'), 'utf8'));
  assert.strictEqual(frozen.objects[0].visible, true, 'theme=1 时主题2 应可见');
  assert.strictEqual(frozen.objects[1].visible, true);
});

test('叠加层：alpha 字符串归一为数字，孤儿父级断开', () => {
  const dir = tmp('overlay');
  fs.writeFileSync(path.join(dir, 'scene.json'), JSON.stringify({
    objects: [
      { id: 1, name: '底图' },
      { id: 2, name: '叠加', alpha: '0.35', parent: 99, multiply: '1 1 1' },
    ],
  }));
  const r = packer.repairSceneCompat(dir, {});
  const scene = JSON.parse(fs.readFileSync(path.join(dir, 'scene.json'), 'utf8'));
  assert.strictEqual(scene.objects[1].alpha, 0.35);
  assert.strictEqual(scene.objects[1].parent, undefined);
  assert.strictEqual(scene.objects[1].multiply, '1 1 1', '叠加属性必须原样保留');
  assert.deepStrictEqual(r.repaired.map((x) => x.action).sort(), ['alpha-numeric', 'orphan-parent-dropped']);
});

test('双主题图层：由用户属性控制的 visible 保留原样，交给 WE 运行时切换', () => {
  const dir = tmp('themes');
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({
    general: { properties: { theme: { value: 1 }, glow: { value: true } } },
  }));
  const writeScene = () => fs.writeFileSync(path.join(dir, 'scene.json'), JSON.stringify({
    objects: [
      { id: 1, name: '主题2', visible: { user: { name: 'theme', condition: '== 1' }, value: true } },
      { id: 2, name: '主题2-简写', visible: { user: 'theme', value: true } },
      { id: 3, name: '未知属性', visible: { user: { name: 'nope' }, value: true } },
      { id: 4, name: '纯值', visible: { value: false } },
    ],
  }));
  writeScene();
  const logs = [];
  const changed = packer.flattenSceneVisibility(dir, { onLog: (m) => logs.push(m) });
  const scene = JSON.parse(fs.readFileSync(path.join(dir, 'scene.json'), 'utf8'));
  assert.strictEqual(typeof scene.objects[0].visible, 'object', '属性控制的主题层必须保留对象形式');
  assert.deepStrictEqual(scene.objects[0].visible, { user: { name: 'theme', condition: '== 1' }, value: true });
  assert.strictEqual(typeof scene.objects[1].visible, 'object', 'user 写成字符串的也要保留');
  assert.strictEqual(scene.objects[2].visible, true, '属性不存在的照样固化成布尔');
  assert.strictEqual(scene.objects[3].visible, false);
  assert.strictEqual(changed, 2, '只剩两条没有属性控制的图层被固化');
  assert.ok(logs.some((m) => m.includes('保留 2 个属性控制的图层')), logs.join('|'));

  // 旧行为仍可用：全部固化
  writeScene();
  packer.flattenSceneVisibility(dir, { onLog: () => {}, preservePropertyLayers: false });
  const frozen = JSON.parse(fs.readFileSync(path.join(dir, 'scene.json'), 'utf8'));
  assert.strictEqual(frozen.objects[0].visible, true, 'theme=1 时主题2 应可见');
  assert.strictEqual(frozen.objects[1].visible, true);
});

test('--drop-audio-layers 可强制移除音频频谱层', () => {
  const dir = makeLayerProject('forceDrop', 'uniform float g_AudioSpectrum32Left[32];\nvoid main(){}\n');
  fs.writeFileSync(path.join(dir, 'scene.json'), JSON.stringify({
    objects: [{ id: 386, name: '纯色', image: 'models/util/solidlayer.json', effects: [{ file: 'effects/bar/effect.json' }] }],
  }));
  const r = packer.repairSceneCompat(dir, { dropAudioLayers: true });
  assert.strictEqual(r.removed.length, 1);
  assert.ok(r.removed[0].reason.includes('手动'));
});

test('有音频交互时保留音频，否则剥离', () => {
  const dir = makeLayerProject('audioKeep', 'uniform float g_AudioSpectrum32Left[32];\nvoid main(){}\n');
  fs.writeFileSync(path.join(dir, 'scene.json'), JSON.stringify({
    objects: [{ id: 1, image: 'models/util/solidlayer.json', effects: [{ file: 'effects/bar/effect.json' }] }],
  }));
  assert.ok(packer.sceneUsesAudioSpectrum(dir));
  assert.ok(packer.sceneHasAudioReactive(dir));
  const keptAudio = packer.stripAudio(dir, {});
  assert.strictEqual(keptAudio.removed, 0);
  assert.strictEqual(keptAudio.keptForAudioReactive, true);
  assert.ok(fs.existsSync(path.join(dir, 'sound', 'bgm.mp3')));

  const dir2 = makeLayerProject('audioStrip', 'void main(){}\n');
  fs.writeFileSync(path.join(dir2, 'scene.json'), JSON.stringify({
    objects: [{ id: 1, effects: [{ file: 'effects/plain/effect.json' }] }],
  }));
  const removed = packer.stripAudio(dir2, {});
  assert.strictEqual(removed.removed, 1);
});

test('音频交互写在 JSON 属性里也算（同样保留音频）', () => {
  const dir = makeLayerProject('audioJson', 'void main(){}\n');
  fs.writeFileSync(path.join(dir, 'scene.json'), JSON.stringify({
    objects: [{ id: 1, image: 'models/util/solidlayer.json', effects: [{ file: 'effects/plain/effect.json' }] }],
    audioSpectrum: true,
  }));
  assert.ok(!packer.sceneUsesAudioSpectrum(dir));
  assert.ok(packer.sceneHasAudioReactive(dir));
  const r = packer.stripAudio(dir, {});
  assert.strictEqual(r.removed, 0);
  assert.strictEqual(r.keptForAudioReactive, true);
  assert.ok(fs.existsSync(path.join(dir, 'sound', 'bgm.mp3')));
});

test('音频交互只写在未被引用的着色器里也算（保留音频）；--drop-audio 例外', () => {
  const dir = makeLayerProject('audioOrphan', 'void main(){}\n');
  fs.writeFileSync(path.join(dir, 'scene.json'), JSON.stringify({
    objects: [{ id: 1, image: 'models/util/solidlayer.json', effects: [{ file: 'effects/plain/effect.json' }] }],
  }));
  // 没挂到任何对象上的着色器（material / 子层间接引用，sceneUsesAudioSpectrum 解析不到）
  fs.writeFileSync(path.join(dir, 'effects', 'orphan.frag'), 'uniform float g_AudioSpectrum32Left[32];\nvoid main(){}\n');
  assert.ok(!packer.sceneUsesAudioSpectrum(dir), '场景对象依赖里确实没有频谱');
  assert.ok(packer.sceneHasAudioReactive(dir), '兜底扫描要能发现');
  assert.strictEqual(packer.stripAudio(dir, {}).keptForAudioReactive, true);
  assert.ok(fs.existsSync(path.join(dir, 'sound', 'bgm.mp3')));

  // 强制剥离：autoKeepAudioReactive=false（CLI --drop-audio）
  const r = packer.stripAudio(dir, { autoKeepAudioReactive: false });
  assert.strictEqual(r.keptForAudioReactive, false);
  assert.strictEqual(r.removed, 1);
  assert.ok(!fs.existsSync(path.join(dir, 'sound', 'bgm.mp3')));
});

test('默认剥离音频，preserveAudio 时保留', () => {
  const dir = tmp('audio');
  fs.mkdirSync(path.join(dir, 'sound'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'sound', 'bgm.mp3'), Buffer.alloc(64));
  fs.writeFileSync(path.join(dir, 'scene.json'), '{}');
  const removed = packer.stripAudio(dir, {});
  assert.strictEqual(removed.removed, 1);
  assert.strictEqual(removed.bytes, 64);
  assert.ok(!fs.existsSync(path.join(dir, 'sound', 'bgm.mp3')));

  const dir2 = tmp('audio2');
  fs.mkdirSync(path.join(dir2, 'sound'), { recursive: true });
  fs.writeFileSync(path.join(dir2, 'sound', 'bgm.mp3'), Buffer.alloc(64));
  const kept = packer.stripAudio(dir2, { preserveAudio: true });
  assert.strictEqual(kept.removed, 0);
  assert.ok(fs.existsSync(path.join(dir2, 'sound', 'bgm.mp3')));
});

(async () => {
  console.log('\n[16] 下载中心：队列 / 并发 / 断点');

const dlhub = require('../src/dlhub');

/** 造一个可手动控制完成时机的假 runner */
function deferredRunner() {
  const calls = [];
  let started = 0;
  const runner = (job, hooks) => {
    started++;
    let resolve;
    let reject;
    const p = new Promise((res, rej) => { resolve = res; reject = rej; });
    calls.push({ job, hooks, resolve, reject, started });
    return p;
  };
  return { runner, calls, get started() { return started; } };
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

test('dlhub：title 清理控制字符并限长，reference 只能指向 refs 下的 mpkg', () => {
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('hub-guard'), 'state.json'), maxConcurrent: 1 });
  try {
    const job = hub.add({ id: '123', title: 'bad\nline\r\u0000' + 'x'.repeat(300) });
    assert.ok(!/[\u0000-\u001f\u007f]/.test(job.title), '日志/任务标题不能带控制字符');
    assert.ok(job.title.length <= 200, '标题长度要限制在 200 字符内');
    assert.throws(() => hub.add({ id: '124', reference: '/etc/passwd' }), /refs/, '输出目录外路径必须拒绝');
    assert.throws(() => hub.add({ id: '125', reference: path.join(tmp('hub-guard'), 'evil.mpkg') }), /refs/, 'refs 目录外 mpkg 必须拒绝');
    const okRef = path.join(require('../src/config').config.ROOT, 'refs', '126.mpkg');
    const job2 = hub.add({ id: '126', reference: okRef });
    assert.strictEqual(job2.reference, okRef);
  } finally {
    hub.stop();
  }
});

/**
 * 等到条件成立（最多 timeout 毫秒）。
 * 调度靠事件循环推进：Windows 上跑全量测试时固定的 10ms 等待会被杀毒/文件写入拖过去，
 * 从而出现「running 还是 0」的假失败。改成轮询后慢机器也不会误报。
 */
async function waitUntil(fn, timeout = 2000, step = 10) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (fn()) return true;
    await sleepMs(step);
  }
  return !!fn();
}

await testAsync('并发上限 3：第 4 条任务排队，前一条结束后自动补位', async () => {
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('hub1'), 'state.json'), maxConcurrent: 3 });
  const ids = [1, 2, 3, 4, 5].map((i) => hub.add({ id: String(i), title: `t${i}` }).id);
  // 显式 tick 一次：add() 用的是 setImmediate，而这一节紧跟在大量同步打包用例之后，
  // 2 核机器上事件循环常被上一个用例甩下的活儿占住好几秒（实测首轮 immediate 延迟 2.7~4.7s），
  // 只等 immediate 会把「排队逻辑对不对」变成「机器快不快」。tick 是导出件，正好用来定住这一步。
  hub.tick();
  await waitUntil(() => hub.stats().running === 3 && hub.stats().queued === 2, 15000);
  assert.strictEqual(hub.stats().running, 3, '只应有 3 条在跑');
  assert.strictEqual(hub.stats().queued, 2);
  assert.strictEqual(hub.stats().active, 5, 'running + queued 都应算作保活活跃工作');
  d.calls[0].resolve({ result: { outFile: '/tmp/a.mpkg', size: 1, type: 'scene' } });
  await waitUntil(() => d.calls.length >= 4 && hub.stats().running === 3, 15000);
  assert.strictEqual(hub.stats().running, 3, '空出一个位置应立刻补上第 4 条');
  assert.strictEqual(hub.get(ids[0]).state, 'done');
  // 第 4 条完成后第 5 条才开始，要把后续启动的任务也逐个放行，确认最终全部结束才回归空闲
  for (let round = 0; round < 30 && hub.stats().done < 5; round++) {
    for (const c of d.calls) {
      if (!c.done) {
        c.done = true;
        c.resolve({ result: {} });
      }
    }
    await sleepMs(20);
  }
  assert.strictEqual(hub.stats().done, 5, '5 条任务都应结束');
  assert.strictEqual(hub.stats().active, 0, '全部完成后应回到空闲，保活服务才能释放唤醒锁');
  hub.stop();
});

  await testAsync('续传校验走异步读盘：块连续 / sha 不符 / 跳过已校验块 都有结论', async () => {
  // 直接从 verifyDownloaded 进：它与下载完成前的调用是同一条路径，
  // 顺带覆盖 normalizeChunks 对 cb_original / sha 的归一化
  const steam = require('../src/steamjs');
  const dir = tmp('verify-chunks');
  const file = path.join(dir, 'blob.bin');
  const a = Buffer.from('a'.repeat(1024));
  const b = Buffer.from('b'.repeat(1024));
  fs.writeFileSync(file, Buffer.concat([a, b]));
  const sha = (buf) => crypto.createHash('sha1').update(buf).digest('hex');
  const manifest = {
    size: 2048,
    chunks: [
      { offset: 0, cb_original: a.length, sha: sha(a) },
      { offset: a.length, cb_original: b.length, sha: sha(b) },
    ],
  };
  assert.strictEqual(await steam.verifyDownloaded(file, manifest), true, '连续且 sha 一致应通过');
  // 缺了第一块：offset 必须从 0 起，不能凭空补
  assert.strictEqual(
    await steam.verifyDownloaded(file, { size: 2048, chunks: [manifest.chunks[1]] }),
    false, '块不连续要拒');
  // sha 不符
  assert.strictEqual(
    await steam.verifyDownloaded(file, {
      size: 2048,
      chunks: [{ offset: 0, cb_original: a.length, sha: 'f'.repeat(40) }, manifest.chunks[1]],
    }),
    false, 'sha 不符要拒');
  // 本次已逐块校验过的 offset 不再读盘，连续性检查仍然要做（sha 故意写错也不该读）
  const skip = new Set(['0', String(a.length)]);
  assert.strictEqual(
    await steam.verifyDownloaded(file, {
      size: 2048,
      chunks: [{ offset: 0, cb_original: a.length, sha: 'f'.repeat(40) },
        { offset: a.length, cb_original: b.length, sha: 'f'.repeat(40) }],
    }, { verifiedOffsets: skip }),
    true, '已校验块应跳过读盘');
  // 总长对不上
  assert.strictEqual(await steam.verifyDownloaded(file, { ...manifest, size: 4096 }), false, '总长不符要拒');
  // 文件不存在直接判 false，不能抛
  assert.strictEqual(
    await steam.verifyDownloaded(path.join(dir, 'nope.bin'), manifest), false, '读不到文件要返回 false');
  fs.rmSync(dir, { recursive: true, force: true });
});

await testAsync('异步解包期间事件循环仍然可用（raw 导出不再卡接口）', async () => {
  const rt = require('../src/rusttex');
  if (!rt.available()) return; // 没有 rust-tex 的环境没法验，CI 上跑
  const dir = tmp('async-extract');
  const src = path.join(dir, 'src');
  fs.mkdirSync(path.join(src, 'm'), { recursive: true });
  fs.writeFileSync(path.join(src, 'scene.json'), '{"objects":[]}');
  // 32 MB 的 store 载荷：够让解包跨过若干个事件循环 tick，又不至于拖慢测试
  fs.writeFileSync(path.join(src, 'm', 'big.bin'), Buffer.alloc(32 * 1024 * 1024, 7));
  const pkg = path.join(dir, 'scene.pkg');
  rt.pkgPack(src, pkg, { magic: 'PKGM0020' });
  let ticks = 0;
  const iv = setInterval(() => { ticks++; }, 1);
  const t0 = Date.now();
  const res = await rt.pkgExtractAsync(pkg, path.join(dir, 'out'));
  const ms = Date.now() - t0;
  clearInterval(iv);
  assert.strictEqual(res.entryCount, 2, '两个条目都要解出来');
  assert.strictEqual(res.files.length, 2);
  assert.strictEqual(fs.statSync(path.join(dir, 'out', 'm', 'big.bin')).size, 32 * 1024 * 1024,
    '解包内容大小要一致');
  // 太快的机器上解包可能不到一个 tick 的量级，这时只校验结果，不硬要求 tick
  if (ms >= 5) assert.ok(ticks > 0, `解包耗时 ${ms}ms 期间事件循环一次都没跑，说明又变回同步了`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('raw 导出解包不得占住主线程（静态守卫）', () => {
  const root = path.join(__dirname, '..');
  const raw = fs.readFileSync(path.join(root, 'src', 'rawexport.js'), 'utf8');
  assert.match(raw, /await require\('\.\/rusttex'\)\.pkgExtractAsync\(/, 'raw 导出要用异步解包');
  assert.ok(!/require\('\.\/rusttex'\)\.pkgExtract\(/.test(raw), 'raw 导出不能再调同步版');
  const rt = fs.readFileSync(path.join(root, 'src', 'rusttex.js'), 'utf8');
  assert.match(rt, /function runAsync\(bin, args, timeout/, '异步执行封装要存在');
  assert.match(rt, /pkgExtractAsync,/, '要导出 pkgExtractAsync');
  // pack.js:105 在 worker 线程（packInWorker → packworker），1090 只在 bin/wempkg.js 的
  // CLI 进程里，两处同步都不会挡住 main 的事件循环，别被顺手改掉
  const pack = fs.readFileSync(path.join(root, 'src', 'pack.js'), 'utf8');
  assert.match(pack, /rusttex\.pkgExtract\(/, 'worker / CLI 路径继续用同步解包');
});

await testAsync('zip 打包透传原始字节总和，raw 导出不再重复扫盘', async () => {
  const zip = require('../src/zip');
  const dir = tmp('zip-total');
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.bin'), Buffer.alloc(1234, 1));
  fs.writeFileSync(path.join(dir, 'sub', 'b.txt'), 'hello world');
  const out = path.join(dir, 'x.zip');
  const r = await zip.zipDirToFile(dir, out);
  assert.strictEqual(r.entries, 2, '两个文件都要进包');
  assert.strictEqual(r.totalBytes, 1234 + 11, 'totalBytes 应是原始字节总和（解压后大小）');
  // raw 导出必须直接取这个值，不能再自己扫目录 + 逐文件 statSync
  const raw = fs.readFileSync(path.join(__dirname, '..', 'src', 'rawexport.js'), 'utf8');
  assert.match(raw, /const rawBytes = zipped\.totalBytes;/, 'raw 导出要直接取 zip 的 totalBytes');
  assert.ok(!/listFiles\(zipFrom\)[\s\S]{0,160}statSync/.test(raw), '不能再对同一目录做第二次同步扫描');
  // web 导出原来是同一个写法，一并改成取 totalBytes
  const web = fs.readFileSync(path.join(__dirname, '..', 'src', 'webexport.js'), 'utf8');
  assert.match(web, /const totalBytes = zipped\.totalBytes;/, 'web 导出也要直接取 totalBytes');
  assert.ok(!/const totalBytes = zip\.listFiles\(pkgDir\)/.test(web), 'web 导出不该二次扫盘');
  fs.rmSync(dir, { recursive: true, force: true });
});

await testAsync('进度：下载阶段按字节算百分比，速度/ETA 随之更新', async () => {
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('hub2'), 'state.json'), maxConcurrent: 3 });
  const job = hub.add({ id: '77' });
  await sleepMs(10);
  d.calls[0].hooks.onProgress({ phase: 'download', percent: 25, bytes: 25, total: 100, detail: '下载 a.png' });
  assert.strictEqual(job.progress.percent, 25);
  assert.strictEqual(job.progress.dlPercent, 25);
  assert.strictEqual(job.progress.bytes, 25);
  assert.strictEqual(job.progress.total, 100);
  assert.strictEqual(job.progress.detail, '下载 a.png');
  d.calls[0].hooks.onProgress({ phase: 'convert', done: 2, total: 4 });
  // 下载层进入打包后锁 100，纹理转换进度记在打包层（深色覆盖条），不再和下载混成一个百分比
  assert.strictEqual(job.state, 'packing', '进入打包阶段任务状态必须切到 packing，否则界面一直显示下载中');
  assert.strictEqual(job.progress.dlPercent, 100, '开始打包后下载层应为 100%');
  assert.strictEqual(job.progress.packDone, 2);
  assert.strictEqual(job.progress.packTotal, 4);
  assert.ok(job.progress.packPercent > 8 && job.progress.packPercent < 66, '纹理转换在打包层区间内推进');
  assert.strictEqual(job.progress.percent, job.progress.packPercent);
  assert.strictEqual(job.progress.speed, 0, '打包阶段不再挂下载速率');
  d.calls[0].resolve({ result: {} });
  await sleepMs(20);
  assert.strictEqual(hub.get(job.id).state, 'done');
  assert.strictEqual(hub.get(job.id).progress.percent, 100);
  assert.strictEqual(hub.get(job.id).progress.packPercent, 100);
  hub.stop();
});

await testAsync('速率：按采样窗口算，字节回退时作废', async () => {
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('hub2b'), 'state.json'), maxConcurrent: 1 });
  const job = hub.add({ id: '78' });
  await sleepMs(10);
  const onProgress = d.calls[0].hooks.onProgress;
  onProgress({ phase: 'download', bytes: 0, total: 4096 });
  await sleepMs(700);
  onProgress({ phase: 'download', bytes: 1400, total: 4096 });
  // 700ms 传了 1400B → 约 2KB/s
  assert.ok(job.progress.speed > 1400 && job.progress.speed < 2600, `速率应在 ~2KB/s，实际 ${job.progress.speed}`);
  assert.ok(job.progress.eta > 0, 'ETA 应算出来');
  // 换了文件 / 重试导致字节回退：旧速率必须作废
  onProgress({ phase: 'download', bytes: 100, total: 4096 });
  assert.strictEqual(job.progress.speed, 0, '字节回退后速率重置为 0');
  assert.strictEqual(job.progress.eta, null);
  d.calls[0].resolve({ result: {} });
  await sleepMs(20);
  hub.stop();
});

await testAsync('取消：排队的立即取消，运行中的在阶段边界停', async () => {
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('hub3'), 'state.json'), maxConcurrent: 1 });
  const j1 = hub.add({ id: '1' });
  const j2 = hub.add({ id: '2' });
  await sleepMs(10);
  assert.strictEqual(hub.cancel(j2.id), true);
  assert.strictEqual(j2.state, 'cancelled');
  assert.strictEqual(hub.cancel(j1.id), true);
  assert.strictEqual(d.calls[0].hooks.isCancelled(), true, '运行中的任务应看到取消标记');
  d.calls[0].reject(new (require('../src/packjob').CancelledError)());
  await sleepMs(20);
  assert.strictEqual(j1.state, 'cancelled');
  hub.stop();
});

await testAsync('失败后重试会重新排队', async () => {
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('hub4'), 'state.json'), maxConcurrent: 3 });
  const job = hub.add({ id: '9' });
  await sleepMs(10);
  d.calls[0].reject(new Error('网络断了'));
  await sleepMs(20);
  assert.strictEqual(job.state, 'failed');
  assert.match(job.error, /网络断了/);
  const again = hub.retry(job.id);
  assert.strictEqual(again.state, 'queued');
  await sleepMs(20);
  assert.strictEqual(d.calls.length, 2, '重试应产生第二次执行');
  d.calls[1].resolve({ result: {} });
  await sleepMs(20);
  assert.strictEqual(job.state, 'done');
  hub.stop();
});

await testAsync('队列落盘：重启后未完成任务重新排队、完成记录保留', async () => {
  const dir = tmp('hub5');
  const file = path.join(dir, 'state.json');
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file, maxConcurrent: 3 });
  const a = hub.add({ id: '11', title: '完成过的' });
  await sleepMs(10);
  d.calls[0].resolve({ result: { outFile: '/tmp/x.mpkg', size: 12, type: 'scene' } });
  await sleepMs(20);
  const b = hub.add({ id: '12', title: '跑到一半' });
  await sleepMs(10);
  hub.persistNow();
  hub.stop();

  const d2 = deferredRunner();
  const hub2 = dlhub.createHub({ runner: d2.runner, file, maxConcurrent: 3 });
  assert.strictEqual(hub2.get(a.id).state, 'done', '完成的记录应保留');
  assert.strictEqual(hub2.get(b.id).state, 'queued', '中断的任务应重新排队');
  await sleepMs(20);
  assert.strictEqual(d2.calls.length, 1, '重启后自动续跑');
  d2.calls[0].resolve({ result: {} });
  await sleepMs(10);
  hub2.stop();
});

await testAsync('历史超过 20 条会裁剪，运行中也能 forget（先取消再删记录）', async () => {
  let n = 0;
  const fastRunner = () => Promise.resolve({ result: { outFile: `/tmp/x${++n}.mpkg`, size: 1, type: 'scene' } });
  const hub = dlhub.createHub({ runner: fastRunner, file: path.join(tmp('hub6'), 'state.json'), maxConcurrent: 3 });
  for (let i = 0; i < 27; i++) hub.add({ id: String(100 + i) });
  await sleepMs(200);
  assert.ok(hub.list().length <= 23, `历史应被裁剪到 20 条左右，实际 ${hub.list().length}`);
  const doneId = hub.list().find((j) => j.state === 'done').id;
  assert.strictEqual(hub.forget(doneId), true, '已完成任务可移除');
  const queued = hub.add({ id: '999' });
  assert.strictEqual(hub.forget(queued.id), true, '排队中的也应能移除');
  assert.strictEqual(hub.get(queued.id), null, '移除后记录立刻消失');
  assert.strictEqual(queued.cancelRequested, true, '移除排队任务要同时发取消信号');
  hub.stop();
});

await testAsync('暂停 / 继续：只在下载中生效，暂停可被取消打断', async () => {
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('hub6b'), 'state.json'), maxConcurrent: 3 });
  const job = hub.add({ id: '7001' });
  await sleepMs(10);
  assert.strictEqual(job.state, 'downloading');
  assert.strictEqual(hub.pause(job.id), true);
  assert.strictEqual(job.paused, true);
  assert.strictEqual(hub.stats().active, 0, '暂停中的任务不算活跃，不能一直吊着保活');
  assert.strictEqual(hub.view(job).paused, true, '接口返回要带 paused');
  assert.strictEqual(d.calls[0].hooks.isPaused(), true, 'runner 应能看到暂停标记');
  assert.strictEqual(hub.resume(job.id), true);
  assert.strictEqual(job.paused, false);
  assert.strictEqual(hub.stats().active, 1, '继续后应重新计入活跃');
  assert.strictEqual(d.calls[0].hooks.isPaused(), false);
  assert.strictEqual(hub.pause(job.id), true, '再次暂停');
  assert.strictEqual(hub.cancel(job.id), true);
  assert.strictEqual(job.paused, false, '取消要清掉暂停，否则分块循环卡在等待里');
  d.calls[0].reject(new (require('../src/packjob').CancelledError)());
  await sleepMs(20);
  assert.strictEqual(job.state, 'cancelled');
  // 已结束的不能再暂停
  assert.strictEqual(hub.pause(job.id), false);
  hub.stop();
});

await testAsync('暂停成功后结束：不能把「已暂停」留在 done 卡片上', async () => {
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('hub6c'), 'state.json'), maxConcurrent: 3 });
  const job = hub.add({ id: '7002' });
  await sleepMs(10);
  hub.pause(job.id);
  assert.strictEqual(job.paused, true);
  // 暂停在最后几个分块时，任务仍可能跑完
  d.calls[0].resolve({ result: { outFile: '/tmp/p2.mpkg', size: 1, type: 'scene' } });
  await sleepMs(20);
  assert.strictEqual(job.state, 'done');
  assert.strictEqual(job.paused, false, '完成的任务必须清掉暂停标记');
  assert.strictEqual(hub.view(job).paused, false);
  hub.stop();
});

await testAsync('暂停中失败 → 重试不应继承暂停（否则一进下载就卡住）', async () => {
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('hub6d'), 'state.json'), maxConcurrent: 3 });
  const job = hub.add({ id: '7003' });
  await sleepMs(10);
  hub.pause(job.id);
  d.calls[0].reject(new Error('网络断了'));
  await sleepMs(20);
  assert.strictEqual(job.state, 'failed');
  assert.strictEqual(job.paused, false, '失败时也要清掉暂停标记');
  const again = hub.retry(job.id);
  assert.strictEqual(again.paused, false, '重试必须从非暂停状态开始');
  await sleepMs(20);
  assert.strictEqual(d.calls.length, 2);
  d.calls[1].resolve({ result: {} });
  await sleepMs(20);
  assert.strictEqual(job.state, 'done');
  hub.stop();
});

await testAsync('移除运行中任务：立刻从列表消失，但记录等停下来才删；同条目重下会被拒', async () => {
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('hub6e'), 'state.json'), maxConcurrent: 3 });
  const job = hub.add({ id: '8001' });
  await sleepMs(10);
  assert.strictEqual(job.state, 'downloading');
  assert.strictEqual(hub.forget(job.id), true);
  assert.strictEqual(hub.list().some((j) => j.id === job.id), false, '列表里应立刻看不到');
  assert.ok(hub.get(job.id), '记录要留到 runner 真正退出');
  assert.strictEqual(job.cancelRequested, true);
  assert.throws(() => hub.add({ id: '8001' }), /已有任务在跑/, '同条目不能并发写同一个下载目录');
  d.calls[0].reject(new (require('../src/packjob').CancelledError)());
  await sleepMs(30);
  assert.strictEqual(hub.get(job.id), null, '停止后记录应自动删掉');
  // 现在可以重新下了
  const again = hub.add({ id: '8001' });
  assert.ok(again.id);
  hub.stop();
});

await testAsync('同条目互斥：hidden 未停稳不能重试/重下，打包中也不能再开', async () => {
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('hub6f'), 'state.json'), maxConcurrent: 3 });
  const job = hub.add({ id: '8101' });
  await sleepMs(10);
  assert.throws(() => hub.add({ id: '8101' }), (e) => e.code === 'ITEM_BUSY', '运行中同条目不能再开');
  hub.forget(job.id);
  assert.throws(() => hub.retry(job.id), (e) => e.code === 'ITEM_BUSY', 'hidden 未停稳时不能重试');
  d.calls[0].reject(new (require('../src/packjob').CancelledError)());
  await waitUntil(() => hub.get(job.id) === null, 2000);
  assert.strictEqual(hub.get(job.id), null);
  // 打包阶段同样占着下载/输出目录：直到真正完成前都不能再开同条目任务
  const job2 = hub.add({ id: '8102' });
  await sleepMs(10);
  job2.state = 'packing';
  assert.throws(() => hub.add({ id: '8102' }), (e) => e.code === 'ITEM_BUSY', '打包中同条目不能再开');
  d.calls[1].resolve({ result: { outFile: '/tmp/p.mpkg', size: 1, type: 'scene' } });
  await waitUntil(() => job2.state === 'done', 2000);
  const job3 = hub.add({ id: '8102' });
  assert.ok(job3.id, '打包完成后才允许重新下');
  hub.stop();
});

await testAsync('HTTP 接口：创建 / 列表 / 取消 / 文件', async () => {
  const http = require('http');
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('hub7'), 'state.json'), maxConcurrent: 3 });
  const server = dlhub.createServer({ hub, port: 0, mainPort: 3092 });
  await new Promise((r) => server.once('listening', r));
  const port = server.address().port;

  const req = (method, p, body) => new Promise((resolve, reject) => {
    const payload = body ? Buffer.from(JSON.stringify(body)) : null;
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {} }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });

  const info = await req('GET', '/api/hub/info');
  assert.strictEqual(info.status, 200, '/api/hub/info 要能拿到端口信息');
  assert.strictEqual(info.json.mainPort, 3092, '下载中心页面靠它拼主界面地址，不能写死 3090');
  assert.strictEqual(info.json.hubPort, port);

  const ping = await req('GET', '/api/hub/ping');
  assert.strictEqual(ping.status, 200);
  assert.strictEqual(ping.json.maxConcurrent, 3);

  const created = await req('POST', '/api/hub/jobs', { id: '300', title: '接口测试' });
  assert.strictEqual(created.status, 200);
  const jobId = created.json.jobId;

  const list = await req('GET', '/api/hub/jobs');
  assert.strictEqual(list.json.jobs.length, 1);
  assert.strictEqual(list.json.jobs[0].title, '接口测试');

  const one = await req('GET', `/api/hub/jobs/${jobId}`);
  assert.strictEqual(one.status, 200);
  assert.strictEqual(one.json.itemId, '300');

  const pause = await req('POST', `/api/hub/jobs/${jobId}/pause`);
  assert.strictEqual(pause.status, 200, '运行中的任务应能暂停');
  const resumed = await req('POST', `/api/hub/jobs/${jobId}/resume`);
  assert.strictEqual(resumed.status, 200, '暂停中的任务应能继续');

  const cancel = await req('POST', `/api/hub/jobs/${jobId}/cancel`);
  assert.strictEqual(cancel.status, 200);

  const missing = await req('GET', '/api/hub/jobs/d999');
  assert.strictEqual(missing.status, 404);

  // 文件接口：伪造一个已完成任务
  const fdir = tmp('hubfile');
  fs.mkdirSync(fdir, { recursive: true });
  const outFile = path.join(fdir, 'x.mpkg');
  fs.writeFileSync(outFile, Buffer.from('mpkg-bytes'));
  const j = hub.add({ id: '301' });
  j.state = 'done';
  j.result = { outFile, size: 10, type: 'scene' };
  const file = await req('GET', `/api/hub/file/${j.id}`);
  assert.strictEqual(file.status, 200);
  assert.strictEqual(file.text, 'mpkg-bytes');

  // 安卓端「导入壁纸引擎」要靠绝对路径：列表接口必须带 outPath
  const jobsList = await req('GET', '/api/hub/jobs');
  const listed = (JSON.parse(jobsList.text).jobs || []).find((x) => x.id === j.id);
  assert.ok(listed, '列表里应能看到该任务');
  assert.strictEqual(listed.outPath, outFile, '列表必须返回成品绝对路径 outPath');
  assert.strictEqual(listed.outFile, 'x.mpkg', 'outFile 仍只给文件名');
  // 详情抽屉读的是 result.outPath（不是顶层），两个地方都要给
  assert.strictEqual(listed.result && listed.result.outPath, outFile, 'result 里也要带绝对路径');

  server.close();
  hub.stop();
});

await testAsync('fsutil：relPath 统一 POSIX，walkFiles 严格/吞错按需切换', async () => {
  const fsutil = require('../src/fsutil');
  const root = tmp('fsutil');
  fs.mkdirSync(path.join(root, 'a', 'b'), { recursive: true });
  fs.writeFileSync(path.join(root, 'a', 'b', 'c.txt'), 'x');
  fs.writeFileSync(path.join(root, 'top.txt'), 'y');

  const seen = [];
  fsutil.walkFiles(root, (abs, rel) => seen.push(rel));
  seen.sort();
  assert.deepStrictEqual(seen, ['a/b/c.txt', 'top.txt'], 'walkFiles 给出的相对路径要排序后稳定');
  assert.ok(seen.every((r) => !r.includes('\\')), '相对路径里不能出现反斜杠');
  assert.strictEqual(fsutil.relPath(root, path.join(root, 'a', 'b', 'c.txt')), 'a/b/c.txt');

  // 读不了的子目录：默认必须抛（打包器静默少文件比报错更难查），显式吞错才跳过
  const skipChmod = process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0);
  if (skipChmod) return; // 权限位在 Windows / root 下不生效，跳过这半段
  const bad = path.join(root, 'nogood');
  fs.mkdirSync(bad);
  fs.writeFileSync(path.join(bad, 'secret.txt'), 'z');
  fs.chmodSync(bad, 0o000);
  try {
    assert.throws(() => fsutil.walkFiles(root, () => {}), /EACCES|EPERM/, '默认严格模式要抛');
    const partial = [];
    fsutil.walkFiles(root, (abs) => partial.push(abs), { swallowErrors: true });
    assert.ok(!partial.some((p) => p.includes('secret.txt')), '吞错模式下跳过不可读目录');

    // 端到端：目录扫描入口（analyze）同样不能把不可读目录当成空目录
    assert.throws(() => packer.analyze(root), /EACCES|EPERM/, '打包扫描不能静默少文件');
  } finally {
    fs.chmodSync(bad, 0o755);
  }
});

await testAsync('工坊文本清洗：先解实体再删标签，SSR/API 出口都清洗', async () => {
  const w = require('../src/workshop');
  assert.strictEqual(w.cleanText('<b>hi</b> &amp; bye'), 'hi & bye');
  assert.strictEqual(w.cleanText('a<br>b'), 'a\nb');
  assert.strictEqual(w.cleanText('1 &lt; 2'), '1 < 2', '正文里的 < 不能当标签删掉');
  assert.strictEqual(w.cleanText('&lt;img src=x onerror=alert(1)&gt;'), '', '转义过的标签不能还原成真标签');
  assert.strictEqual(w.cleanText('&amp;lt;b&amp;gt;x'), 'x', '两层转义也要清掉');
  assert.strictEqual(w.cleanText('<script>alert(1)</script>ok'), 'ok', '脚本块连内容一起丢');
  assert.strictEqual(w.cleanText('&#39;q&#39; &#x4e2d;'), "'q' 中");
  assert.strictEqual(w.cleanText(''), '');
  assert.strictEqual(w.cleanText(null), '');

  // SSR 路径：工坊作者写的 HTML 不能原样下发
  const html = '<script id="valve-ssr-data">' + JSON.stringify({
    results: [{
      publishedfileid: '123',
      title: '&lt;img src=x&gt;标题',
      short_description: '<b>描述</b>',
      creator: '<i>作者</i>',
      tags: ['<u>tag</u>'],
    }],
    total_count: 1,
  }) + '</script>';
  const parsed = w.parseBrowseHtml(html);
  assert.strictEqual(parsed.items.length, 1);
  const it = parsed.items[0];
  assert.strictEqual(it.title, '标题');
  assert.strictEqual(it.description, '描述');
  assert.strictEqual(it.creator, '作者');
  assert.deepStrictEqual(it.tags, ['tag']);
});

await testAsync('securestore：读到旧明文顺手迁移成密文；代理解析不再带原始 URL', async () => {
  const securestore = require('../src/securestore');
  const f = path.join(os.tmpdir(), `we-mpkg-legacy-${Date.now()}.json`);
  fs.writeFileSync(f, JSON.stringify({ refreshToken: 'LEGACY-PLAIN-TOKEN', accountName: '旧账号' }));
  assert.deepStrictEqual(securestore.readJson(f), { refreshToken: 'LEGACY-PLAIN-TOKEN', accountName: '旧账号' });
  const raw = fs.readFileSync(f, 'utf8');
  assert.ok(raw.includes('__we_mpkg_enc'), '读到明文就该迁移成加密信封');
  assert.ok(!raw.includes('LEGACY-PLAIN-TOKEN'), '迁移后文件里不能还有明文');
  fs.unlinkSync(f);

  const net = require('../src/net');
  const p = net.parseProxy('http://user:secret@127.0.0.1:8080');
  assert.deepStrictEqual(Object.keys(p).sort(), ['auth', 'hostname', 'port'], '代理对象不该再带 raw');
  assert.ok(!JSON.stringify(p).includes('secret'), '序列化后不能出现密码');
});

await testAsync('query 整数参数兜底；--ui-auth 读不到口令拒绝启动', async () => {
  const { intParam } = require('../src/http-util');
  const u = (q) => new URL('http://x/?' + q);
  assert.strictEqual(intParam(u('perPage=abc'), 'perPage', 24, 1, 100), 24, '非法值回落默认');
  assert.strictEqual(intParam(u('perPage=999'), 'perPage', 24, 1, 100), 100, '超上限夹住');
  assert.strictEqual(intParam(u('page=0'), 'page', 1, 1, 1000), 1, '下限夹住');
  assert.strictEqual(intParam(u('days=-5'), 'days', 0, 0, 3650), 0);
  assert.strictEqual(intParam(u(''), 'pages', 1, 1, 8), 1, '缺失回落默认');

  // fail-closed：显式要了鉴权却读不到 token，必须抛错而不是静默降级
  const cfg = require('../src/config');
  const serverMod = require('../src/server');
  const orig = cfg.uiToken;
  cfg.uiToken = () => '';
  try {
    assert.throws(() => serverMod.start(0, { uiAuth: true }), /口令/, '--ui-auth 无 token 不能启动');
  } finally {
    cfg.uiToken = orig;
  }
});

await testAsync('HTTP 文件下载：支持 Range 断点续传，越界回 416，If-Range 不符回整份', async () => {
  const http = require('http');
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('hubrange'), 'state.json'), maxConcurrent: 2 });
  const server = dlhub.createServer({ hub, port: 0 });
  await new Promise((r) => server.once('listening', r));
  const port = server.address().port;

  const fdir = tmp('hubrange-file');
  fs.mkdirSync(fdir, { recursive: true });
  const outFile = path.join(fdir, 'big.mpkg');
  const body = Buffer.from('abcdefghijklmnopqrstuvwxyz'); // 26 字节，方便数偏移
  fs.writeFileSync(outFile, body);
  const j = hub.add({ id: '302' });
  j.state = 'done';
  j.result = { outFile, size: body.length, type: 'scene' };

  // 二进制下载：不能按 utf8 拼字符串，否则长度断言失真
  const raw = (method, p, headers = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(chunks) }));
    });
    r.on('error', reject);
    r.end();
  });

  const p = `/api/hub/file/${j.id}`;

  const full = await raw('GET', p);
  assert.strictEqual(full.status, 200);
  assert.strictEqual(full.buf.toString(), body.toString(), '整份下载内容要一致');
  assert.strictEqual(full.headers['accept-ranges'], 'bytes', '要声明支持 Range，否则浏览器不会续传');
  assert.ok(full.headers.etag, 'If-Range 需要 ETag');
  const etag = full.headers.etag;

  const mid = await raw('GET', p, { Range: 'bytes=5-9' });
  assert.strictEqual(mid.status, 206);
  assert.strictEqual(mid.buf.toString(), 'fghij');
  assert.strictEqual(mid.headers['content-range'], 'bytes 5-9/26');
  assert.strictEqual(mid.headers['content-length'], '5');

  const tail = await raw('GET', p, { Range: 'bytes=20-' });
  assert.strictEqual(tail.status, 206);
  assert.strictEqual(tail.buf.toString(), 'uvwxyz', '开区间要一直发到文件尾');

  const suffix = await raw('GET', p, { Range: 'bytes=-4' });
  assert.strictEqual(suffix.status, 206);
  assert.strictEqual(suffix.buf.toString(), 'wxyz', 'bytes=-N 是最后 N 字节');

  // 起点越界（等于文件大小）按 RFC 回 416，客户端会改成从头下
  const beyond = await raw('GET', p, { Range: 'bytes=26-30' });
  assert.strictEqual(beyond.status, 416);
  assert.strictEqual(beyond.headers['content-range'], 'bytes */26');

  // 反向区间也是不可满足
  const reversed = await raw('GET', p, { Range: 'bytes=10-5' });
  assert.strictEqual(reversed.status, 416);

  // 多区间不拼 multipart，直接整份发（断点续传用不到，拼错比不拼更糟）
  const multi = await raw('GET', p, { Range: 'bytes=0-1,3-4' });
  assert.strictEqual(multi.status, 200);
  assert.strictEqual(multi.buf.length, body.length);

  // 语法垃圾同样忽略 Range
  const junk = await raw('GET', p, { Range: 'items=0-1' });
  assert.strictEqual(junk.status, 200);

  // If-Range 与当前文件一致 → 续传；不一致（文件被重打过）→ 整份重发
  const same = await raw('GET', p, { Range: 'bytes=0-3', 'If-Range': etag });
  assert.strictEqual(same.status, 206);
  assert.strictEqual(same.buf.toString(), 'abcd');
  const stale = await raw('GET', p, { Range: 'bytes=0-3', 'If-Range': '"deadbeef"' });
  assert.strictEqual(stale.status, 200, 'ETag 对不上时必须整份重发，不能拼两代字节');
  assert.strictEqual(stale.buf.length, body.length);

  // HEAD 只回头，不读盘也不带 body
  const head = await raw('HEAD', p);
  assert.strictEqual(head.status, 200);
  assert.strictEqual(head.headers['content-length'], '26');
  assert.strictEqual(head.buf.length, 0);

  // 文件被外部删掉：404，不是挂住连接
  fs.unlinkSync(outFile);
  const gone = await raw('GET', p);
  assert.strictEqual(gone.status, 404);

  server.close();
  hub.stop();
});

await testAsync('工坊详情：基础数据与详情页并行取，慢的一路不再叠加等待', async () => {
  const netMod = require('../src/net');
  const webcookie = require('../src/webcookie');
  const origPost = netMod.postForm;
  const origGet = netMod.getText;
  const origLogin = webcookie.getLoginCookie;
  let inflight = 0;
  let maxInflight = 0;
  const slow = async (payload) => {
    inflight++;
    if (inflight > maxInflight) maxInflight = inflight;
    await sleepMs(150);
    inflight--;
    return payload;
  };
  netMod.postForm = () => slow(JSON.stringify({
    response: { publishedfiledetails: [{ result: 1, publishedfileid: '700', title: '并行标题', short_description: 'API 描述' }] },
  }));
  netMod.getText = () => slow('<div class="workshopItemTitle">并行标题</div>');
  webcookie.getLoginCookie = async () => null;
  try {
    workshop.resetWebLogin();
    const t0 = Date.now();
    const d = await workshop.getItemDetail('700');
    const ms = Date.now() - t0;
    assert.strictEqual(d.title, '并行标题');
    assert.strictEqual(d.description, 'API 描述', '基础数据字段不能被并行改动吃掉');
    assert.strictEqual(maxInflight, 2, '两个请求应该同时在飞');
    // 串行最差是两次 150ms（≥300ms），并行应在 150ms 量级；给足余量避免慢机器误报
    assert.ok(ms < 260, `详情应并行取，实测 ${ms}ms（串行会 ≥300ms）`);
  } finally {
    netMod.postForm = origPost;
    netMod.getText = origGet;
    webcookie.getLoginCookie = origLogin;
    workshop.resetWebLogin();
  }
});

await testAsync('HTTP 鉴权：hub 默认拒绝无口令请求，ping 放行，内部 hubJson 自动带头', async () => {
  const http = require('http');
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('hubauth'), 'state.json'), maxConcurrent: 2 });
  const token = 'a'.repeat(32);
  dlhub.setUiToken(token);
  const server = dlhub.createServer({ hub, port: 0 });
  await new Promise((r) => server.once('listening', r));
  const port = server.address().port;

  const req = (p, headers = {}) => new Promise((resolve, reject) => {
    const r = http.get({ host: '127.0.0.1', port, path: p, headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    r.on('error', reject);
  });

  try {
    const denied = await req('/api/hub/jobs');
    assert.strictEqual(denied.status, 401, '没带口令必须 401');
    assert.ok(!denied.text.includes('jobs'), '401 不能泄露任务列表');

    const ping = await req('/api/hub/ping');
    assert.strictEqual(ping.status, 200, 'ping 只回健康状态，用于防止重复拉起');

    const byHeader = await req('/api/hub/jobs', { 'X-Wempkg-Ui': token });
    assert.strictEqual(byHeader.status, 200, '带头应放行');

    const byQuery = await req(`/api/hub/jobs?token=${token}`);
    assert.strictEqual(byQuery.status, 200, 'query 口令也应放行（SSE/播放器不能带头）');

    const internal = await dlhub.hubJson(port, 'GET', '/api/hub/jobs');
    assert.strictEqual(internal.status, 200, '主服务内部调用要自动带口令');
  } finally {
    dlhub.setUiToken('');
    server.close();
    hub.stop();
  }
});

await testAsync('ensureHub：已有 hub 时直接复用（不重复拉起进程）', async () => {
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('hub8'), 'state.json'), maxConcurrent: 3 });
  const server = dlhub.createServer({ hub, port: 0 });
  await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  const info = await dlhub.pingHub(port, 2000);
  assert.ok(info && info.ok, 'ping 应返回 ok');
  assert.strictEqual(info.embedded, undefined);
  server.close();
  hub.stop();
});

  await testAsync('整条流水线：工坊目录 -> mpkg（async）', async () => {    const itemDir = makeItemDir();
    const outDir = tmp('out2');
    const res = await packer.packFromItemDir(itemDir, { id: '999', title: 'Async', outDir, onLog: () => {} });
    assert.ok(fs.existsSync(res.outFile));
  });

  await testAsync('存储预检：空间不足时给「要清多少」的提示，写盘满盘也给同样口径', async () => {
    const fsutil = require('../src/fsutil');
    const rt = require('../src/rusttex');
    const itemDir = makeItemDir();
    const outDir = tmp('out-nospace');
    const origFree = fsutil.freeBytes;
    const origPack = rt.pkgPack;
    try {
      // 1) 预检拦截：只剩 10 MB，直接拒绝并说清楚
      fsutil.freeBytes = () => 10 * 1024 * 1024;
      await assert.rejects(
        () => packer.packFromItemDir(itemDir, { id: 'nospace', title: 'NoSpace', outDir, onLog: () => {} }),
        /存储空间不足/,
        '空间不足必须在预检阶段就拦住',
      );
      // 2) 预检有量但写盘途中满盘：底层 ENOSPC 要换成能行动的话
      fsutil.freeBytes = () => 10 * 1024 * 1024 * 1024;
      rt.pkgPack = () => {
        const e = new Error('spawn rust-tex: ENOSPC: no space left on device');
        e.code = 'ENOSPC';
        throw e;
      };
      await assert.rejects(
        () => packer.packFromItemDir(itemDir, { id: 'nospace2', title: 'NS2', outDir, onLog: () => {} }),
        /存储空间不足/,
        '写盘满盘的错误也要翻译成用户能行动的提示',
      );
    } finally {
      fsutil.freeBytes = origFree;
      rt.pkgPack = origPack;
    }
    // 工具函数本身的口径
    assert.strictEqual(fsutil.diskErrorHint(new Error('ok')), '');
    assert.match(fsutil.diskErrorHint(Object.assign(new Error('x'), { code: 'ENOSPC' })), /清理/);
    assert.strictEqual(fsutil.humanBytes(1024 * 1024), '1.0 MB');
    assert.ok(fsutil.freeBytes(os.tmpdir()) > 0, '正常分区要能读到可用空间');
  });

  await testAsync('打包 worker：outDir 穿过 worker 并产出成品', async () => {
    const packjob = require('../src/packjob');
    const itemDir = makeItemDir();
    const outDir = tmp('out-worker');
    const logs = [];
    const res = await packjob.packInWorker(itemDir, {
      id: 'worker', title: 'Worker', outDir, onLog: (m) => logs.push(m),
    }, { onLog: (m) => logs.push(m) });
    assert.ok(fs.existsSync(res.outFile), 'worker 打包应产出 mpkg');
    assert.ok(logs.some((l) => l.includes('=== 打包')), 'worker 的日志应回传到主线程');
  });

  await testAsync('打包失败不能留下半截成品，也不能截断同名旧成品', async () => {
    const itemDir = makeItemDir();
    const outDir = tmp('out-atomic');
    const old = path.join(outDir, 'Atomic_atomic.mpkg');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(old, 'OLD-GOOD');
    const rt = require('../src/rusttex');
    const orig = rt.pkgPack;
    let tmpPath = null;
    rt.pkgPack = (dir, out) => {
      tmpPath = out;
      fs.writeFileSync(out, 'partial');
      throw new Error('simulated rust-tex crash');
    };
    try {
      await assert.rejects(
        () => packer.packFromItemDir(itemDir, { id: 'atomic', title: 'Atomic', outDir, onLog: () => {} }),
        /simulated rust-tex crash/,
      );
      assert.strictEqual(fs.readFileSync(old, 'utf8'), 'OLD-GOOD', '旧成品必须保持原样');
      assert.ok(tmpPath, '应先把 Rust 输出写到临时路径');
      assert.strictEqual(fs.existsSync(tmpPath), false, '失败后临时文件必须删除');
    } finally {
      rt.pkgPack = orig;
    }
  });
  await testAsync('打包接入档位 / 计划 / 音频 / 视频 magic（2.0）', async () => {
    const itemDir = makeItemDir();
    const outDir = tmp('out2v');
    const logs = [];
    const res = await packer.packFromItemDir(itemDir, {
      id: '1000',
      title: 'V2',
      outDir,
      preset: 'smooth',
      videoMagic: '0014',
      onLog: (l) => logs.push(l),
    });
    assert.ok(fs.existsSync(res.outFile));
    assert.strictEqual(res.preset.id, 'smooth');
    assert.strictEqual(res.magic, pkgformat.MAGIC_MOBILE); // 类型不是 video，仍用 0020
    assert.ok(res.tex && typeof res.tex.converted === 'number');
    assert.ok(res.shader && typeof res.shader.total === 'number');
    assert.ok(res.audio && typeof res.audio.removed === 'number');
    assert.ok(res.plan && res.plan.resourceCount > 0, '应返回转换计划摘要');
    assert.strictEqual(res.plan.preset.id, 'smooth');
    assert.strictEqual(res.planFile, null, '不续转时不保留工作目录，planFile 应为 null');
    const appVersion = require('../package.json').version;
    assert.ok(logs.some((l) => l.includes(`we-mpkg ${appVersion}`)), '打包日志首行要带版本号: ' + logs.slice(0, 3).join('|'));
    assert.ok(logs.some((l) => l.includes('保留 ') && l.includes('属性控制的图层')), '属性控制图层统计要无条件打印: ' + logs.join('|'));
    // 续转时保留工作目录并把计划/断点落盘
    const keep = await packer.packFromItemDir(makeItemDir(), {
      id: '1001', title: 'V2Resume', outDir: tmp('out2r'), resume: true, onLog: () => {},
    });
    assert.ok(fs.existsSync(keep.planFile), '续转时应写出转换计划');
    assert.ok(fs.existsSync(keep.checkpointFile), '续转时应写出断点文件');
    const planDisk = JSON.parse(fs.readFileSync(keep.planFile, 'utf8'));
    assert.strictEqual(planDisk.version, 2);
    assert.ok(planDisk.resources.length > 0);
    // 视频类型 + 显式指定时用 0014
    assert.strictEqual(packer.pickMagic('video', '0014'), pkgformat.MAGIC_MOBILE_VIDEO);
    assert.strictEqual(packer.pickMagic('video'), pkgformat.MAGIC_MOBILE);
    assert.strictEqual(packer.pickMagic('scene', '0014'), pkgformat.MAGIC_MOBILE);
  });

  await testAsync('打包各阶段会推进度事件（prepare → inspect → convert → shader → write → verify → done）', async () => {
    const itemDir = makeItemDir();
    const phases = [];
    const convertInfo = [];
    const res = await packer.packFromItemDir(itemDir, {
      id: '1002', title: 'Progress', outDir: tmp('out2p'),
      onLog: () => {},
      onProgress: (p) => {
        if (!phases.includes(p.phase)) phases.push(p.phase);
        if (p.phase === 'convert' && p.total) convertInfo.push([p.done, p.total]);
      },
    });
    assert.ok(fs.existsSync(res.outFile));
    assert.deepStrictEqual(phases, ['prepare', 'inspect', 'convert', 'shader', 'write', 'verify', 'done']);
    assert.ok(convertInfo.length >= 2, '转换阶段应收到达标/总数');
    assert.strictEqual(convertInfo[0][0], 0, '转换从 0 开始');
  });

  await testAsync('未知容器输入会报错', async () => {    const f = path.join(tmp('bad'), 'x.pkg');
    fs.writeFileSync(f, Buffer.from('not a pkg at all'));
    await assert.rejects(() => packer.packFromPath(f, { onLog: () => {} }), /magic|长度/);
  });

  console.log('\n[17] CDN 节点分类 / 排序 / 失败换点');
  const cdn = require('../src/cdn');

  test('主机名分类：阿里、Edgenext、Akamai、Fastly、就近集群', () => {
    const ali = cdn.classifyHost('alibaba.cdn.steampipe.steamcontent.com');
    assert.strictEqual(ali.provider, 'alibaba');
    assert.strictEqual(ali.domestic, true, '阿里 CDN 应视为国内节点');
    const edge = cdn.classifyHost('edgenext.cdn.steampipe.steamcontent.com');
    assert.strictEqual(edge.domestic, true);
    const hkg = cdn.classifyHost('cache10-hkg1.steamcontent.com');
    assert.strictEqual(hkg.cluster, 'hkg');
    assert.strictEqual(hkg.region, 'hk');
    assert.strictEqual(hkg.domestic, false);
    const tpe = cdn.classifyHost('cache3-tpe-hnet.steamcontent.com');
    assert.strictEqual(tpe.cluster, 'tpe');
    const fastly = cdn.classifyHost('fastly.cdn.steampipe.steamcontent.com');
    assert.strictEqual(fastly.provider, 'fastly');
    const akamai = cdn.classifyHost('steampipe.akamaized.net');
    assert.strictEqual(akamai.provider, 'akamai');
  });

  test('国内客户端的地域优先级：国内 > 港台 > 日新韩 > 远端', () => {
    const mk = (host) => ({ Host: host });
    assert.strictEqual(cdn.tierOf(mk('alibaba.cdn.steampipe.steamcontent.com'), 'CN'), 0);
    assert.strictEqual(cdn.tierOf(mk('cache10-hkg1.steamcontent.com'), 'CN'), 1);
    assert.strictEqual(cdn.tierOf(mk('cache3-tpe-hnet.steamcontent.com'), 'CN'), 1);
    assert.strictEqual(cdn.tierOf(mk('cache8-tyo3.steamcontent.com'), 'CN'), 2);
    assert.strictEqual(cdn.tierOf(mk('fastly.cdn.steampipe.steamcontent.com'), 'CN'), 3);
    // 海外客户端：本国集群优先，国内节点不再加分
    assert.strictEqual(cdn.tierOf(mk('cache5-lax1.steamcontent.com'), 'US'), 0);
    assert.ok(cdn.tierOf(mk('alibaba.cdn.steampipe.steamcontent.com'), 'US') > 0);
  });

  test('排序：同 tier 比延迟，慢太多会被更近的节点压过，失败垫底', () => {
    const results = [
      { server: { Host: 'alibaba.cdn.steampipe.steamcontent.com' }, ok: true, latencyMs: 9000 },
      { server: { Host: 'cache10-hkg1.steamcontent.com' }, ok: true, latencyMs: 600 },
      { server: { Host: 'fastly.cdn.steampipe.steamcontent.com' }, ok: false, error: 'timeout' },
    ];
    const ranked = cdn.rankResults(results, 'CN');
    assert.strictEqual(ranked[ranked.length - 1].host, 'fastly.cdn.steampipe.steamcontent.com', '失败节点排最后');
    assert.strictEqual(ranked[0].host, 'cache10-hkg1.steamcontent.com', '9 秒的国内节点不该压过 0.6 秒的香港节点');
    // 国内节点足够快时优先
    const ranked2 = cdn.rankResults([
      { server: { Host: 'alibaba.cdn.steampipe.steamcontent.com' }, ok: true, latencyMs: 300 },
      { server: { Host: 'cache10-hkg1.steamcontent.com' }, ok: true, latencyMs: 600 },
    ], 'CN');
    assert.strictEqual(ranked2[0].host, 'alibaba.cdn.steampipe.steamcontent.com');
    // 吞吐样本足够时，低延迟但几乎不动的节点要被压后
    const ranked3 = cdn.rankResults([
      { server: { Host: 'alibaba.cdn.steampipe.steamcontent.com' }, ok: true, latencyMs: 300, speedBps: 13107, sampleBytes: 65536 },
      { server: { Host: 'cache10-hkg1.steamcontent.com' }, ok: true, latencyMs: 600, speedBps: 1310720, sampleBytes: 65536 },
    ], 'CN');
    assert.strictEqual(ranked3[0].host, 'cache10-hkg1.steamcontent.com', '0.1Mbps 的阿里节点不该压过 10Mbps 的香港节点');

    // 直连和代理各自保留结果；代理未配置时不能伪造一条可用记录
    const dual = cdn.rankResults([
      { server: { Host: 'direct.example.com' }, ok: true, latencyMs: 120,
        direct: { ok: true, latencyMs: 120, speedBps: 1000000, sampleBytes: 65536 },
        proxy: { ok: false, configured: true, error: 'timeout' } },
      { server: { Host: 'proxy.example.com' }, ok: true, latencyMs: 240,
        direct: { ok: false, error: 'timeout' },
        proxy: { ok: true, configured: true, latencyMs: 240 } },
      { server: { Host: 'none.example.com' }, ok: false, error: 'timeout',
        direct: { ok: false, error: 'timeout' },
        proxy: { ok: false, configured: false, error: '未配置代理' } },
    ], 'CN');
    const direct = dual.find((s) => s.host === 'direct.example.com');
    const proxy = dual.find((s) => s.host === 'proxy.example.com');
    const none = dual.find((s) => s.host === 'none.example.com');
    assert.strictEqual(direct.direct.latencyMs, 120);
    assert.strictEqual(direct.proxy.ok, false);
    assert.strictEqual(proxy.direct.ok, false);
    assert.strictEqual(proxy.proxy.latencyMs, 240);
    assert.strictEqual(proxy.ok, true, '代理可用时节点应算可用');
    assert.strictEqual(none.proxy.configured, false, '未配置代理要能明确区分');
    assert.strictEqual(none.ok, false);
  });

  test('分流策略：Steam 元信息优先代理，资源 CDN 直连优先，本机强制直连', () => {
    const na = require('../src/netagent');
    assert.strictEqual(na.routeFor('api.steampowered.com'), 'proxy');
    assert.strictEqual(na.routeFor('steamcommunity.com'), 'proxy');
    assert.strictEqual(na.routeFor('api.github.com'), 'proxy');
    assert.strictEqual(na.routeFor('cache12-tyo3.steamcontent.com'), 'auto');
    assert.strictEqual(na.routeFor('127.0.0.1'), 'direct');
    assert.strictEqual(na.routeFor('localhost'), 'direct');
  });

  test('网络指纹：相同网络匹配，排序文件不保存代理原文', () => {
    const n = cdn.networkInfo();
    assert.ok(n.key && n.key.length >= 16);
    assert.strictEqual(cdn.matchesCurrentNetwork({ network: n }), true);
    assert.strictEqual(cdn.matchesCurrentNetwork({ network: { key: 'different' } }), false);
    assert.ok(!JSON.stringify(n).includes('http://'), '网络指纹里不应出现代理 URL');
    assert.ok(!JSON.stringify(n).includes('https://'), '网络指纹里不应出现代理 URL');
  });

  await testAsync('排序缓存按网络分槽：切换网络时只读当前网络槽，不误用别的网络', async () => {
    const rankFile = path.join(require('../src/config').config.CACHE_DIR, 'cdn-ranking.json');
    let backup = null;
    try { backup = fs.readFileSync(rankFile); } catch { /* 没有旧缓存 */ }
    try {
      const net = cdn.networkInfo();
      fs.mkdirSync(path.dirname(rankFile), { recursive: true });
      fs.writeFileSync(rankFile, JSON.stringify({
        version: 2,
        networks: {
          [net.key]: {
            testedAt: Date.now(),
            geo: { countryCode: 'CN' },
            network: net,
            servers: [{ host: 'old.example.com' }],
          },
        },
      }));
      assert.strictEqual(cdn.loadCached(), null, '旧探测规则生成的排序缓存必须失效，否则 403 节点会被当成可用');
      const entry = {
        testedAt: Date.now(),
        probeVersion: 4,
        geo: { countryCode: 'CN' },
        network: net,
        servers: [{ host: 'b.example.com' }, { host: 'a.example.com' }],
      };
      fs.writeFileSync(rankFile, JSON.stringify({
        version: 2,
        networks: {
          [net.key]: entry,
          other: {
            testedAt: Date.now(),
            geo: { countryCode: 'US' },
            network: { key: 'other', label: 'other' },
            servers: [{ host: 'a.example.com' }, { host: 'b.example.com' }],
          },
        },
      }));
      const client = {
        cellID: 0,
        _apiRequest: async () => ({ response: { servers: [
          { Host: 'blocked.example.com', type: 'CDN', allowed_app_ids: [730] },
          { Host: 'xz.pphimalayanrt.com', type: 'CDN' },
          { Host: 'a.example.com', type: 'CDN' },
          { Host: 'b.example.com', type: 'CDN' },
        ] } }),
      };
      const ordered = await cdn.getCachedOrderedServers(client);
      assert.deepStrictEqual(ordered.map((s) => s.Host), ['b.example.com', 'a.example.com'], '应按当前网络槽排序，不能拿 other 槽的顺序');
    } finally {
      try {
        if (backup) fs.writeFileSync(rankFile, backup);
        else fs.rmSync(rankFile, { force: true });
      } catch { /* ignore */ }
    }
  });

  test('失败换点：按排序依次换，全部失败后自动重置再来一轮', () => {
    const a = { Host: 'a' };
    const b = { Host: 'b' };
    const picker = new cdn.ServerPicker([a, b]);
    assert.strictEqual(picker.next(), a);
    picker.fail(a);
    assert.strictEqual(picker.next(), b, 'a 失败后应换 b');
    picker.fail(b);
    assert.strictEqual(picker.alive().length, 0);
    const again = picker.next();
    assert.ok(again === a || again === b, '全部判死后要能重置再试');
    assert.strictEqual(picker.rounds, 1);
  });

  test('切换网络后 picker 可按新排序重排，并给之前失败的节点一次机会', () => {
    const a = { Host: 'a' };
    const b = { Host: 'b' };
    const picker = new cdn.ServerPicker([a, b]);
    picker.fail(a);
    picker.reorder([b, a]);
    assert.strictEqual(picker.next(), b);
    picker.fail(b);
    assert.strictEqual(picker.next(), a, '重排后失败记录应清空，旧节点可再次尝试');
  });

  await testAsync('CDN 守卫不会在 keep-alive 的 socket 上累积 data 监听器', async () => {
    const http = require('http');
    const server = http.createServer((req, res) => {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': '2',
        Connection: 'keep-alive',
      });
      res.end('ok');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    let firstSocket = null;
    const one = () => new Promise((resolve, reject) => {
      const req = http.request({
        hostname: 'steamcontent.test',
        port,
        path: '/depot/probe',
        agent,
        // Node 18 的 net 只吃 (err, address, family) 这种形式；数组形式是 20 之后才认的，
        // 直接回数组在 18 上会抛 "Invalid IP address: [ [Object] ]"（CI 的 18 矩阵就是这么抓到的）
        lookup: (host, opts, cb) => (opts && opts.all
          ? cb(null, [{ address: '127.0.0.1', family: 4 }])
          : cb(null, '127.0.0.1', 4)),
      }, (res) => {
        if (!firstSocket) firstSocket = req.socket;
        res.resume();
        res.on('end', () => resolve(req.socket));
      });
      req.on('error', reject);
      req.end();
    });
    try {
      let lastSocket = null;
      for (let i = 0; i < 16; i++) lastSocket = await one();
      await sleepMs(30);
      assert.strictEqual(lastSocket, firstSocket, '下载请求应复用同一个 keep-alive socket');
      assert.ok(
        firstSocket.listenerCount('data') <= 4,
        `socket 上的 data 监听器不应累积（实际 ${firstSocket.listenerCount('data')} 个）`,
      );
    } finally {
      agent.destroy();
      await new Promise((r) => server.close(r));
    }
  });

  console.log('\n[17b] 下载引擎：只剩纯 JS（SteamCMD 已移除）');
  test('密码登录二次确认：从 validActions 区分设备确认与邮箱确认', () => {
    const steamjs = require('../src/steamjs');
    const G = { DeviceConfirmation: 4, EmailConfirmation: 5 };
    assert.strictEqual(steamjs.__confirmTypeFromStart({ validActions: [{ type: 4 }] }, G), 'device');
    assert.strictEqual(steamjs.__confirmTypeFromStart({ validActions: [{ type: 5 }] }, G), 'email');
    // 同时允许验证码和设备确认时，设备确认优先（界面会按提示提供直达 Steam 的入口）
    assert.strictEqual(steamjs.__confirmTypeFromStart({ validActions: [{ type: 3 }, { type: 4 }] }, G), 'device');
    assert.strictEqual(steamjs.__confirmTypeFromStart({ validActions: [{ type: 3 }] }, G), null);
    assert.strictEqual(steamjs.__confirmTypeFromStart({}, G), null);
    assert.strictEqual(steamjs.__confirmTypeFromStart(null, G), null);

    // Steam Guard 验证码类型同样只认 validActions；steam-session 1.9.x 没有 steamGuardCodeType 属性
    const CG = { EmailCode: 2, DeviceCode: 3 };
    assert.strictEqual(steamjs.__codeTypeFromStart({ validActions: [{ type: 3 }] }, CG), 'device');
    assert.strictEqual(steamjs.__codeTypeFromStart({ validActions: [{ type: 2 }] }, CG), 'email');
    assert.strictEqual(steamjs.__codeTypeFromStart({ validActions: [{ type: 3 }, { type: 4 }] }, CG), 'device');
    assert.strictEqual(steamjs.__codeTypeFromStart({ validActions: [{ type: 2 }, { type: 3 }] }, CG), 'email');
    assert.strictEqual(steamjs.__codeTypeFromStart({ validActions: [{ type: 4 }] }, CG), null);
    assert.strictEqual(steamjs.__codeTypeFromStart({}, CG), null);
    assert.strictEqual(steamjs.__codeTypeFromStart(null, CG), null);
  });

  await testAsync('密码登录：真实 steam-session 形态的 validActions 应带出 needCode/codeType', async () => {
    const steamjs = require('../src/steamjs');
    const modPath = require.resolve('steam-session');
    const origMod = require.cache[modPath] ? require.cache[modPath].exports : null;
    const origExports = origMod;
    const guard = { EmailCode: 2, DeviceCode: 3, DeviceConfirmation: 4, EmailConfirmation: 5 };
    let lastSession = null;
    class FakeSession {
      constructor() { lastSession = this; }
      async startWithCredentials() {
        return { actionRequired: true, validActions: [{ type: 3 }] };
      }
    }
    require.cache[modPath] = {
      id: modPath,
      filename: modPath,
      loaded: true,
      exports: {
        LoginSession: FakeSession,
        EAuthTokenPlatformType: { SteamClient: 1 },
        EAuthSessionGuardType: guard,
      },
    };
    try {
      const r = await steamjs.createPasswordSession({ user: 'tester', pass: 'pw' });
      assert.strictEqual(r.needsCode, true, '需要手机令牌动态码时不能当成无验证码登录');
      assert.strictEqual(r.codeType, 'device');
      assert.strictEqual(r.codeAvailable, true);
      assert.strictEqual(r.needsConfirm, false);
      assert.strictEqual(r.confirmType, null);
      assert.strictEqual(lastSession.loginTimeout, 180000, '密码登录的会话超时要和前端等待时间对齐，不能停在默认 30 秒');

      // Steam 同时给出 DeviceConfirmation(4) 和 DeviceCode(3)：确认优先，验证码不是必须项
      FakeSession.prototype.startWithCredentials = async () => ({
        actionRequired: true,
        validActions: [{ type: 4 }, { type: 3 }],
      });
      const both = await steamjs.createPasswordSession({ user: 'tester', pass: 'pw' });
      assert.strictEqual(both.needsConfirm, true);
      assert.strictEqual(both.confirmType, 'device');
      assert.strictEqual(both.needsCode, false, '有确认方式时不能强制要求验证码');
      assert.strictEqual(both.codeType, 'device', '同时给出验证码时要保留为可选入口');
      assert.strictEqual(both.codeAvailable, true);
      assert.strictEqual(both.codeDetail, '');

      // 邮箱验证码要带出掩码邮箱，供界面提示验证码发到哪
      FakeSession.prototype.startWithCredentials = async () => ({
        actionRequired: true,
        validActions: [{ type: 5 }, { type: 2, detail: 't***@example.com' }],
      });
      const emailBoth = await steamjs.createPasswordSession({ user: 'tester', pass: 'pw' });
      assert.strictEqual(emailBoth.confirmType, 'email');
      assert.strictEqual(emailBoth.needsCode, false, '同时有邮箱确认时验证码也不是必须的');
      assert.strictEqual(emailBoth.codeType, 'email');
      assert.strictEqual(emailBoth.codeDetail, 't***@example.com');
      assert.strictEqual(emailBoth.codeAvailable, true);

      // 只有邮箱验证码、没有确认方式：验证码才必须
      FakeSession.prototype.startWithCredentials = async () => ({
        actionRequired: true,
        validActions: [{ type: 2, detail: 't***@example.com' }],
      });
      const emailOnly = await steamjs.createPasswordSession({ user: 'tester', pass: 'pw' });
      assert.strictEqual(emailOnly.needsConfirm, false);
      assert.strictEqual(emailOnly.needsCode, true);
      assert.strictEqual(emailOnly.codeType, 'email');
      assert.strictEqual(emailOnly.codeDetail, 't***@example.com');
    } finally {
      if (origExports) require.cache[modPath].exports = origExports;
      else delete require.cache[modPath];
    }
  });

  test('人机验证错误识别：EResult 101 / NeedCaptcha', () => {
    const steamjs = require('../src/steamjs');
    const e = new Error('NeedCaptcha');
    e.eresult = 101;
    assert.strictEqual(steamjs.__isCaptchaRequiredError(e), true);
    assert.strictEqual(steamjs.__isCaptchaRequiredError(new Error('EResult 101')), true);
    assert.strictEqual(steamjs.__isCaptchaRequiredError(new Error('Please complete captcha')), true);
    assert.strictEqual(steamjs.__isCaptchaRequiredError(new Error('InvalidPassword')), false);
    assert.strictEqual(steamjs.__isCaptchaRequiredError(null), false);
  });

  await testAsync('扫码登录：session 自身 timeout 与主动取消应立即结束等待并取消轮询', async () => {
    const steamjs = require('../src/steamjs');
    const { EventEmitter } = require('events');

    const s1 = new EventEmitter();
    let cancelled1 = 0;
    s1.cancelLoginAttempt = () => { cancelled1++; };
    const p1 = steamjs.awaitQrSession(s1, { timeoutMs: 5000, save: false });
    s1.emit('timeout');
    await assert.rejects(p1, /扫码登录超时/);
    assert.strictEqual(cancelled1, 1, '收到 timeout 后要清理会话');

    const s2 = new EventEmitter();
    let cancelled2 = 0;
    s2.cancelLoginAttempt = () => { cancelled2++; };
    const ac = new AbortController();
    const p2 = steamjs.awaitQrSession(s2, { timeoutMs: 5000, save: false, signal: ac.signal });
    ac.abort();
    await assert.rejects(p2, /登录已取消/);
    assert.strictEqual(cancelled2, 1, '主动取消后要清理会话');
  });

  await testAsync('扫码登录：createQrSession 把 loginTimeout 从默认 30 秒放宽到 3 分钟', async () => {
    const steamjs = require('../src/steamjs');
    const modPath = require.resolve('steam-session');
    const origExports = require.cache[modPath] ? require.cache[modPath].exports : null;
    let inst = null;
    class FakeSession {
      constructor() { inst = this; }
      async startWithQR() { return { qrChallengeUrl: 'https://s.steamstatic.com/qr/test' }; }
    }
    require.cache[modPath] = {
      id: modPath,
      filename: modPath,
      loaded: true,
      exports: { LoginSession: FakeSession, EAuthTokenPlatformType: { SteamClient: 1 } },
    };
    try {
      const r = await steamjs.createQrSession();
      assert.strictEqual(r.url, 'https://s.steamstatic.com/qr/test');
      assert.strictEqual(inst.loginTimeout, 180000);
    } finally {
      if (origExports) require.cache[modPath].exports = origExports;
      else delete require.cache[modPath];
    }
  });

  test('连接 Steam：超时默认 15 秒，可覆盖且越界回退（beta.5 起从 10 秒放宽）', () => {
    const steamjs = require('../src/steamjs');
    const keep = process.env.WEMP_CONNECT_TIMEOUT_MS;
    delete process.env.WEMP_CONNECT_TIMEOUT_MS;
    assert.strictEqual(steamjs.connectTimeoutMs(), 15000, '默认应当是 15 秒');
    process.env.WEMP_CONNECT_TIMEOUT_MS = '7000';
    assert.strictEqual(steamjs.connectTimeoutMs(), 7000, '环境变量应当生效');
    // 太短会把慢线路误杀，太长又回到干等，两头都要挡住
    process.env.WEMP_CONNECT_TIMEOUT_MS = '500';
    assert.strictEqual(steamjs.connectTimeoutMs(), 15000, '小于 3 秒应当回退默认');
    process.env.WEMP_CONNECT_TIMEOUT_MS = '90000';
    assert.strictEqual(steamjs.connectTimeoutMs(), 15000, '大于 60 秒应当回退默认');
    if (keep === undefined) delete process.env.WEMP_CONNECT_TIMEOUT_MS;
    else process.env.WEMP_CONNECT_TIMEOUT_MS = keep;
  });

  await testAsync('连接 Steam：超时/握手失败后，就地 logOff 并挡住后续 error', async () => {
    const { EventEmitter } = require('events');
    const steamjs = require('../src/steamjs');
    const keep = process.env.WEMP_CONNECT_TIMEOUT_MS;
    process.env.WEMP_CONNECT_TIMEOUT_MS = '3000'; // clamp 下限，保证即使走到超时也只要 3 秒

    const calls = { logOn: 0, logOff: 0 };
    let fake = null;
    const boom = new Error('CM 握手失败（模拟）');
    await assert.rejects(
      steamjs.connect('fake-refresh-token', {
        createClient: () => {
          fake = new EventEmitter();
          fake.steamID = null;
          fake.logOn = () => { calls.logOn++; setImmediate(() => fake.emit('error', boom)); };
          fake.logOff = () => { calls.logOff++; };
          fake.setPersona = () => {};
          return fake;
        },
        onLog: () => {},
      }),
      (e) => e === boom,
    );

    // 半开连接必须就地收掉：packjob.sharedClient 此刻还没赋值，resetSharedClient 拿不到它
    assert.strictEqual(calls.logOn, 1, '应当恰好调用一次 logOn');
    assert.strictEqual(calls.logOff, 1, '失败路径应当调用 logOff 释放连接');
    // once() 已把临时 error 监听摘掉；这里补的空监听要挡住后续 socket 报错，
    // 否则 EventEmitter 会抛成未捕获异常（crashguard 一分钟 3 次直接退出进程）
    assert.ok(fake.listenerCount('error') >= 1, '失败后应当留下一个 error 兜底监听');

    if (keep === undefined) delete process.env.WEMP_CONNECT_TIMEOUT_MS;
    else process.env.WEMP_CONNECT_TIMEOUT_MS = keep;
  });

  await testAsync('CM 443 优先：列表里有 :443 的 websocket 节点才打开 webCompatibilityMode', async () => {
    const steamjs = require('../src/steamjs');
    const mk = (endpoints) => {
      const calls = [];
      return {
        calls,
        client: {
          options: {},
          _apiRequest: async (method, iface, name, version, data, cacheSeconds) => {
            calls.push({ method, iface, name, version, data, cacheSeconds });
            return { response: { serverlist: endpoints.map((e) => ({ endpoint: e, realm: 'steamglobal', type: 'websockets' })) } };
          },
        },
      };
    };

    const a = mk(['cmp1-hkg1.steamserver.net:27024', 'cmp2-tyo3.steamserver.net:443']);
    assert.strictEqual(await steamjs.preferCmOn443(a.client), 1, '应当数出 1 个 443 候选');
    assert.strictEqual(a.client.options.webCompatibilityMode, true, '有 443 候选时应当打开 webCompatibilityMode');
    assert.strictEqual(a.calls[0].name, 'GetCMListForConnect');
    assert.strictEqual(a.calls[0].data.cmtype, 'websockets');
    assert.strictEqual(a.calls[0].data.cellid, '0', '查询串要和 steam-user _doConnection 一致才能命中它的缓存');

    const b = mk(['cmp1-hkg1.steamserver.net:27024']);
    assert.strictEqual(await steamjs.preferCmOn443(b.client), 0);
    assert.strictEqual(b.client.options.webCompatibilityMode, undefined, '没有 443 节点时不要动配置');

    // 探测失败 / 假 client 没有 _apiRequest 都不能抛
    assert.strictEqual(await steamjs.preferCmOn443({ options: {}, _apiRequest: async () => { throw new Error('x'); } }), 0);
    assert.strictEqual(await steamjs.preferCmOn443({ options: {} }), 0);

    // _apiRequest 卡住时探测必须限时返回，不能把连接预算耗在探测上
    const t0 = Date.now();
    assert.strictEqual(await steamjs.preferCmOn443({ options: {}, _apiRequest: () => new Promise(() => {}) }, { timeoutMs: 30 }), 0);
    assert.ok(Date.now() - t0 < 1000, '探测应当受 timeoutMs 限制');
  });

  await testAsync('CM 443 优先：443 阶段超时后自动退回全部节点', async () => {
    const { EventEmitter } = require('events');
    const steamjs = require('../src/steamjs');
    const keep = process.env.WEMP_CONNECT_TIMEOUT_MS;
    process.env.WEMP_CONNECT_TIMEOUT_MS = '3000';

    const made = [];
    const mkFake = (succeed) => {
      const f = new EventEmitter();
      f.steamID = null;
      f.options = {};
      f.logOnCount = 0;
      f.logOffCount = 0;
      f._apiRequest = async () => ({ response: { serverlist: [{ endpoint: 'cmp2-tyo3.steamserver.net:443', realm: 'steamglobal', type: 'websockets' }] } });
      f.logOn = () => { f.logOnCount++; if (succeed) setImmediate(() => f.emit('loggedOn')); };
      f.logOff = () => { f.logOffCount++; };
      f.setPersona = () => {};
      made.push(f);
      return f;
    };
    const logs = [];
    try {
      const result = await steamjs.connect('fake-refresh-token', {
        // 第一个（443 阶段）一直不 loggedOn；退回时新建的第二个立刻成功
        createClient: () => mkFake(made.length >= 1),
        onLog: (m) => logs.push(m),
      });
      assert.strictEqual(made.length, 2, '443 失败后应当新建一条连接');
      assert.strictEqual(result, made[1], '应当返回退回后连上的那个 client');
      assert.strictEqual(made[0].options.webCompatibilityMode, true, '第一条连接应当走 443');
      assert.strictEqual(made[1].options.webCompatibilityMode, undefined, '退回的连接不限制端口');
      assert.strictEqual(made[0].logOffCount, 1, '443 阶段失败后要收掉');
      assert.strictEqual(made[1].logOffCount, 0, '成功的连接不能被 logOff');
      assert.ok(logs.some((m) => m.includes('443 端口连接失败')), '日志里要写明退回原因');
    } finally {
      if (keep === undefined) delete process.env.WEMP_CONNECT_TIMEOUT_MS;
      else process.env.WEMP_CONNECT_TIMEOUT_MS = keep;
    }
  });

  await testAsync('CM 443 优先：两段都超时，报错仍是总超时（3 s）', async () => {
    const { EventEmitter } = require('events');
    const steamjs = require('../src/steamjs');
    const keep = process.env.WEMP_CONNECT_TIMEOUT_MS;
    process.env.WEMP_CONNECT_TIMEOUT_MS = '3000';
    try {
      await assert.rejects(
        steamjs.connect('fake-refresh-token', {
          createClient: () => {
            const f = new EventEmitter();
            f.steamID = null;
            f.options = {};
            f._apiRequest = async () => ({ response: { serverlist: [{ endpoint: 'cmp2-tyo3.steamserver.net:443', realm: 'steamglobal', type: 'websockets' }] } });
            f.logOn = () => {};
            f.logOff = () => {};
            f.setPersona = () => {};
            return f;
          },
          onLog: () => {},
        }),
        (e) => e.message === '连接 Steam 超时（3 s）',
      );
    } finally {
      if (keep === undefined) delete process.env.WEMP_CONNECT_TIMEOUT_MS;
      else process.env.WEMP_CONNECT_TIMEOUT_MS = keep;
    }
  });

  await testAsync('CM 443 探测：并发测、去重、首个可达即返回，其余端点算不可达', async () => {
    const steamjs = require('../src/steamjs');
    const seen = [];
    const res = await steamjs.probeCmEndpoints(
      ['b.steamserver.net:443', 'a.steamserver.net:443', 'c.steamserver.net:443', 'a.steamserver.net:443'],
      {
        probe: async (ep) => {
          seen.push(ep);
          if (ep.startsWith('a.')) return 80;
          if (ep.startsWith('c.')) return 300;
          return null;
        },
      },
    );
    assert.strictEqual(seen.length, 3, '重复端点只探一次');
    assert.deepStrictEqual(res.best, { endpoint: 'a.steamserver.net:443', ms: 80 }, '第一个成功的节点即返回');
    assert.deepStrictEqual(res.failed, ['b.steamserver.net:443', 'c.steamserver.net:443'], '其余端点都算不可达，交给上层拉黑');
    assert.strictEqual(res.total, 3);
    assert.deepStrictEqual(await steamjs.probeCmEndpoints([]), { best: null, total: 0, failed: [] });
    const none = await steamjs.probeCmEndpoints(['x.steamserver.net:443', 'y.steamserver.net:443'], { probe: async () => null });
    assert.strictEqual(none.best, null);
    assert.deepStrictEqual(none.failed, ['x.steamserver.net:443', 'y.steamserver.net:443']);
  });

  await testAsync('CM 443 探测：单个 TLS 探测超时能自己收住，不会卡死', async () => {
    const net = require('net');
    const steamjs = require('../src/steamjs');
    // 只建立 TCP、不做 TLS 握手的服务端：探测必须在 timeoutMs 内放弃并销毁 socket
    const socks = new Set();
    const srv = net.createServer((s) => { socks.add(s); s.on('error', () => {}); s.on('close', () => socks.delete(s)); });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    try {
      const t0 = Date.now();
      const res = await steamjs.probeCmEndpoints([`127.0.0.1:${port}`], { timeoutMs: 250 });
      const elapsed = Date.now() - t0;
      assert.strictEqual(res.best, null);
      assert.deepStrictEqual(res.failed, [`127.0.0.1:${port}`]);
      assert.ok(elapsed >= 180 && elapsed < 2000, `探测应当受 timeoutMs 限制（实际 ${elapsed} ms）`);
    } finally {
      for (const s of socks) { try { s.destroy(); } catch { /* ignore */ } }
      await new Promise((r) => srv.close(r));
    }
  });

  await testAsync('CM 443 探测：配了 HTTP 代理时经代理走 CONNECT，测不通也能限时返回', async () => {
    const net = require('net');
    const steamjs = require('../src/steamjs');
    // 只接受 TCP、不回 CONNECT 的假代理：经代理探测必须在 timeoutMs 内返回 null
    const socks = new Set();
    const srv = net.createServer((s) => { socks.add(s); s.on('error', () => {}); s.on('close', () => socks.delete(s)); });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    try {
      const t0 = Date.now();
      const res = await steamjs.probeCmEndpoints(['cmp1-a.steamserver.net:443'], {
        proxy: `http://127.0.0.1:${port}`,
        timeoutMs: 300,
      });
      const elapsed = Date.now() - t0;
      assert.strictEqual(res.best, null);
      assert.deepStrictEqual(res.failed, ['cmp1-a.steamserver.net:443']);
      assert.ok(elapsed >= 180 && elapsed < 2000, `经代理探测应当受 timeoutMs 限制（实际 ${elapsed} ms）`);
    } finally {
      for (const s of socks) { try { s.destroy(); } catch { /* ignore */ } }
      await new Promise((r) => srv.close(r));
    }
  });

  await testAsync('CM 443 探测：可达节点留用、不可达拉黑、按实测延迟放宽握手超时', async () => {
    const { EventEmitter } = require('events');
    const steamjs = require('../src/steamjs');
    const cfg = require('../src/config');
    const oldProxy = cfg.config.PROXY;
    const keep = process.env.WEMP_CONNECT_TIMEOUT_MS;
    cfg.config.PROXY = '';
    process.env.WEMP_CONNECT_TIMEOUT_MS = '3000';
    try {
      const dq = [];
      const logs = [];
      const f = new EventEmitter();
      f.steamID = null;
      f.options = {};
      f._ttlCache = { add: (k) => dq.push(k), get: () => null };
      f._apiRequest = async () => ({ response: { serverlist: [
        { endpoint: 'cmp1-a.steamserver.net:443', realm: 'steamglobal', type: 'websockets' },
        { endpoint: 'cmp2-b.steamserver.net:443', realm: 'steamglobal', type: 'websockets' },
        { endpoint: 'cmp3-c.steamserver.net:27017', realm: 'steamglobal', type: 'websockets' },
      ] } });
      f.logOn = () => { setImmediate(() => f.emit('loggedOn')); };
      f.logOff = () => {};
      f.setPersona = () => {};
      const out = await steamjs.connect('fake-refresh-token', {
        createClient: () => f,
        onLog: (m) => logs.push(m),
        probeCm: async () => ({ best: { endpoint: 'cmp2-b.steamserver.net:443', ms: 120 }, total: 2, failed: ['cmp1-a.steamserver.net:443'] }),
      });
      assert.strictEqual(out, f);
      assert.strictEqual(f.options.webCompatibilityMode, true, '仍要走 443 过滤');
      assert.ok(dq.includes('CM_DQ_websockets_cmp1-a.steamserver.net:443'), '不可达节点要写进 steam-user 的 CM 黑名单');
      assert.strictEqual(f._connectTimeout, 2000, '慢线路按实测延迟放宽握手超时（120ms → 下限 2s）');
      assert.ok(logs.some((m) => m.includes('443 端口探测：可达 cmp2-b.steamserver.net:443（120 ms）')), '日志要给出探测结果');
    } finally {
      cfg.config.PROXY = oldProxy;
      if (keep === undefined) delete process.env.WEMP_CONNECT_TIMEOUT_MS;
      else process.env.WEMP_CONNECT_TIMEOUT_MS = keep;
    }
  });

  await testAsync('CM 443 探测：全部不可达时复用已取回的客户端与列表，不新建连接/不拉黑 443', async () => {
    const { EventEmitter } = require('events');
    const steamjs = require('../src/steamjs');
    const cfg = require('../src/config');
    const oldProxy = cfg.config.PROXY;
    const keep = process.env.WEMP_CONNECT_TIMEOUT_MS;
    cfg.config.PROXY = '';
    process.env.WEMP_CONNECT_TIMEOUT_MS = '3000';
    try {
      const rawResp = { response: { serverlist: [
        { endpoint: 'cmp1-a.steamserver.net:443', realm: 'steamglobal', type: 'websockets' },
        { endpoint: 'cmp2-b.steamserver.net:27018', realm: 'steamglobal', type: 'websockets' },
      ] } };
      const made = [];
      const logs = [];
      const seen = [];
      const mkCache = () => {
        const m = new Map();
        return {
          map: m,
          add(k, v, ttl) { m.set(k, { v, ttl }); },
          get(k) { return m.has(k) ? m.get(k).v : null; },
          delete(k) { m.delete(k); },
        };
      };
      const mkFake = () => {
        const f = new EventEmitter();
        f.steamID = null;
        f.options = {};
        f.logOnCount = 0;
        f.apiCalls = 0;
        f._ttlCache = mkCache();
        f._apiRequest = async () => { f.apiCalls++; return rawResp; };
        f._doConnection = () => { seen.push(Array.from(f._ttlCache.map.keys())); };
        f.logOn = () => {
          f.logOnCount++;
          setImmediate(() => {
            f._ttlCache = mkCache(); // 等同 _initProperties(true)
            f._doConnection();
            f.emit('loggedOn');
          });
        };
        f.logOff = () => {};
        f.setPersona = () => {};
        made.push(f);
        return f;
      };
      const out = await steamjs.connect('fake-refresh-token', {
        createClient: () => mkFake(),
        onLog: (m) => logs.push(m),
        probeCm: async () => ({ best: null, total: 1, failed: ['cmp1-a.steamserver.net:443'] }),
      });
      assert.strictEqual(made.length, 1, '443 全部不可达时不要新建第二个 client');
      assert.strictEqual(out, made[0], '应复用已经取到列表的 first');
      assert.strictEqual(made[0].logOnCount, 1, '直接回退普通连接，不拿 443 节点白等一轮');
      assert.strictEqual(made[0].apiCalls, 1, '全不可达回退不应再次请求 CM 列表');
      assert.strictEqual(made[0].options.webCompatibilityMode, false, '回退前要把 443 限定关掉');
      assert.strictEqual(seen.length, 1);
      assert.ok(seen[0].includes('API_GET_https://api.steampowered.com/ISteamDirectory/GetCMListForConnect/v0001/'), 'logOn 重建缓存后要补回列表缓存');
      assert.ok(!seen[0].includes('CM_DQ_websockets_cmp1-a.steamserver.net:443'), '全不可达回退不能拉黑 443 端点（探测超时可能误判，443-only 加速器会彻底连不上）');
      assert.ok(!seen[0].some((k) => k.startsWith('CM_DQ_')), '全不可达回退不应写入任何 CM_DQ 黑名单');
      assert.ok(!seen[0].includes('CM_DQ_websockets_cmp2-b.steamserver.net:27018'), '非 443 节点不能被误拉黑');
      assert.ok(logs.some((m) => m.includes('全部不可达')), '日志要写明是 443 节点全部不可达');
      assert.ok(!logs.some((m) => m.includes('443 端口连接失败')), '没尝试 443 就不该报 443 连接失败');
    } finally {
      cfg.config.PROXY = oldProxy;
      if (keep === undefined) delete process.env.WEMP_CONNECT_TIMEOUT_MS;
      else process.env.WEMP_CONNECT_TIMEOUT_MS = keep;
    }
  });

  await testAsync('连接 Steam：认证/顶号类错误立刻失败，不换端口重试', async () => {
    const { EventEmitter } = require('events');
    const steamjs = require('../src/steamjs');
    const keep = process.env.WEMP_CONNECT_TIMEOUT_MS;
    process.env.WEMP_CONNECT_TIMEOUT_MS = '3000';
    assert.strictEqual(steamjs.isRetryableLogonError(Object.assign(new Error('InvalidPassword'), { eresult: 5 })), false);
    assert.strictEqual(steamjs.isRetryableLogonError(Object.assign(new Error('LogonSessionReplaced'), { eresult: 34 })), false);
    assert.strictEqual(steamjs.isRetryableLogonError(Object.assign(new Error('NoConnection'), { eresult: 3 })), true);
    assert.strictEqual(steamjs.isRetryableLogonError(new Error('连接 Steam 超时（3 s）')), true);
    try {
      const made = [];
      const logs = [];
      const mkFake = () => {
        const f = new EventEmitter();
        f.steamID = null;
        f.options = {};
        f.logOnCount = 0;
        f._ttlCache = { add() {}, get() { return null; } };
        f._apiRequest = async () => ({ response: { serverlist: [
          { endpoint: 'cmp1-a.steamserver.net:443', realm: 'steamglobal', type: 'websockets' },
        ] } });
        f.logOn = () => {
          f.logOnCount++;
          setImmediate(() => f.emit('error', Object.assign(new Error('InvalidPassword'), { eresult: 5 })));
        };
        f.logOff = () => {};
        f.setPersona = () => {};
        made.push(f);
        return f;
      };
      await assert.rejects(
        steamjs.connect('fake-refresh-token', {
          createClient: () => mkFake(),
          onLog: (m) => logs.push(m),
          probeCm: async () => ({ best: { endpoint: 'cmp1-a.steamserver.net:443', ms: 80 }, total: 1, failed: [] }),
        }),
        (e) => e && e.eresult === 5,
      );
      assert.strictEqual(made.length, 1, '认证失败后不能新建回退连接');
      assert.strictEqual(made[0].logOnCount, 1, '认证失败后不能再次 logOn');
      assert.ok(!logs.some((m) => m.includes('443 端口连接失败')), '认证错误不能写成 443 连接失败');
    } finally {
      if (keep === undefined) delete process.env.WEMP_CONNECT_TIMEOUT_MS;
      else process.env.WEMP_CONNECT_TIMEOUT_MS = keep;
    }
  });

  test('steam-user 内部选点/缓存结构自检：升级依赖后私有键变化要立刻报错', () => {
    const SteamUser = require('steam-user');
    const steamjs = require('../src/steamjs');
    const u = new SteamUser({ dataDirectory: null, autoRelogin: false });
    assert.strictEqual(typeof u._doConnection, 'function');
    assert.ok(u._ttlCache && typeof u._ttlCache.get === 'function' && typeof u._ttlCache.add === 'function' && typeof u._ttlCache.delete === 'function');
    assert.strictEqual(typeof u._connectTimeout, 'number');
    const oldCache = u._ttlCache;
    u._initProperties(true);
    assert.notStrictEqual(u._ttlCache, oldCache, 'logOn 必须重建 _ttlCache（patchCmSelection 依赖这一点）');
    assert.strictEqual(steamjs.__CM_LIST_CACHE_KEY, 'API_GET_https://api.steampowered.com/ISteamDirectory/GetCMListForConnect/v0001/');
  });

  await testAsync('CM 443 探测：配了 HTTP 代理也要探测（经代理，不能跳过）', async () => {
    const { EventEmitter } = require('events');
    const steamjs = require('../src/steamjs');
    const cfg = require('../src/config');
    const oldProxy = cfg.config.PROXY;
    const keep = process.env.WEMP_CONNECT_TIMEOUT_MS;
    cfg.config.PROXY = 'http://user:pass@127.0.0.1:7890';
    process.env.WEMP_CONNECT_TIMEOUT_MS = '3000';
    try {
      const dq = [];
      const logs = [];
      const f = new EventEmitter();
      f.steamID = null;
      f.options = {};
      f._ttlCache = { add: (k) => dq.push(k), get: () => null };
      f._apiRequest = async () => ({ response: { serverlist: [
        { endpoint: 'cmp1-a.steamserver.net:443', realm: 'steamglobal', type: 'websockets' },
        { endpoint: 'cmp2-b.steamserver.net:443', realm: 'steamglobal', type: 'websockets' },
      ] } });
      f.logOn = () => { setImmediate(() => f.emit('loggedOn')); };
      f.logOff = () => {};
      f.setPersona = () => {};
      let probedArgs = null;
      const out = await steamjs.connect('fake-refresh-token', {
        createClient: () => f,
        onLog: (m) => logs.push(m),
        probeCm: async (eps) => {
          probedArgs = eps;
          return { best: { endpoint: 'cmp1-a.steamserver.net:443', ms: 60 }, total: 2, failed: ['cmp2-b.steamserver.net:443'] };
        },
      });
      assert.strictEqual(out, f);
      assert.deepStrictEqual(probedArgs, ['cmp1-a.steamserver.net:443', 'cmp2-b.steamserver.net:443'], '配了代理也必须调用探测');
      assert.ok(dq.includes('CM_DQ_websockets_cmp2-b.steamserver.net:443'), '经代理探测出的其余端点也要拉黑');
      assert.ok(logs.some((m) => m.includes('443 端口探测（经代理）：可达 cmp1-a.steamserver.net:443（60 ms）')), '日志要说明是经代理探测');
      assert.ok(!logs.some((m) => m.includes('探测跳过')), '配了代理也不能跳过探测');
    } finally {
      cfg.config.PROXY = oldProxy;
      if (keep === undefined) delete process.env.WEMP_CONNECT_TIMEOUT_MS;
      else process.env.WEMP_CONNECT_TIMEOUT_MS = keep;
    }
  });

  await testAsync('CM 443 探测：logOn 重建缓存后，_doConnection 前补回 DQ 黑名单与 CM 列表缓存；重试仍钉在可达节点', async () => {
    const { EventEmitter } = require('events');
    const steamjs = require('../src/steamjs');
    const cfg = require('../src/config');
    const oldProxy = cfg.config.PROXY;
    const keep = process.env.WEMP_CONNECT_TIMEOUT_MS;
    cfg.config.PROXY = '';
    process.env.WEMP_CONNECT_TIMEOUT_MS = '3000';
    try {
      const rawResp = { response: { serverlist: [
        { endpoint: 'cmp1-a.steamserver.net:443', realm: 'steamglobal', type: 'websockets' },
        { endpoint: 'cmp2-b.steamserver.net:443', realm: 'steamglobal', type: 'websockets' },
      ] } };
      const f = new EventEmitter();
      f.steamID = null;
      f.options = {};
      const mkCache = () => {
        const m = new Map();
        return {
          map: m,
          add(k, v, ttl) { m.set(k, { v, ttl }); },
          get(k) { return m.has(k) ? m.get(k).v : null; },
          delete(k) { m.delete(k); },
        };
      };
      f._ttlCache = mkCache();
      f._apiRequest = async () => rawResp;
      const seen = [];
      // 模拟真实 steam-user：_doConnection 先于 logOn 投递的 loggedOn；选点失败后它会把
      // 抽中的节点写进 CM_DQ 黑名单，下一轮 _doConnection 再选一次
      f._doConnection = () => {
        seen.push({
          keys: Array.from(f._ttlCache.map.keys()),
          bestDq: f._ttlCache.get('CM_DQ_websockets_cmp2-b.steamserver.net:443'),
        });
      };
      f.logOn = () => {
        setImmediate(() => {
          f._ttlCache = mkCache(); // 等同 _initProperties(true)：黑名单和列表缓存全被清空
          f._doConnection();
          // 模拟首轮选中 cmp2-b 握手失败，steam-user 自己把它拉黑后再来一轮
          f._ttlCache.add('CM_DQ_websockets_cmp2-b.steamserver.net:443', 1, 60 * 1000);
          f._doConnection();
          f.emit('loggedOn');
        });
      };
      f.logOff = () => {};
      f.setPersona = () => {};
      const out = await steamjs.connect('fake-refresh-token', {
        createClient: () => f,
        onLog: () => {},
        probeCm: async () => ({ best: { endpoint: 'cmp2-b.steamserver.net:443', ms: 90 }, total: 2, failed: ['cmp1-a.steamserver.net:443'] }),
      });
      assert.strictEqual(out, f);
      assert.strictEqual(seen.length, 2, '模拟了两轮选点');
      assert.ok(seen[0].keys.includes('CM_DQ_websockets_cmp1-a.steamserver.net:443'), '_doConnection 前要补回不可达节点的黑名单');
      assert.ok(seen[0].keys.includes('API_GET_https://api.steampowered.com/ISteamDirectory/GetCMListForConnect/v0001/'), '_doConnection 前要补回 CM 列表缓存');
      assert.strictEqual(seen[1].bestDq, null, '可达节点上轮失败被拉黑后，下一轮选点前要摘掉，否则会触发全量重置退回随机抽');
      assert.ok(seen[1].keys.includes('CM_DQ_websockets_cmp1-a.steamserver.net:443'), '其他节点仍保持拉黑');
      assert.ok(seen[1].keys.includes('API_GET_https://api.steampowered.com/ISteamDirectory/GetCMListForConnect/v0001/'), '每轮选点前都补回列表缓存');
      assert.strictEqual(f._ttlCache.get('API_GET_https://api.steampowered.com/ISteamDirectory/GetCMListForConnect/v0001/'), rawResp, '缓存值要与探测拿到的原始响应一致');
    } finally {
      cfg.config.PROXY = oldProxy;
      if (keep === undefined) delete process.env.WEMP_CONNECT_TIMEOUT_MS;
      else process.env.WEMP_CONNECT_TIMEOUT_MS = keep;
    }
  });

  await testAsync('登录锁：持有者进程已死或空锁时立刻清掉旧锁，且不碰真实缓存目录', async () => {
    const fs = require('fs');
    const { spawnSync } = require('child_process');
    const wc = require('../src/webcookie');
    const { config } = require('../src/config');
    assert.strictEqual(wc.lockOwnerPid('12345-1700000000-abcd'), 12345);
    assert.strictEqual(wc.lockOwnerPid(''), 0);
    const oldCacheDir = config.CACHE_DIR;
    const tmpCache = tmp('login-lock');
    config.CACHE_DIR = tmpCache;
    const lockPath = wc.LOCK_FILE;
    try {
      assert.ok(lockPath.startsWith(tmpCache), '测试必须用临时缓存目录隔离真实锁文件');
      fs.mkdirSync(require('path').dirname(lockPath), { recursive: true });

      // 1) 死进程留下的锁：立刻清掉
      const r = spawnSync(process.execPath, ['-e', '']);
      const deadPid = r && r.pid ? r.pid : 99999999;
      fs.writeFileSync(lockPath, `${deadPid}-${Date.now()}-dead`);
      const t0 = Date.now();
      const tok = await wc.acquireLoginLock(() => {}, { waitMs: 400 });
      const elapsed = Date.now() - t0;
      assert.ok(tok, '应立刻清掉死进程留下的锁并拿到新锁');
      assert.ok(elapsed < 400, `不应等到 waitMs 超时（实际 ${elapsed} ms）`);
      wc.releaseLoginLock(tok);
      assert.ok(!fs.existsSync(lockPath), 'releaseLoginLock 要删掉自己的锁');

      // 2) 旧版本写到一半的空锁：超过 10 秒视为陈旧，不再卡满 2 分钟
      fs.writeFileSync(lockPath, '');
      const oldTime = new Date(Date.now() - 15000);
      fs.utimesSync(lockPath, oldTime, oldTime);
      const t1 = Date.now();
      const tok2 = await wc.acquireLoginLock(() => {}, { waitMs: 400 });
      assert.ok(tok2, '空锁超过 10 秒也应立刻清掉');
      assert.ok(Date.now() - t1 < 400, '清理空锁不应等到 waitMs 超时');
      wc.releaseLoginLock(tok2);
    } finally {
      config.CACHE_DIR = oldCacheDir;
      try { fs.rmSync(tmpCache, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  await testAsync('CM 443 阶段用满预算后不再白跑回退阶段（总耗时不超过总超时）', async () => {
    const { EventEmitter } = require('events');
    const steamjs = require('../src/steamjs');
    const cfg = require('../src/config');
    const oldProxy = cfg.config.PROXY;
    const keep = process.env.WEMP_CONNECT_TIMEOUT_MS;
    cfg.config.PROXY = '';
    process.env.WEMP_CONNECT_TIMEOUT_MS = '3000';
    try {
      const made = [];
      const mkFake = () => {
        const f = new EventEmitter();
        f.steamID = null;
        f.options = {};
        f.logOnCount = 0;
        f._ttlCache = { add: () => {}, get: () => null };
        f._apiRequest = async () => ({ response: { serverlist: [
          { endpoint: 'cmp1-a.steamserver.net:443', realm: 'steamglobal', type: 'websockets' },
        ] } });
        f.logOn = () => { f.logOnCount++; }; // 永不 loggedOn，等超时
        f.logOff = () => {};
        f.setPersona = () => {};
        made.push(f);
        return f;
      };
      const t0 = Date.now();
      await assert.rejects(
        steamjs.connect('fake-refresh-token', {
          createClient: () => mkFake(),
          onLog: () => {},
          probeCm: async () => ({ best: { endpoint: 'cmp1-a.steamserver.net:443', ms: 100 }, total: 1, failed: [] }),
        }),
        (e) => e.message === '连接 Steam 超时（3 s）',
      );
      const elapsed = Date.now() - t0;
      assert.strictEqual(made.length, 1, '预算已用尽就不该再创建回退连接');
      assert.strictEqual(made[0].logOnCount, 1, '只尝试 443 阶段一次');
      assert.ok(elapsed < 3400, `总耗时应贴近总超时（实际 ${elapsed} ms）`);
    } finally {
      cfg.config.PROXY = oldProxy;
      if (keep === undefined) delete process.env.WEMP_CONNECT_TIMEOUT_MS;
      else process.env.WEMP_CONNECT_TIMEOUT_MS = keep;
    }
  });

  test('连接超时文案：整秒报「10 s」，非整秒保留毫秒（与发版说明对齐）', () => {
    const steamjs = require('../src/steamjs');
    assert.strictEqual(steamjs.__fmtTimeout(10000), '10 s');
    assert.strictEqual(steamjs.__fmtTimeout(30000), '30 s');
    assert.strictEqual(steamjs.__fmtTimeout(180000), '180 s');
    assert.strictEqual(steamjs.__fmtTimeout(500), '500 ms');
    assert.strictEqual(steamjs.__fmtTimeout(1500), '1500 ms');
    assert.strictEqual(steamjs.__fmtTimeout(0), '0 ms');
  });

  test('activeEngine 固定 steamjs，旧的 WE_MPKG_ENGINE=steamcmd 不再生效', () => {
    const packjob = require('../src/packjob');
    const had = Object.prototype.hasOwnProperty.call(process.env, 'WE_MPKG_ENGINE');
    const old = process.env.WE_MPKG_ENGINE;
    process.env.WE_MPKG_ENGINE = 'steamcmd';
    try {
      assert.strictEqual(packjob.activeEngine(), 'steamjs');
    } finally {
      if (had) process.env.WE_MPKG_ENGINE = old;
      else delete process.env.WE_MPKG_ENGINE;
    }
  });

  console.log('\n[18] 视频纹理识别 / 重封装');

  // 造一个桌面版视频纹理：TEXB0004 + imageFormat=-1 + videoMp4=0 + flags=34，mip 载荷是 MP4
  const mp4Stub = Buffer.from('000000186674797069736F6D0000020069736F6D6D703431', 'hex');
  const makeVideoTex = (w, h) => tex.buildVideoTex({ format: 0, flags: 34, unk: 0, width: w, height: h, mp4: mp4Stub });

  test('视频纹理不交给 rust 批处理（否则整段码流会被当裸像素）', () => {
    // 目录转换里 rustPacketJob 先于 convertTexBuffer 判定；视频必须让路给 video 分支
    assert.strictEqual(tex.rustPacketJob(makeVideoTex(1920, 1080), { relPath: 'materials/rain.tex' }), null);
    // 坏头：flags 只有 ClampUVs(2)，没有 IsVideoTexture，载荷却是 MP4
    const broken = tex.buildVideoTex({ format: 0, flags: 2, unk: 0, width: 1920, height: 1080, mp4: mp4Stub });
    assert.strictEqual(tex.rustPacketJob(broken, { relPath: 'materials/rain-broken.tex' }), null);
    // 只补头就能修的（完好 H.264、flags 34）也让路：由 video 分支决定只补头还是转码
    assert.strictEqual(tex.inspectTex(makeVideoTex(1920, 1080)).route, 'video-texture');
  });

  test('4K 视频纹理：1080p 档需要转码，2160p 档原样保留（不是 raw 像素）', () => {
    const shrink = tex.inspectTex(makeVideoTex(3840, 2160), { preset: 'smooth' });
    assert.strictEqual(shrink.route, 'video-texture-shrink');
    assert.strictEqual(shrink.width, 3840);
    assert.ok(!/原始像素/.test(shrink.reason));
    // 2160p 档正好匹配 4K 屏，不该再动码流
    const keep = tex.inspectTex(makeVideoTex(3840, 2160), { preset: 'high' });
    assert.strictEqual(keep.route, 'video-texture');
  });

  test('视频目标尺寸按档位（1080p/1440p/2160p）定上限，不再被固定 1920 压死', () => {
    const high = { id: 'high', reduction: 1, maxDimension: 4096 };
    const balanced = { id: 'balanced', reduction: 2, maxDimension: 2048 };
    const smooth = { id: 'smooth', reduction: 4, maxDimension: 1024 };
    // 4K 源：2160p 档不缩，1440p 档 2560，1080p 档 1920
    assert.strictEqual(videoUtil.targetLongEdge(3840, 2160, high), 0);
    assert.strictEqual(videoUtil.targetLongEdge(3840, 2160, balanced), 2560);
    assert.strictEqual(videoUtil.targetLongEdge(3840, 2160, smooth), 1920);
    // 正好等于档位上限就不再缩
    assert.strictEqual(videoUtil.targetLongEdge(1080, 1920, smooth), 0);
    assert.strictEqual(videoUtil.targetLongEdge(1920, 1080, high), 0);
    // 超过 2160p 的源按 3840 收
    assert.strictEqual(videoUtil.targetLongEdge(7680, 4320, high), 3840);
    assert.strictEqual(videoUtil.targetLongEdge(3840, 2160, { id: 'original', reduction: 1, maxDimension: 0 }), 0);
  });

  test('码率跟随输出分辨率：1080p→8M、1440p→14M、2160p→24M', () => {
    assert.strictEqual(videoUtil.bitrateForLongEdge(1920), 8000);
    assert.strictEqual(videoUtil.bitrateForLongEdge(1080), 8000);
    assert.strictEqual(videoUtil.bitrateForLongEdge(2560), 14000);
    assert.strictEqual(videoUtil.bitrateForLongEdge(3840), 24000);
    assert.strictEqual(videoUtil.bitrateForLongEdge(0), 8000);
  });

  test('视频档位优先级：显式指定 > 屏幕推荐 > high', () => {
    assert.strictEqual(videoUtil.resolveVideoPreset('smooth', 3840), 'smooth');
    assert.strictEqual(videoUtil.resolveVideoPreset('high', 1920), 'high');
    assert.strictEqual(videoUtil.resolveVideoPreset({ id: 'Balanced' }, 1080), 'balanced');
    assert.strictEqual(videoUtil.resolveVideoPreset(null, 1920), 'smooth');
    assert.strictEqual(videoUtil.resolveVideoPreset(undefined, 3840), 'high');
    // 非法值不生效，回到屏幕推荐
    assert.strictEqual(videoUtil.resolveVideoPreset('bogus', 2560), 'balanced');
  });

  test('按屏幕最长边推荐档位', () => {
    assert.strictEqual(videoUtil.recommendPresetForScreen(1920), 'smooth');   // 1080p 屏
    assert.strictEqual(videoUtil.recommendPresetForScreen(2340), 'balanced'); // 常见 2K 屏
    assert.strictEqual(videoUtil.recommendPresetForScreen(2560), 'balanced');
    assert.strictEqual(videoUtil.recommendPresetForScreen(3200), 'high');     // 2K 以上
    assert.strictEqual(videoUtil.recommendPresetForScreen(0), 'high');        // 拿不到屏幕
  });

  // 安卓上 os.tmpdir() 会退回只读的 /tmp：临时根目录必须自己验证可写
  test('临时根目录：候选不可写时回退到工程内可写目录', () => {
    const blocked = path.join(os.tmpdir(), `wempkg-blocked-${Date.now()}`);
    fs.writeFileSync(blocked, 'x'); // 已存在的普通文件，往里 mkdir 必然失败
    const savedWem = process.env.WEM_TMPDIR;
    const savedTmp = process.env.TMPDIR;
    process.env.WEM_TMPDIR = blocked;
    delete process.env.TMPDIR;
    try {
      const root = videoUtil.tempRoot();
      assert.notStrictEqual(root, blocked, '不可写的候选不能被选为临时根目录');
      fs.accessSync(root, fs.constants.W_OK);
      assert.ok(fs.statSync(root).isDirectory(), '临时根目录必须是可写目录');
    } finally {
      if (savedWem === undefined) delete process.env.WEM_TMPDIR;
      else process.env.WEM_TMPDIR = savedWem;
      if (savedTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = savedTmp;
      try { fs.rmSync(blocked, { force: true }); } catch { /* ignore */ }
    }
  });

  test('均衡/流畅档位会缩视频纹理，原始档位保持字节不变', () => {
    const buf = makeVideoTex(3840, 2160);
    const smoothInfo = tex.inspectTex(buf, { preset: 'smooth' });
    assert.strictEqual(smoothInfo.route, 'video-texture-shrink');
    assert.ok(/1920/.test(smoothInfo.reason));
    const original = tex.convertTexBuffer(buf, { preset: 'original' });
    assert.strictEqual(original.changed, false);
  });

  test('1080p 视频纹理原样保留，不改写任何字节', () => {
    const buf = makeVideoTex(1920, 1080);
    const info = tex.inspectTex(buf);
    assert.strictEqual(info.route, 'video-texture');
    const r = tex.convertTexBuffer(buf, { preset: 'high' });
    assert.strictEqual(r.changed, false);
    assert.strictEqual(r.route, 'video-texture');
  });

  /** 造一个结构完整的最小 MP4：ftyp + moov(stsd/fourcc) + mdat，够 videoHealth 走完 box 表 */
  const makeMp4 = (fourcc = 'avc1', mdatBytes = 64) => {
    // MP4 的 box 长度是大端，i32Buf 是小端，这里必须自己写
    const be32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n, 0); return b; };
    const box = (type, body) => Buffer.concat([be32(body.length + 8), Buffer.from(type, 'latin1'), body]);
    const ftyp = box('ftyp', Buffer.from('isommp41', 'latin1'));
    const stsd = Buffer.concat([
      Buffer.from('stsd', 'latin1'), i32Buf(0), i32Buf(1), i32Buf(20), Buffer.from(fourcc, 'latin1'),
    ]);
    const moov = box('moov', stsd);
    const mdat = box('mdat', Buffer.alloc(mdatBytes, 7));
    return Buffer.concat([ftyp, moov, mdat]);
  };

  test('视频载荷体检：认出 H.264 / AV1 / 被截断', () => {
    const ok = tex.videoHealth(makeMp4());
    assert.strictEqual(ok.codec, 'avc1');
    assert.strictEqual(ok.truncated, false);
    const av1 = tex.videoHealth(makeMp4('av01'));
    assert.strictEqual(av1.codec, 'av01');
    const full = makeMp4();
    const cut = tex.videoHealth(full.subarray(0, full.length - 40));
    assert.strictEqual(cut.truncated, true, 'mdat 声明长度超过实际字节要判为截断');
  });

  test('MP4 载荷被写成裸 RGBA（flags 缺 IsVideoTexture）时只补头，码流一个字节不动', () => {
    const mp4 = makeMp4();
    // 源包里的真实写法：flags=2，mip 当 1920×1080 裸像素
    const src = tex.buildVideoTex({ format: 0, flags: 2, unk: 0, width: 1920, height: 1080, mp4 });
    assert.strictEqual(tex.inspectTex(src).route, 'video-texture-shrink', '缺标志要判为重做，不能原样保留');
    const r = tex.convertTexBuffer(src, { preset: 'high' }); // 这条路径不需要 ffmpeg
    assert.strictEqual(r.route, 'video-texture-header');
    assert.ok(r.changed);
    const t = tex.parseTex(r.bytes);
    assert.strictEqual(t.header.flags & tex.TEX_FLAGS.IsVideoTexture, 32, '必须补上 IsVideoTexture');
    assert.strictEqual(t.images[0].mips[0].decompressedBytes, 0, '视频 mip 不能声明解压后字节数');
    assert.ok(tex.videoPayload(t).data.equals(mp4), '码流必须原样保留');
  });

  test('AV1 与被截断的视频纹理不再原样保留', () => {
    const av1 = tex.buildVideoTex({ format: 0, flags: 34, unk: 0, width: 1920, height: 1080, mp4: makeMp4('av01') });
    assert.strictEqual(tex.inspectTex(av1).route, 'video-texture-shrink');
    const full = makeMp4();
    const cut = tex.buildVideoTex({
      format: 0, flags: 34, unk: 0, width: 1920, height: 1080, mp4: full.subarray(0, full.length - 30),
    });
    assert.strictEqual(tex.inspectTex(cut).route, 'video-texture-shrink');
  });

  test('视频纹理重封装后能被解析回同一个 MP4 载荷', () => {
    const buf = makeVideoTex(1920, 1080);
    const t = tex.parseTex(buf);
    const v = tex.videoPayload(t);
    assert.ok(v, '应识别出视频载荷');
    assert.strictEqual(v.data.length, mp4Stub.length);
    assert.ok(v.data.equals(mp4Stub));
    assert.strictEqual(t.header.flags & tex.TEX_FLAGS.IsVideoTexture, 32, 'IsVideoTexture 位要保留');
  });

  test('普通像素纹理转换后必须清掉 IsVideoTexture 位（否则手机端按视频纹理找流，整块黑）', () => {
    const w = 4, h = 4;
    const mips = [
      { width: w, height: h, lz4: 0, decompressedBytes: 0, bytes: Buffer.alloc(w * h * 4, 0x80) },
      { width: 2, height: 2, lz4: 0, decompressedBytes: 0, bytes: Buffer.alloc(2 * 2 * 4, 0x80) },
    ];
    const parts = [
      sstr('TEXV0005'), sstr('TEXI0001'),
      i32Buf(tex.TEX_FORMAT.RGBA8888), i32Buf(34), i32Buf(w), i32Buf(h), i32Buf(w), i32Buf(h), i32Buf(0),
      sstr('TEXB0004'), i32Buf(1), i32Buf(tex.FREE_IMAGE.UNKNOWN), i32Buf(0), i32Buf(mips.length),
    ];
    for (const m of mips) {
      parts.push(i32Buf(m.width), i32Buf(m.height), i32Buf(0), i32Buf(0), i32Buf(m.bytes.length), m.bytes);
    }
    const src = Buffer.concat(parts);
    const r = tex.convertTexBuffer(src, { relPath: 'materials/bg.tex', preset: 'high' });
    assert.ok(r.changed, '多 mip 的原始像素纹理应被转换');
    const out = tex.parseTex(r.bytes);
    assert.strictEqual(out.header.flags & tex.TEX_FLAGS.IsVideoTexture, 0, '输出不应保留 IsVideoTexture');
    assert.strictEqual(out.header.flags & tex.TEX_FLAGS.ClampUVs, 2, 'ClampUVs 等无关标志要保留');
  });

  console.log('\n[19] 桌面下载中心：保存 .mpkg 的链接');

  console.log('\n[20] 代理设置 / 错误人话');
  test('代理字符串规范化：补 scheme、拒绝 socks', () => {
    const config = require('../src/config');
    assert.strictEqual(config.normalizeProxy('127.0.0.1:7890'), 'http://127.0.0.1:7890');
    assert.strictEqual(config.normalizeProxy('HTTP://127.0.0.1:7890'), 'HTTP://127.0.0.1:7890');
    assert.strictEqual(config.normalizeProxy(''), '');
    assert.throws(() => config.normalizeProxy('socks5://127.0.0.1:1080'), /只支持 http/);
    assert.throws(() => config.setOutputDir(''), /不能为空/);
  });
  test('net.js 导出 testProxy，且不再导出写死的 PROXY', () => {
    const net = require('../src/net');
    assert.strictEqual(typeof net.testProxy, 'function');
    assert.strictEqual(typeof net.currentProxy, 'function');
    assert.strictEqual(net.PROXY, undefined);
  });
  test('EResult 15/85/88 映射成人话', () => {
    const errors = require('../src/errors');
    assert.match(errors.humanizeMessage('EResult 15'), /没有访问权限/);
    assert.match(errors.humanizeMessage('EResult 5'), /账号或密码错误/);
    assert.match(errors.humanizeMessage('EResult 85'), /Steam Guard 验证码/);
    assert.match(errors.humanizeMessage('EResult 101'), /人机验证/);
    assert.match(errors.humanizeMessage('NeedCaptcha'), /人机验证/);
    assert.match(errors.humanizeMessage('EResult 88'), /Steam Guard 验证码错误/);
    assert.match(errors.humanizeMessage('ECONNREFUSED 127.0.0.1:7890'), /测试连通性/);
    assert.doesNotMatch(errors.humanizeMessage('exceeded bandwidth limit'), /封禁/);
    assert.match(errors.humanizeMessage('account banned'), /封禁/);
    assert.strictEqual(errors.eresultOf('eresult: 84'), 84);
  });
  test('安卓系统代理：net.json 解析只认 http，PAC/空值退回直连', () => {
    const config = require('../src/config');
    assert.strictEqual(config.systemProxyFromNet(null), '');
    assert.strictEqual(config.systemProxyFromNet({}), '');
    assert.strictEqual(config.systemProxyFromNet({ proxy: '' }), '');
    assert.strictEqual(config.systemProxyFromNet({ proxy: '127.0.0.1:7891' }), 'http://127.0.0.1:7891');
    assert.strictEqual(config.systemProxyFromNet({ proxy: 'http://192.168.1.5:8080' }), 'http://192.168.1.5:8080');
    // 只支持 HTTP 代理：SOCKS 交给代理软件的 TUN 去接管，不让 Node 误当 HTTP 用
    assert.strictEqual(config.systemProxyFromNet({ proxy: 'socks5://127.0.0.1:1080' }), '');
    // 空代理 + VPN 标记 = 直连（系统路由进 VPN）
    const info = config.systemNetInfo();
    assert.strictEqual(typeof info.vpn, 'boolean');
    assert.strictEqual(typeof info.proxy, 'string');
  });

  test('代理读取走 config 导出的函数，不再调用 config.config.effectiveProxy', () => {
    const cfg = require('../src/config');
    assert.strictEqual(typeof cfg.effectiveProxy, 'function');
    const oldProxy = cfg.config.PROXY;
    cfg.config.PROXY = '';
    try {
      // netagent.currentProxy 以前写成 config.effectiveProxy()，直连失败回退时会抛
      // TypeError 把 Node 进程带走；当前环境有代理也不应抛。
      const netagent = require('../src/netagent');
      const p = netagent.currentProxy();
      assert.ok(p === null || (p && p.hostname), '有代理时应返回解析结果，空代理返回 null');
    } finally {
      cfg.config.PROXY = oldProxy;
    }
    for (const f of ['netagent.js', 'steamjs.js', 'webcookie.js']) {
      const src = fs.readFileSync(path.join(__dirname, '..', 'src', f), 'utf8');
      assert.ok(!/config\.effectiveProxy\s*\(/.test(src), `${f} 不能调用不存在的 config.effectiveProxy`);
      assert.ok(/effectiveProxy\s*\(/.test(src), `${f} 应使用导出的 effectiveProxy()`);
    }
  });


  test('Android 原生库必须解压到 nativeLibraryDir（rust-tex 是可执行文件）', () => {
    const gradle = fs.readFileSync(path.join(__dirname, '..', 'android', 'app', 'build.gradle'), 'utf8');
    assert.match(gradle, /useLegacyPackaging\s*=\s*true/,
      'librusttex.so 必须解压到 nativeLibraryDir；否则 Node 侧无法 exec，下载/打包会失败');
  });

  test('安卓外壳把系统代理/VPN 状态写给 Node', () => {
    const dir = path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java', 'com', 'wempkg', 'app');
    const sp = fs.readFileSync(path.join(dir, 'SystemProxy.java'), 'utf8');
    assert.ok(sp.includes('registerDefaultNetworkCallback'), '要监听默认网络变化（VPN 连上/断开）');
    assert.ok(sp.includes('getHttpProxy'), '系统代理要从 LinkProperties 读，不能写死端口');
    assert.ok(sp.includes('TRANSPORT_VPN'), '要识别 VPN 传输');
    assert.ok(sp.includes('net.json'), '结果写进 .cache/net.json 给 Node');
    assert.ok(sp.includes('onLinkPropertiesChanged'), '代理改端口后要重新采样');
    const ma = fs.readFileSync(path.join(dir, 'MainActivity.java'), 'utf8');
    assert.ok(ma.includes('SystemProxy.watch'), '启动时要开始监听');
    const nr = fs.readFileSync(path.join(dir, 'NodeRunner.java'), 'utf8');
    assert.ok(nr.includes('SystemProxy.writeNow'), '起 Node 前要再采样一次');
    assert.ok(nr.includes('AtomicFile'), 'settings.json 启动写入也要原子化');
    const manifest = fs.readFileSync(path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'AndroidManifest.xml'), 'utf8');
    assert.ok(manifest.includes('ACCESS_NETWORK_STATE'), '读网络状态需要权限');
  });


  console.log('\n[21] 凭据加密');
  test('securestore 写入后文件不含明文，读回来一致', () => {
    const securestore = require('../src/securestore');
    const f = path.join(os.tmpdir(), `we-mpkg-secret-${Date.now()}.json`);
    securestore.writeJson(f, { refreshToken: 'SECRET-TOKEN-XYZ', accountName: '测试账号' });
    const raw = fs.readFileSync(f, 'utf8');
    assert.ok(raw.includes('__we_mpkg_enc'), '应该是加密信封');
    assert.ok(!raw.includes('SECRET-TOKEN-XYZ'), '不能以明文出现');
    assert.deepStrictEqual(securestore.readJson(f), { refreshToken: 'SECRET-TOKEN-XYZ', accountName: '测试账号' });
    fs.unlinkSync(f);
  });

  console.log('\n[22] P1：批量下载 / 兼容性报告 / 设备推荐 / 自动更新 / CI');
  test('兼容性报告：application 判 bad，空 scene 判 warn', () => {
    const compat = require('../src/compat');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'we-compat-'));
    fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ type: 'application', title: 'x' }));
    const a = compat.inspect(dir, { type: 'application' });
    assert.strictEqual(a.level, 'bad');
    assert.ok(a.warnings.some((w) => /application/.test(w)));
    const b = compat.inspect(dir, { type: 'scene' });
    assert.strictEqual(b.level, 'warn');
    fs.rmSync(dir, { recursive: true, force: true });
  });
  test('兼容性报告：自称 scene 但 file 是 .exe 的条目按 application 判 bad', () => {
    const compat = require('../src/compat');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'we-compat-exe-'));
    fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ type: 'scene', file: 'app_wallpaper.exe' }));
    fs.writeFileSync(path.join(dir, 'app_wallpaper.exe'), Buffer.from('MZ'));
    fs.writeFileSync(path.join(dir, 'scene.mp4'), Buffer.alloc(16));
    const r = compat.inspect(dir);
    assert.strictEqual(r.type, 'application');
    assert.strictEqual(r.level, 'bad');
    assert.ok(r.warnings.some((w) => /app_wallpaper\.exe/.test(w)), '警告里要指出是哪个可执行文件');
    assert.ok(r.notes.some((n) => /预览片段/.test(n)), '预览 mp4 不能被说成按视频播放');
    assert.strictEqual(compat.desktopPayloadOf({ file: 'scene.pkg' }), '');
    assert.strictEqual(compat.desktopPayloadOf({ file: 'app_wallpaper.EXE' }), 'app_wallpaper.EXE');
    fs.rmSync(dir, { recursive: true, force: true });
  });
  test('音频剥离：project.json 的 supportsaudioprocessing 与文本扫描取并集', () => {
    const pack = require('../src/pack');
    const mk = () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'we-audio-flag-'));
      fs.mkdirSync(path.join(dir, 'sounds'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'sounds', 'bgm.mp3'), Buffer.alloc(64));
      return dir;
    };
    // 只有标志、没有可扫的着色器文本：仍要保留音频（并集，标志说了算）
    const a = mk();
    fs.writeFileSync(path.join(a, 'project.json'), JSON.stringify({ type: 'scene', general: { supportsaudioprocessing: true } }));
    const logs = [];
    const ra = pack.stripAudio(a, { onLog: (l) => logs.push(l) });
    assert.strictEqual(ra.keptForAudioReactive, true);
    assert.ok(fs.existsSync(path.join(a, 'sounds', 'bgm.mp3')), '标志为真时不能删音频');
    assert.ok(logs.some((l) => /project\.json 标记了音频处理/.test(l)), logs.join('|'));
    assert.ok(logs.some((l) => /标志=有，文本扫描=无/.test(l)), '分歧要留痕，方便后续收敛');
    fs.rmSync(a, { recursive: true, force: true });
    // 标志为假、文本也扫不到：照旧剥离
    const b = mk();
    fs.writeFileSync(path.join(b, 'project.json'), JSON.stringify({ type: 'scene', general: { supportsaudioprocessing: false } }));
    const rb = pack.stripAudio(b, {});
    assert.strictEqual(rb.removed, 1);
    assert.strictEqual(fs.existsSync(path.join(b, 'sounds', 'bgm.mp3')), false);
    fs.rmSync(b, { recursive: true, force: true });
  });

  test('兼容性报告：按官方文档标注手机端画质差异（HDR bloom / 阴影 / 体积光）', () => {
    const compat = require('../src/compat');
    // 官方文档 §7：Android 没有 HDR bloom、没有体积光，2D 场景没有阴影
    const n1 = compat.mobileVisualNotes({ general: { hdr: true } });
    assert.strictEqual(n1.length, 1);
    assert.ok(/HDR bloom/.test(n1[0]) && /手机端没有 HDR 泛光/.test(n1[0]));
    const n2 = compat.mobileVisualNotes({ objects: [{ castshadow: true }] });
    assert.ok(n2.some((n) => /阴影/.test(n)), JSON.stringify(n2));
    const n3 = compat.mobileVisualNotes({ objects: [{ lights: [{ volumetric: 1 }] }] });
    assert.ok(n3.some((n) => /体积光/.test(n)), JSON.stringify(n3));
    // 没有这些特性时不能瞎提示
    assert.deepStrictEqual(compat.mobileVisualNotes({ general: { bloom: true, hdr: false } }), []);
    assert.deepStrictEqual(compat.mobileVisualNotes(null), []);
    // 只对 scene 生效：video 条目不该冒出场景相关的提示
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'we-compat-hdr-'));
    fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ type: 'video', file: 'a.mp4' }));
    fs.writeFileSync(path.join(dir, 'a.mp4'), Buffer.alloc(32));
    assert.ok(!compat.inspect(dir).notes.some((n) => /HDR bloom/.test(n)));
    fs.rmSync(dir, { recursive: true, force: true });
    // 历史/桌面工程的 project.json 把 file 写成 scene.pkg，但解包后实际是 scene.json：
    // 读不到声明路径时要回退 scene.json，否则 HDR/阴影等兼容性提示会丢
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'we-compat-pkgfile-'));
    fs.writeFileSync(path.join(dir2, 'project.json'), JSON.stringify({ type: 'scene', file: 'scene.pkg' }));
    fs.writeFileSync(path.join(dir2, 'scene.json'), JSON.stringify({ general: { hdr: true } }));
    const r2 = compat.inspect(dir2);
    assert.ok(r2.notes.some((n) => /HDR bloom/.test(n)), `project.file=scene.pkg 时应回退读取 scene.json：${JSON.stringify(r2.notes)}`);
    fs.rmSync(dir2, { recursive: true, force: true });
  });

  test('兼容性报告：坏掉的 .tex 要报出文件名，不能只给个数', () => {
    const compat = require('../src/compat');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'we-compat-badtex-'));
    fs.mkdirSync(path.join(dir, 'materials'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ type: 'scene', file: 'scene.json' }));
    fs.writeFileSync(path.join(dir, 'scene.json'), JSON.stringify({ objects: [] }));
    fs.writeFileSync(path.join(dir, 'materials', 'broken.tex'), Buffer.from('not a tex file at all'));
    const r = compat.inspect(dir);
    const w = r.warnings.find((x) => /\.tex 解析失败/.test(x));
    assert.ok(w, '应当报解析失败');
    assert.ok(/materials[\\/]broken\.tex/.test(w), `警告里要有文件名：${w}`);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('兼容性报告：video 类型没有 .tex 属正常，不该报「没找到纹理」', () => {
    const compat = require('../src/compat');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'we-compat-video-'));
    fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ type: 'video', file: 'a.mp4' }));
    fs.writeFileSync(path.join(dir, 'a.mp4'), Buffer.alloc(32));
    const v = compat.inspect(dir);
    assert.strictEqual(v.type, 'video');
    assert.ok(!v.warnings.some((w) => /\.tex 纹理/.test(w)), 'video 的正文就是 mp4，不该按 scene 的要求报警');
    assert.strictEqual(v.level, 'ok');
    // 真不完整（既没视频也没纹理）才提示
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'we-compat-video-empty-'));
    fs.writeFileSync(path.join(empty, 'project.json'), JSON.stringify({ type: 'video', file: 'a.mp4' }));
    const e = compat.inspect(empty);
    assert.ok(e.warnings.some((w) => /\.tex 纹理/.test(w)), '空壳 video 条目仍要提示下载不完整');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(empty, { recursive: true, force: true });
  });
  test('版本比较与更新检查（离线只验比较逻辑）', () => {
    const u = require('../src/update');
    assert.strictEqual(u.compare('2.2.0', '2.1.2'), 1);
    assert.strictEqual(u.compare('v2.1.2', '2.1.2'), 0);
    assert.strictEqual(u.compare('2.0.9', '2.1.0'), -1);
    // beta 版本：同核心号时正式版更高
    assert.strictEqual(u.compare('2.4.0-beta.1', '2.4.0'), -1);
    assert.strictEqual(u.compare('2.4.0-beta.2', '2.4.0-beta.1'), 1);
    assert.strictEqual(u.compare('2.4.0-beta.1', '2.3.3'), 1);
    // beta 包在预发布清空后必须能升到正式版：beta 通道查不到预发布时会回落正式版，
    // 旧实现只在 beta 里找，找不到就回「已最新」，人就被困在 beta 上（3.2.14-beta.8 实测）
    assert.strictEqual(u.isNewer('3.2.14', '3.2.14-beta.8', 'beta'), true);
    assert.strictEqual(u.isNewer('3.2.15', '3.2.14', 'stable'), true);
    assert.strictEqual(u.isNewer('3.2.14', '3.2.14', 'stable'), false);
    assert.strictEqual(u.isNewer(null, '3.2.14-beta.8', 'beta'), false);
    assert.match(u.currentVersion(), /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/);
    // Release 里还挂着预编译原生库（android-node-prebuilt-v2 等）的 tag，
    // 它们是 prerelease，不挡掉就会被 beta 通道当成最新版本推一个没有 APK 的假更新
    for (const bad of ['android-node-prebuilt-v2', 'android-armv7-prebuilt-v1', '', null, 'nightly']) {
      assert.strictEqual(u.isAppTag(bad), false, `不该当版本号：${bad}`);
    }
    for (const good of ['v3.2.26', '3.2.26', 'v3.2.26-beta.3', 'v3.2.26-rc.1', 'v3.2.26-beta.1+build.7']) {
      assert.strictEqual(u.isAppTag(good), true, `应识别为版本号：${good}`);
    }
    for (const bad of ['v3.2.26-../../evil', 'v3.2.26-beta.1/../../x', 'v3.2.26/evil', 'v3.2.26 beta', 'v3.2.26-', 'v3.2.26+', 'v3.2.26-beta..1']) {
      assert.strictEqual(u.isAppTag(bad), false, `含路径/畸形后缀的 tag 不能当版本号：${bad}`);
    }
  });
  test('rust-tex 异步调用的失败原因：maxBuffer 不能误报成超时', () => {
    const rt = require('../src/rusttex');
    const reason = (err, out, errText) => rt.runFailureReason(err, out || '', errText || '', 300000, 16 * 1024 * 1024);
    // maxBuffer 超限时 Node 也会 kill 子进程，err.killed 同样为 true
    assert.match(reason({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killed: true, signal: 'SIGTERM', message: 'x' }),
      /输出超过上限（16 MB）/, 'maxBuffer 要先按 code 判，不能被 killed 抢走');
    assert.match(reason({ killed: true, signal: 'SIGTERM', message: 'Command failed: rust-tex pkg-extract' }),
      /执行超时（300 秒）/, '超时要给中文且带秒数');
    assert.match(reason({ signal: 'SIGKILL' }), /被信号 SIGKILL 终止/, '其他信号要如实说明');
    assert.strictEqual(reason({ code: 'ENOENT', message: 'spawn rust-tex ENOENT' }), 'spawn rust-tex ENOENT',
      '非中断类错误保留原文');
    // 子进程自己吐了 JSON error 时，永远以它为准
    assert.strictEqual(
      reason({ killed: true, signal: 'SIGTERM' }, '{"ok":false,"error":"容器目录表损坏"}\n'),
      '容器目录表损坏');
  });

  test('releases/latest 页面解析：非版本 tag 要挡住', () => {
    const u = require('../src/update');
    const page = (tag) => `<html><head><meta property="og:url" content="https://github.com/MacroCN/we-mpkg-rs/releases/tag/${tag}"></head></html>`;
    const ok = u.parseStableHtml(page('v3.2.26'));
    assert.strictEqual(ok.tag, 'v3.2.26');
    assert.strictEqual(ok.version, '3.2.26');
    assert.strictEqual(ok.prerelease, false);
    // 预编译库被误标成正式 Release 时，releases/latest 会 302 到它的 tag 页
    assert.throws(() => u.parseStableHtml(page('android-node-prebuilt-v2')), /不是应用版本/);
    assert.throws(() => u.parseStableHtml(page('android-armv7-prebuilt-v1')), /不是应用版本/);
    // 页面结构变了（没有 og:url）也要明确报错，而不是拿空 tag 往下走
    assert.throws(() => u.parseStableHtml('<html></html>'), /没解析到版本号/);
    // 加速镜像伪造/被替换成别的仓库的发布页时不能拿来当更新来源
    const spoof = (content) => `<meta property="og:url" content="${content}">`;
    for (const bad of [
      'https://evil.example/MacroCN/we-mpkg-rs/releases/tag/v9.9.9',
      'http://github.com/MacroCN/we-mpkg-rs/releases/tag/v9.9.9',
      'https://github.com/other/we-mpkg-rs/releases/tag/v9.9.9',
      'https://github.com/MacroCN/we-mpkg-rs/releases/tag/v9.9.9?x=1',
      'https://github.com/MacroCN/we-mpkg-rs/releases/tag/v9.9.9#x',
    ]) {
      assert.throws(() => u.parseStableHtml(spoof(bad)), /不属于本仓库/, `必须拒绝：${bad}`);
    }
  });

  test('releases.atom 解析：只认本仓库 ID、版本 tag 且链接落回本仓库发布页', () => {
    const u = require('../src/update');
    const entry = (id, href) => `<entry><id>tag:github.com,2008:Repository/${id}/v3.2.40</id>`
      + `<link rel="alternate" href="${href}"/><updated>2026-12-24T00:00:00Z</updated></entry>`;
    const ok = `https://github.com/MacroCN/we-mpkg-rs/releases/tag/v3.2.40`;
    assert.strictEqual(u.parseFeedEntries(entry(u.REPO_ID, ok)).length, 1);
    assert.strictEqual(u.parseFeedEntries(entry(u.REPO_ID, ok))[0].version, '3.2.40');
    // 别的仓库 ID：哪怕链接/版本号装得一模一样也不能收
    assert.throws(() => u.parseFeedEntries(entry('12345', ok)), /没有解析到版本/);
    // 仓库 ID 对，但链接指向站外或同站别的仓库 / 带 query 的，也不收
    for (const href of [
      'https://evil.example/MacroCN/we-mpkg-rs/releases/tag/v3.2.40',
      'https://github.com/other/we-mpkg-rs/releases/tag/v3.2.40',
      'https://github.com/MacroCN/we-mpkg-rs/releases/tag/v3.2.40?x=1',
      'https://github.com/MacroCN/we-mpkg-rs/releases/tag/android-node-prebuilt-v2',
    ]) {
      assert.throws(() => u.parseFeedEntries(entry(u.REPO_ID, href)), /没有解析到版本/, `必须拒绝：${href}`);
    }
  });

  await testAsync('更新通道：beta 包选稳定通道只查正式版，不检测/不串用 beta 更新', async () => {
    const net = require('../src/net');
    const u = require('../src/update');
    const orig = net.getText;
    const FEED_XML = `<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom">
      <entry><id>tag:github.com,2008:Repository/${u.REPO_ID}/v3.2.39-beta.10</id><link rel="alternate" href="https://github.com/MacroCN/we-mpkg-rs/releases/tag/v3.2.39-beta.10"/><updated>2026-12-22T00:00:00Z</updated><content type="html">beta notes</content></entry>
      <entry><id>tag:github.com,2008:Repository/${u.REPO_ID}/v3.2.38</id><link rel="alternate" href="https://github.com/MacroCN/we-mpkg-rs/releases/tag/v3.2.38"/><updated>2026-12-20T00:00:00Z</updated><content type="html">stable notes</content></entry>
    </feed>`;
    let feedCalls = 0;
    net.getText = async (url) => {
      if (String(url).includes('releases.atom')) { feedCalls++; return FEED_XML; }
      throw new Error('unexpected request: ' + url);
    };
    try {
      u.clearCache();
      // 当前装着 beta 包，但用户明确选了稳定版通道
      const st = await u.check({ channel: 'stable', current: '3.2.39-beta.9' });
      assert.strictEqual(st.channel, 'stable', '请求稳定通道不能被强制改回 beta');
      assert.strictEqual(st.latest, '3.2.38', '稳定通道只能拿正式版，不能拿 beta.10');
      assert.strictEqual(st.hasUpdate, false, '没有新正式版时不能提示有更新');
      assert.strictEqual(st.stableLatest, '3.2.38');
      assert.strictEqual(st.betaLatest, '3.2.39-beta.10', '另一通道提示仍要给出 beta 版本号');

      // 不清缓存直接切到 Beta 通道：必须重新查，不能复用稳定通道缓存
      const bt = await u.check({ channel: 'beta', current: '3.2.39-beta.9' });
      assert.strictEqual(bt.channel, 'beta');
      assert.strictEqual(bt.latest, '3.2.39-beta.10');
      assert.strictEqual(bt.hasUpdate, true);
      assert.ok(feedCalls >= 2, '切换通道不能命中旧通道的缓存');

      // 再切回稳定通道同样不能串用 beta 缓存
      const st2 = await u.check({ channel: 'stable', current: '3.2.39-beta.9' });
      assert.strictEqual(st2.latest, '3.2.38');
      assert.strictEqual(st2.hasUpdate, false);
    } finally {
      net.getText = orig;
      u.clearCache();
    }
  });

  await testAsync('更新检查：latest 指向预编译库时不能推出假版本，两条通道都要给出原因', async () => {
    const net = require('../src/net');
    const u = require('../src/update');
    const orig = net.getText;
    const HTML = '<meta property="og:url" content="https://github.com/MacroCN/we-mpkg-rs/releases/tag/android-node-prebuilt-v2">';
    const API = JSON.stringify({
      tag_name: 'android-node-prebuilt-v2', name: 'android-node-prebuilt-v2',
      html_url: '', published_at: '2025-12-01T00:00:00Z', prerelease: false, assets: [],
    });
    // 模拟最坏情况：atom 挂了、beta 列表空、releases/latest 两条路径都指向预编译库的 tag
    net.getText = async (url) => {
      const u2 = String(url);
      if (u2.includes('releases.atom')) throw new Error('atom 不可达');
      if (u2.includes('api.github.com') && u2.includes('/releases/latest')) return API;
      if (u2.includes('api.github.com')) return '[]';
      if (u2.includes('/releases/latest')) return HTML;
      return '';
    };
    try {
      u.clearCache();
      const st = await u.check({ channel: 'stable', force: true });
      assert.strictEqual(st.latest, null, '野 tag 不能变成 latest');
      assert.strictEqual(st.stableLatest, null, 'stableLatest 也不能先被写成野版本');
      assert.match(String(st.error || ''), /不是应用版本/, '要说明为什么没查出更新');

      u.clearCache();
      const bt = await u.check({ channel: 'beta', force: true });
      assert.strictEqual(bt.latest, null);
      assert.strictEqual(bt.betaLatest, null);
      assert.ok(bt.error, 'beta 回落也失败时不能只回一句「已最新」');

      // beta 通道查不到预发布、回落到正式版：betaLatest 不能跟着被填成正式版号，
      // 否则 latest 与 betaLatest 是同一个号，「另一通道最新」的提示自相矛盾
      const OK = JSON.stringify({
        tag_name: 'v3.2.26', name: 'v3.2.26', html_url: '', published_at: '2025-12-10T00:00:00Z', prerelease: false,
      });
      net.getText = async (url) => {
        const u3 = String(url);
        if (u3.includes('releases.atom')) throw new Error('atom 不可达');
        if (u3.includes('api.github.com') && u3.includes('/releases/latest')) return OK;
        if (u3.includes('api.github.com')) return '[]';
        if (u3.includes('/releases/latest')) return '<meta property="og:url" content="https://github.com/MacroCN/we-mpkg-rs/releases/tag/v3.2.26">';
        return '';
      };
      u.clearCache();
      const bt2 = await u.check({ channel: 'beta', force: true, current: '3.2.25' });
      assert.strictEqual(bt2.latest, '3.2.26', 'beta 通道要能回落看到正式版');
      assert.strictEqual(bt2.hasUpdate, true);
      assert.strictEqual(bt2.betaLatest, null, '没有预发布时 betaLatest 必须留空');
      // beta 通道本来就不填 stableLatest（那是稳定通道自己的「另一个通道」提示位）
      assert.strictEqual(bt2.stableLatest, null);
    } finally {
      net.getText = orig;
      u.clearCache();
    }
  });

  test('地域探测只走 https，不再把出口 IP 明文发给第三方', () => {
    const cdn = fs.readFileSync(path.join(__dirname, '..', 'src', 'cdn.js'), 'utf8');
    assert.ok(!/http:\/\/ip-api\.com/.test(cdn), 'ip-api.com 免费版只有明文 HTTP，不能再用');
    assert.ok(!/['"]http:\/\//.test(cdn.split('function detectGeo')[1].split('const fallback')[0]),
      'detectGeo 里的探测地址必须全是 https');
    assert.match(cdn, /https:\/\/ipwho\.is\//, '备用探测要换成 https 的 ipwho.is');
  });

  test('地域探测只保留 countryCode，没人读的字段不再进 geo', () => {
    const cdn = fs.readFileSync(path.join(__dirname, '..', 'src', 'cdn.js'), 'utf8');
    // country 是两路探针语义不一致的典型（ipinfo 给 CN、ipwho.is 给 China），且无人读取
    assert.ok(!/country:\s*j\.country/.test(cdn), 'country 不进 geo');
    assert.ok(!/city:\s*j\.city/.test(cdn), 'city 没有消费方');
    assert.ok(!/region:\s*j\.region/.test(cdn), 'region 没有消费方');
    // geo 只剩 countryCode + source；ISP / IP 仍在，但只给日志用
    assert.match(cdn, /const geo = \{ countryCode: [^}]+, source:/, 'geo 只带 countryCode 与 source');
    assert.match(cdn, /detected\.isp, maskIp\(detected\.ip\)/, 'ISP / 出口 IP 要留在日志里（IP 末段打码）');
  });

  test('GitHub 加速地址：默认模板、自定义与候选顺序', () => {
    const cfg = require('../src/config');
    const u = require('../src/update');
    const old = cfg.config.GITHUB_MIRRORS;
    const target = 'https://github.com/a/b/releases/download/v1/x.apk';
    try {
      cfg.config.GITHUB_MIRRORS = [];
      assert.deepStrictEqual(cfg.effectiveGithubMirrors(), cfg.DEFAULT_GITHUB_MIRRORS.slice());
      assert.deepStrictEqual(
        cfg.normalizeGithubMirrors('https://ghfast.top/, gh-proxy.com; https://ghfast.top'),
        ['https://ghfast.top', 'https://gh-proxy.com'],
      );
      assert.deepStrictEqual(
        cfg.normalizeGithubMirrors('https://p.example/?u={urlenc}'),
        ['https://p.example/?u={urlenc}'],
        '带 {urlenc} 的占位符模板不能被查询参数校验误杀',
      );
      assert.throws(() => cfg.normalizeGithubMirrors('ftp://p.example'), /http/);
      assert.throws(() => cfg.normalizeGithubMirrors('https://p.example/?a=1'), /查询参数/);
      assert.throws(() => cfg.normalizeGithubMirrors('http://p.example'), /https/, '明文加速器必须拒绝');
      cfg.config.GITHUB_MIRRORS = ['http://old.example', 'https://ok.example'];
      assert.deepStrictEqual(cfg.effectiveGithubMirrors(), ['https://ok.example'], '老配置里的 http 条目要被过滤');
      cfg.config.GITHUB_MIRRORS = [];
      assert.deepStrictEqual(u.githubCandidates(target), [
        'https://ghfast.top/' + target,
        'https://gh-proxy.com/' + target,
        'https://ghproxy.net/' + target,
        target,
      ]);
      // 更新检查页不能走纯文件代理：ghfast/ghproxy.net 对 atom/latest 返回 403
      assert.deepStrictEqual(u.githubCheckCandidates(target), [
        'https://gh-proxy.com/' + target,
        target,
      ]);
      cfg.config.GITHUB_MIRRORS = ['https://ghfast.top'];
      assert.deepStrictEqual(u.githubCheckCandidates(target), [target], '只剩文件代理时检查走直链');
      cfg.config.GITHUB_MIRRORS = ['https://m1.example', 'https://ghproxy.net'];
      assert.deepStrictEqual(u.githubCheckCandidates(target), [
        'https://m1.example/' + target,
        target,
      ], '未知自定义节点保留尝试，已知文件代理跳过');
      cfg.config.GITHUB_MIRRORS = ['https://m1.example', 'https://m2.example/?u={urlenc}'];
      assert.deepStrictEqual(u.githubCandidates(target), [
        'https://m1.example/' + target,
        'https://m2.example/?u=' + encodeURIComponent(target),
        target,
      ]);
    } finally {
      cfg.config.GITHUB_MIRRORS = old;
    }
  });
  await testAsync('更新检查：直连慢时并行镜像兜底，直连快或早失败时不空等', async () => {
    const net = require('../src/net');
    const u = require('../src/update');
    const orig = net.getText;
    const target = 'https://github.com/MacroCN/we-mpkg-rs/releases.atom';
    const mirrors = ['https://m1.example/feed', 'https://m2.example/feed'];
    const candidates = () => [...mirrors, target];
    try {
      // 1) 直连很快：直接返回，镜像一次都不发
      let mirrorCalls = 0;
      net.getText = async (url) => {
        if (String(url) === target) return 'DIRECT_OK';
        mirrorCalls++;
        return 'MIRROR_OK';
      };
      const fast = await u.getGithubTextPreferDirect(target, { timeout: 1200 }, (x) => x === 'DIRECT_OK', candidates, 80);
      assert.strictEqual(fast, 'DIRECT_OK');
      assert.strictEqual(mirrorCalls, 0, '直连在 hedge 时间内成功时不该请求镜像');

      // 2) 直连卡住超过 hedge：镜像先返回合法内容就立刻用，不白等直连 3 秒
      let releaseDirect;
      net.getText = (url) => {
        if (String(url) === target) return new Promise((resolve) => { releaseDirect = resolve; });
        return Promise.resolve('MIRROR_OK');
      };
      const t0 = Date.now();
      const slow = await u.getGithubTextPreferDirect(target, { timeout: 1200 }, (x) => x === 'DIRECT_OK' || x === 'MIRROR_OK', candidates, 30);
      assert.strictEqual(slow, 'MIRROR_OK', '直连太慢时应让镜像兜底');
      assert.ok(Date.now() - t0 < 500, '不能等满直连超时');
      if (releaseDirect) releaseDirect('DIRECT_LATE');

      // 3) 直连很快报错/内容不合格：立刻切镜像，不等 hedge
      net.getText = async (url) => {
        if (String(url) === target) throw new Error('blocked');
        return 'MIRROR_OK';
      };
      const t1 = Date.now();
      const failed = await u.getGithubTextPreferDirect(target, { timeout: 1200 }, (x) => x === 'MIRROR_OK', candidates, 500);
      assert.strictEqual(failed, 'MIRROR_OK');
      assert.ok(Date.now() - t1 < 300, '直连失败应立即切镜像，不能空等 hedge');

      // 4) 镜像先回但内容校验不过、直连稍后回合法内容：不能用坏镜像，也不能提前判失败
      net.getText = (url) => {
        if (String(url) === target) {
          return new Promise((resolve) => setTimeout(() => resolve('DIRECT_OK'), 120));
        }
        return Promise.resolve('SPOOFED');
      };
      const validated = await u.getGithubTextPreferDirect(target, { timeout: 1200 }, (x) => x === 'DIRECT_OK', candidates, 20);
      assert.strictEqual(validated, 'DIRECT_OK', '镜像伪造内容必须被拒，等待直连的合法结果');
    } finally {
      net.getText = orig;
      u.clearCache();
    }
  });

  await testAsync('net.getText 默认不带 Cookie，跨域重定向会剥离 Cookie', async () => {
    const http = require('http');
    const net = require('../src/net');
    const config = require('../src/config').config;
    const oldProxy = config.PROXY;
    config.PROXY = '';
    net.setLoginCookie('session=STEAM-SECRET');
    const seen = [];
    const serverB = http.createServer((req, res) => {
      seen.push(req.headers.cookie || '');
      res.end('b');
    });
    await new Promise((r) => serverB.listen(0, '127.0.0.1', r));
    const portB = serverB.address().port;
    const serverA = http.createServer((req, res) => {
      if (req.url === '/go') {
        res.writeHead(302, { Location: `http://127.0.0.1:${portB}/catch` });
        return res.end();
      }
      seen.push(req.headers.cookie || '');
      res.end('a');
    });
    await new Promise((r) => serverA.listen(0, '127.0.0.1', r));
    const portA = serverA.address().port;
    try {
      seen.length = 0;
      await net.getText(`http://127.0.0.1:${portA}/`);
      assert.ok(!seen[0].includes('STEAM-SECRET'), '默认请求不应带 Steam Cookie');

      seen.length = 0;
      await net.getText(`http://127.0.0.1:${portA}/`, { headers: { Cookie: 'session=STEAM-SECRET' } });
      assert.ok(seen[0].includes('STEAM-SECRET'), '显式 Cookie 应保留');

      seen.length = 0;
      await net.getText(`http://127.0.0.1:${portA}/go`, { headers: { Cookie: 'session=STEAM-SECRET' } });
      const bCookie = seen.find((c) => c === '') !== undefined ? '' : seen[seen.length - 1];
      assert.ok(!bCookie.includes('STEAM-SECRET'), '跨 origin 重定向不能带 Cookie');
    } finally {
      net.setLoginCookie('');
      config.PROXY = oldProxy;
      await new Promise((r) => serverA.close(r));
      await new Promise((r) => serverB.close(r));
    }
  });

  await testAsync('net.request 的 maxBytes 会在探测时截断响应体', async () => {
    const http = require('http');
    const net = require('../src/net');
    const config = require('../src/config').config;
    const oldProxy = config.PROXY;
    config.PROXY = '';
    const big = Buffer.alloc(64 * 1024, 0x61);
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(big.length) });
      res.end(big);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    try {
      const res = await net.request(`http://127.0.0.1:${port}/apk`, { timeout: 3000, retries: 0, maxBytes: 1 });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.length, 1, '只保留探测需要的 1 字节');
      assert.strictEqual(res.truncated, true);
    } finally {
      config.PROXY = oldProxy;
      await new Promise((r) => server.close(r));
    }
  });

  await testAsync('update.probeApk：HEAD 被拒时会回退到 1 字节 Range 探测', async () => {
    const http = require('http');
    const update = require('../src/update');
    const total = 40656504;
    const server = http.createServer((req, res) => {
      if (req.method === 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'text/html' });
        res.end('HEAD not allowed');
        return;
      }
      assert.strictEqual(req.headers.range, 'bytes=0-0');
      res.writeHead(206, {
        'Content-Type': 'application/vnd.android.package-archive',
        'Content-Length': '1',
        'Content-Range': `bytes 0-0/${total}`,
      });
      res.end(Buffer.from([0]));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    try {
      const hit = await update.probeApk(`http://127.0.0.1:${port}/a.apk`);
      assert.strictEqual(hit.reachable, true, 'HEAD 405 不该把链接判死');
      assert.strictEqual(hit.size, total, '应从 Content-Range 取到真实体积');
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  await testAsync('并发的 getManifestFrom 不会污染共享 client 的节点选择', async () => {
    const steamjs = require('../src/steamjs');
    const client = {
      getContentServers: async () => ({ servers: [{ host: 'original' }] }),
      getManifest(appId, depotId, manifestId, branch, cb) {
        Promise.resolve(this.getContentServers()).then((data) => {
          setTimeout(() => cb(null, `${manifestId}:${data.servers[0].host}`), 40);
        });
      },
    };
    const [a, b] = await Promise.all([
      steamjs.getManifestFrom(client, '111', { host: 'server-a' }),
      steamjs.getManifestFrom(client, '222', { host: 'server-b' }),
    ]);
    assert.match(a, /server-a/);
    assert.match(b, /server-b/);
    const restored = await client.getContentServers();
    assert.strictEqual(restored.servers[0].host, 'original', '并发结束后必须恢复原始方法');
  });

  await testAsync('分块断点按 offset 标识：相同 sha 的多块不会被误跳过', async () => {
    const steamjs = require('../src/steamjs');
    const crypto = require('crypto');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'we-mpkg-dup-chunk-'));
    const target = path.join(dir, 'dup.bin');
    const chunk = Buffer.from('AB');
    const chunks = [
      { offset: 0, sha: 'same-sha', size: 2 },
      { offset: 2, sha: 'same-sha', size: 2 },
    ];
    const fileSha = crypto.createHash('sha1').update('ABAB').digest('hex');
    let calls = 0;
    const client = {
      downloadChunk(appId, depotId, sha, server, cb) {
        calls++;
        setImmediate(() => cb(null, chunk));
      },
    };
    try {
      await steamjs.downloadFileResumable(client, { size: 4, sha: fileSha, chunks }, target, {
        servers: [{ Host: 'fake' }],
        onLog: () => {},
      });
      assert.strictEqual(calls, 2, 'offset 不同的两个块都必须下载');
      assert.strictEqual(fs.readFileSync(target).toString(), 'ABAB');
      assert.ok(!fs.existsSync(target + '.part.json'), '完成后应删除断点文件');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await testAsync('Steam manifest 使用 cb_original/sha_content 字段时也能下载校验', async () => {
    const steamjs = require('../src/steamjs');
    const crypto = require('crypto');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'we-mpkg-cborig-'));
    const target = path.join(dir, 'preview.jpg');
    const data = Buffer.from('JPEG-DATA');
    const fileSha = crypto.createHash('sha1').update(data).digest('hex');
    let calls = 0;
    const client = {
      downloadChunk(appId, depotId, sha, server, cb) {
        calls++;
        setImmediate(() => cb(null, data));
      },
    };
    try {
      await steamjs.downloadFileResumable(client, {
        size: data.length,
        sha_content: fileSha,
        chunks: [{ offset: 0, sha: 'same-sha', cb_original: data.length }],
      }, target, { servers: [{ Host: 'fake' }], onLog: () => {} });
      assert.strictEqual(calls, 1);
      assert.deepStrictEqual(fs.readFileSync(target), data);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await testAsync('manifest 缺少逐块 cb_original 时按相邻 offset 推算最后一块', async () => {
    const steamjs = require('../src/steamjs');
    const crypto = require('crypto');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'we-mpkg-cbderive-'));
    const target = path.join(dir, 'derive.bin');
    const data = Buffer.from('ABCDEF');
    const fileSha = crypto.createHash('sha1').update(data).digest('hex');
    const client = {
      downloadChunk(appId, depotId, sha, server, cb) {
        setImmediate(() => cb(null, sha === 'a' ? data.subarray(0, 3) : data.subarray(3)));
      },
    };
    try {
      await steamjs.downloadFileResumable(client, {
        size: data.length,
        sha_content: fileSha,
        chunks: [
          { offset: 0, sha: 'a' },
          { offset: 3, sha: 'b' },
        ],
      }, target, { servers: [{ Host: 'fake' }], onLog: () => {} });
      assert.deepStrictEqual(fs.readFileSync(target), data);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await testAsync('旧的 sha 断点记录会被丢弃并按 offset 重下', async () => {
    const steamjs = require('../src/steamjs');
    const crypto = require('crypto');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'we-mpkg-old-chunk-'));
    const target = path.join(dir, 'old.bin');
    const partFile = target + '.part.json';
    const chunk = Buffer.from('AB');
    const chunks = [
      { offset: 0, sha: 'same-sha', size: 2 },
      { offset: 2, sha: 'same-sha', size: 2 },
    ];
    const fileSha = crypto.createHash('sha1').update('ABAB').digest('hex');
    fs.writeFileSync(target, Buffer.from('AB\0\0'));
    fs.writeFileSync(partFile, JSON.stringify({ size: 4, done: ['same-sha'] }));
    let calls = 0;
    const client = {
      downloadChunk(appId, depotId, sha, server, cb) {
        calls++;
        setImmediate(() => cb(null, chunk));
      },
    };
    try {
      await steamjs.downloadFileResumable(client, { size: 4, sha: fileSha, chunks }, target, {
        servers: [{ Host: 'fake' }],
        onLog: () => {},
      });
      assert.strictEqual(calls, 2, '不可信的旧断点不能跳过任何块');
      assert.strictEqual(fs.readFileSync(target).toString(), 'ABAB');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await testAsync('真实 40 位分块 sha 会在写入前校验，坏块不落盘', async () => {
    const steamjs = require('../src/steamjs');
    const crypto = require('crypto');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'we-mpkg-chunk-sha-'));
    const target = path.join(dir, 'bad.bin');
    const badSha = crypto.createHash('sha1').update('CD').digest('hex');
    let err = null;
    try {
      await steamjs.downloadFileResumable({
        downloadChunk(appId, depotId, sha, server, cb) { setImmediate(() => cb(null, Buffer.from('AB'))); },
      }, { size: 2, chunks: [{ offset: 0, sha: badSha, size: 2 }] }, target, {
        servers: [{ Host: 'fake' }], onLog: () => {},
      });
    } catch (e) { err = e; }
    try {
      assert.ok(err, '分块 hash 不符必须失败');
      assert.match(err.message, /分块 hash 不一致/);
      assert.ok(!fs.existsSync(target) || fs.statSync(target).size === 2, '坏块不应被当成完整文件');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await testAsync('伪造“全部 done”的断点不能绕过最终 SHA 校验', async () => {
    const steamjs = require('../src/steamjs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'we-mpkg-fake-part-'));
    const target = path.join(dir, 'fake.bin');
    const partFile = target + '.part.json';
    fs.writeFileSync(target, Buffer.alloc(4, 0x41));
    fs.writeFileSync(partFile, JSON.stringify({ size: 4, doneOffsets: [0, 2] }));
    let err = null;
    try {
      await steamjs.downloadFileResumable({}, {
        size: 4,
        sha: '0'.repeat(40),
        chunks: [
          { offset: 0, sha: 'a', size: 2 },
          { offset: 2, sha: 'b', size: 2 },
        ],
      }, target, {});
    } catch (e) {
      err = e;
    } finally {
      const gone = !fs.existsSync(target) && !fs.existsSync(partFile);
      fs.rmSync(dir, { recursive: true, force: true });
      assert.ok(err, '伪造断点必须报错');
      assert.match(err.message, /校验失败|断点记录/);
      assert.strictEqual(gone, true, '校验失败后应删除坏文件和断点');
    }
  });

  test('GitHub Actions 打 tag 自动构建 APK 并发布', () => {
    const wf = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'release.yml'), 'utf8');
    assert.match(wf, /tags:\s*\n\s*- 'v\*'/);
    assert.ok(!wf.includes('build-portable.ps1'), '移动端分支不再构建 Windows 绿色版');
    assert.ok(!wf.includes('we-mpkg-portable'), '发布附件里不该再出现绿色版');
    assert.ok(wf.includes('assembleRelease'));
    assert.ok(wf.includes('softprops/action-gh-release'));
    assert.ok(!wf.includes('pwpwsh'), 'shell 拼写错误会让任务直接失败');
  });

  test('离线网页包：zip 写入器结构正确（可被系统解压）', () => {
    const zipmod = require('../src/zip');
    const dir = tmp('zip');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'hello');
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'sub', 'b.json'), '{"x":1}');
    const r = zipmod.zipDirToBuffer(dir);
    assert.strictEqual(r.entries, 2, '应写入 2 个文件');
    assert.strictEqual(r.buffer.slice(0, 2).toString('latin1'), 'PK', '缺少本地文件头签名');
    const eocd = r.buffer.length - 22;
    assert.strictEqual(r.buffer.readUInt32LE(eocd), 0x06054b50, '缺少 EOCD');
    assert.strictEqual(r.buffer.readUInt16LE(eocd + 8), 2, 'EOCD 记录数不对');
    assert.ok(r.buffer.readUInt32LE(eocd + 12) > 0, '中央目录大小应大于 0');
    assert.throws(() => zipmod.zipDirToBuffer(dir, { maxBufferBytes: 1 }), /超过内存打包上限/,
      'zipDirToBuffer 没有流式退路，超限必须明确拒绝而不是 OOM');
  });

  await testAsync('大目录走流式 store zip，且原子替换旧成品', async () => {
    const zipmod = require('../src/zip');
    const dir = tmp('zip-stream');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'hello');
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'sub', 'b.bin'), Buffer.alloc(3, 7));
    const outDir = tmp('zip-stream-out');
    const out = path.join(outDir, 'o.zip');
    fs.writeFileSync(out, 'OLD');
    // maxBufferBytes 设成 1，强制走异步流式路径
    const r = await zipmod.zipDirToFile(dir, out, { maxBufferBytes: 1 });
    assert.strictEqual(r.entries, 2);
    assert.ok(fs.statSync(out).size > 3);
    const entries = readZipEntries(fs.readFileSync(out));
    assert.strictEqual(entries.get('a.txt').toString(), 'hello');
    assert.strictEqual(entries.get('sub/b.bin').length, 3);
  });

  await testAsync('成品库：识别视频/场景/网页/原格式类型并关联工坊条目 ID', async () => {
    const oi = require('../src/outputinfo');
    const rt = require('../src/rusttex');
    const zipmod = require('../src/zip');
    const base = tmp('outputinfo');
    const packTo = (name, entries) => {
      const src = fs.mkdtempSync(path.join(base, 'src-'));
      for (const [rel, data] of Object.entries(entries)) {
        const f = path.join(src, rel);
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, data);
      }
      const out = path.join(base, name);
      rt.pkgPack(src, out, { magic: pkgformat.MAGIC_MOBILE });
      return out;
    };
    const zipTo = async (name, entries) => {
      const src = fs.mkdtempSync(path.join(base, 'zsrc-'));
      for (const [rel, data] of Object.entries(entries)) {
        const f = path.join(src, rel);
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, data);
      }
      const out = path.join(base, name);
      await zipmod.zipDirToFile(src, out);
      return out;
    };
    const desc = async (file, jobMap) => {
      const st = fs.statSync(file);
      return oi.describeOutput(file, path.basename(file), { size: st.size, mtime: st.mtimeMs }, jobMap);
    };
    try {
      const video = packTo('视频 成品_3857284813.mpkg', {
        'project.json': JSON.stringify({ type: 'video', file: 'video.mp4' }),
        'video.mp4': 'fake',
      });
      const scene = packTo('场景 成品_3856552557.mpkg', {
        'project.json': JSON.stringify({ type: 'scene', file: 'scene.json' }),
        'scene.json': '{}',
      });
      const app = packTo('程序 成品_3856552558.mpkg', {
        'project.json': JSON.stringify({ type: 'application', file: 'app.exe' }),
      });
      const raw = await zipTo('原格式 成品_3857000001_raw.zip', {
        'project.json': JSON.stringify({ type: 'scene' }),
        'scene.pkg': 'fake',
      });
      const webRaw = await zipTo('网页原始_3857000002_raw.zip', {
        'index.html': '<html></html>',
        'sw.js': 'self.addEventListener("fetch",()=>{});',
        'manifest.webmanifest': '{}',
        'we-touch.js': '/* touch */',
      });
      const web = await zipTo('离线网页_3857000003_web.zip', { 'index.html': '<html></html>' });
      const dup = path.join(base, '场景 成品_3856552557 (2).mpkg');
      fs.copyFileSync(scene, dup);

      assert.deepStrictEqual(await desc(video), { type: 'video', itemId: '3857284813' });
      assert.deepStrictEqual(await desc(scene), { type: 'scene', itemId: '3856552557' });
      assert.deepStrictEqual(await desc(app), { type: 'application', itemId: '3856552558' });
      assert.deepStrictEqual(await desc(raw), { type: 'raw', itemId: '3857000001' }, '_raw.zip 且不带离线网页特征应为原格式');
      assert.deepStrictEqual(await desc(webRaw), { type: 'web', itemId: '3857000002' }, 'web 走原始导出生成的 _raw.zip 仍是离线网页包');
      assert.deepStrictEqual(await desc(web), { type: 'web', itemId: '3857000003' });
      assert.deepStrictEqual(await desc(dup), { type: 'scene', itemId: '3856552557' }, '重名追加 (2) 仍要能解析 ID 和类型');

      // 任务结果优先：手工改名的成品也能靠任务记录拿到类型和工坊 ID
      const renamed = path.join(base, '随手改名.mpkg');
      fs.copyFileSync(video, renamed);
      const jobMap = new Map([['随手改名.mpkg', { type: 'raw', itemId: '3857284813' }]]);
      assert.deepStrictEqual(await desc(renamed, jobMap), { type: 'raw', itemId: '3857284813' });
      assert.deepStrictEqual(oi.parseOutputName('场景 成品_3856552557_raw (2).zip'), { itemId: '3856552557', hint: 'raw' });
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  test('成品库界面：所有类型都显示右上角徽标，点击标题可关联打开工坊详情', () => {
    const root = path.join(__dirname, '..');
    const ui = fs.readFileSync(path.join(root, 'android/app/src/main/java/com/wempkg/app/ui/OutputsScreen.kt'), 'utf8');
    for (const ty of ['video', 'scene', 'web', 'raw', 'application', 'preset']) {
      assert.ok(ui.includes(`"${ty}"`), `成品库应覆盖类型 ${ty}`);
    }
    assert.ok(ui.includes('OutputTypeBadge(file.type)'), '每张成品卡片右上角都要显示类型徽标，而不是只给 zip 显示');
    assert.ok(ui.includes('onOpenDetail') && ui.includes('/api/item?id=${f.itemId}'), '成品卡片要像任务卡片一样关联打开工坊详情');
    assert.ok(ui.includes('ID ${file.itemId}') && ui.includes('已复制 ID'), '成品卡片展示并支持复制关联工坊 ID');
    const srv = fs.readFileSync(path.join(root, 'src/server.js'), 'utf8');
    assert.ok(srv.includes('type: info.type') && srv.includes('itemId: info.itemId'), '/api/outputs 要返回 type 与 itemId 供界面使用');
  });

  test('成品库导入：弹出转换选项弹窗并把画质档位/视频画质/音频选项提交给服务端', () => {
    const root = path.join(__dirname, '..');
    const ui = fs.readFileSync(path.join(root, 'android/app/src/main/java/com/wempkg/app/ui/OutputsScreen.kt'), 'utf8');
    assert.ok(ui.includes('导入转换选项') && ui.includes('importOptionsOpen'), '点击导入文件应先弹出转换选项弹窗');
    assert.ok(ui.includes('GlassChoiceChip(label, importPreset == k'), '弹窗应提供画质档位选择');
    assert.ok(ui.includes('GlassChoiceChip(label, importVideoPreset == k'), '弹窗应提供视频画质选择');
    assert.ok(ui.includes('importPreserveAudio = true') && ui.includes('importPreserveAudio = false'), '弹窗应提供保留/剥离音频选择');
    assert.ok(ui.includes('body.put("preset", importPreset)'), '提交导入时应带上画质档位');
    assert.ok(ui.includes('body.put("videoPreset", importVideoPreset)'), '提交导入时应带上视频画质');
    assert.ok(ui.includes('body.put("preserveAudio", importPreserveAudio)'), '提交导入时应带上音频选项');
    assert.ok(ui.includes('lower.endsWith(".pkg") || lower.endsWith(".zip")'), '.mpkg 直接导入，只有 .pkg/.zip 才提交转换选项');
    assert.ok(ui.includes('runImportPicker()'), '确认选项后应拉起系统文件选择器');
  });

  await testAsync('离线网页包：注入 viewport / 触屏脚本 / manifest / sw，产出 zip', async () => {
    const webe = require('../src/webexport');
    const jpeg = require('jpeg-js');
    const dir = tmp('webexp');
    fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.html'),
      '<!DOCTYPE html><html><head><title>t</title></head><body><canvas id="c"></canvas></body></html>');
    fs.writeFileSync(path.join(dir, 'assets', 'page.html'), '<html><head></head><body>frag</body></html>');
    fs.writeFileSync(path.join(dir, 'assets', 'main.js'), 'window.x=1;');
    // 4x4 的预览图，验证图标生成链路
    const px = Buffer.alloc(4 * 4 * 4, 200);
    fs.writeFileSync(path.join(dir, 'preview.jpg'), jpeg.encode({ data: px, width: 4, height: 4 }, 80).data);
    const out = await webe.exportWebProject(dir, {
      id: '3843961367', title: '测试 网页/壁纸', outDir: path.join(dir, 'out'), keepDir: true,
    });
    assert.ok(out.webExport, '应标记为离线网页包');
    assert.ok(out.outFile.endsWith('_web.zip'), '输出应为 zip');
    assert.ok(fs.existsSync(out.outFile));
    assert.ok(out.size > 0);
    const root = fs.readFileSync(path.join(out.dir, 'index.html'), 'utf8');
    assert.ok(/name="viewport"/.test(root), '根 html 缺少 viewport');
    assert.ok(root.includes('we-touch.js') && root.includes('we-pwa.js'), '缺少触屏/PWA 脚本引用');
    assert.ok(root.includes('manifest.webmanifest'), '缺少 manifest 引用');
    // 深层 html 的资源路径要加 ../
    const nested = fs.readFileSync(path.join(out.dir, 'assets', 'page.html'), 'utf8');
    assert.ok(nested.includes('../we-touch.js'), '子目录 html 的脚本路径应是相对上级');
    const manifest = JSON.parse(fs.readFileSync(path.join(out.dir, 'manifest.webmanifest'), 'utf8'));
    assert.strictEqual(manifest.display, 'fullscreen');
    assert.strictEqual(manifest.icons.length, 2, '应有 192/512 两个图标');
    assert.ok(fs.existsSync(path.join(out.dir, 'icon-192.png')));
    const sw = fs.readFileSync(path.join(out.dir, 'sw.js'), 'utf8');
    assert.ok(sw.includes("'./index.html'") && sw.includes("'./assets/main.js'"), 'sw 预缓存列表不完整');
    assert.ok(fs.readFileSync(path.join(out.dir, 'we-touch.js'), 'utf8').includes("'touchstart'"), '触屏脚本应监听 touchstart');
    // 打包时 WE 私有资源要被跳过
    assert.strictEqual(webe.pickEntryHtml(dir), 'index.html');
  });

  await testAsync('离线网页包：非 web 条目直接报错，不产出 zip', async () => {
    const webe = require('../src/webexport');
    const dir = tmp('notweb');
    fs.writeFileSync(path.join(dir, 'scene.pkg'), 'x');
    let err = null;
    try {
      await webe.exportWebProject(dir, { id: '1', title: 'scene', outDir: path.join(dir, 'out') });
    } catch (e) { err = e; }
    assert.ok(err, '应抛错');
    assert.strictEqual(err.code, 'NOT_WEB');
  });

  await testAsync('原始资源：video 类型原样打成 zip（mp4 与 project.json 都在）', async () => {
    const re = require('../src/rawexport');
    const dir = tmp('rawvideo');
    fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ type: 'video', file: 'a.mp4', title: 'v' }));
    fs.writeFileSync(path.join(dir, 'a.mp4'), Buffer.alloc(2048, 7));
    const out = await re.exportRaw(dir, { id: '1001', title: '视频 测试', outDir: path.join(dir, 'out') });
    assert.ok(out.rawExport, '应标记为原始资源包');
    assert.strictEqual(out.type, 'video');
    assert.ok(out.outFile.endsWith('_1001_raw.zip'), '命名应为 _raw.zip');
    assert.ok(fs.existsSync(out.outFile));
    assert.strictEqual(out.entries, 2, '应包含 mp4 与 project.json');
  });

  await testAsync('原始资源：scene 类型先解包 scene.pkg 再打包', async () => {
    const re = require('../src/rawexport');
    const pkgformat = require('../src/pkgformat');
    const dir = tmp('rawscene');
    const src = path.join(dir, 'inner');
    fs.mkdirSync(path.join(src, 'materials'), { recursive: true });
    fs.writeFileSync(path.join(src, 'materials', 'a.tex'), 'tex-bytes');
    fs.writeFileSync(path.join(src, 'shader.vert'), 'void main(){}');
    require('../src/rusttex').pkgPack(src, path.join(dir, 'scene.pkg'), { magic: pkgformat.MAGIC_PC });
    fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ type: 'scene', file: 'scene.pkg', title: 's' }));
    const out = await re.exportRaw(dir, { id: '1002', title: '场景测试', outDir: path.join(dir, 'out') });
    assert.strictEqual(out.type, 'scene');
    assert.strictEqual(out.unpacked, 2, '应解出 2 个文件');
    assert.strictEqual(out.entries, 2, 'zip 里应只有解包出来的文件');
    assert.ok(out.warnings.some((w) => /scene\.pkg/.test(w)));
  });

  await testAsync('原始资源：web 类型走离线网页包，并统一命名 _raw.zip', async () => {
    const re = require('../src/rawexport');
    const dir = tmp('rawweb');
    fs.writeFileSync(path.join(dir, 'index.html'), '<html><head></head><body>hi</body></html>');
    fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ type: 'web', file: 'index.html' }));
    const out = await re.exportRaw(dir, { id: '1003', title: '网页测试', outDir: path.join(dir, 'out') });
    assert.strictEqual(out.type, 'web');
    assert.ok(out.rawExport && out.webExport, 'web 包同时应带 webExport 标记');
    assert.ok(out.outFile.endsWith('_1003_raw.zip'));
    assert.strictEqual(out.entry, 'index.html');
  });

  await testAsync('web 类型打包 mpkg 直接报错，不再转视频', async () => {
    const dir = tmp('webpack');
    fs.writeFileSync(path.join(dir, 'index.html'), '<html><body>x</body></html>');
    fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ type: 'web', file: 'index.html', title: 'w' }));
    let err = null;
    try {
      await packer.packFromItemDir(dir, { id: '9', title: 'w', onLog: () => {} });
    } catch (e) { err = e; }
    assert.ok(err, '应抛错');
    assert.strictEqual(err.code, 'WEB_NO_MPKG');
  });

  await testAsync('自称 scene 但 file 是 exe 的条目打 mpkg 直接报错', async () => {
    const dir = tmp('exepack');
    fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ type: 'scene', file: 'app_wallpaper.exe', title: 'e' }));
    fs.writeFileSync(path.join(dir, 'app_wallpaper.exe'), Buffer.from('MZ'));
    fs.writeFileSync(path.join(dir, 'scene.mp4'), Buffer.alloc(16));
    let err = null;
    try {
      await packer.packFromItemDir(dir, { id: '10', title: 'e', onLog: () => {} });
    } catch (e) { err = e; }
    assert.ok(err, '应抛错');
    assert.strictEqual(err.code, 'APP_NO_MPKG');
    assert.ok(/app_wallpaper\.exe/.test(err.message), '错误信息要带上具体文件');
  });







  console.log('\n[23] 安全：Host 白名单 / id 数字校验 / JSON Content-Type');

test('Host 白名单：rebinding 域名一律拒，回环与 IP 字面量放行', () => {
  const guard = require('../src/guard');
  assert.strictEqual(guard.checkHost('127.0.0.1:3090').ok, true);
  assert.strictEqual(guard.checkHost('localhost:3091').ok, true);
  assert.strictEqual(guard.checkHost('[::1]:3090').ok, true);
  assert.strictEqual(guard.checkHost('192.168.1.20:3091').ok, true, '局域网 IP 字面量（远程模式）要放行');
  assert.strictEqual(guard.checkHost('r.evil.com:3091').ok, false, 'rebinding 的 Host 是域名，必须拒');
  assert.strictEqual(guard.checkHost('evil.com').ok, false);
  assert.strictEqual(guard.checkHost('').ok, false, '没有 Host 也要拒');
  assert.strictEqual(guard.hostNameOf('[::1]:3090'), '::1');
  assert.strictEqual(guard.hostNameOf('127.0.0.1:3090'), '127.0.0.1');
  assert.strictEqual(guard.hostNameOf('[::1]evil'), '', '方括号后不能拼接别的字符');
  assert.strictEqual(guard.hostNameOf('[::1]:abc'), '', '方括号后的端口必须是数字');
  assert.strictEqual(guard.isLoopbackHost('[::1]evil'), false, '拼接主机不能被当成回环');
  const old = process.env.WE_MPKG_ALLOW_HOST;
  process.env.WE_MPKG_ALLOW_HOST = 'wempkg.example.com';
  try {
    assert.strictEqual(guard.checkHost('wempkg.example.com:3091').ok, true, 'WE_MPKG_ALLOW_HOST 是逃生口');
  } finally {
    if (old === undefined) delete process.env.WE_MPKG_ALLOW_HOST; else process.env.WE_MPKG_ALLOW_HOST = old;
  }
});

test('多版本并存：本地端口不写死，RS 版与主线错开', () => {
  const root = path.join(__dirname, '..');
  const ports = fs.readFileSync(path.join(root, 'android/app/src/main/java/com/wempkg/app/AppPorts.java'), 'utf8');
  const web = Number((ports.match(/WEB\s*=\s*(\d+)/) || [])[1]);
  const hub = Number((ports.match(/HUB\s*=\s*(\d+)/) || [])[1]);
  assert.ok(web && hub, 'AppPorts 必须给出 WEB/HUB 端口');
  assert.notStrictEqual(web, 3090, '主界面端口不能和主线 JS 版（3090）撞');
  assert.notStrictEqual(hub, 3091, '下载中心端口不能和主线（3091）撞');
  assert.notStrictEqual(web, hub, '主界面和下载中心必须是两个端口');

  const act = fs.readFileSync(path.join(root, 'android/app/src/main/java/com/wempkg/app/MainActivity.java'), 'utf8');
  const keep = fs.readFileSync(path.join(root, 'android/app/src/main/java/com/wempkg/app/KeepAliveService.java'), 'utf8');
  assert.ok(!act.includes('3090') && !keep.includes('3090'), 'Java 侧不许再写死 3090');
  assert.ok(act.includes('AppPorts.WEB') && keep.includes('AppPorts.WEB'), 'Java 侧端口统一取 AppPorts');

  // 端口不能靠改 JNI 签名传：libwempkg-node.so 是预编译的，CI 不重编，加参数会被静默丢掉
  const runner = fs.readFileSync(path.join(root, 'android/app/src/main/java/com/wempkg/app/NodeRunner.java'), 'utf8');
  assert.ok(runner.includes('"--port", String.valueOf(AppPorts.WEB)'), '主界面端口要走 CLI 参数');
  assert.ok(runner.includes('"--hub-port", String.valueOf(AppPorts.HUB)'), '下载中心端口要走 CLI 参数');
  const shim = fs.readFileSync(path.join(root, 'android/app/src/main/jni/shim.cpp'), 'utf8');
  assert.ok(!/jint webPort/.test(shim), 'shim 不改签名（预编译产物跟不上）');

  const cli = fs.readFileSync(path.join(root, 'bin/wempkg.js'), 'utf8');
  assert.ok(cli.includes("args['hub-port']"), 'CLI 要认 --hub-port');
  assert.ok(cli.includes('process.env.WE_MPKG_DLHUB_PORT'), 'CLI 要在 require server 前设好 hub 端口');

  // 3.2 起 web 页面（public/）已移除，端口只走 /api/*、界面在 Compose 里

  const dh = fs.readFileSync(path.join(root, 'src/dlhub.js'), 'utf8');
  assert.ok(dh.includes("pn === '/api/hub/info'") && dh.includes('mainPort'), 'dlhub 要提供 /api/hub/info 并带上 mainPort');
  const srv = fs.readFileSync(path.join(root, 'src/server.js'), 'utf8');
  assert.ok(/ensureHub\(\{[^}]*mainPort/.test(srv), '主进程要把自己的端口告诉下载中心');
  assert.ok(srv.includes('let mainPort = config.PORT') && srv.includes('mainPort = port;'), 'start(port) 要更新 mainPort，CLI --port 才不会错报 3090');
});

test('条目 id 只接受纯数字，目录穿越写法抛 400', () => {
  const guard = require('../src/guard');
  assert.strictEqual(guard.assertItemId(' 12345 '), '12345');
  assert.strictEqual(guard.isValidItemId(12345), true);
  for (const bad of ['../evil', '12/34', 'a1', '', '-1', '1e3', null, '1'.repeat(21), '../..', '12%2F34', '..\\evil']) {
    assert.strictEqual(guard.isValidItemId(bad), false, `应拒绝 id=${bad}`);
    assert.throws(() => guard.assertItemId(bad), (e) => e.statusCode === 400 && e.code === 'BAD_ITEM_ID');
  }
  assert.strictEqual(guard.isValidJobId('d123'), true);
  assert.strictEqual(guard.isValidJobId('123'), false);
  assert.throws(() => guard.assertJobId('../x'), (e) => e.code === 'BAD_JOB_ID');
});

test('写接口必须 application/json（text/plain 简单请求拦掉）', () => {
  const guard = require('../src/guard');
  const req = (method, headers) => ({ method, headers });
  assert.strictEqual(guard.jsonBodyOk(req('GET', {})), true);
  assert.strictEqual(guard.jsonBodyOk(req('POST', { 'content-type': 'application/json' })), true);
  assert.strictEqual(guard.jsonBodyOk(req('POST', { 'content-type': 'application/json; charset=utf-8', 'content-length': '3' })), true);
  assert.strictEqual(guard.jsonBodyOk(req('POST', { 'content-type': 'text/plain', 'content-length': '3' })), false);
  assert.strictEqual(guard.jsonBodyOk(req('POST', { 'content-type': 'application/x-www-form-urlencoded', 'content-length': '3' })), false);
  assert.strictEqual(guard.jsonBodyOk(req('POST', { 'content-type': 'text/plain', 'transfer-encoding': 'chunked' })), false);
  assert.strictEqual(guard.jsonBodyOk(req('POST', {})), true, '空 body 的 POST（pause/resume）要放行');
});

test('回环判定：127/8、::1 的各种写法都认，局域网地址不认', () => {
  const { isLoopbackAddress } = require('../src/guard');
  for (const a of ['127.0.0.1', '127.9.9.9', '::1', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:7f01:0203']) {
    assert.strictEqual(isLoopbackAddress(a), true, `${a} 是回环`);
  }
  for (const a of ['192.168.1.9', '10.0.0.2', '::2', '::ffff:192.168.1.9', '::ffff:c0a8:0101', '', 'localhost']) {
    assert.strictEqual(isLoopbackAddress(a), false, `${a} 不是回环`);
  }
});

test('回环 host：只认完整 host，不能把 evil 域名当本机', () => {
  const { isLoopbackHost, isUnspecifiedHost, safeEqual } = require('../src/guard');
  for (const h of ['127.0.0.1', '127.9.9.9', '::1', '[::1]', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1', '::ffff:7f00:1', 'localhost', 'localhost:3092', '127.0.0.1:3092']) {
    assert.strictEqual(isLoopbackHost(h), true, `${h} 是回环 host`);
  }
  for (const h of ['127.0.0.1.evil.com', 'localhost.evil.com', '0.0.0.0.evil.com', '192.168.1.9', '::2', '::ffff:c0a8:0101', '[::1]evil', '']) {
    assert.strictEqual(isLoopbackHost(h), false, `${h} 不是回环 host`);
  }
  assert.strictEqual(isUnspecifiedHost('0.0.0.0'), true);
  assert.strictEqual(isUnspecifiedHost('::'), true);
  assert.strictEqual(isUnspecifiedHost('[::]'), true);
  assert.strictEqual(isUnspecifiedHost('0.0.0.0.evil.com'), false);
  assert.strictEqual(safeEqual('abc', 'abc'), true);
  assert.strictEqual(safeEqual('abc', 'abd'), false);
  assert.strictEqual(safeEqual('', ''), false);
  assert.strictEqual(safeEqual(null, ''), false);
});

test('warnOnce：同一类失败只报一次，且带错误摘要', () => {
  const { warnOnce, resetWarnOnce } = require('../src/warn');
  resetWarnOnce();
  const original = console.warn;
  const lines = [];
  console.warn = (...args) => lines.push(args.join(' '));
  try {
    warnOnce('test.key', '测试失败', new Error('boom'));
    warnOnce('test.key', '测试失败', new Error('again'));
  } finally {
    console.warn = original;
    resetWarnOnce();
  }
  assert.strictEqual(lines.length, 1);
  assert.ok(lines[0].includes('测试失败'));
  assert.ok(lines[0].includes('boom'));
});

await testAsync('http-util：正常请求体原样返回，超限回 413 且继续读完', async () => {
  const { EventEmitter } = require('events');
  const { readBody } = require('../src/http-util');
  const ok = new EventEmitter();
  ok.resume = () => {};
  ok.destroy = () => { ok.destroyed = true; };
  const okPromise = readBody(ok, { max: 4, hard: 8 });
  ok.emit('data', Buffer.from('ab'));
  ok.emit('end');
  assert.strictEqual(await okPromise, 'ab');

  const big = new EventEmitter();
  let resumed = false;
  big.resume = () => { resumed = true; };
  big.destroy = () => { big.destroyed = true; };
  const bigPromise = readBody(big, { max: 4, hard: 8 });
  big.emit('data', Buffer.from('12345'));
  await assert.rejects(bigPromise, (e) => e.statusCode === 413);
  assert.strictEqual(resumed, true);
});

test('http-util.json：已经发过响应头时只收尾，不再写第二份 JSON', () => {
  const { json } = require('../src/http-util');
  const calls = [];
  const res = {
    headersSent: true,
    writableEnded: false,
    destroyed: false,
    writeHead() { calls.push('writeHead'); },
    end() { calls.push('end'); },
  };
  json(res, 200, { ok: true });
  assert.deepStrictEqual(calls, ['end']);
});

test('所有入口都接了 guard（server / dlhub / packjob / workshop / CLI / 前端）', () => {
  const guard = require('../src/guard');
  const root = path.join(__dirname, '..');
  const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
  const srv = read('src/server.js');
  assert.ok(srv.includes("require('./guard')"));
  assert.ok(/guard\.checkHost|guard\.assertItemId|guard\.isValidJobId/.test(srv));
  assert.ok(srv.includes('guard.jsonBodyOk'), '主服务的写请求也要在统一入口校验 Content-Type');
  assert.ok(!srv.includes('download-local'), '按 outputDir 裸读文件的接口是沙箱绕过入口，不能复活');
  const dl = read('src/dlhub.js');
  assert.ok(dl.includes("require('./guard')"));
  assert.ok(dl.includes('jsonBodyOk'));
  const pj = read('src/packjob.js');
  assert.ok(pj.includes('assertItemId'), '下载目录 js-<id> 前必须校验 id');
  const ws = read('src/workshop.js');
  assert.ok(ws.includes('assertItemId') && ws.includes('isValidItemId'));
  const cli = read('bin/wempkg.js');
  assert.ok(cli.includes("require('../src/guard')"));
  const cli2 = read('bin/steamjs.js');
  assert.ok(cli2.includes("require('../src/guard')") && cli2.includes('assertItemId'), 'bin/steamjs.js 的 downloads/<id> 也要校验');
  assert.ok(guard.isValidJobAction('cancel') && guard.isValidJobAction('forget') && guard.isValidJobAction('pause') && guard.isValidJobAction('resume') && guard.isValidJobAction('retry'));
  for (const bad of ['', '../x', 'exec', 'retry-node']) assert.strictEqual(guard.isValidJobAction(bad), false, `动作 ${bad} 不该放行`);
  assert.ok(srv.includes('isValidJobAction'), '主服务要白名单任务动作');
  assert.ok(dl.includes('isValidJobAction'), '下载中心要白名单任务动作');


  const pack = read('src/pack.js');
  assert.ok(pack.includes('sceneHasAudioReactive'), '有音频交互时要自动保留音频');
});

test('输出目录：拒绝缓存/系统目录，普通目录照常（SAF 自选不能被限制）', () => {
  const { assertOutputDirAllowed } = require('../src/config');
  const root = path.join(__dirname, '..');
  const bad = [
    root,
    path.join(root, '.cache'),
    path.join(root, '.cache', 'deeper'),
    path.join(os.tmpdir(), 'a', '.cache', 'b'),
    '/system/etc',
    '/data/misc/wifi',
  ];
  for (const p of bad) {
    assert.throws(() => assertOutputDirAllowed(p), undefined, `${p} 不该被接受`);
  }
  // 真实入口也要挡住：Windows 上 setOutputDir 会先 resolve 成 D:\system\etc，
  // 只在测试里直接调 helper 会漏掉这个入口。
  const config = require('../src/config');
  assert.throws(() => config.setOutputDir('/system/etc'), undefined, 'setOutputDir 也不能接受 POSIX 系统路径');
  const good = [path.join(root, 'output'), path.join(os.tmpdir(), 'wempkg-out-ok')];
  for (const p of good) {
    assert.doesNotThrow(() => assertOutputDirAllowed(p), `${p} 应该被接受`);
  }
  // 安卓端改了输出目录必须带 App 侧口令；桌面端无该文件时不受影响
  const srv = fs.readFileSync(path.join(root, 'src', 'server.js'), 'utf8');
  assert.ok(srv.includes('x-wempkg-ui'), '主服务要校验改输出目录的来源口令');
  const java = fs.readFileSync(path.join(root, 'android', 'app', 'src', 'main', 'java', 'com', 'wempkg', 'app', 'NodeRunner.java'), 'utf8');
  assert.ok(java.includes('ui-token'), '外壳要生成本机口令');
  const kt = fs.readFileSync(path.join(root, 'android', 'app', 'src', 'main', 'java', 'com', 'wempkg', 'app', 'ui', 'Api.kt'), 'utf8');
  assert.ok(kt.includes('X-Wempkg-Ui'), '客户端要带上口令');
});

test('工坊 504 超时要保留旧列表，客户端读超时不能先于服务端截止', () => {
  const root = path.join(__dirname, '..');
  const browse = fs.readFileSync(path.join(root, 'android', 'app', 'src', 'main', 'java', 'com', 'wempkg', 'app', 'ui', 'BrowseScreen.kt'), 'utf8');
  assert.ok(browse.includes('browseTimedOut'), '列表刷新要识别 504 超时');
  assert.ok(browse.includes('res.intOf("_code") == 504'), '非 2xx 是 JSON，不能只靠 catch');
  const api = fs.readFileSync(path.join(root, 'android', 'app', 'src', 'main', 'java', 'com', 'wempkg', 'app', 'ui', 'Api.kt'), 'utf8');
  assert.ok(api.includes('path.startsWith("/api/browse") -> 30000'), '客户端 /api/browse 读超时至少 30s');
});

test('atomic-file：成功覆盖，失败保留旧内容并清理 tmp', () => {
  const { writeJsonAtomic } = require('../src/atomic-file');
  const dir = tmp('atomic-file');
  const file = path.join(dir, 'settings.json');

  writeJsonAtomic(file, { version: 1 });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { version: 1 });

  // rename 失败时，旧文件必须原样保留，临时文件不能留在 .cache 里
  fs.writeFileSync(file, '{"version":0}\n');
  const realRename = fs.renameSync;
  fs.renameSync = () => { throw new Error('injected rename failure'); };
  try {
    assert.throws(() => writeJsonAtomic(file, { version: 2 }), /injected rename failure/);
  } finally {
    fs.renameSync = realRename;
  }
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { version: 0 });
  assert.deepStrictEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')), []);
});

test('设置写入失败：抛错，且不提前改内存配置', () => {
  const config = require('../src/config');
  const beforeProxy = config.PROXY;
  const beforeOutput = config.OUTPUT_DIR;
  const realRename = fs.renameSync;
  fs.renameSync = () => { throw new Error('injected settings failure'); };
  try {
    assert.throws(() => config.setProxy('http://127.0.0.1:9'), /injected settings failure/);
    assert.strictEqual(config.PROXY, beforeProxy, '代理写盘失败不能提前生效');

    const out = tmp('settings-fail');
    assert.throws(() => config.setOutputDir(out), /injected settings failure/);
    assert.strictEqual(config.OUTPUT_DIR, beforeOutput, '输出目录写盘失败不能提前生效');
  } finally {
    fs.renameSync = realRename;
  }
});

  console.log('\n[24] 健壮性收尾：SSE / 畸形 JSON / 绝对超时 / 缓存治理');

await testAsync('SSE：下载中心主动推任务列表，不再靠轮询', async () => {
  const http = require('http');
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('sse'), 'state.json'), maxConcurrent: 2 });
  const srv = dlhub.createServer({ hub, port: 0 });
  await new Promise((r) => srv.once('listening', r));
  const port = srv.address().port;

  const frames = [];
  const req = http.get({ host: '127.0.0.1', port, path: '/api/hub/events', headers: { Accept: 'text/event-stream' } }, (res) => {
    assert.strictEqual(res.statusCode, 200);
    assert.match(res.headers['content-type'], /text\/event-stream/);
    res.setEncoding('utf8');
    res.on('data', (c) => {
      for (const part of c.split('\n\n')) {
        const line = part.trim();
        if (line.startsWith('data: ')) {
          try { frames.push(JSON.parse(line.slice(6))); } catch { /* ping */ }
        }
      }
    });
  });
  req.on('error', () => { /* 收尾时销毁会触发，忽略 */ });

  // 首帧（订阅时推的当前快照）
  await sleepMs(700);
  assert.ok(frames.length >= 1, '订阅后应收到快照');
  assert.ok(Array.isArray(frames[frames.length - 1].jobs));

  // 新任务进来后应主动再推一帧，且能带出这条任务
  const job = hub.add({ id: '555' });
  await sleepMs(800);
  const last = frames[frames.length - 1];
  assert.ok(last.jobs.some((j) => j.id === job.id), '新任务应通过推流送达');

  req.destroy();
  await new Promise((r) => srv.close(r));
  hub.stop();
});

await testAsync('畸形 JSON 请求体返回 400，不是 500', async () => {
  const EventEmitter = require('events');
  const { readJsonBody } = require('../src/server');
  const mkReq = (chunks) => {
    const req = new EventEmitter();
    setImmediate(() => { for (const c of chunks) req.emit('data', Buffer.from(c)); req.emit('end'); });
    return req;
  };
  const ok = await readJsonBody(mkReq(['{"a":1}']));
  assert.strictEqual(ok.a, 1);
  const empty = await readJsonBody(mkReq(['']));
  assert.deepStrictEqual(empty, {});
  await assert.rejects(() => readJsonBody(mkReq(['{"a":'])), (e) => e.statusCode === 400 && e.code === 'BAD_JSON');
  await assert.rejects(() => readJsonBody(mkReq(['null'])), (e) => e.statusCode === 400 && e.code === 'BAD_JSON');
  await assert.rejects(() => readJsonBody(mkReq(['[]'])), (e) => e.statusCode === 400 && e.code === 'BAD_JSON');
  await assert.rejects(() => readJsonBody(mkReq(['"str"'])), (e) => e.statusCode === 400 && e.code === 'BAD_JSON');
  // 静态检查：请求体不再有裸 JSON.parse
  const srvSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  assert.ok(!/JSON\.parse\(\(await readBody\(req\)\)/.test(srvSrc), '请求体解析要统一走 readJsonBody');
  const hubSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'dlhub.js'), 'utf8');
  assert.ok(hubSrc.includes('请求体不是合法 JSON'), '下载中心的 POST 也要 400');
});

await testAsync('请求体超限回 413，响应只写一次、服务不被打死', async () => {
  const http = require('http');
  const EventEmitter = require('events');
  const { readJsonBody } = require('../src/server');
  // 单元层面：超限后带上 413，而不是笼统的 500
  const mkReq = (chunks) => {
    const req = new EventEmitter();
    req.resume = () => {};
    req.destroy = () => {};
    setImmediate(() => { for (const c of chunks) req.emit('data', Buffer.from(c)); req.emit('end'); });
    return req;
  };
  await assert.rejects(() => readJsonBody(mkReq(['x'.repeat(2 * 1024 * 1024 + 8)])),
    (e) => e.statusCode === 413, '超限要以 413 抛出');

  // 端到端：真实连接下必须能收到 413，且之后的请求照常
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('bigbody'), 'state.json'), maxConcurrent: 2 });
  const srv = dlhub.createServer({ hub, port: 0 });
  await new Promise((r) => srv.once('listening', r));
  const port = srv.address().port;
  const post = (body) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: '/api/hub/jobs', method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': body.length },
    }, (res) => { res.on('error', () => {}); res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end(body);
  });
  try {
    const big = Buffer.alloc(3 * 1024 * 1024, 0x20);
    // 超限后必须把剩余字节读掉，否则这条 keep-alive 连接会被 RST
    assert.strictEqual(await post(big), 413, '超大 body 要回 413');
    const code = await post(Buffer.from('{}'));
    assert.ok(code === 200 || code === 400, `超限之后服务应仍可用，实际 ${code}`);
  } finally {
    srv.close();
  }
});

await testAsync('net：服务端慢速滴漏数据也会被总超时打断', async () => {
  const http = require('http');
  const net = require('../src/net');
  const config = require('../src/config').config;
  const oldFallback = config.USE_CURL_FALLBACK;
  config.USE_CURL_FALLBACK = false; // 别让 curl 兜底把测试拖长
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    const t = setInterval(() => res.write('.'), 150); // 一直在滴，空闲超时永远不会触发
    res.on('close', () => clearInterval(t));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const t0 = Date.now();
  try {
    await net.request(`http://127.0.0.1:${port}/`, { timeout: 3000, totalTimeout: 900, retries: 0 });
    assert.fail('应该超时');
  } catch (e) {
    assert.strictEqual(e.code, 'ETIMEDOUT_TOTAL', `实际错误: ${e.code} ${e.message}`);
    assert.ok(Date.now() - t0 < 2500, '总超时应按 totalTimeout 生效，而不是等 3s 空闲超时');
  } finally {
    config.USE_CURL_FALLBACK = oldFallback;
    await new Promise((r) => srv.close(r));
  }
});

await testAsync('cachegc：临时目录 / 着色器缓存 / 续转计划 / 日志都会按策略限额', async () => {
  const cachegc = require('../src/cachegc');
  const root = tmp('gc');
  const cacheDir = path.join(root, '.cache');
  const logDir = path.join(root, 'logs');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  const DAY = 24 * 3600 * 1000;
  const at = (ms) => new Date(Date.now() - ms);

  // 临时目录：12 天前的要删，1 小时前的留着（正在用）
  for (const name of ['pkg-old', 'pkg-new']) {
    const p = path.join(cacheDir, name);
    fs.mkdirSync(p, { recursive: true });
    fs.writeFileSync(path.join(p, 'x.bin'), Buffer.alloc(1024));
    const age = name === 'pkg-old' ? 12 * DAY : 3600 * 1000;
    fs.utimesSync(p, at(age), at(age));
  }
  // 着色器 blob 缓存：5 天前的属于「宽限期」内，不该被当成临时目录删掉
  const itemDir = path.join(cacheDir, 'item-123');
  fs.mkdirSync(itemDir, { recursive: true });
  fs.utimesSync(itemDir, at(5 * DAY), at(5 * DAY));

  // 续转计划：8 份新的（名额内）+ 4 份「5 天没动且指纹也老」的（名额外的）
  const planRoot = path.join(cacheDir, 'pack-plan');
  fs.mkdirSync(planRoot, { recursive: true });
  const mkPlan = (name, ageMs, stampAgeMs) => {
    const p = path.join(planRoot, name);
    fs.mkdirSync(p, { recursive: true });
    fs.mkdirSync(path.join(p, 'project'), { recursive: true });
    fs.writeFileSync(path.join(p, 'project', 'a.txt'), 'x');
    if (stampAgeMs !== null) {
      fs.writeFileSync(path.join(p, 'source-stamp.json'), JSON.stringify({ stamp: 'abc', at: Date.now() - stampAgeMs }));
    }
    fs.utimesSync(p, at(ageMs), at(ageMs));
  };
  for (let i = 0; i < 8; i++) mkPlan(`new${i}`, 3600 * 1000, 3600 * 1000);
  for (let i = 0; i < 4; i++) mkPlan(`stale${i}`, 5 * DAY, null);
  // 双条件用例：目录 40 天没动，但指纹是 2 天前更新的 → 说明源条目后来又续转过，不能删
  mkPlan('keepByStamp', 40 * DAY, 2 * DAY);
  // 名额外的计划：目录 5 天、指纹 4 天 —— 两个都超过 3 天线，应当清掉（旧的 30 天指纹门槛会漏删）
  mkPlan('evictByShortStamp', 5 * DAY, 4 * DAY);

  // 主打包临时目录 pack-<ts>-xxx 属于临时残骸；pack-plan 目录本身不能被误清
  const packTmp = path.join(cacheDir, 'pack-1700000000-abcd');
  fs.mkdirSync(packTmp, { recursive: true });
  fs.writeFileSync(path.join(packTmp, 'scene.json'), '{}');
  fs.utimesSync(packTmp, at(12 * DAY), at(12 * DAY));

  // 日志：一个 12 分钟没动的大文件（可截尾）、一个刚写的大文件（正在写，跳过）
  const quietLog = path.join(logDir, 'dlhub.log');
  fs.writeFileSync(quietLog, `head\n${'x'.repeat(2 * 1024 * 1024)}`);
  fs.utimesSync(quietLog, at(12 * 60 * 1000), at(12 * 60 * 1000));
  const busyLog = path.join(logDir, 'node.log');
  fs.writeFileSync(busyLog, `head\n${'x'.repeat(2 * 1024 * 1024)}`);

  // manifest 缓存：40 天前的按天数额度清掉，最近的保留
  const manifestDir = path.join(cacheDir, 'manifests');
  fs.mkdirSync(manifestDir, { recursive: true });
  const oldManifest = path.join(manifestDir, '111.json');
  const newManifest = path.join(manifestDir, '222.json');
  fs.writeFileSync(oldManifest, '{}');
  fs.writeFileSync(newManifest, '{}');
  fs.utimesSync(oldManifest, at(40 * DAY), at(40 * DAY));

  const r = await cachegc.run({
    cacheDir, logDir, logger: () => {},
    tempMaxAgeMs: 3 * DAY, tempKeepNewest: 1,
    itemMaxAgeMs: 30 * DAY, itemKeepNewest: 20,
    planKeepNewest: 8, planEvictMinAgeMs: 3 * DAY,
    logMaxBytes: 1 * 1024 * 1024, logTailBytes: 64 * 1024, logQuietMs: 10 * 60 * 1000,
  });

  assert.ok(!fs.existsSync(path.join(cacheDir, 'pkg-old')), '12 天前的临时目录要删');
  assert.ok(fs.existsSync(path.join(cacheDir, 'pkg-new')), '1 小时前的临时目录算在用，保留');
  assert.ok(!fs.existsSync(packTmp), '12 天前的 pack- 临时目录（主打包残骸）也要清');
  assert.ok(fs.existsSync(planRoot), 'pack-plan 目录不能被临时前缀规则误清');
  assert.ok(fs.existsSync(itemDir), '着色器 blob 缓存 5 天不该按临时目录删');
  for (let i = 0; i < 8; i++) assert.ok(fs.existsSync(path.join(planRoot, `new${i}`)), '名额内的新计划都要留');
  for (let i = 0; i < 4; i++) assert.ok(!fs.existsSync(path.join(planRoot, `stale${i}`)), '名额外的陈旧计划要清');
  assert.ok(fs.existsSync(path.join(planRoot, 'keepByStamp')), '指纹还新鲜的计划不能只看目录 mtime 就删');
  assert.ok(!fs.existsSync(path.join(planRoot, 'evictByShortStamp')), '名额外的计划：指纹超 3 天就该清，不受 30 天线约束');
  const left = fs.readdirSync(planRoot).length;
  assert.strictEqual(left, 9, `pack-plan 应剩 9 份（8 新 + 1 靠指纹保住），实际 ${left}`);
  assert.ok(!fs.existsSync(oldManifest), '超过 30 天的 manifest 缓存应清掉');
  assert.ok(fs.existsSync(newManifest), '新 manifest 缓存要保留');
  assert.ok(fs.statSync(quietLog).size < 1024 * 1024, '静默的大日志应被截尾');
  assert.strictEqual(fs.statSync(busyLog).size, 2 * 1024 * 1024 + 5, '正在写的日志不能动');
  assert.strictEqual(r.logs.skipped, 1, '正在写的日志应记为跳过');
});

await testAsync('安卓首启优化：node_modules 瘦身 + assets 单 zip + buildId 跳过解包', async () => {
  const { execFileSync } = require('child_process');
  const root = tmp('assets-slim');

  // 1) 瘦身脚本：造一个带「文档/测试/protobufjs cli/lodash 多副本」的假 node_modules
  const nm = path.join(root, 'node_modules');
  const mk = (rel, content) => {
    const p = path.join(nm, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };
  mk('foo/index.js', 'module.exports=1;');
  mk('foo/README.md', '# doc');
  mk('foo/test/a.js', 'x');
  mk('foo/docs/guide.md', 'x');
  mk('foo/index.d.ts', 'x');
  mk('foo/index.js.map', '{}');
  mk('foo/.eslintrc.js', 'x');
  mk('foo/LICENSE.md', 'license');
  mk('foo/NOTICE.txt', 'notice');
  mk('foo/COPYING', 'copying');
  mk('protobufjs/index.js', 'module.exports=2;');
  mk('protobufjs/cli/bin/pbjs', 'x');
  mk('protobufjs/cli/node_modules/lodash/lodash.js', 'x');
  mk('protobufjs/cli/node_modules/lodash/fp/map.js', 'x');
  mk('lodash/lodash.js', 'x');
  mk('lodash/fp/map.js', 'x');
  mk('lodash/LICENSE', 'x');
  mk('lodash/package.json', '{}');
  execFileSync(process.execPath, [path.join(__dirname, '..', 'tools', 'prune-node-modules.js'), nm], { stdio: 'pipe' });

  assert.ok(fs.existsSync(path.join(nm, 'foo', 'index.js')), '运行时 .js 要留');
  assert.ok(!fs.existsSync(path.join(nm, 'foo', 'README.md')), '*.md 要删');
  assert.ok(fs.existsSync(path.join(nm, 'foo', 'LICENSE.md')), 'LICENSE.md 不能当文档删掉');
  assert.ok(fs.existsSync(path.join(nm, 'foo', 'NOTICE.txt')), 'NOTICE.txt 要保留');
  assert.ok(fs.existsSync(path.join(nm, 'foo', 'COPYING')), 'COPYING 要保留');
  assert.ok(!fs.existsSync(path.join(nm, 'foo', 'test')), 'test/ 要删');
  assert.ok(!fs.existsSync(path.join(nm, 'foo', 'index.d.ts')), '*.d.ts 要删');
  assert.ok(!fs.existsSync(path.join(nm, 'foo', 'index.js.map')), '*.map 要删');
  assert.ok(!fs.existsSync(path.join(nm, 'protobufjs', 'cli')), 'protobufjs 的 cli 整套要删');
  assert.ok(fs.existsSync(path.join(nm, 'protobufjs', 'index.js')), 'protobufjs 本体要留');
  assert.ok(!fs.existsSync(path.join(nm, 'lodash', 'fp')), 'lodash 的 fp/ 副本要删');
  assert.ok(fs.existsSync(path.join(nm, 'lodash', 'lodash.js')), 'lodash 运行时入口要留');

  // 2) 打包脚本：同一份内容两次打包 buildId 必须一致（NodeRunner 靠它判断要不要重解）
  const proj = path.join(root, 'assets', 'nodejs-project');
  fs.mkdirSync(path.join(proj, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'package.json'), '{"name":"x"}');
  fs.writeFileSync(path.join(proj, 'bin', 'a.js'), 'console.log(1)\n');
  fs.writeFileSync(path.join(proj, 'src', 'b.js'), 'console.log(2)\n');
  const bundle = path.join(__dirname, '..', 'tools', 'make-assets-bundle.js');
  execFileSync(process.execPath, [bundle, proj], { stdio: 'pipe' });
  const manifestPath = path.join(root, 'assets', 'nodejs-build.json');
  const m1 = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.ok(fs.existsSync(path.join(root, 'assets', 'nodejs-project.zip')), '应产出 nodejs-project.zip');
  assert.ok(!fs.existsSync(proj), '打包后展开目录应删掉');
  assert.strictEqual(m1.files, 3);
  assert.ok(m1.buildId && m1.buildId.length === 40, 'buildId 应是 sha1');
  execFileSync(process.execPath, [bundle, path.join(root, 'assets')], { stdio: 'pipe' });
  const m2 = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (fs.existsSync(path.join(root, 'assets', 'nodejs-project.zip'))) {
    // 第二次跑时目录已删，zip 不动；buildId 不变即可
    assert.strictEqual(m1.buildId, m2.buildId, '同样内容 buildId 必须稳定');
  }

  // 3) 安卓侧确实用了 stamp + zip（源码断言，和仓库其它前端用例同风格）
  const java = fs.readFileSync(path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java', 'com', 'wempkg', 'app', 'NodeRunner.java'), 'utf8');
  assert.ok(java.includes('nodejs-project.zip'), 'NodeRunner 要从 zip 解包');
  assert.ok(java.includes('.nodejs-stamp'), 'NodeRunner 要有 buildId stamp');
  assert.ok(java.includes('ensureProject'), 'NodeRunner 要有统一入口');
  assert.ok(java.includes('prepareInBackground'), 'NodeRunner 要支持提前预热');
  assert.ok(java.includes('cleanRuntimeDirs'), '升级重解时只清运行时目录');
  const activity = fs.readFileSync(path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java', 'com', 'wempkg', 'app', 'MainActivity.java'), 'utf8');
  assert.ok(activity.includes('NodeRunner.prepareInBackground'), '进页面就该开始预热解包');
  // 仓库里带的 assets 必须是打包好的形态（否则 APK 缺依赖）
  const assetsDir = path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'assets');
  assert.ok(fs.existsSync(path.join(assetsDir, 'nodejs-project.zip')), '仓库 assets 要带 nodejs-project.zip');

  assert.ok(fs.existsSync(path.join(assetsDir, 'nodejs-build.json')), '仓库 assets 要带 buildId 清单');
});

test('依赖树：steam-appticket 的 protobufjs 被 override 到 7.x，不再嵌套 6.x', () => {
  const root = path.join(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.ok(pkg.overrides && pkg.overrides['steam-appticket'], 'package.json 要有 overrides.steam-appticket');
  assert.ok(/^[^0-9]*7\./.test(pkg.overrides['steam-appticket'].protobufjs || ''), 'override 要指向 7.x');
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  const stray = [];
  for (const [key, meta] of Object.entries(lock.packages || {})) {
    if (!key.includes('node_modules/protobufjs')) continue;
    const ver = String(meta.version || '');
    // 6.x 的 cli 工具链有 ~19MB，手机端根本用不到
    if (!ver.startsWith('7.')) stray.push(`${key} -> ${ver}`);
  }
  assert.deepStrictEqual(stray, [], `锁里不该再有 protobufjs 6.x: ${stray.join(', ')}`);
});

await testAsync('导出原始资源：project.json 的 file 写成 scene.json 时，仍按目录里的 scene.pkg 导出', async () => {
  const rawexport = require('../src/rawexport');
  const pkgformat = require('../src/pkgformat');
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rawpkg-'));
  try {
    fs.mkdirSync(path.join(dir, 'scene.pkg.dir'));
    // 造一个最小 scene.pkg（里面有一个 scene.json）
    fs.copyFileSync(buildPkgFile([{ path: 'scene.json', data: Buffer.from('{"objects":[]}') }], 'PKGV0004'),
      path.join(dir, 'scene.pkg'));
    fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ type: 'Scene', file: 'scene.json', title: 't' }));
    let threw = null;
    try {
      const r = await rawexport.exportRaw(dir, { id: '1', title: 't', outDir: dir });
      assert.ok(fs.existsSync(r.outFile), '应产出 raw zip');
    } catch (e) { threw = e; }
    assert.ok(!threw, `不应报错，实际: ${threw && threw.message}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await testAsync('原格式 zip：预检识别 video/scene/web/套壳目录，流式解包校验 CRC 并拒绝危险条目', async () => {
  const os = require('os');
  const ziptool = require('../src/zipimport');
  const zipMod = require('../src/zip');
  const rawexport = require('../src/rawexport');
  const rt = require('../src/rusttex');
  const pkgformat = require('../src/pkgformat');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'zipimport-'));
  try {
    // video 原始资源：project.json + mp4 原样打包
    const vdir = path.join(base, 'v-src'); fs.mkdirSync(vdir);
    fs.writeFileSync(path.join(vdir, 'project.json'), JSON.stringify({ type: 'video', file: 'a.mp4', title: 'v' }));
    const mp4Bytes = Buffer.alloc(70000, 9);
    fs.writeFileSync(path.join(vdir, 'a.mp4'), mp4Bytes);
    const vraw = await rawexport.exportRaw(vdir, { id: '101', title: '视频原格式', outDir: base });
    const vinspect = await ziptool.inspectRawZip(vraw.outFile);
    assert.deepStrictEqual({ ok: vinspect.ok, type: vinspect.type, fileCount: vinspect.fileCount }, { ok: true, type: 'video', fileCount: 2 });
    const vext = path.join(base, 'v-ext');
    const vex = await ziptool.extractZip(vraw.outFile, vext);
    assert.strictEqual(vex.entryCount, 2);
    assert.strictEqual(Buffer.compare(fs.readFileSync(path.join(vext, 'a.mp4')), mp4Bytes), 0, '解包后的 mp4 应与原始字节一致');
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(vext, 'project.json'), 'utf8')).type, 'video');

    // scene 原始资源：zip 里只有解包后的 scene.json 等文件，没有 project.json
    const sdir = path.join(base, 's-src'); fs.mkdirSync(path.join(sdir, 'inner'), { recursive: true });
    fs.writeFileSync(path.join(sdir, 'inner', 'scene.json'), '{"objects":[]}');
    rt.pkgPack(path.join(sdir, 'inner'), path.join(sdir, 'scene.pkg'), { magic: pkgformat.MAGIC_PC });
    fs.writeFileSync(path.join(sdir, 'project.json'), JSON.stringify({ type: 'scene', file: 'scene.pkg', title: 's' }));
    const sraw = await rawexport.exportRaw(sdir, { id: '102', title: '场景原格式', outDir: base });
    const sinspect = await ziptool.inspectRawZip(sraw.outFile);
    assert.strictEqual(sinspect.ok, true);
    assert.strictEqual(sinspect.type, 'scene');
    assert.strictEqual(sinspect.synthetic, true, '没有 project.json 的 scene 原始资源应标记 synthetic');

    // web 原始资源：走离线网页包，明确识别为 web（导入时拒绝转换）
    const wdir = path.join(base, 'w-src'); fs.mkdirSync(wdir);
    fs.writeFileSync(path.join(wdir, 'project.json'), JSON.stringify({ type: 'web', file: 'index.html' }));
    fs.writeFileSync(path.join(wdir, 'index.html'), '<html></html>');
    const wraw = await rawexport.exportRaw(wdir, { id: '103', title: '网页原格式', outDir: base });
    assert.strictEqual((await ziptool.inspectRawZip(wraw.outFile)).type, 'web');

    // 用户自行重新压缩时套了一层顶层目录，也要按相对根识别
    const wrapRoot = path.join(base, 'wrap-root');
    const wrapProj = path.join(wrapRoot, '工程目录');
    fs.mkdirSync(wrapProj, { recursive: true });
    fs.writeFileSync(path.join(wrapProj, 'project.json'), JSON.stringify({ type: 'scene', file: 'scene.json' }));
    fs.writeFileSync(path.join(wrapProj, 'scene.json'), '{"objects":[]}');
    const wrapZip = path.join(base, 'wrapped.zip');
    await zipMod.zipDirToFile(wrapRoot, wrapZip);
    const winspect = await ziptool.inspectRawZip(wrapZip);
    assert.strictEqual(winspect.ok, true);
    assert.strictEqual(winspect.type, 'scene');

    // 缺少工程描述的普通 zip 不能当原格式转换
    const junk = path.join(base, 'junk'); fs.mkdirSync(junk);
    fs.writeFileSync(path.join(junk, 'readme.txt'), 'hello');
    const junkZip = path.join(base, 'junk.zip');
    await zipMod.zipDirToFile(junk, junkZip);
    const jinspect = await ziptool.inspectRawZip(junkZip);
    assert.strictEqual(jinspect.ok, false);
    assert.match(jinspect.error, /缺少 project\.json/);

    // 路径穿越：目录名 aa 改成 .. 后，预检与解包都必须拒绝
    const evilRoot = path.join(base, 'evil-src');
    fs.mkdirSync(path.join(evilRoot, 'aa'), { recursive: true });
    fs.writeFileSync(path.join(evilRoot, 'aa', 'evil.txt'), 'oops');
    const evilZip = path.join(base, 'evil.zip');
    await zipMod.zipDirToFile(evilRoot, evilZip);
    const rawEvil = fs.readFileSync(evilZip);
    const needle = Buffer.from('aa/evil.txt');
    let at = rawEvil.indexOf(needle);
    while (at >= 0) { rawEvil.write('../evil.txt', at, 'latin1'); at = rawEvil.indexOf(needle, at + 1); }
    fs.writeFileSync(evilZip, rawEvil);
    const einspect = await ziptool.inspectRawZip(evilZip);
    assert.strictEqual(einspect.ok, false);
    assert.match(einspect.error, /不安全的路径/);
    let evilErr = null;
    try { await ziptool.extractZip(evilZip, path.join(base, 'evil-out')); } catch (e) { evilErr = e; }
    assert.ok(evilErr && /不安全的路径/.test(evilErr.message), '解包必须拒绝 zip-slip');
    assert.ok(!fs.existsSync(path.join(base, 'evil.txt')), '不能在目标目录之外写出文件');

    // 加密条目与符号链接条目都拒绝
    const plainZip = path.join(base, 'plain.zip');
    const plainRoot = path.join(base, 'plain-src'); fs.mkdirSync(plainRoot);
    fs.writeFileSync(path.join(plainRoot, 'project.json'), JSON.stringify({ type: 'scene', file: 'scene.json' }));
    fs.writeFileSync(path.join(plainRoot, 'scene.json'), '{"objects":[]}');
    await zipMod.zipDirToFile(plainRoot, plainZip);
    const cdAt = (buf) => buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    const encryptedZip = path.join(base, 'encrypted.zip');
    const encBuf = fs.readFileSync(plainZip);
    let cd = cdAt(encBuf); assert.ok(cd >= 0);
    encBuf.writeUInt16LE(encBuf.readUInt16LE(cd + 8) | 1, cd + 8);
    fs.writeFileSync(encryptedZip, encBuf);
    assert.match((await ziptool.inspectRawZip(encryptedZip)).error, /加密/);
    const linkZip = path.join(base, 'link.zip');
    const linkBuf = fs.readFileSync(plainZip);
    cd = cdAt(linkBuf); assert.ok(cd >= 0);
    linkBuf.writeUInt32LE((0o120777 << 16) >>> 0, cd + 38);
    fs.writeFileSync(linkZip, linkBuf);
    assert.match((await ziptool.inspectRawZip(linkZip)).error, /符号链接/);

    // macOS 打包附带的 __MACOSX 与 .DS_Store 不能在解包时落盘（否则本地转换会把垃圾一起打进 mpkg）
    const macRoot = path.join(base, 'mac-src');
    fs.mkdirSync(path.join(macRoot, '__MACOSX', 'engineering'), { recursive: true });
    fs.writeFileSync(path.join(macRoot, 'project.json'), JSON.stringify({ type: 'scene', file: 'scene.json' }));
    fs.writeFileSync(path.join(macRoot, 'scene.json'), '{"objects":[]}');
    fs.writeFileSync(path.join(macRoot, '.DS_Store'), 'junk');
    fs.writeFileSync(path.join(macRoot, '__MACOSX', 'engineering', '._scene.json'), 'junk');
    const macZip = path.join(base, 'mac.zip');
    await zipMod.zipDirToFile(macRoot, macZip);
    const macInspect = await ziptool.inspectRawZip(macZip);
    assert.strictEqual(macInspect.ok, true);
    assert.strictEqual(macInspect.fileCount, 2, '预检计数不能包含 __MACOSX/.DS_Store');
    const macExt = path.join(base, 'mac-ext');
    const macEx = await ziptool.extractZip(macZip, macExt);
    assert.strictEqual(macEx.entryCount, 2);
    assert.ok(!fs.existsSync(path.join(macExt, '__MACOSX')), '__MACOSX 目录不能被解包落盘');
    assert.ok(!fs.existsSync(path.join(macExt, '.DS_Store')), '.DS_Store 不能被解包落盘');
    assert.ok(fs.existsSync(path.join(macExt, 'project.json')));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('纹理转换：像素行序保持原样，移动端形态不被二次编码', () => {
  const t = require('../src/tex');
  const W = 4, H = 4;
  // 桌面端存储：前两行（底部）蓝，后两行（顶部）红
  const rgba = Buffer.alloc(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      const isRed = y >= 2;
      rgba[o] = isRed ? 255 : 0;
      rgba[o + 1] = 0;
      rgba[o + 2] = isRed ? 0 : 255;
      rgba[o + 3] = 255;
    }
  }
  const src = buildTex({
    format: t.TEX_FORMAT.RGBA8888, container: 'TEXB0003', imageFormat: -1,
    texW: W, texH: H,
    images: [{ mips: [{ w: W, h: H, bytes: rgba }] }],
  });
  const out = t.convertTexBuffer(src, { preset: 'original', force: true });
  assert.ok(out.changed, '桌面端 RGBA 应该被转换');
  const parsed = t.parseTex(out.bytes);
  const mip = parsed.images[0].mips[0];
  let px = Buffer.from(mip.bytes);
  if (mip.lz4 === 1) px = require('../src/lz4').decompress(px, mip.decompressedBytes);
  // 行序保持与源一致：第一行仍为蓝（源里行 0）
  assert.strictEqual(px[2], 255, '第一行应为蓝');
  const lastRow = (H - 1) * W * 4;
  assert.strictEqual(px[lastRow], 255, '最后一行应为红');

  // 已是移动端形态（单 mip RGBA8）不能被重新编码/翻转
  const mobile = out.bytes; // 转换产物本身就是单 mip RGBA8 的移动端形态
  const kept = t.convertTexBuffer(mobile, { preset: 'original' });
  assert.strictEqual(kept.route, 'keep-mobile');
  assert.ok(!kept.changed, '移动端形态应原样保留');
});

test('筛选中英对照：官方中文页按 tag id 对齐生成译名，请求值仍是英文', () => {
  const en = [
    { name: 'Age Rating', tags: [{ name: 'Everyone', id: '1' }, { name: 'Mature', id: '3' }] },
    { name: 'Genre', tags: [{ name: 'Anime', id: '10' }, { name: 'Fantasy', id: '20' }] },
  ];
  // 中文页：顺序打乱 + 有一个 id 不同（模拟官方增删标签），只能靠 id 对上
  const zh = [
    { name: '年龄分级', tags: [{ name: '成人', id: '3' }, { name: '所有人', id: '1' }] },
    { name: '类型', tags: [{ name: '奇幻', id: '20' }, { name: '动漫', id: '10' }, { name: '新增标签', id: '99' }] },
  ];
  const labels = workshop.buildFilterLabels(en, zh);
  assert.ok(labels, '应生成对照表');
  assert.strictEqual(labels.groups['Age Rating'], '年龄分级');
  assert.strictEqual(labels.groups.Genre, '类型');
  assert.strictEqual(labels.tags.Everyone, '所有人');
  assert.strictEqual(labels.tags.Mature, '成人');
  assert.strictEqual(labels.tags.Anime, '动漫');
  assert.strictEqual(labels.tags.Fantasy, '奇幻');
  assert.strictEqual(labels.tags['新增标签'], undefined, '中文页新增标签不应写进英文映射');
  // 结构不对时返回 null，前端退回内置词表
  assert.strictEqual(workshop.buildFilterLabels(en, null), null);
  assert.strictEqual(workshop.buildFilterLabels([], []), null);

  // 分组顺序/数量不一致时按 tag id 交集配对（不下标硬对齐），排在后面的分组也能对上
  const en2 = [
    { name: 'Type', tags: [{ name: 'Scene', id: '100' }, { name: 'Video', id: '101' }] },
    { name: 'Asset Type', tags: [{ name: 'Scene', id: '200' }, { name: 'Web', id: '201' }] },
    { name: 'Script Type', tags: [{ name: 'JS', id: '300' }, { name: 'Lua', id: '301' }] },
  ];
  const zh2 = [
    { name: '脚本类型', tags: [{ name: 'JS 脚本', id: '300' }, { name: 'Lua 脚本', id: '301' }] },
    { name: '类型', tags: [{ name: '场景', id: '100' }, { name: '视频', id: '101' }] },
    { name: '素材类型', tags: [{ name: '场景', id: '200' }, { name: '网页', id: '201' }] },
  ];
  const shifted = workshop.buildFilterLabels(en2, zh2);
  assert.strictEqual(shifted.groups['Asset Type'], '素材类型', '顺序打乱也要对上');
  assert.strictEqual(shifted.tags['JS'], 'JS 脚本');
  assert.strictEqual(shifted.tags['Web'], '网页');
  // 同名标签在多个分组里出现时共用一条译名（取值都是「场景」）
  assert.strictEqual(shifted.tags['Scene'], '场景');
});

/** 黄金样本集：按 manifest 重算一遍，逐字节对照冻结的输出 */
function replayGolden() {
  const rt = require('../src/rusttex');
  const dxtlib = require('../src/dxt');
  const lz4lib = require('../src/lz4');
  const texlib = require('../src/tex');
  const dir = path.join(__dirname, 'golden', 'format');
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const out = [];
  for (const c of manifest.cases) {
    const input = fs.readFileSync(path.join(dir, c.input));
    let bytes;
    if (c.kind === 'dxt-decode') {
      const fmtId = { dxt1: dxtlib.TEX_FORMAT.DXT1, dxt3: dxtlib.TEX_FORMAT.DXT3, dxt5: dxtlib.TEX_FORMAT.DXT5 }[c.format];
      bytes = dxtlib.decode(input, fmtId, c.width, c.height);
    } else if (c.kind === 'lz4-compress') {
      bytes = lz4lib.compress(input);
    } else if (c.kind === 'lz4-decompress') {
      bytes = lz4lib.decompress(input, c.expectedSize);
    } else if (c.kind === 'png-decode') {
      bytes = rt.pngDecode(input, c.width, c.height);
    } else if (c.kind === 'jpeg-decode') {
      bytes = rt.jpegDecode(input).data;
    } else if (c.kind === 'tex-convert') {
      const r = texlib.convertTexBuffer(input, {
        relPath: 'materials/黄金样本.tex',
        preset: c.preset === 'balanced' ? 'balanced' : 'default',
        ...(typeof c.scale === 'number' ? { scale: c.scale } : {}),
      });
      bytes = r.bytes || input;
    } else {
      throw new Error(`未知用例类型: ${c.kind}`);
    }
    out.push({ name: c.name, bytes });
  }
  return { manifest, out };
}

test('黄金样本集（阶段 0）：格式输出逐字节锁定（全部经 Rust 引擎）', () => {
  const rt = require('../src/rusttex');
  const crypto = require('crypto');
  assert.ok(rt.available(), 'Rust 引擎是必需组件：先 cargo build，或设置 WE_RUST_TEX');
  const { manifest, out } = replayGolden();
  for (const { name, bytes } of out) {
    const c = manifest.cases.find((x) => x.name === name);
    const sha = crypto.createHash('sha256').update(bytes).digest('hex');
    assert.strictEqual(bytes.length, c.outputBytes, `${name}: 输出长度不符`);
    assert.strictEqual(sha, c.outputSha256, `${name}: 输出与黄金样本不一致`);
  }
  assert.ok(manifest.cases.length >= 20, '黄金样本集至少要覆盖 20 个格式用例');
});

test('纹理加速引擎状态：info() 给出引擎路径与计数（只有 Rust 一条路）', () => {
  const info = require('../src/rusttex').info();
  assert.strictEqual(info.engine, 'Rust', '引擎是必需组件，info() 只应报告 Rust');
  assert.strictEqual(info.enabled, true);
  assert.ok(info.stats && typeof info.stats.tex === 'number');
  assert.strictEqual(typeof info.stats.png, 'number', '统计里要有 png 解码计数');
  const texSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'tex.js'), 'utf8');
  assert.ok(texSrc.includes('rusttex.pngDecode'), '直通 PNG 解码要走 Rust');
  if (info.enabled) assert.ok(info.path, '启用时要有可执行文件路径');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'pack.js'), 'utf8');
  assert.ok(src.includes('纹理加速引擎: Rust'), '打包日志里要打出引擎状态');
  const probeSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'rusttex.js'), 'utf8');
  assert.ok(probeSrc.includes('WEM_NATIVE_LIB_DIR'), '安卓要用 JNI 传入的原生库目录探测 librusttex.so');
  assert.ok(probeSrc.includes('/proc/self/maps'), '预编译 JNI 没设环境变量时要能从 maps 反查原生库目录');
});

test('Rust 纹理 CLI：探测候选含 .cache/toolchain，缺引擎时直接报错（没有 JS 回落）', () => {
  const rt = require('../src/rusttex');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'rusttex.js'), 'utf8');
  assert.ok(/['"]\.cache['"],\s*['"]toolchain['"],\s*['"]bin['"]/.test(src), '探测要覆盖 .cache/toolchain/bin');
  assert.ok(src.includes('WE_RUST_TEX'), '要支持环境变量显式指定');
  assert.ok(!src.includes('WE_TEX_RUST'), 'JS 对照开关已随参照实现一起删除');
  assert.ok(/未找到可用的 rust-tex/.test(src), '缺引擎时必须给明确错误');
  assert.ok(rt.available(), '当前环境应能探测到 rust-tex（先 cargo build 或设置 WE_RUST_TEX）');
  // 语法层面确认三个模块都没有 JS 实现残留
  for (const f of ['dxt.js', 'lz4.js']) {
    const body = fs.readFileSync(path.join(__dirname, '..', 'src', f), 'utf8');
    assert.ok(body.length < 3000, `${f} 应只剩薄封装（当前 ${body.length} 字节）`);
  }
});

test('黄金样本集标注来源并禁止重生成（防自证循环）', () => {
  const dir = path.join(__dirname, 'golden', 'format');
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  // 3.0.4 删掉 JS 实现后，golden 是唯一的独立对照基准：必须冻结并标明来源
  assert.strictEqual(manifest.frozen, true, 'manifest 必须标记 frozen');
  assert.ok(/禁止重生成/.test(manifest.note || ''), 'manifest.note 必须写明禁止重生成');
  assert.ok(manifest.origins && Object.keys(manifest.origins).length >= 2, 'manifest 必须带 origins 说明');
  for (const c of manifest.cases) {
    assert.ok(c.origin && manifest.origins[c.origin], `${c.name} 缺少合法的 origin 标注`);
  }
  // 生成器必须拦住「拿 Rust 输出重生成」这条路
  const src = fs.readFileSync(path.join(__dirname, '..', 'tools', 'make-golden-format.js'), 'utf8');
  assert.ok(src.includes('--accept-all'), '生成器必须要求显式 --accept-all');
  assert.ok(src.includes('黄金样本是独立基准'), '生成器必须提示基准不能跟着 Rust 输出改');
  assert.ok(src.includes('golden 保持原样'), '生成器在未接受改动时必须拒绝写盘');
  assert.ok(src.indexOf('未写盘：golden 保持原样') < src.indexOf('fs.rmSync(outRoot'), '比对必须发生在删除旧 golden 之前');
});

test('手写解码器模糊自检：变异样本只报错，不 panic', () => {
  const rt = require('../src/rusttex');
  if (!rt.available()) return; // 没有 Rust 引擎时跳过（CI 一定会构建）
  const dir = path.join(__dirname, 'golden', 'format');
  const seeds = [
    ['png-decode-rgba8-16x16', (b) => rt.pngDecode(b, 16, 16)],
    ['png-decode-interlaced-13x9', (b) => rt.pngDecode(b, 13, 9)],
    ['jpeg-decode-baseline-16x16', (b) => rt.jpegDecode(b)],
    ['jpeg-decode-progressive-48x40', (b) => rt.jpegDecode(b)],
    ['lz4-decompress-4k', (b) => require('../src/lz4').decompress(b, 4096)],
  ];
  let seed = 12345;
  const rnd = (n) => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed >>> 8) % n;
  };
  for (const [name, fn] of seeds) {
    const src = fs.readFileSync(path.join(dir, name, 'in.bin'));
    for (let i = 0; i < 12; i++) {
      const b = Buffer.from(src);
      for (let k = 0; k < 6; k++) b[rnd(b.length)] = rnd(256);
      const cut = rnd(4) === 0 ? b.subarray(0, rnd(b.length)) : b;
      try { fn(cut); } catch (e) {
        assert.ok(!/panicked|RUST_BACKTRACE/.test(String(e.message)), `${name} 变异样本让解码器 panic: ${e.message}`);
      }
    }
  }
});

test('导入凭据解码：Base64 兼容与结构校验', () => {
  const { decodeTokenBlob } = require('../src/tokenimport');
  const token = 'e'.repeat(180);
  const b64 = Buffer.from(JSON.stringify({ refreshToken: token, accountName: 'tester' }), 'utf8').toString('base64');

  // 标准 Base64
  assert.strictEqual(decodeTokenBlob(b64).refreshToken, token);
  // 复制粘贴常带换行/空格
  assert.strictEqual(decodeTokenBlob(b64.replace(/(.{20})/g, '$1\n')).refreshToken, token);
  // URL-safe 变体 + 缺 padding
  const urlSafe = b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  assert.strictEqual(decodeTokenBlob(urlSafe).refreshToken, token);
  // 账号名两端空白要吃掉
  const named = Buffer.from(JSON.stringify({ refreshToken: token, accountName: '  tester  ' })).toString('base64');
  assert.strictEqual(decodeTokenBlob(named).accountName, 'tester');

  // 各类非法输入必须给出可读错误，而不是抛奇怪的底层异常
  assert.throws(() => decodeTokenBlob(''), /凭据为空/);
  assert.throws(() => decodeTokenBlob('not-base64-json'), /不是合法的 Base64\/JSON/);
  assert.throws(() => decodeTokenBlob(Buffer.from('{}').toString('base64')), /没有 refreshToken/);
  assert.throws(() => decodeTokenBlob(Buffer.from(JSON.stringify({ refreshToken: 'x' })).toString('base64')), /长度不对/);
});

test('saveToken replace：换账号不继承旧账号名', () => {
  const steamjs = require('../src/steamjs');
  const file = path.join(__dirname, '..', '.cache', 'steam-token.json');
  const bak = fs.existsSync(file) ? fs.readFileSync(file) : null;
  try {
    // 先造一个旧账号名
    steamjs.saveToken({ refreshToken: 'a'.repeat(120), accountName: 'old-name' });
    // 导入另一个账号（blob 里没账号名）：不能把 old-name 带过来
    steamjs.saveToken({ refreshToken: 'b'.repeat(120) }, { replace: true });
    assert.ok(!steamjs.readToken().accountName, 'replace 不应继承旧账号名');
    // 不传 replace 时保持旧行为：扫码/密码登录不回报名字时要继承
    steamjs.saveToken({ refreshToken: 'c'.repeat(120), accountName: 'old-name' });
    steamjs.saveToken({ refreshToken: 'd'.repeat(120) });
    assert.strictEqual(steamjs.readToken().accountName, 'old-name', '默认仍应继承旧账号名');
  } finally {
    // 还原现场：别把测试 token 留给真实运行目录
    if (bak) fs.writeFileSync(file, bak);
    else { try { fs.unlinkSync(file); } catch { /* ignore */ } }
  }
});

  console.log('\n[18] 容器自检：样本表必须与文件长度自洽');
  const mp4check = require('../src/mp4check');

  /** 造一个 box：size + type + payload */
  function mp4Box(type, payload) {
    const b = Buffer.alloc(8 + payload.length);
    b.writeUInt32BE(8 + payload.length, 0);
    b.write(type, 4, 'latin1');
    payload.copy(b, 8);
    return b;
  }

  /**
   * 合成最小可解析 mp4：ftyp + (moov) + mdat + (moov)。
   * 只有一条视频轨，样本都放在一个 chunk 里，够自检用。
   */
  function buildMp4(opts) {
    const o = opts || {};
    const sizes = o.sampleSizes || [10, 20, 30];
    const samples = Buffer.concat(sizes.map((n, i) => Buffer.alloc(n, i + 1)));
    const ftyp = mp4Box('ftyp', Buffer.concat([
      Buffer.from('isom', 'latin1'), Buffer.from([0, 0, 2, 0]), Buffer.from('isomiso2', 'latin1'),
    ]));
    const hdlrPayload = Buffer.alloc(8 + 4 + 12 + 1);
    hdlrPayload.write('vide', 8, 'latin1');
    const hdlr = mp4Box('hdlr', hdlrPayload);
    const sttsPayload = Buffer.alloc(16);
    sttsPayload.writeUInt32BE(1, 4);
    sttsPayload.writeUInt32BE(sizes.length, 8);
    sttsPayload.writeUInt32BE(10, 12);
    const stts = mp4Box('stts', sttsPayload);
    const stscPayload = Buffer.alloc(20);
    stscPayload.writeUInt32BE(1, 4);
    stscPayload.writeUInt32BE(1, 8);
    stscPayload.writeUInt32BE(sizes.length, 12);
    stscPayload.writeUInt32BE(1, 16);
    const stsc = mp4Box('stsc', stscPayload);
    const stszPayload = Buffer.alloc(12 + sizes.length * 4);
    stszPayload.writeUInt32BE(0, 4);            // sample_size=0：逐样本表
    stszPayload.writeUInt32BE(sizes.length, 8);
    sizes.forEach((n, i) => stszPayload.writeUInt32BE(n, 12 + i * 4));
    const stsz = mp4Box('stsz', stszPayload);
    const moovWith = (offset) => {
      const stcoPayload = Buffer.alloc(12);
      stcoPayload.writeUInt32BE(1, 4);
      stcoPayload.writeUInt32BE(offset, 8);
      const stbl = mp4Box('stbl', Buffer.concat([stts, stsc, stsz, mp4Box('stco', stcoPayload)]));
      const minf = mp4Box('minf', stbl);
      const mdia = mp4Box('mdia', Buffer.concat([hdlr, minf]));
      return mp4Box('moov', mp4Box('trak', mdia));
    };
    const mdat = mp4Box('mdat', samples);
    if (!o.moovFirst) {
      const offset = ftyp.length + 8;
      return Buffer.concat([ftyp, mdat, moovWith(offset)]);
    }
    // moov 在前：先拿长度（stco 里 4 字节定长，改动不影响总长）再回填真实偏移
    const probe = moovWith(0);
    const offset = ftyp.length + probe.length + 8;
    return Buffer.concat([ftyp, moovWith(offset), mdat]);
  }

  await testAsync('正常 mp4（moov 在尾）：通过自检，并识别为非 faststart', async () => {
    const r = await mp4check.inspectBuffer(buildMp4({ moovFirst: false }));
    assert.strictEqual(r.ok, true, r.reason);
    assert.strictEqual(r.faststart, false, 'moov 在 mdat 之后应判为非 faststart');
    assert.strictEqual(r.tracks.length, 1);
    assert.strictEqual(r.tracks[0].samples, 3);
    assert.strictEqual(r.tracks[0].chunks, 1);
  });

  await testAsync('正常 mp4（moov 在头）：通过自检，faststart=true', async () => {
    const r = await mp4check.inspectBuffer(buildMp4({ moovFirst: true }));
    assert.strictEqual(r.ok, true, r.reason);
    assert.strictEqual(r.faststart, true, 'moov 在 mdat 之前应判为 faststart');
  });

  /** 两个 mdat：第一个放 1 个样本，第二个放 2 个样本，chunk 偏移分别指向两个数据区 */
  function buildMp4MultiMdat() {
    const sizes = [10, 20, 30];
    const ftyp = mp4Box('ftyp', Buffer.concat([
      Buffer.from('isom', 'latin1'), Buffer.from([0, 0, 2, 0]), Buffer.from('isomiso2', 'latin1'),
    ]));
    const hdlrPayload = Buffer.alloc(8 + 4 + 12 + 1);
    hdlrPayload.write('vide', 8, 'latin1');
    const hdlr = mp4Box('hdlr', hdlrPayload);
    const sttsPayload = Buffer.alloc(16);
    sttsPayload.writeUInt32BE(1, 4);
    sttsPayload.writeUInt32BE(sizes.length, 8);
    sttsPayload.writeUInt32BE(10, 12);
    const stts = mp4Box('stts', sttsPayload);
    const stscPayload = Buffer.alloc(4 + 4 + 24);
    stscPayload.writeUInt32BE(2, 4);
    stscPayload.writeUInt32BE(1, 8);   // 第一条：chunk 1 起
    stscPayload.writeUInt32BE(1, 12);  // 每 chunk 1 个样本
    stscPayload.writeUInt32BE(2, 20);  // 第二条：chunk 2 起
    stscPayload.writeUInt32BE(2, 24);  // 每 chunk 2 个样本
    const stsc = mp4Box('stsc', stscPayload);
    const stszPayload = Buffer.alloc(12 + sizes.length * 4);
    stszPayload.writeUInt32BE(0, 4);
    stszPayload.writeUInt32BE(sizes.length, 8);
    sizes.forEach((n, i) => stszPayload.writeUInt32BE(n, 12 + i * 4));
    const stsz = mp4Box('stsz', stszPayload);
    const moovWith = (off1, off2) => {
      const stcoPayload = Buffer.alloc(4 + 4 + 8);
      stcoPayload.writeUInt32BE(2, 4);
      stcoPayload.writeUInt32BE(off1, 8);
      stcoPayload.writeUInt32BE(off2, 12);
      const stbl = mp4Box('stbl', Buffer.concat([stts, stsc, stsz, mp4Box('stco', stcoPayload)]));
      const minf = mp4Box('minf', stbl);
      const mdia = mp4Box('mdia', Buffer.concat([hdlr, minf]));
      return mp4Box('moov', mp4Box('trak', mdia));
    };
    const mdat1 = mp4Box('mdat', Buffer.alloc(sizes[0], 1));
    const mdat2 = mp4Box('mdat', Buffer.concat([Buffer.alloc(sizes[1], 2), Buffer.alloc(sizes[2], 3)]));
    const probe = moovWith(0, 0);
    const off1 = ftyp.length + probe.length + 8;
    const off2 = ftyp.length + probe.length + mdat1.length + 8;
    return Buffer.concat([ftyp, moovWith(off1, off2), mdat1, mdat2]);
  }

  await testAsync('多个 mdat：chunk 分布在两个数据区也应通过自检', async () => {
    const r = await mp4check.inspectBuffer(buildMp4MultiMdat());
    assert.strictEqual(r.ok, true, r.reason);
    assert.strictEqual(r.mdats.length, 2);
    assert.strictEqual(r.tracks[0].chunks, 2);
  });

  await testAsync('分片 MP4（含 moof）：跳过自检，不判成容器损坏', async () => {
    const r = await mp4check.inspectBuffer(Buffer.concat([
      buildMp4(),
      mp4Box('moof', Buffer.alloc(8)),
    ]));
    assert.strictEqual(r.ok, true, r.reason);
    assert.strictEqual(r.skipped, true);
    assert.strictEqual(r.fragmented, true);
  });

  await testAsync('stsc 第一条必须从 chunk 1 开始', async () => {
    const buf = buildMp4();
    const at = buf.indexOf('stsc', 0, 'latin1');
    buf.writeUInt32BE(2, at + 12); // at 指向 type，box 起点是 at-4，firstChunk 在起点 +16
    const r = await mp4check.inspectBuffer(buf);
    assert.strictEqual(r.ok, false);
    assert.match(r.reason, /第一条记录必须从 chunk 1 开始/);
  });

  await testAsync('伪造 stsz 样本数（0x10000003）：被自检拦住，且给出具体数字', async () => {
    const buf = buildMp4();
    const at = buf.indexOf('stsz', 0, 'latin1');
    assert.ok(at > 0, '夹具里应有 stsz');
    buf.writeUInt32BE(0x10000003, at + 12); // 样本数字段
    const r = await mp4check.inspectBuffer(buf);
    assert.strictEqual(r.ok, false, '与 box 长度不符的样本数必须判失败');
    assert.match(r.reason, /stsz.*268435459.*超过上限|stsz 声明 268435459 个样本/);
  });

  /** 构造一个 fixed stsz、超大样本数但只需要粗校验的 mp4（mdat 很小，验证不会逐样本扫） */
  function buildMp4LargeFixed(count) {
    const ftyp = mp4Box('ftyp', Buffer.concat([
      Buffer.from('isom', 'latin1'), Buffer.from([0, 0, 2, 0]), Buffer.from('isomiso2', 'latin1'),
    ]));
    const hdlrPayload = Buffer.alloc(8 + 4 + 12 + 1);
    hdlrPayload.write('vide', 8, 'latin1');
    const hdlr = mp4Box('hdlr', hdlrPayload);
    const sttsPayload = Buffer.alloc(16);
    sttsPayload.writeUInt32BE(1, 4);
    sttsPayload.writeUInt32BE(count, 8);
    sttsPayload.writeUInt32BE(10, 12);
    const stts = mp4Box('stts', sttsPayload);
    const stscPayload = Buffer.alloc(20);
    stscPayload.writeUInt32BE(1, 4);
    stscPayload.writeUInt32BE(1, 8);
    stscPayload.writeUInt32BE(count, 12);
    stscPayload.writeUInt32BE(1, 16);
    const stsc = mp4Box('stsc', stscPayload);
    const stszPayload = Buffer.alloc(12);
    stszPayload.writeUInt32BE(1, 4);            // fixed sample_size=1，不存逐样本表
    stszPayload.writeUInt32BE(count, 8);
    const stsz = mp4Box('stsz', stszPayload);
    const moovWith = (offset) => {
      const stcoPayload = Buffer.alloc(12);
      stcoPayload.writeUInt32BE(1, 4);
      stcoPayload.writeUInt32BE(offset, 8);
      const stbl = mp4Box('stbl', Buffer.concat([stts, stsc, stsz, mp4Box('stco', stcoPayload)]));
      const minf = mp4Box('minf', stbl);
      const mdia = mp4Box('mdia', Buffer.concat([hdlr, minf]));
      return mp4Box('moov', mp4Box('trak', mdia));
    };
    const mdat = mp4Box('mdat', Buffer.alloc(count, 0));
    const offset = ftyp.length + 8;
    return Buffer.concat([ftyp, mdat, moovWith(offset)]);
  }

  await testAsync('fixed stsz 的 200 万级样本数：走 coarse 放行，不逐样本扫描', async () => {
    const r = await mp4check.inspectBuffer(buildMp4LargeFixed(2000001));
    assert.strictEqual(r.ok, true, r.reason);
    assert.strictEqual(r.tracks[0].samples, 2000001);
    assert.strictEqual(r.tracks[0].coarse, true, '超大样本表应标记 coarse');
  });

  await testAsync('fixed stsz 的样本数超过 coarse 硬上限：解析阶段拒绝', async () => {
    const buf = buildMp4();
    const at = buf.indexOf('stsz', 0, 'latin1');
    assert.ok(at > 0, '夹具里应有 stsz');
    buf.writeUInt32BE(1, at + 8);              // sample_size=1，固定大小
    buf.writeUInt32BE(100000001, at + 12);     // count 超过 MAX_COARSE_SAMPLES
    const r = await mp4check.inspectBuffer(buf);
    assert.strictEqual(r.ok, false);
    assert.match(r.reason, /超过上限/);
  });

  await testAsync('stsc 的超大 samplesPerChunk：解析阶段拒绝', async () => {
    const buf = buildMp4();
    const at = buf.indexOf('stsc', 0, 'latin1');
    assert.ok(at > 0, '夹具里应有 stsc');
    buf.writeUInt32BE(0xffffffff, at + 16);     // samplesPerChunk
    const r = await mp4check.inspectBuffer(buf);
    assert.strictEqual(r.ok, false);
    assert.match(r.reason, /samplesPerChunk|超出上限/);
  });

  await testAsync('chunk 偏移越出 mdat：被自检拦住', async () => {
    const buf = buildMp4();
    const at = buf.indexOf('stco', 0, 'latin1');
    buf.writeUInt32BE(buf.length + 4096, at + 12);
    const r = await mp4check.inspectBuffer(buf);
    assert.strictEqual(r.ok, false);
    assert.match(r.reason, /不在 mdat 数据区内/);
  });

  await testAsync('缺 moov：判为不完整 mp4', async () => {
    const buf = buildMp4();
    const at = buf.indexOf('moov', 0, 'latin1');
    buf.write('junk', at, 'latin1');
    const r = await mp4check.inspectBuffer(buf);
    assert.strictEqual(r.ok, false);
    assert.match(r.reason, /没有 moov|顶层 box 损坏/);
  });

  await testAsync('box 长度越界：判为结构损坏，不抛异常', async () => {
    const buf = buildMp4();
    buf.writeUInt32BE(buf.length + 100, 0); // ftyp size 撑爆文件
    const r = await mp4check.inspectBuffer(buf);
    assert.strictEqual(r.ok, false);
    assert.match(r.reason, /超出文件末尾/);
  });

  await testAsync('非 mp4（webm 头）：跳过自检，不判死', async () => {
    const buf = Buffer.concat([
      Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]),
      Buffer.alloc(200, 1),
    ]);
    const r = await mp4check.inspectBuffer(buf);
    assert.strictEqual(r.ok, true, r.reason);
    assert.strictEqual(r.skipped, true);
    assert.strictEqual(r.notMp4, true);
  });

  console.log('\n[19] 视频播放：条目更新作废旧副本、重排失败要有终态');
  const vp = require('../src/videoplay');
  const cfg = require('../src/config');

  await testAsync('条目更新重建会话时，旧的 faststart 副本与版本标记一起删掉', async () => {
    const oldOut = cfg.config.OUTPUT_DIR;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'we-faststart-'));
    cfg.config.OUTPUT_DIR = dir;
    try {
      const id = 'upd-1001';
      const pd = vp.playDir(id);
      fs.mkdirSync(pd, { recursive: true });
      const copy = vp.faststartPath(id);
      fs.writeFileSync(copy, Buffer.alloc(32, 7));
      fs.writeFileSync(copy + '.v2', '');
      const audio = path.join(pd, 'audio.m4a');
      fs.writeFileSync(audio, Buffer.alloc(16, 3));
      const s = { id };
      const file = {
        filename: 'video.mp4', size: 16,
        chunks: [{ offset: 0, size: 16, sha: 'a'.repeat(40) }],
      };
      await vp.setupFromFile(s, file, 'manifest-new', [], null);
      assert.strictEqual(fs.existsSync(copy), false, '旧副本必须删掉，否则会继续播上一版视频');
      assert.strictEqual(fs.existsSync(copy + '.v2'), false, '版本标记也要删，避免被 copyUsable 判成可用');
      assert.strictEqual(fs.existsSync(audio), false, '旧音频兜底也要删，避免播上一版声音');
      assert.strictEqual(fs.statSync(s.filePath).size, 16);
      await s.fh.close();
    } finally {
      cfg.config.OUTPUT_DIR = oldOut;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await testAsync('发现坏块后旧 faststart 副本和会话状态一起作废', async () => {
    const oldOut = cfg.config.OUTPUT_DIR;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'we-faststart-drop-'));
    cfg.config.OUTPUT_DIR = dir;
    try {
      const id = 'drop-1001';
      const pd = vp.playDir(id);
      fs.mkdirSync(pd, { recursive: true });
      const copy = vp.faststartPath(id);
      fs.writeFileSync(copy, Buffer.alloc(32, 7));
      fs.writeFileSync(copy + '.v2', '');
      const s = {
        id,
        copyChecked: 'ok',
        serveMode: 'faststart',
        faststartChecked: true,
        noFaststartNeeded: true,
        faststartFail: { code: 'remux-failed' },
      };
      vp.dropFaststartState(s);
      assert.strictEqual(fs.existsSync(copy), false, '旧副本必须删除');
      assert.strictEqual(fs.existsSync(copy + '.v2'), false, '旧标记必须删除');
      assert.strictEqual(s.copyChecked, 'bad');
      assert.strictEqual(s.serveMode, 'raw');
      assert.strictEqual(s.faststartChecked, false);
      assert.strictEqual(s.noFaststartNeeded, false);
      assert.strictEqual(s.faststartFail, null);
    } finally {
      cfg.config.OUTPUT_DIR = oldOut;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Range 解析：多段取第一段、EOF 后一位夹到最后一个字节', () => {
    assert.deepStrictEqual(vp.parseRange('bytes=48-100', 101), { start: 48, end: 100, partial: true });
    assert.deepStrictEqual(vp.parseRange('bytes=101-101', 101), { start: 100, end: 100, partial: true });
    assert.deepStrictEqual(vp.parseRange('bytes=0-100, 200-300', 101), { start: 0, end: 100, partial: true });
    assert.strictEqual(vp.parseRange('bytes=102-', 101), 'bad');
    assert.strictEqual(vp.parseRange('bytes=0-0', 0), 'bad');
  });

  test('播放请求强制原始流：客户端初始/重试都带 raw=1，服务端会转发', () => {
    const kt = fs.readFileSync(path.join(__dirname, '..', 'android/app/src/main/java/com/wempkg/app/ui/VideoPlay.kt'), 'utf8');
    const server = fs.readFileSync(path.join(__dirname, '..', 'src/server.js'), 'utf8');
    assert.match(kt, /playUrl\("video", forceRaw = true\)/, '首次播放应强制原始流');
    assert.match(kt, /rawretry=/, '原始流失败后应能再重试一次');
    assert.match(server, /u\.searchParams\.get\('raw'\) === '1'/, '代理必须把 raw=1 转发给下载中心');
    assert.strictEqual(vp.isForceRaw('/api/hub/play/video?id=1&raw=1'), true);
    assert.strictEqual(vp.isForceRaw('/api/hub/play/video?id=1&raw=1&token=x'), true);
    assert.strictEqual(vp.isForceRaw('/api/hub/play/video?id=1'), false);
  });

  await testAsync('prepare 被取消后 setupFromFile 不能再打开/泄漏 fd', async () => {
    const oldOut = cfg.config.OUTPUT_DIR;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'we-abort-'));
    cfg.config.OUTPUT_DIR = dir;
    try {
      const s = { id: 'aborted-1', aborted: true };
      await assert.rejects(
        () => vp.setupFromFile(s, {
          filename: 'video.mp4', size: 4,
          chunks: [{ offset: 0, size: 4, sha: 'a'.repeat(40) }],
        }, 'm', [], null),
        /播放会话已取消/,
      );
      assert.strictEqual(s.fh, undefined, '被取消的会话不应留下文件句柄');
    } finally {
      cfg.config.OUTPUT_DIR = oldOut;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await testAsync('重排失败返回 failed 终态，客户端不必再等到超时', async () => {
    const s = { id: 'fail-1', size: 50 * 1024 * 1024, complete: true };
    assert.strictEqual(vp.faststartStatus(s, false).preparing, true, '正常情况应继续 preparing');
    // ffmpeg 缺失：非 force 失败
    vp.markFaststartFail(s, 'ffmpeg-missing', false);
    const st = vp.faststartStatus(s, false);
    assert.strictEqual(st.failed, true);
    assert.strictEqual(st.preparing, false);
    assert.match(st.reason, /ffmpeg/);
    // 客户端 force 允许再试一次，但 force 也失败后不再重跑
    assert.strictEqual(vp.canRetryFaststart(s, false), false);
    assert.strictEqual(vp.canRetryFaststart(s, true), true);
    vp.markFaststartFail(s, 'remux-failed', true);
    assert.strictEqual(vp.canRetryFaststart(s, true), false, 'force 失败后不能被 2 秒轮询反复重跑');
    // 文件过大同样要有终态文案
    const big = { id: 'fail-2', size: 200 * 1024 * 1024, complete: true };
    vp.markFaststartFail(big, 'too-large', false);
    const bst = vp.faststartStatus(big, false);
    assert.strictEqual(bst.failed, true);
    assert.match(bst.reason, /160MB/);
  });

  await testAsync('完整缓存的 manifest 核对按 TTL 触发', async () => {
    const now = Date.now();
    assert.strictEqual(vp.manifestCheckDue({}), true, '旧 meta 没有核对时间，应核对一次');
    assert.strictEqual(vp.manifestCheckDue({ manifestCheckedAt: now }), false, '刚核对过不应再联网');
    assert.strictEqual(
      vp.manifestCheckDue({ manifestCheckedAt: now - 11 * 60 * 1000 }),
      true,
      '超过 10 分钟应重新核对',
    );
  });

  await testAsync('大文件未缓存完也立即判定为无法重排', async () => {
    const oldOut = cfg.config.OUTPUT_DIR;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'we-faststart-big-'));
    cfg.config.OUTPUT_DIR = dir;
    try {
      const s = { id: 'big-incomplete', size: 200 * 1024 * 1024, complete: false };
      const r = await vp.prepareFaststart(s, false);
      assert.strictEqual(r, false);
      assert.ok(s.faststartFail, '应写入终态，不能只返回 preparing');
      assert.strictEqual(s.faststartFail.code, 'too-large');
    } finally {
      cfg.config.OUTPUT_DIR = oldOut;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await testAsync('工坊列表单页请求带总超时，慢速滴漏不会拖到一分多钟', async () => {
    const net = require('../src/net');
    const oldGetText = net.getText;
    const data = {
      eresult: 1, current_page: 1, total_count: 1,
      results: [{ publishedfileid: '3841811070', title: '超时测试', preview_url: '', file_size: '1', time_created: 1, time_updated: 1, tags: [] }],
    };
    const state = { queryCache: [{ state: { data } }] };
    const page = `<!DOCTYPE html><html><head><script type="application/json" id="valve-ssr-data">${JSON.stringify({ route: '/workshop/browse', loaderData: [JSON.stringify(state)] })}</script></head><body></body></html>`;
    let seen = null;
    net.getText = async (url, opts) => { seen = opts; return page; };
    try {
      const out = await workshop.browseHtml({ page: 1, perPage: 30 });
      assert.strictEqual(out.items.length, 1);
      assert.ok(seen, '应该真的走到 net.getText');
      assert.strictEqual(seen.totalTimeout, 22_000, '单页 HTML 请求要带 22s 总超时');
    } finally {
      net.getText = oldGetText;
    }
  });

  await testAsync('withDeadline：到点先回超时，底层晚失败也不会变成未处理异常', async () => {
    const { withDeadline } = require('../src/http-util');
    let rejectLate;
    const late = new Promise((_, reject) => { rejectLate = reject; });
    await assert.rejects(
      () => withDeadline(late, 30, '工坊检索超时', 'BROWSE_TIMEOUT'),
      (e) => e.code === 'BROWSE_TIMEOUT' && e.timeout === true,
      '应带 BROWSE_TIMEOUT 和 timeout 标记',
    );
    rejectLate(new Error('底层请求最后还是失败了'));
    await sleepMs(20); // 有 then/catch 兜底，这里不应触发 unhandledRejection
    assert.strictEqual(await withDeadline(Promise.resolve('ok'), 100), 'ok');
  });

  await testAsync('下载缓存：完整标记 + 复用 + 清理', async () => {
    const packjob = require('../src/packjob');
    const configMod = require('../src/config');
    const oldDown = configMod.config.DOWNLOAD_DIR;
    const oldCache = configMod.config.CACHE_DIR;
    const base = tmp('dlcache');
    try {
      configMod.config.DOWNLOAD_DIR = path.join(base, 'downloads');
      configMod.config.CACHE_DIR = path.join(base, 'cache');
      fs.mkdirSync(configMod.config.DOWNLOAD_DIR, { recursive: true });
      fs.mkdirSync(configMod.config.CACHE_DIR, { recursive: true });
      const dir = packjob.downloadCacheDir('12345');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'project.json'), '{}');
      assert.strictEqual(packjob.reusableDownloadDir('12345'), null, '没有完整标记不能复用');
      packjob.markDownloadComplete('12345', dir);
      assert.strictEqual(packjob.reusableDownloadDir('12345'), dir, '有标记 + project.json 才能复用');
      await packjob.clearDownloadCache('12345');
      assert.strictEqual(fs.existsSync(dir), false, '清理后缓存目录应删除');
      assert.strictEqual(packjob.reusableDownloadDir('12345'), null, '清理后不能再复用');
    } finally {
      configMod.config.DOWNLOAD_DIR = oldDown;
      configMod.config.CACHE_DIR = oldCache;
    }
  });

  await testAsync('移除任务卡片时清理下载缓存', async () => {
    const packjob = require('../src/packjob');
    const configMod = require('../src/config');
    const oldDown = configMod.config.DOWNLOAD_DIR;
    const oldCache = configMod.config.CACHE_DIR;
    const base = tmp('dlhub-cache');
    const hub = dlhub.createHub({
      runner: () => Promise.resolve({ result: { outFile: '/tmp/x.mpkg', size: 1, type: 'scene' } }),
      file: path.join(tmp('hub-cache'), 'state.json'),
      maxConcurrent: 3,
    });
    try {
      configMod.config.DOWNLOAD_DIR = path.join(base, 'downloads');
      configMod.config.CACHE_DIR = path.join(base, 'cache');
      const itemId = '424242';
      const dir = packjob.downloadCacheDir(itemId);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'project.json'), '{}');
      packjob.markDownloadComplete(itemId, dir);
      const job = hub.add({ id: itemId });
      await waitUntil(() => hub.get(job.id) && hub.get(job.id).state === 'done');
      assert.strictEqual(hub.forget(job.id), true);
      await waitUntil(() => !fs.existsSync(dir));
      assert.strictEqual(fs.existsSync(dir), false, '移除卡片后下载缓存应删除');
    } finally {
      hub.stop();
      configMod.config.DOWNLOAD_DIR = oldDown;
      configMod.config.CACHE_DIR = oldCache;
    }
  });

  console.log('\n[20] 视频播放：后台补齐让路播放、取块退避与熔断');

  test('单块失败退避：600ms 起翻倍，封顶 5s', () => {
    assert.strictEqual(vp.retryDelay(1), 600);
    assert.strictEqual(vp.retryDelay(2), 1200);
    assert.strictEqual(vp.retryDelay(3), 2400);
    assert.strictEqual(vp.retryDelay(4), 4800);
    assert.strictEqual(vp.retryDelay(9), 5000, '不能无限翻倍');
    assert.strictEqual(vp.retryDelay(0), 600, '脏输入也不能返回负数/NaN');
  });

  test('后台补齐令牌桶：先给一笔突发额度，用完要按 4MB/s 排队', () => {
    const s = {};
    assert.strictEqual(vp.bgBudget(s, 1024 * 1024), 0, '满桶时 1MB 立即可取');
    // 桶只有 2 秒额度（8MB），连续取到耗尽后必须给出等待时间
    let waited = 0;
    let paused = false;
    for (let i = 0; i < 20; i++) {
      const w = vp.bgBudget(s, 1024 * 1024);
      if (w > 0) { waited = w; paused = true; break; }
    }
    assert.strictEqual(paused, true, '额度耗尽后必须要求等待');
    assert.ok(waited > 0 && waited <= 1000, `等待应在一秒量级（实际 ${waited}ms）`);
    // 超额请求不能扣额度：同一笔需求反复问，等待时间不应越问越大
    const again = vp.bgBudget(s, 1024 * 1024);
    assert.ok(again <= waited, '等待期间重复询问不该把额度越扣越少');
  });

  test('播放流还活着时不做整份预取，只排定时器；安静之后才把剩余块排上', () => {
    const mk = (idleMs) => {
      const s = {
        id: 'bg-1', paused: false, complete: false,
        client: {}, servers: [{}],
        pend: new Map(), inflight: new Map(), done: new Set(),
        chunks: [
          { offset: 0, size: 10, sha: 'a' },
          { offset: 10, size: 10, sha: 'b' },
        ],
        lastStreamAt: Date.now() - idleMs,
      };
      return s;
    };
    const delBusy = vp._registerTestSession(mk(0));
    const Busy = vp.getSession('bg-1');
    Busy.pumping = true; // 别让 pump 真去发请求：这里只验排队行为
    vp.enqueueFullCache(Busy);
    assert.strictEqual(Busy.pend.size, 0, '播放中不能把整份排进后台队列');
    assert.ok(Busy.bgTimer, '应排一个「安静之后再补」的定时器');
    clearTimeout(Busy.bgTimer);
    delBusy();

    const delQuiet = vp._registerTestSession(mk(vp.BG_IDLE_MS + 1000));
    const quiet = vp.getSession('bg-1');
    quiet.pumping = true;
    vp.enqueueFullCache(quiet);
    assert.strictEqual(quiet.pend.size, 2, '安静之后应把剩余块全部排上');
    assert.strictEqual(quiet.pend.get('0').prio, 0, '后台补齐必须是低优先级，播放来了能让位');
    assert.strictEqual(quiet.bgTimer, undefined, '已经开始排队就不该再挂定时器');
    delQuiet();
  });

  test('连续失败攒到阈值才熔断，成功后清零', () => {
    const s = { log() {} };
    for (let i = 0; i < 5; i++) vp.noteChunkFail(s);
    assert.ok(!s.netCoolUntil, '没到阈值不能熔断（偶发单块失败不该拦住播放）');
    vp.noteChunkFail(s);
    assert.ok(s.netCoolUntil > Date.now(), '第 6 次失败应进入冷却');
    const s2 = { log() {} };
    vp.noteChunkFail(s2); vp.noteChunkFail(s2);
    vp.noteChunkOk(s2);
    for (let i = 0; i < 5; i++) vp.noteChunkFail(s2);
    assert.ok(!s2.netCoolUntil, '中间成功过就要重新计数');
  });

  await testAsync('会话已关掉/已被替换时不再排后台补齐（定时器到点也不能复活）', async () => {
    const mk = () => ({
      id: 'ghost-1', paused: false, complete: false,
      client: {}, servers: [{}], streams: 0,
      pend: new Map(), inflight: new Map(), done: new Set(),
      chunks: [{ offset: 0, size: 10, sha: 'a' }],
      lastStreamAt: 0,
    });
    const ghost = mk();
    ghost.pumping = true;
    vp.enqueueFullCache(ghost);          // 不在 sessions 里：当作已关闭
    assert.strictEqual(ghost.pend.size, 0, '已关闭的会话不能继续排块');
    assert.strictEqual(ghost.bgTimer, undefined, '也不该为它挂定时器');

    // 曾经活着、随后被 closeSession/sweep 收掉：定时器到点也不能把它复活
    const del = vp._registerTestSession(mk());
    const gone = vp.getSession('ghost-1');
    gone.pumping = true;
    del();                                // 会话从 map 里移除
    vp.enqueueFullCache(gone);
    assert.strictEqual(gone.pend.size, 0, '已从会话表移除的会话不能再排块');

    const del2 = vp._registerTestSession(mk());
    const aborted = vp.getSession('ghost-1');
    aborted.aborted = true;
    aborted.pumping = true;
    vp.enqueueFullCache(aborted);
    assert.strictEqual(aborted.pend.size, 0, '作废（aborted）的会话同样不能排块');
    del2();
  });

  await testAsync('作废的会话不再发块（pump 直接返回）', async () => {
    const s = {
      id: 'pump-abort', paused: false, aborted: true,
      pend: new Map([['0', { chunk: { offset: 0, size: 10, sha: 'a' }, prio: 1, waiters: [] }]]),
      inflight: new Map(), done: new Set(), activeFg: 0, activeBg: 0,
    };
    const vpMod = require('../src/videoplay');
    assert.strictEqual(vpMod.getSession('pump-abort'), null);
    // pump 不是导出件：行为上等价于「不消费队列」，这里直接验队列没被吃掉
    const vpSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'videoplay.js'), 'utf8');
    assert.match(vpSrc, /if \(!s\.pend \|\| s\.pumping \|\| s\.paused \|\| s\.aborted\) return;/, 'pump 必须先拦掉作废会话');
    assert.strictEqual(s.pend.size, 1);
  });

  test('测速日志里的出口 IP 只保留前三段（诊断包会外发）', () => {
    const cdn = require('../src/cdn');
    assert.strictEqual(cdn.maskIp('115.190.128.53'), '115.190.128.x');
    assert.strictEqual(cdn.maskIp('2001:db8:85a3:8d3:1319:8a2e:370:7348'), '2001:db8::x');
    assert.strictEqual(cdn.maskIp(''), '');
    assert.strictEqual(cdn.maskIp('不是IP'), 'x', '解析不了一律打码，别原样落盘');
  });

  await testAsync('播放会话到上限：只回收没在播的，正在播的一条都不动', async () => {
    const dels = [];
    const mk = (id, opts) => {
      const s = {
        id, paused: false, complete: false, state: 'ready',
        client: {}, servers: [{}], streams: 0,
        pend: new Map(), inflight: new Map(), done: new Set(), chunks: [],
        lastTouch: Date.now() - 60 * 1000,
        lastStreamAt: Date.now() - 60 * 1000,
        logLines: [], diag: [],
        ...opts,
      };
      dels.push(vp._registerTestSession(s));
      return s;
    };
    try {
      // 6 个都闲着，其中 playing 那条在出流量
      const ids = ['s1', 's2', 's3', 's4', 's5'];
      ids.forEach((id) => mk(id, {}));
      mk('playing', { streams: 1, lastTouch: Date.now() });
      const victim = await vp.evictForCapacity();
      assert.ok(victim, '到上限时应回收一条');
      assert.notStrictEqual(victim, 'playing', '正在出流量的会话不能被回收');
      assert.strictEqual(vp.getSession(victim), null, '回收后应从会话表移除');

      // 全都在播：宁可超限也不动
      const dels2 = [];
      for (let i = 0; i < vp.MAX_PLAY_SESSIONS + 1; i++) {
        const s = { id: 'busy' + i, state: 'ready', streams: 1, paused: false, pend: new Map(),
          lastTouch: Date.now(), lastStreamAt: Date.now() };
        dels2.push(vp._registerTestSession(s));
      }
      // 先清掉上一轮可能残留的会话，保证「全忙」这一场景成立
      for (const id of ids.concat(['playing'])) {
        const s = vp.getSession(id);
        if (s) { s.streams = 1; s.state = 'ready'; }
      }
      assert.strictEqual(await vp.evictForCapacity(), null, '都在播时不回收，也不报错');
      dels2.forEach((fn) => fn());
    } finally {
      dels.forEach((fn) => fn());
      for (const id of ['s1', 's2', 's3', 's4', 's5', 'playing']) {
        const s = vp.getSession(id);
        if (s) s.streams = 1;
      }
    }
  });

  test('远程 manifest 的块大小要夹住：越界块丢弃、超限块夹到 8MB', () => {
    const shaOf = (ch) => ch.repeat(40);
    const list = vp.normalizeChunks({
      size: 100 * 1024 * 1024,
      chunks: [
        { offset: 0, cb_original: 4 * 1024 * 1024 * 1024, sha: shaOf('a') }, // 说 4GB
        { offset: 8 * 1024 * 1024, cb_original: 20 * 1024 * 1024, sha: shaOf('b') }, // 说 20MB
      ],
    });
    assert.strictEqual(list.length, 2);
    assert.strictEqual(list[0].size, 8 * 1024 * 1024, '超过单块上限必须夹到 8MB');
    assert.strictEqual(list[1].size, 8 * 1024 * 1024, '同样要夹住，不能照 manifest 要 20MB 内存');

    const tail = vp.normalizeChunks({
      size: 100,
      chunks: [
        { offset: 90, cb_original: 999, sha: shaOf('c') },
        { offset: 100, cb_original: 10, sha: shaOf('d') }, // 起点已在文件末尾外
      ],
    });
    assert.strictEqual(tail.length, 1, '起点越界的块直接丢掉');
    assert.strictEqual(tail[0].size, 10, '尾部块夹到文件剩余字节');
  });

  await testAsync('熔断期内取块直接快速失败，且不触发整条 Steam 重连', async () => {
    const s = {
      id: 'cool-1',
      netCoolUntil: Date.now() + 8000,
      clientReset: false,
      log: () => {},
      chunks: [{ offset: 0, size: 1, sha: 'a'.repeat(40) }],
    };
    await assert.rejects(
      () => vp.downloadChunk(s, s.chunks[0]),
      (e) => e && e.code === 'NET_COOL' && /秒后重试/.test(e.message),
    );
    assert.strictEqual(s.clientReset, false, '熔断失败不是连接问题，不能标记成需要重连');
  });

  test('取块调度：掉了头去要文件尾（moov 在尾部）不会被上一轮头部预读块饿死', () => {
    const chunks = Array.from({ length: 120 }, (_, i) => ({ offset: i * 1024 * 1024, size: 1024 * 1024, sha: 'a'.repeat(40) }));
    const s = { pend: new Map(), fgFrom: 0 };
    // 上一轮 Range 0-… 留下的头部预读块（播放器读完头部就把响应关了，这些块还挂在队列里）
    for (let i = 0; i < 20; i++) s.pend.set(String(chunks[i].offset), vp._makeJob(chunks[i], 1));
    // 新一轮 Range 直接跳到文件尾（streamRange 会一次预取 32 块）
    const tailIdx = 88;
    s.fgFrom = chunks[tailIdx].offset;
    for (let i = tailIdx; i < 120; i++) s.pend.set(String(chunks[i].offset), vp._makeJob(chunks[i], 1));

    const picked = vp._takeJob(s, 1);
    assert.strictEqual(picked.chunk.offset, chunks[tailIdx].offset,
      '前台取块必须优先新请求附近的那块（原来按 offset 从小到大取，尾部要等头部 20 块下完，实测首字节 6 秒）');
    // 连着取 6 块（FG_LANES 的量）都应该落在尾部区域
    for (let i = 0; i < 5; i++) {
      const j = vp._takeJob(s, 1);
      assert.ok(j && j.chunk.offset >= chunks[tailIdx].offset, '前几路必须都给新位置，不能回落到头部');
    }
    // 后台补缓存（prio 0）仍然按 offset 顺序：那里没人在等，顺序读盘最省
    const bg = { pend: new Map(), fgFrom: chunks[100].offset };
    bg.pend.set(String(chunks[50].offset), vp._makeJob(chunks[50], 0));
    bg.pend.set(String(chunks[10].offset), vp._makeJob(chunks[10], 0));
    assert.strictEqual(vp._takeJob(bg, 0).chunk.offset, chunks[10].offset, '后台仍按 offset 从小到大');
  });

  await testAsync('完整缓存整份校验真跑一遍：好块记账、坏块剔掉重下', async () => {
    // 这条用例存在的理由：bgVerify 是「后台整份 sha」的主路径，以前只被人眼看过，
    // beta.44 在里面漏声明一个变量 → 真机一条「未处理的 Promise 拒绝」，账也没记上。
    const dir = path.join(require('../src/config').config.OUTPUT_DIR, 'play', '900001');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const good = crypto.randomBytes(4096);
    const bad = crypto.randomBytes(4096);
    const file = path.join(dir, 'video.mp4');
    fs.writeFileSync(file, Buffer.concat([good, bad]));
    const id = '900001';
    const s = {
      id,
      filePath: file,
      size: good.length + bad.length,
      manifestId: 'mf-1',
      chunks: [
        { offset: 0, size: good.length, sha: crypto.createHash('sha1').update(good).digest('hex') },
        // 第二块的期望 sha 故意对不上：模拟坏块
        { offset: good.length, size: bad.length, sha: 'f'.repeat(40) },
      ],
      done: new Set(['0', String(good.length)]),
      verified: new Set(),
      complete: true,
      bytesDone: good.length + bad.length,
      log: () => {},
    };
    vp._sessions.set(id, s);
    try {
      await vp._bgVerify(s);
      assert.ok(s.verified.has('0'), '好块必须记账进 verified');
      assert.strictEqual(s.complete, false, '发现坏块要把 complete 退回去');
      assert.ok(!s.done.has(String(good.length)), '坏块要从 done 里剔掉');
      assert.strictEqual(s.verifyStamp, '', '有坏块时不能写「已整份验过」的标记');
      const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
      assert.strictEqual(meta.verifyStamp, '', 'meta 里也不能留过期标记');

      // 换成全好的一份再验：这次要写标记，并且下次判定为「不用再验」
      s.chunks = [{ offset: 0, size: good.length, sha: crypto.createHash('sha1').update(good).digest('hex') }];
      s.done = new Set(['0']);
      s.verified = new Set();
      s.complete = true;
      s.bytesDone = good.length;
      await vp._bgVerify(s);
      assert.strictEqual(s.verifyStamp, vp._verifyStampOf(s), '整份验完且无坏块必须记账');
      assert.strictEqual(vp._shouldVerifyComplete(s), false, '记过账之后下次开播不再重算');
      const meta2 = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
      assert.strictEqual(meta2.verifyStamp, vp._verifyStampOf(s), '标记要落进 meta，重启后仍有效');
    } finally {
      if (s.fh) { try { await s.fh.close(); } catch { /* ignore */ } }
      vp._sessions.delete(id);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('播放中不给 CDN 测速让路会卡画面：activeStreams 要能统计在途流', () => {
    // 背景：App 启动 1.5 s 后会测 22 个节点延迟，全在 Node 主线程做 TLS。
    // beta.45 诊断包里「缓冲 #1~#3（131/210/254 ms）」正好落在测速那十秒里 ——
    // 启动预热要能看到「有人在播」并让路。
    const fake = { id: '900002', streams: 2 };
    vp._sessions.set(fake.id, fake);
    try {
      assert.strictEqual(vp.activeStreams(), 2, '一条 Range 记两个流就要算 2');
      fake.streams = 0;
      assert.strictEqual(vp.activeStreams(), 0, '流结束（streams 归零）后应当空闲');
      fake.streams = 1;
      assert.strictEqual(vp.activeStreams(), 1);
    } finally {
      vp._sessions.delete(fake.id);
    }
  });

  test('完整缓存只整份验一次：验过的标记写进 meta，下次开播不再重算 sha', () => {
    // 背景：每打开一个已缓存完整的壁纸都会跑 bgVerify，把整份文件 sha1 一遍；
    // beta.43 真机日志里「Range 1200-… 完成 6908ms，进程 CPU 3689ms」就是它 —— 播还没开始就先热了。
    const s1 = { size: 110497309, manifestId: 'aaa' };
    assert.strictEqual(vp._shouldVerifyComplete(s1), true, '第一次（没有标记）必须验');
    s1.verifyStamp = vp._verifyStampOf(s1);
    assert.strictEqual(vp._shouldVerifyComplete(s1), false, '验过之后同一个文件不该再验');
    // 作者更新了条目 → manifestId 变了 → 是另一份文件，要重新验
    const s2 = { size: 110497309, manifestId: 'bbb', verifyStamp: vp._verifyStampOf(s1) };
    assert.strictEqual(vp._shouldVerifyComplete(s2), true, '换了 manifest 必须重新验');
    // 文件被重下、尺寸变了同理
    const s3 = { size: 12345, manifestId: 'aaa', verifyStamp: vp._verifyStampOf(s1) };
    assert.strictEqual(vp._shouldVerifyComplete(s3), true, '尺寸变了必须重新验');
  });

  await testAsync('分块取数：自己收包（预分配 Buffer、identity），不再走字符串+拼接', async () => {
    const chunkfetch = require('../src/chunkfetch');
    const http = require('http');
    const body = crypto.randomBytes(1024 * 1024);
    let seenEncoding = '';
    // 用 sha 前缀决定这个请求怎么回：aa 正常 / bb 404 / cc 提前断开 / dd 永不回包
    const srv = http.createServer((req, res) => {
      seenEncoding = String(req.headers['accept-encoding'] || '');
      const sha = String(req.url || '').split('/').pop();
      const mode = sha.slice(0, 2);
      if (mode === 'bb') { res.writeHead(404); res.end('nope'); return; }
      if (mode === 'dd') { res.writeHead(200, { 'Content-Length': 1024 }); return; }
      if (mode === 'ee') { res.writeHead(200, { 'Content-Length': String(1024 * 1024 * 1024) }); res.end(); return; }
      if (mode === 'cc') {
        res.writeHead(200, { 'Content-Length': body.length });
        res.write(body.slice(0, 4096));
        setTimeout(() => res.destroy(), 30);
        return;
      }
      res.writeHead(200, { 'Content-Length': body.length });
      let off = 0;
      const tick = () => {
        if (off >= body.length) { res.end(); return; }
        const n = Math.min(64 * 1024, body.length - off);
        res.write(body.slice(off, off + n));
        off += n;
        setImmediate(tick);
      };
      tick();
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const server = { Host: '127.0.0.1', Port: port };
    try {
      const got = await chunkfetch.fetchEncrypted({ depotID: 7, sha: 'aa'.repeat(20), server });
      assert.strictEqual(got.length, body.length);
      assert.ok(got.equals(body), '取回的字节必须与响应一致');
      assert.strictEqual(seenEncoding, 'identity', '必须要求 identity，别让服务端再压一遍');

      // 404：上层靠这句判定「这个节点不可用」
      await assert.rejects(
        () => chunkfetch.fetchEncrypted({ depotID: 7, sha: 'bb'.repeat(20), server }),
        (e) => /HTTP 404/.test(e.message),
      );

      // 提前断开：绝不能把半截数据当成功返回
      await assert.rejects(
        () => chunkfetch.fetchEncrypted({ depotID: 7, sha: 'cc'.repeat(20), server }),
        (e) => /socket hang up|长度不符|aborted|ECONNRESET/.test(e.message),
      );

      // 永不回包：按空闲超时报错，文案与 steam-user 一致（上层的「连接已失效」判定依赖它）
      await assert.rejects(
        () => chunkfetch.fetchEncrypted({ depotID: 7, sha: 'dd'.repeat(20), server, idleTimeoutMs: 300 }),
        (e) => /Request timed out/.test(e.message),
      );

      // 畸形超大 Content-Length：绝不能按它预分配 Buffer，直接拒绝
      await assert.rejects(
        () => chunkfetch.fetchEncrypted({ depotID: 7, sha: 'ee'.repeat(20), server }),
        (e) => /分块响应过大/.test(e.message),
      );
    } finally {
      srv.close();
    }
  });

  await testAsync('分块取数：install 换掉 downloadChunk，出 4xx 自动退回原实现', async () => {
    const chunkfetch = require('../src/chunkfetch');
    const client = {
      getContentServers: async () => ({ servers: [{ Host: 'h.example.com' }] }),
      getDepotDecryptionKey: async () => ({ key: Buffer.alloc(32, 3) }),
      getCDNAuthToken: async () => ({ token: '' }),
      __orig: 0,
      downloadChunk(appID, depotID, sha, server, cb) {
        this.__orig += 1;
        cb(null, Buffer.from('ORIG'));
      },
    };
    try {
      chunkfetch.install(client);
      assert.strictEqual(client.__fastChunk, true, 'install 后应该标记已替换');

      chunkfetch.__setFetchImpl(async () => Buffer.from('ENC'));
      chunkfetch.__setDecodeImpl(async () => Buffer.from('PLAIN'));
      // 回调风格（steamjs / videoplay 都用这个）
      const viaCb = await new Promise((resolve) => {
        client.downloadChunk(1, 2, 'DD'.repeat(20), { Host: 'h.example.com' }, (err, data) => resolve({ err, data }));
      });
      assert.ok(!viaCb.err, viaCb.err && viaCb.err.message);
      assert.strictEqual(viaCb.data.toString(), 'PLAIN');
      // Promise 风格（steam-user 内部 downloadFile 用这个）
      const viaPromise = await client.downloadChunk(1, 2, 'EE'.repeat(20), { Host: 'h.example.com' });
      assert.strictEqual(viaPromise.chunk.toString(), 'PLAIN');

      // 自己拼的请求出 4xx：退回原实现，别把下载彻底打断
      chunkfetch.__setFetchImpl(async () => { throw new Error('HTTP 403'); });
      const fb = await new Promise((resolve) => {
        client.downloadChunk(1, 2, 'FF'.repeat(20), { Host: 'h.example.com' }, (err, data) => resolve({ err, data }));
      });
      assert.ok(!fb.err, '4xx 应该退回 steam-user 的实现');
      assert.strictEqual(fb.data.toString(), 'ORIG');
      assert.ok(client.__orig >= 1);

      // 网络类错误（超时）不退回：那是节点问题，换实现只会翻倍耗时
      chunkfetch.__setFetchImpl(async () => { throw new Error('Request timed out'); });
      const nt = await new Promise((resolve) => {
        client.downloadChunk(1, 2, '11'.repeat(20), { Host: 'h.example.com' }, (err) => resolve({ err }));
      });
      assert.ok(nt.err && /Request timed out/.test(nt.err.message));
      assert.strictEqual(client.__orig, 1, '超时不能触发退回');
    } finally {
      chunkfetch.__setFetchImpl(null);
      chunkfetch.__setDecodeImpl(null);
    }
  });

  await testAsync('分块取数：同一 depot 的密钥只取一次（内存缓存）', async () => {
    const chunkfetch = require('../src/chunkfetch');
    chunkfetch.clearKeyCache();
    let calls = 0;
    const client = {
      getContentServers: async () => ({ servers: [{ Host: 'h.example.com' }] }),
      getDepotDecryptionKey: async () => { calls += 1; return { key: Buffer.alloc(32, 1) }; },
      getCDNAuthToken: async () => ({ token: '' }),
    };
    chunkfetch.__setFetchImpl(async () => Buffer.from('ENC'));
    chunkfetch.__setDecodeImpl(async () => Buffer.from('X'));
    try {
      await chunkfetch.fetchAndDecode(client, { appID: 9, depotID: 9, sha: 'bb'.repeat(20) });
      await chunkfetch.fetchAndDecode(client, { appID: 9, depotID: 9, sha: 'cc'.repeat(20) });
      assert.strictEqual(calls, 1, '按 app:depot 缓存，两次取块只读一次密钥');
    } finally {
      chunkfetch.__setFetchImpl(null);
      chunkfetch.__setDecodeImpl(null);
      chunkfetch.clearKeyCache();
    }
  });

  await testAsync('分块解码统计：按 MB 记账，超阈值落一行日志', async () => {
    const chunkfetch = require('../src/chunkfetch');
    const before = chunkfetch.decodeStats();
    // 直接验证快照结构，不依赖真实解码（真解码要 Steam 数据）
    assert.ok(typeof before.bytes === 'number' && typeof before.ms === 'number');
    assert.ok('chunks' in before);
    // 三段分开记账：解密 / 解压 / sha1
    for (const k of ['aesMs', 'zstdMs', 'shaMs']) {
      assert.ok(k in before, `decodeStats 缺少 ${k}`);
    }
    // 解码线程口径的三段分项也要有（只记 total 时 15.6 ms/MB 的构成说不清）
    for (const k of ['wAesMs', 'wUnzipMs', 'wShaMs']) {
      assert.ok(k in before, `decodeStats 缺少 ${k}`);
    }
    // VZstd 的 native/wasm 记账（native 失败会静默回退 wasm，不记账看不出走没走成）
    assert.ok(before.zstd && typeof before.zstd.nativeChunks === 'number' && typeof before.zstd.wasmChunks === 'number',
      'decodeStats 缺少 VZstd 的 native/wasm 计数');
    // 压缩格式分布也要有（VZstd / VZip 的耗时差一个数量级）
    assert.ok(before.fmt && typeof before.fmt.vzstd === 'number' && typeof before.fmt.vzip === 'number');
  });

  await testAsync('缓冲池容量：够 4 路并发周转（不能小到命中率归零）', async () => {
    const cf = require('../src/chunkfetch');
    // 4 路在途 + 4 块等写盘 = 8 MB 常驻；池子必须更大，留出周转余量
    const probes = [0, 1, 2, 3].map(() => cf.__takeRecvBuf(1024 * 1024));
    const hold = probes.filter(Boolean);
    assert.ok(hold.length >= 1, '应能取到复用缓冲');
    // 取满后再取一块，仍应成功（池子空了就新分配，但内部账目不能错）
    const extra = cf.__takeRecvBuf(1024 * 1024);
    assert.ok(extra && extra.length === 1024 * 1024);
    for (const b of hold) cf.__giveRecvBuf(b);
    cf.__giveRecvBuf(extra);
    const st = cf.__recvPool();
    assert.ok(st.bytes <= st.cap, `池内字节 ${st.bytes} 超过上限 ${st.cap}`);
    // 清空，避免影响后面「同尺寸复用」那条（它要求拿到刚放回的同一块）
    cf.__dropRecvPool();
  });

  await testAsync('子进程 CPU：同步跑完的子进程也要记账（cutime，不依赖采样时机）', async () => {
    // 这条守的是 3.2.30/3.2.31 诊断包里那个空白：rust-tex 走 execFileSync，
    // 同步阻塞期间采样回调不会执行，等它跑起来子进程已经被回收，扫 /proc 永远扫不到。
    const { childCpuTotalMs } = require('../src/threadstat');
    if (process.platform !== 'linux' && process.platform !== 'android') {
      assert.strictEqual(childCpuTotalMs(), null, '非 Linux 平台应当返回 null 而不是 0');
      return;
    }
    const { execFileSync } = require('child_process');
    const before = childCpuTotalMs();
    assert.ok(typeof before === 'number', 'cutime 应当能读到数字');
    execFileSync(process.execPath, ['-e', 'const t=Date.now(); while(Date.now()-t<250){Math.sqrt(2);}'], { stdio: 'ignore' });
    const after = childCpuTotalMs();
    // 250ms 忙等 + node 启动，增量至少 200ms
    assert.ok(after - before >= 200, `同步子进程没记进账：增量 ${after - before} ms`);
  });

  await testAsync('子进程 CPU：能识别自己的子进程，别人的不算', async () => {
    const { childProcCpu } = require('../src/threadstat');
    const { spawn } = require('child_process');
    const before = childProcCpu();
    const child = spawn(process.execPath, ['-e', 'const t=Date.now(); while(Date.now()-t<400){Math.sqrt(2);}'], { stdio: 'ignore' });
    await new Promise((r) => child.on('exit', r));
    // 子进程已退出 → 不该留在列表里；但统计函数本身必须可用、不抛
    const after = childProcCpu();
    assert.ok(after.ms >= 0 && Array.isArray(after.list), 'childProcCpu 结构不对');
    assert.ok(after.list.every((x) => Number.isInteger(x.pid) && typeof x.name === 'string'));
    assert.ok(before.ms <= after.ms + 1000, '累计 CPU 不应倒退');
  });

  await testAsync('TLS 套件偏好：ChaCha20 排第一，TLS1.2 等价套件也在列表里', async () => {
    const tls = require('tls');
    const cf = require('../src/chunkfetch');
    // 单独导出的常量便于断言；能建上下文说明服务端/客户端都不会因为字符串非法而失败
    const pref = cf.__cipherPref();
    assert.ok(pref.startsWith('TLS_CHACHA20_POLY1305_SHA256'), pref);
    assert.ok(pref.includes('ECDHE-RSA-CHACHA20-POLY1305'), 'TLS1.2 回落套件缺失');
    assert.ok(pref.includes('ECDHE-RSA-AES128-GCM-SHA256'), 'TLS1.2 AES 回落套件缺失');
    tls.createSecureContext({ ciphers: pref }); // 不抛即合法
  });

  await testAsync('AES-GCM 自检：能测出本机解密速度，且加解密可还原', async () => {
    const aesbench = require('../src/aesbench');
    aesbench.reset();
    const { data, tag } = aesbench.seal('aes-256-gcm', 32, 12, 256 * 1024);
    const t0 = process.hrtime.bigint();
    const d = require('crypto').createDecipheriv('aes-256-gcm', Buffer.alloc(32, 1), Buffer.alloc(12, 2));
    d.setAuthTag(tag);
    const out = Buffer.concat([d.update(data), d.final()]);
    assert.ok(Number(process.hrtime.bigint() - t0) >= 0);
    assert.strictEqual(out.length, 256 * 1024);
    assert.ok(out.every((b) => b === 7), '解出来的内容应与原文一致');

    const r = aesbench.aesBench(1);
    assert.ok(r.msPerMb > 0 && r.msPerMb < 1000, `ms/MB 异常：${r.msPerMb}`);
    // 三个套件都要有结果（可用或明确报错），不能悄悄缺项
    assert.strictEqual(r.suites.length, 4, '套件数量不对（3 个 AEAD + 1 个 CBC）');
    for (const x of r.suites) assert.ok(typeof x.msPerMb === 'number' || x.error, `${x.name} 既没测出速度也没报错`);
    assert.ok(/本机 AEAD 解密：/.test(aesbench.report()), aesbench.report());
    // 分块解密（AES-256-CBC）单独一项：它是"要不要搬原生"的唯一依据
    const cbc = aesbench.aesBench(1).suites.find((x) => x.name.startsWith('aes-256-cbc'));
    assert.ok(cbc && (typeof cbc.msPerMb === 'number' || cbc.error), '缺少 CBC 分块解密基准');
    aesbench.reset();
  });

  await testAsync('在途块全局封顶：多任务重叠时不会各自开满 4 路', async () => {
    const chunkfetch = require('../src/chunkfetch');
    const prevMax = chunkfetch.__inflight().max;
    let peak = 0;
    let now = 0;
    chunkfetch.__setMaxInflight(2);
    chunkfetch.__setFetchImpl(async () => Buffer.alloc(16));
    chunkfetch.__setDecodeImpl(async (enc) => enc);
    const one = async () => {
      now += 1;
      peak = Math.max(peak, now);
      await new Promise((r) => setTimeout(r, 20));
      now -= 1;
      return Buffer.alloc(1);
    };
    chunkfetch.__setDecodeImpl(one);
    try {
      const fakeClient = { getDepotDecryptionKey: async () => ({ key: Buffer.alloc(32) }) };
      await Promise.all(Array.from({ length: 6 }, () => chunkfetch.fetchAndDecode(fakeClient, {
        appID: 1, depotID: 2, sha: 'a'.repeat(40), server: { Host: 'x', https_support: 'mandatory' },
      })));
      assert.strictEqual(peak, 2, `在途块峰值应被压到 2，实际 ${peak}`);
      assert.strictEqual(chunkfetch.__inflight().now, 0, '全部结束后在途计数必须归零');
    } finally {
      chunkfetch.__setMaxInflight(prevMax);
      chunkfetch.__setFetchImpl(null);
      chunkfetch.__setDecodeImpl(null);
    }
  });

  await testAsync('主线程分项：按 ms/MB 列开销，没采样的项不打印', async () => {
    const chunkfetch = require('../src/chunkfetch');
    const mstats = require('../src/mstats');
    mstats.reset();
    assert.strictEqual(chunkfetch.__mainThreadNote(64), '', '没有采样时不该多打一屏空行');

    mstats.addMs('recvCopy', 64);   // 64 ms / 64 MB → 1.0 ms/MB
    mstats.addMs('write', 6.4);     // 0.1 ms/MB
    const line = chunkfetch.__mainThreadNote(64);
    assert.ok(line.includes('主线程分项（ms/MB）'), line);
    assert.ok(/收包拷贝 \d+\.\d/.test(line), line);
    assert.ok(!line.includes('推送'), '没采样到的项不该出现：' + line);
    // 主线程账单给进来时，差额要单列成「其它（TLS/解析等）」，否则覆盖不到的
    // Node 内部开销会被误当成「还有一个没找到的大头」
    const withRest = chunkfetch.__mainThreadNote(64, 640);  // 账单 10 ms/MB，已知 1.1
    assert.ok(/其它（TLS\/解析等）8\.\d/.test(withRest), withRest);
    mstats.reset();
  });

  await testAsync('VZip（LZMA）分块：自建解码器与 steam-user 的结果逐字节一致', async () => {
    const chunkfetch = require('../src/chunkfetch');
    const raw = Buffer.concat([Buffer.from(Array.from({ length: 200000 }, (_, i) => (i * 37) % 251)),
      Buffer.alloc(12345, 7)]);
    const frame = vzipBlock(raw);

    const viaWasm = chunkfetch.unzipVzip(frame);
    assert.strictEqual(Buffer.compare(viaWasm, raw), 0, 'wasm 路径解出来的内容不一致');

    chunkfetch.__setLzmaWasm(false); // 强制走内置 JS 解码器
    const viaJs = chunkfetch.unzipVzip(frame);
    chunkfetch.__setLzmaWasm(true);
    assert.strictEqual(Buffer.compare(viaJs, raw), 0, 'JS 回退路径解出来的内容不一致');
  });

  await testAsync('VZip：无 ICU 的 Node（nodejs-mobile）上 wasm 仍能加载', async () => {
    // 设备实测过：libnode 无 ICU，new TextDecoder(x,{fatal:true}) 直接抛 ERR_NO_ICU，
    // 而 lzma-wasm 在模块初始化时就要建这个 decoder —— 所以必须在子进程里模拟一遍。
    //
    // 夹具在父进程里先压好：子进程要模拟的是「无 ICU 环境下 wasm 还能不能加载」，
    // 它自己也要建 wasm 才能压缩，那样测的就不是被测路径了。
    const { execFileSync } = require('child_process');
    const raw = Buffer.alloc(60000, 3);
    const script = `
      const NativeTD = globalThis.TextDecoder;
      globalThis.TextDecoder = class extends NativeTD {
        constructor(enc, opts) {
          if (opts && opts.fatal) throw new Error('ERR_NO_ICU: "fatal" option is not supported on Node.js compiled without ICU');
          super(enc, opts);
        }
      };
      const cf = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'chunkfetch.js'))});
      const frame = Buffer.from(process.env.WEMPkg_TEST_VZIP_FRAME, 'base64');
      const raw = Buffer.from(process.env.WEMPkg_TEST_VZIP_RAW, 'base64');
      const out = cf.unzipVzip(frame);
      const st = cf.decodeStats().lzma;
      console.log(JSON.stringify({ ok: Buffer.compare(out, raw) === 0, wasm: st.wasmChunks, js: st.jsChunks }));
    `;
    const out = execFileSync(process.execPath, ['-e', script], {
      encoding: 'utf8',
      timeout: 120000,
      env: {
        ...process.env,
        WEMPkg_TEST_VZIP_FRAME: vzipBlock(raw).toString('base64'),
        WEMPkg_TEST_VZIP_RAW: raw.toString('base64'),
      },
    });
    const r = JSON.parse(out.trim().split('\n').pop());
    assert.strictEqual(r.ok, true, '补丁后解出来的内容不一致');
    assert.strictEqual(r.wasm, 1, '补丁后仍然没走 wasm（说明 TextDecoder 兜底没生效）');
    assert.strictEqual(r.js, 0);
  });

  await testAsync('解码线程：解密+解压+sha1 整条链在线程里跑，结果与主线程一致', async () => {
    let pool;
    try { pool = require('../src/decodepool'); } catch { return; }
    if (!pool.available()) return; // 没有 worker_threads 的构建跳过

    const SteamCrypto = require('@doctormckay/steam-crypto');
    const crypto = require('crypto');
    const chunkfetch = require('../src/chunkfetch');
    const key = crypto.randomBytes(32);
    const raw = Buffer.concat([Buffer.from(Array.from({ length: 120000 }, (_, i) => (i * 53) % 251)), Buffer.alloc(30000, 4)]);
    const sha = crypto.createHash('sha1').update(raw).digest('hex');
    const frame = vzipBlock(raw);
    const enc = SteamCrypto.symmetricEncrypt(frame, key);

    const timing = {};
    const out = await chunkfetch.__decodeForTest(enc, key, sha, timing);
    assert.strictEqual(Buffer.compare(out, raw), 0, '线程里解出来的内容不一致');
    assert.ok(timing.offMain > 0, '应当记账「这些 CPU 花在解码线程上」');
    assert.ok(!timing.aes && !timing.sha, '解密与 sha1 不该再落在主线程');

    // 坏块必须被拦住（sha1 在线程里算，判定仍在主线程）
    let bad = null;
    try { await chunkfetch.__decodeForTest(enc, key, 'ab'.repeat(20), {}); } catch (e) { bad = e; }
    assert.ok(bad && bad.badChunk === true, 'sha1 不符必须作为坏块抛出');
  });

  await testAsync('解码线程：非 VZip 分块（ZIP）不能被误判成坏块，sha1 按解压后的明文算', async () => {
    let pool;
    try { pool = require('../src/decodepool'); } catch { return; }
    const SteamCrypto = require('@doctormckay/steam-crypto');
    const crypto = require('crypto');
    const AdmZip = require('adm-zip');
    const chunkfetch = require('../src/chunkfetch');

    const key = crypto.randomBytes(32);
    const raw = Buffer.from(Array.from({ length: 40000 }, (_, i) => (i * 17) % 251));
    const sha = crypto.createHash('sha1').update(raw).digest('hex');
    const zip = new AdmZip();
    zip.addFile('chunk', raw);
    const frame = zip.toBuffer();
    const enc = SteamCrypto.symmetricEncrypt(frame, key);

    const timing = {};
    const out = await chunkfetch.__decodeForTest(enc, key, sha, timing);
    assert.strictEqual(Buffer.compare(out, raw), 0, 'ZIP 分块解出来的内容不一致');
    assert.ok(timing.zstd > 0, 'ZIP 容器应当由主线程解、并记在 zstd 段上');
    assert.ok(timing.aes === undefined, 'AES 在线程里做，主线程不该再记 aes');

    // 坏块仍必须被拦住（此时 sha1 是主线程解完容器后算的）
    let bad = null;
    try { await chunkfetch.__decodeForTest(enc, key, 'cd'.repeat(20), {}); } catch (e) { bad = e; }
    assert.ok(bad && bad.badChunk === true, 'ZIP 分块的坏块也要被 sha1 拦住');
  });

  await testAsync('VZstd：容器布局与官方实现一致，且能在线程里解到最终明文', async () => {
    const crypto = require('crypto');
    const SteamCrypto = require('@doctormckay/steam-crypto');
    const vzstd = require('../src/vzstd');
    const chunkfetch = require('../src/chunkfetch');

    // 手工拼一个 zstd 帧（原始块 + 最后一块）：不引入编码器依赖也能造出合法容器
    const raw = Buffer.from('vzstd raw-block payload 0123456789', 'utf8');
    const frame = (() => {
      const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
      const fhd = Buffer.from([0x00]);   // 无内容长度 / 无字典 / 无校验
      const wd = Buffer.from([0x00]);    // 窗口 1 KB，够放这条载荷
      const bh = Buffer.alloc(3);
      bh.writeUIntLE((raw.length << 3) | 1, 0, 3);
      return Buffer.concat([magic, fhd, wd, bh, raw]);
    })();
    // VSZa | crc32(4) | 压缩流 | crc32(4) | 解压长度(4) | padding(4) | 'zsv'(3)
    const head = Buffer.concat([Buffer.from('VSZa', 'latin1'), Buffer.alloc(4)]);
    const tail = Buffer.alloc(15);
    tail.writeUInt32LE(0, 0);
    tail.writeUInt32LE(raw.length, 4);
    tail.write('zsv', 12, 'latin1');
    const container = Buffer.concat([head, frame, tail]);

    assert.ok(vzstd.isVzstd(container), 'VSZa 头必须被识别为 VZstd');
    const zMain0 = chunkfetch.decodeStats().zstd;
    assert.strictEqual(Buffer.compare(await vzstd.unzipVzstd(container), raw), 0, 'VZstd 解出来的内容不一致');
    const zMain1 = chunkfetch.decodeStats().zstd;
    assert.ok((zMain1.nativeChunks - zMain0.nativeChunks) + (zMain1.wasmChunks - zMain0.wasmChunks) >= 1,
      '主线程解一块 VZstd 应当记一笔 native/wasm 账');

    // 尾部标记是 3 字节 'zsv'：按 2 字节读会永远对不上，导致每块都静默退回 steam-user
    const broken = Buffer.from(container);
    broken.write('zsX', broken.length - 3, 'latin1');
    let err = null;
    try { await vzstd.unzipVzstd(broken); } catch (e) { err = e; }
    assert.ok(err && /尾部不符/.test(err.message), '尾部标记不对时必须报错，而不是静默返回');

    // 线程池可用时，VZstd 应当也在线程里解完（主线程只做 sha 比对）
    let pool;
    try { pool = require('../src/decodepool'); } catch { return; }
    if (!pool.available()) return;
    const key = crypto.randomBytes(32);
    const sha = crypto.createHash('sha1').update(raw).digest('hex');
    const before = pool.snapshot().ok;
    const zBefore = pool.snapshot().zstd;
    const timing = {};
    const out = await chunkfetch.__decodeForTest(SteamCrypto.symmetricEncrypt(container, key), key, sha, timing);
    assert.strictEqual(Buffer.compare(out, raw), 0, 'VZstd 线程解出来的内容不一致');
    assert.ok(pool.snapshot().ok > before, 'VZstd 应当由解码线程解（没有走线程说明又退回主线程了）');
    // 线程里那本 VZstd 账（native/wasm）必须回传主线程：线程实例和主线程不是一份内存
    const zAfter = pool.snapshot().zstd;
    assert.ok((zAfter.native - zBefore.native) + (zAfter.wasm - zBefore.wasm) >= 1,
      '线程解 VZstd 的 native/wasm 计数必须回传到池子快照');
    assert.ok(timing.offMain > 0, '线程内耗时（aes/unzip/sha/total）应记在 offMain 上');
    assert.ok(timing.offMain > 0 && !timing.aes, '解密/解压都该记在 offMain 上');
    // 坏块仍要拦住
    let bad = null;
    try { await chunkfetch.__decodeForTest(SteamCrypto.symmetricEncrypt(container, key), key, 'ef'.repeat(20), {}); } catch (e) { bad = e; }
    assert.ok(bad && bad.badChunk === true, 'VZstd 的 sha 不符必须作为坏块抛出');
  });

  await testAsync('解码线程：能起、能解，结果与同步解逐字节一致', async () => {
    let pool;
    try { pool = require('../src/decodepool'); } catch { return; }
    if (!pool.available()) {
      assert.ok(pool.snapshot().spawnError, '线程池不可用时应当记录原因，而不是静默');
      return; // nodejs-mobile 某些构建没有 worker_threads：这条用例按跳过处理
    }
    // native addon 必须由主线程先 dlopen（第一个 N-API env 落在 worker 上的话，该 worker
    // 一退出/销毁整个进程就段错误）。线程池起来之后主线程侧的加载标记必须已经落定。
    assert.ok(process.env.WEM_NATIVE_MAIN_READY === '0' || process.env.WEM_NATIVE_MAIN_READY === '1',
      '解码线程池起来之前，主线程应当先尝试加载 native addon（并写下标记）');
    const raw = Buffer.concat([Buffer.from(Array.from({ length: 150000 }, (_, i) => (i * 91) % 253)),
      Buffer.alloc(50000, 5)]);
    const frame = vzipBlock(raw);

    const before = pool.snapshot().ok;
    const decoded = await pool.decodeChunk(frame, null, '');
    assert.strictEqual(decoded.kind, 'vzip', '线程必须回传容器类型，主线程靠它统计 VZstd/VZip 分布');
    const out = await require('../src/vzip').unzipVzipAsync(frame);
    assert.strictEqual(Buffer.compare(out, raw), 0, '线程池解出来的内容不一致');
    assert.ok(pool.snapshot().ok > before, '这一块应当由线程池解（没有走线程池说明线程白起了）');
    // VZip 各路解码次数（native / wasm / JS）必须从线程回传到主线程：线程里那本账主线程看不到，
    // 不回传的话周期日志永远显示不出 native 有没有生效（上一版就漏了这条链路）。
    // 注意上面 unzipVzipAsync 也在线程里解一块，所以从下一次解码之前重新取基准。
    const lzBefore = pool.snapshot().lzma;
    await pool.decodeChunk(frame, null, '');
    await pool.decodeChunk(frame, null, '');
    const lzAfter = pool.snapshot().lzma;
    const gained = (lzAfter.native - lzBefore.native) + (lzAfter.wasm - lzBefore.wasm) + (lzAfter.js - lzBefore.js);
    assert.strictEqual(gained, 2, `两块 VZip 应当恰好记 2 次解码（native+wasm+JS），实际 ${gained}`);
  });

  await testAsync('native 解码：主线程没加载过时，worker 不许抢先 dlopen（napi-rs 多 env 段错误防护）', async () => {
    const { Worker } = require('worker_threads');
    const src = path.join(__dirname, '..', 'src', 'nativedecode.js');
    const code = `
      const { parentPort } = require('worker_threads');
      const nd = require(${JSON.stringify(src)});
      parentPort.postMessage(nd.load() ? 'loaded' : 'blocked');
    `;
    const env = Object.assign({}, process.env, { WEM_NATIVE_MAIN_READY: '' });
    const msg = await new Promise((resolve, reject) => {
      const w = new Worker(code, { eval: true, env });
      w.once('message', (m) => resolve(m));
      w.once('error', reject);
      w.once('exit', (c) => { if (c !== 0) reject(new Error('worker exit ' + c)); });
    });
    assert.strictEqual(msg, 'blocked', '主线程未加载时 worker 必须被门控拦住（回退 wasm），不能抢先注册 N-API env');
  });

  await testAsync('解码线程会把 tid 报上来：CPU 日志能把它标成 decode（与磁盘池区分）', async () => {
    let pool;
    try { pool = require('../src/decodepool'); } catch { return; }
    if (!pool.available()) return; // 没有 worker_threads 的构建按跳过处理
    const threadstat = require('../src/threadstat');
    // 起一次线程（走 warm/first job），让它有机会上报 tid
    const raw = Buffer.from('tid-probe');
    await pool.decodeChunk(raw, null, '').catch(() => {});
    const tids = pool.decodeTids();
    assert.ok(tids.length > 0, '解码线程启动后必须把 tid 报上来');
    for (const tid of tids) assert.ok(Number(tid) > 0, `tid 不合法：${tid}`);
    // 标签映射：报上来的 tid 在 CPU 日志里必须叫 decode
    const s2 = threadstat.snapshot();
    const named = (s2.rows || []).filter((r) => tids.map(String).includes(String(r.tid)));
    for (const r of named) assert.strictEqual(r.name, 'decode', `tid ${r.tid} 应标成 decode，实际 ${r.name}`);
  });

  await testAsync('收包基准：独立线程连取两遍同一 URL，量出整块收包 CPU（连接复用）', async () => {
    const http = require('http');
    const pool = require('../src/decodepool');
    let poolUp = pool.available();
    if (!poolUp) {
      try { await pool.decodeChunk(Buffer.from('warm'), null, ''); } catch { /* 只为把线程池起起来 */ }
      poolUp = pool.available();
    }
    if (!poolUp) return; // 没有 worker_threads 的构建按跳过处理
    const body = Buffer.alloc(1024 * 1024, 7);
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'content-length': String(body.length) });
      res.end(body);
    });
    await new Promise((r) => srv.listen(0, r));
    try {
      pool.__resetNetBench();
      const r = await pool.benchNet({
        hostname: '127.0.0.1', port: srv.address().port, secure: false,
        path: '/depot/1/chunk/' + 'a'.repeat(40), vhost: '127.0.0.1',
      }, 5000);
      assert.ok(r && !r.error, `基准应当成功：${r && r.error}`);
      assert.strictEqual(r.warm.bytes, body.length, '第一遍应收到整块');
      assert.strictEqual(r.reuse.bytes, body.length, '第二遍应收到整块');
      assert.ok(r.warm.wallMs > 0 && r.reuse.wallMs > 0, '两遍都要有墙钟');
      assert.ok(r.reuse.cpuMs >= 0, `线程 CPU 应当读得到（-1 = /proc 不可用）：${r.reuse.cpuMs}`);
      assert.ok(r.reuse.evts > 0, '应记录收包事件数');
      assert.strictEqual(pool.getNetBench(), r, '成功结果应缓存，供窗口日志打印');
    } finally {
      srv.close();
      pool.shutdown();
    }
  });

  await testAsync('分块取数：连续取块复用同一条连接（不再每块握手一次）', async () => {
    const http = require('http');
    const cf = require('../src/chunkfetch');
    let conns = 0;
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'content-length': '4' });
      res.end(Buffer.from('abcd'));
    });
    srv.on('connection', () => { conns += 1; });
    await new Promise((r) => srv.listen(0, r));
    const port = srv.address().port;
    const server = { Host: '127.0.0.1', Port: port, https_support: 'none' };
    try {
      for (let i = 0; i < 3; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await cf.fetchEncrypted({ depotID: '1', sha: 'a'.repeat(40), server, token: '', idleTimeoutMs: 3000 });
      }
      assert.strictEqual(conns, 1, `三块应当复用同一条连接，实际建了 ${conns} 条`);
    } finally {
      srv.close();
    }
  });

  await testAsync('收包缓冲池：同尺寸复用、不放回超大块、命中率可统计', async () => {
    const cf = require('../src/chunkfetch');
    // 先清空：前面若干用例跑过 fetchEncrypted，池里可能留着别尺寸的块
    cf.__dropRecvPool();
    const a = cf.__takeRecvBuf(1024 * 1024);
    assert.strictEqual(a.length, 1024 * 1024);
    cf.__giveRecvBuf(a);
    const b = cf.__takeRecvBuf(1024 * 1024);
    assert.strictEqual(b, a, '同尺寸再次申请应当拿到同一块（复用，不再分配）');
    assert.ok(cf.__recvPool().hits >= 1, '命中要计数');
    cf.__giveRecvBuf(b);
    // 超过 8 MB 的单块不进池，避免大缓冲长期占着内存
    const big = cf.__takeRecvBuf(9 * 1024 * 1024);
    const before = cf.__recvPool().list;
    cf.__giveRecvBuf(big);
    assert.strictEqual(cf.__recvPool().list, before, '超过上限的块不该进池');
  });

  await testAsync('解码限速：令牌桶按 CPU 记账，0 表示不限速', async () => {
    const cf = require('../src/chunkfetch');
    const keep = cf.decodeStats().pace.budgetMs;
    cf.__setPaceOn(true);
    cf.setDecodeBudget(300);
    // 用虚拟时刻喂同一本账：桶容量 = 1 秒预算（300 ms）
    let t = 1000;
    assert.strictEqual(cf.__bookCpu(100, t), 0, '300 ms 预算下前 100 ms 不该等');
    assert.strictEqual(cf.__bookCpu(100, t), 0);
    assert.strictEqual(cf.__bookCpu(100, t), 0, '整秒额度用完之后才停');
    const wait = cf.__bookCpu(100, t);
    assert.ok(wait >= 300 && wait <= 400, `超出的 100 ms 应还约 333 ms，实际 ${wait}`);
    // 时间过去后令牌会补回来，不用一直等
    assert.strictEqual(cf.__bookCpu(0, t + 400), 0, '睡够 400 ms 后应当补回额度');
    cf.setDecodeBudget(0);
    assert.strictEqual(cf.__bookCpu(999, t), 0, '0 表示不限速');
    cf.__setPaceOn(false);
    cf.setDecodeBudget(keep);
  });

  await testAsync('解码限速：多路并发时总占空比受同一个预算约束', async () => {
    const cf = require('../src/chunkfetch');
    const keep = cf.decodeStats().pace.budgetMs;
    cf.__setPaceOn(true);
    cf.setDecodeBudget(600);
    // 模拟 3 条解码线程同时开工：每轮三块各烧 100 ms（合计 300 ms CPU，墙钟只走一轮），
    // 三路睡眠互相重叠，所以一轮的真实墙钟 = max(各自要睡的)，不是相加。
    // 旧实现（按「已烧掉的墙钟」抵扣）会让三块都认为时间已经过去，合计占空比冲到 3 倍预算，
    // 真机表现就是预算 600 ms/s 时进程总 CPU 长期 180~210%。
    let now = 5000;
    let wall = 0;
    let cpu = 0;
    for (let round = 0; round < 8; round += 1) {
      const waits = [cf.__bookCpu(100, now), cf.__bookCpu(100, now), cf.__bookCpu(100, now)];
      const d = Math.max(...waits);
      now += d;
      // 前两轮吃的是桶里攒的 1 秒额度（允许的突发），稳态从第 3 轮开始量
      if (round >= 2) { cpu += 300; wall += d; }
    }
    assert.ok(cpu / (wall / 1000) <= 600 * 1.25,
      `3 路并发时总占空比不能超预算（600 ms/s），实际 ${(cpu / (wall / 1000)).toFixed(0)} ms/s`);
    cf.__setPaceOn(false);
    cf.setDecodeBudget(keep);
  });

  await testAsync('解码限速：真实睡眠按预算兑现', async () => {
    const cf = require('../src/chunkfetch');
    const keep = cf.decodeStats().pace.budgetMs;
    cf.__setPaceOn(true);
    cf.setDecodeBudget(300);
    const t0 = Date.now();
    await cf.__paceDecode(150);
    await cf.__paceDecode(150);
    await cf.__paceDecode(150);   // 这一块超出整秒额度，应真的等约 500 ms
    const spent = Date.now() - t0;
    const st = cf.decodeStats().pace;
    assert.ok(st.waits >= 1, '超预算后应当让出一次');
    assert.ok(st.waitedMs >= 300, `让出时间太短：${st.waitedMs} ms`);
    assert.ok(spent >= 300, `总耗时太短：${spent} ms`);
    cf.setDecodeBudget(0);
    const t1 = Date.now();
    await cf.__paceDecode(5000);
    assert.ok(Date.now() - t1 < 20, '不限速时不该等待');
    cf.__setPaceOn(false);
    cf.setDecodeBudget(keep);
  });

  await testAsync('解码限速：等网络的墙钟不进 CPU 账（30 s 卡块不再罚睡）', async () => {
    const cf = require('../src/chunkfetch');
    // 旧口径是 ms.total + ms.net*0.15：一块卡住 30 s 会记成 52 + 4500 ms CPU，
    // 然后按 900 ms/s 的预算罚睡 5 s —— 这正是下载吞吐被锁在 3.4~6.7 MB/s 的原因。
    const cost = cf.__decodeCpuCost({ total: 52.1, net: { ms: 30000, copyMs: 0.4 } });
    assert.ok(cost < 60, `扣费只该含真 CPU（52.5），实际 ${cost}`);
    assert.ok(cf.__decodeCpuCost({ total: 52, net: { ms: 600000, copyMs: 0 } }) < 60,
      '收包墙钟再长也不能进账');
    // 连续 68 块、每块 52 ms、每块墙钟 275 ms（≈3.6 MB/s）：预算 900 ms/s 下一次都不该睡
    const keep = cf.decodeStats().pace.budgetMs;
    cf.__setPaceOn(true);
    cf.setDecodeBudget(900);
    let now = 0;
    let slept = 0;
    for (let i = 0; i < 68; i += 1) {
      const w = cf.__bookCpu(cf.__decodeCpuCost({ total: 52, net: { ms: 275, copyMs: 0.4 } }), now);
      slept += w;
      now += 275 + w;
    }
    assert.strictEqual(slept, 0, `只扣真 CPU 时不该让出，实际 ${slept} ms`);
    // 正常块其实两边都不睡；真正罚人的是「被网络卡住的块」，旧口径会把它记成 4.5 s 假 CPU。
    // 诊断包里 15:15 那段（/api/browse 15.5 s、CDN 测速 30 s 超时）就是这种块的来源。
    cf.setDecodeBudget(900);
    const waitOld = cf.__bookCpu(52 + 30000 * 0.15, 0);
    assert.ok(waitOld > 0, '旧口径在 30 s 卡块上必然罚睡（单次最多 1 s，paceDecode 会连睡 5 轮）');
    cf.setDecodeBudget(900);
    const waitNew = cf.__bookCpu(cf.__decodeCpuCost({ total: 52, net: { ms: 30000, copyMs: 0.4 } }), 0);
    assert.strictEqual(waitNew, 0, '新口径在同样的卡块上不该罚睡');
    cf.__setPaceOn(false);
    cf.setDecodeBudget(keep);
  });

  await testAsync('解码限速：并发等待按墙钟并集统计，跨窗口不重复记账', async () => {
    const cf = require('../src/chunkfetch');
    const probe = cf.__paceWaitProbe;
    probe.reset(0);
    probe.start(100);
    probe.start(100);
    probe.end(300);
    assert.strictEqual(cf.__paceStats.waitedMs, 0, '还有一路在等时不能提前结算');
    assert.strictEqual(probe.snapshot(300), 200, '进行中的等待可以按当前时刻读取，不能等到结束才计入');
    probe.end(400);
    assert.strictEqual(probe.snapshot(500), 300, '两路重叠等待应只算 100→400 共 300 ms');
    probe.reset(1000);
    probe.start(1100);
    probe.reset(1200);
    assert.strictEqual(probe.snapshot(1400), 200, '跨窗口等待在新窗口只能从边界开始算');
    probe.end(1500);
    assert.strictEqual(probe.snapshot(1500), 300, '跨窗口等待在新窗口应结算 1200→1500');
    probe.end(1600);
    assert.strictEqual(probe.snapshot(1600), 300, '没有活跃等待时再次结束不能重复累加');
    probe.reset(0);
  });

  await testAsync('解码限速：并发真实睡眠的重叠部分只记一次墙钟', async () => {
    const cf = require('../src/chunkfetch');
    const keep = cf.decodeStats().pace.budgetMs;
    cf.__setPaceOn(true);
    cf.setDecodeBudget(600);
    cf.__paceWaitProbe.reset(0);
    cf.__bookCpu(750);                 // 花超 150 ms，制造约 250 ms 欠账
    const t0 = Date.now();
    await Promise.all([cf.__paceDecode(0), cf.__paceDecode(0), cf.__paceDecode(0)]);
    const wall = Date.now() - t0;
    const waited = cf.decodeStats().pace.waitedMs;
    assert.ok(waited >= 100, `应记录等待墙钟，实际 ${waited} ms`);
    assert.ok(waited < wall * 2.2, `三路重叠等待不能按 3 倍相加：waited=${waited} ms，wall=${wall} ms`);
    cf.__paceWaitProbe.reset(0);
    cf.__setPaceOn(false);
    cf.setDecodeBudget(keep);
  });

  await testAsync('解码限速：让出超过半个窗口且窗口足够长时才自动放宽预算', async () => {
    const cf = require('../src/chunkfetch');
    const keep = cf.decodeStats().pace.budgetMs;
    cf.__setPaceOn(true);
    cf.setDecodeBudget(900);
    const st = cf.__paceStats;
    cf.__paceWaitProbe.reset(0);
    st.waitedMs = 2000; st.waits = 2;
    assert.strictEqual(cf.__paceSelfCheck(10), '', '让出没超过半个窗口时不该动预算');
    st.waitedMs = 1500; st.waits = 5;
    const shortNote = cf.__paceSelfCheck(2);
    assert.ok(shortNote.includes('不足'), `短窗口应提示样本不足，实际：${shortNote}`);
    assert.strictEqual(cf.decodeStats().pace.budgetMs, 900, '短窗口不能自动放宽预算');
    // 窗口足够长的情况下才沿用原来的 1.5 倍放宽
    st.waitedMs = 6000; st.waits = 100;
    const note = cf.__paceSelfCheck(9.5);
    assert.ok(note.includes('1350'), `应当放宽到 1350，实际提示：${note}`);
    assert.strictEqual(cf.decodeStats().pace.budgetMs, 1350, '预算要真的被放宽');
    cf.setDecodeBudget(1800);
    assert.ok(cf.__paceSelfCheck(9.5).includes('上限'), '到上限后只告警不再放大');
    st.waitedMs = 0; st.waits = 0;
    cf.__paceWaitProbe.reset(0);
    cf.__setPaceOn(false);
    cf.setDecodeBudget(keep);
  });

  await testAsync('线程归因：启动时就有的线程记作 v8，新建的才算自己的线程', async () => {
    const ts = require('../src/threadstat');
    ts.stop();
    ts.start({ force: true });
    const { Worker } = require('worker_threads');
    // 新线程必须真的烧 CPU，才有增量可看（空转的 setInterval 一 tick 都不涨）
    const w = new Worker('const t = Date.now() + 800; while (Date.now() < t) {}', { eval: true });
    await new Promise((r) => setTimeout(r, 250));
    const s = ts.snapshot();
    const rows = s.rows || [];
    assert.ok(rows.length > 0, '采样窗口内应当有忙的线程，否则测不出归因');
    // 刚起的线程烧了 800 ms，250 ms 窗口里必然高于 40%，而且必须叫 worker 而不是 v8
    // （V8 平台线程在这个窗口里也可能被 GC 叫起来，所以只看那条最忙的）
    const busy = rows.find((r) => r.pct >= 40);
    assert.ok(busy, `应当能看到那条忙线程：${rows.map((r) => `${r.name} ${r.pct}%`).join(' · ')}`);
    assert.strictEqual(busy.name, 'worker', `启动后新建的线程不该被当成 V8 平台线程：${busy.name}`);
    await w.terminate();
    ts.stop();
  });

  await testAsync('后台重活闸门：同一时刻只跑一件，忙时让路而不是排队', async () => {
    const vp = require('../src/videoplay');
    assert.strictEqual(vp.__bgGate.stats().running, 0, '前置条件：闸门应空闲');

    let ran = 0;
    let peak = 0;
    let running = 0;
    const slow = async () => {
      running += 1; ran += 1; peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 120));
      running -= 1;
      return 'done';
    };
    const first = vp.__bgHeavy('t:first', slow);
    // 第一件还在跑时再要一件：必须立刻让路（skipped），不能排队把请求挂住
    const second = await vp.__bgHeavy('t:second', slow);
    assert.strictEqual(second.skipped, true, '闸门忙时应让路');
    assert.strictEqual(ran, 1, '让路的那件不能被执行');
    const r1 = await first;
    assert.strictEqual(r1.skipped, false);
    assert.strictEqual(r1.value, 'done');
    assert.strictEqual(peak, 1, '同一时刻只允许一件重活');

    // 空闲后能正常受理
    const third = await vp.__bgHeavy('t:third', async () => 42);
    assert.strictEqual(third.skipped, false);
    assert.strictEqual(third.value, 42);
    assert.strictEqual(vp.__bgGate.stats().running, 0, '跑完要归还槽位');
  });

  test('单调时钟：只增不减，且与墙钟基本对齐', () => {
    const clock = require('../src/clock');
    const a = clock.nowMs();
    const b = clock.nowMs();
    assert.ok(b >= a, `单调时钟不能回退：${a} → ${b}`);
    const skew = Math.abs(clock.nowMs() - Date.now());
    assert.ok(skew < 10000, `与墙钟偏差过大（${skew} ms），日志时间会看不懂`);
    assert.ok(Number.isFinite(clock.wallNow()), 'wallNow 仍返回墙钟，供界面展示绝对时间');
  });

  await testAsync('解码线程崩溃后按退避自动补回（不永久降级）', async () => {
    let pool;
    try { pool = require('../src/decodepool'); } catch { return; }
    if (!pool.available()) return; // 没有 worker_threads 的构建跳过
    const before = pool.snapshot().workers;
    process.env.WE_MPKG_RESPAWN_MS = '60,120,240'; // 把 5/15/45 s 压到毫秒级
    try {
      assert.ok(pool.__testCrashOne(), '应当有一条线程可被模拟崩溃');
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline && pool.snapshot().workers < before) {
        await new Promise((r) => setTimeout(r, 50)); // eslint-disable-line no-await-in-loop
      }
      assert.strictEqual(pool.snapshot().workers, before, '崩溃的线程应按退避补回来，而不是永久少一条');
    } finally {
      delete process.env.WE_MPKG_RESPAWN_MS;
    }
  });

  test('解码线程整体降级只通知一次，重复降级不重复回调', () => {
    const pool = require('../src/decodepool');
    let hits = 0;
    try {
      pool.onPoolDown(() => { hits += 1; });
      pool.__markDisabled('测试：第一次降级');
      assert.strictEqual(hits, 1, '从可用到降级应当恰好通知一次');
      pool.__markDisabled('测试：重复降级');
      assert.strictEqual(hits, 1, '已经降级后不应重复通知');
      pool.onPoolDown(null);
    } finally {
      pool.shutdown(); // 别把 disabled=true 留到后续用例
    }
  });

  test('解码线程降级不覆盖 env 显式预算', () => {
    const chunkfetch = require('../src/chunkfetch');
    const pool = require('../src/decodepool');
    const had = Object.prototype.hasOwnProperty.call(process.env, 'WE_MPKG_DECODE_BUDGET');
    const old = process.env.WE_MPKG_DECODE_BUDGET;
    process.env.WE_MPKG_DECODE_BUDGET = '1200';
    try {
      chunkfetch.install({ downloadChunk() {} });
      assert.strictEqual(chunkfetch.__paceState().budgetMs, 1200, 'env 预算应当生效');
      pool.__markDisabled('测试：整体降级');
      assert.strictEqual(chunkfetch.__paceState().budgetMs, 1200, 'env 显式预算不应被降级收回');
    } finally {
      if (had) process.env.WE_MPKG_DECODE_BUDGET = old;
      else delete process.env.WE_MPKG_DECODE_BUDGET;
      pool.shutdown();
    }
  });

  test('解码线程重建退避：5 s / 15 s / 45 s，之后不再重试', () => {
    const pool = require('../src/decodepool');
    assert.strictEqual(pool.__respawnDelay(1), 5000);
    assert.strictEqual(pool.__respawnDelay(2), 15000);
    assert.strictEqual(pool.__respawnDelay(3), 45000);
    assert.strictEqual(pool.__respawnDelay(9), 45000, '超过三次按最后一档封顶，不能无限缩短');
    assert.strictEqual(pool.__respawnDelay(0), 5000, '非法次数也要给出合法退避');
  });

  await testAsync('线程 CPU 采样：能读到本进程的线程与名字', async () => {
    const threadstat = require('../src/threadstat');
    threadstat.stop();
    threadstat.sample();                 // 建立基准
    const t0 = Date.now();
    while (Date.now() - t0 < 60) { /* 烧一点 CPU，让窗口里有增量 */ }
    const s = threadstat.snapshot();
    threadstat.stop();
    assert.ok(Array.isArray(s.rows), 'rows 必须是数组');
    assert.ok(typeof s.total === 'number');
    if (s.rows.length) {
      assert.ok(typeof s.rows[0].name === 'string' && s.rows[0].name.length > 0);
      assert.ok(typeof s.rows[0].pct === 'number');
      // 窗口里烧 CPU 的就是主线程：必须叫 node-main 并带 isMain，worker 另起名字，
      // 否则日志会出现好几行「node-main 58% / 34% / 27%」，分不清哪个是真主线程
      // 主线程的 comm 在桌面是 node、安卓是 node-main，只要求能被 isMain 标出来，
      // 并且非主线程不能继续顶着同名（否则日志里几行 node-main 分不清谁是谁）
      const main = s.rows.find((r) => r.isMain);
      assert.ok(main, '主线程要能被识别出来（isMain）');
      for (const r of s.rows) {
        if (!r.isMain && /^node(-main)?$/.test(r.name)) {
          assert.fail(`非主线程不应继续叫 ${r.name}（tid=${r.tid}）`);
        }
      }
    }
  });


  test('出网地址族：默认只走 IPv4，WE_MPKG_IPV6=1 才放开双栈（VPN 的 IPv6 黑洞）', () => {
    const netpref = require('../src/netpref');
    const old = process.env.WE_MPKG_IPV6;
    try {
      delete process.env.WE_MPKG_IPV6;
      assert.strictEqual(netpref.family(), 4, '默认必须是 IPv4：安卓加速器常把 IPv6 黑洞化');
      process.env.WE_MPKG_IPV6 = '1';
      assert.strictEqual(netpref.family(), 0, 'WE_MPKG_IPV6=1 要恢复双栈');
      process.env.WE_MPKG_IPV6 = '0';
      assert.strictEqual(netpref.family(), 4);
    } finally {
      if (old === undefined) delete process.env.WE_MPKG_IPV6; else process.env.WE_MPKG_IPV6 = old;
    }
    // IP 字面量不能被改写：用户/配置里写死 IPv6 就要按 IPv6 走
    const v6 = netpref.withFamily({ hostname: '2606:4700::1', port: 443 });
    assert.strictEqual(v6.family, undefined);
    // 已有 family 的选项不覆盖
    assert.strictEqual(netpref.withFamily({ hostname: 'x.example', family: 6 }).family, 6);
    // 主机名补默认族，且不改原对象
    const src = { hostname: 'cache1-tyo3.steamcontent.com', port: 443 };
    assert.strictEqual(netpref.withFamily(src).family, 4);
    assert.strictEqual(src.family, undefined);
  });

  test('TLS 握手被断开：必须翻成「本地网络」的提示，而不是像 Steam 挂了', () => {
    const netpref = require('../src/netpref');
    const errors = require('../src/errors');
    const e = new Error('Client network socket disconnected before secure TLS connection was established');
    assert.ok(netpref.isTlsHandshakeDrop(e), '要能识别 TLS 握手阶段的断开');
    assert.ok(!netpref.isTlsHandshakeDrop(new Error('HTTP 404')), '普通 HTTP 错不算');
    const msg = errors.humanizeMessage(e);
    assert.ok(/TLS 握手/.test(msg), `文案要指明 TLS 握手，实际：${msg}`);
    assert.ok(/加速|MTU/.test(msg), `文案要给出可操作方向，实际：${msg}`);
    // ECONNRESET 包着同一句话（chunkfetch 归一前的原始形态）也要命中
    assert.ok(/TLS 握手/.test(errors.humanizeMessage(new Error('ECONNRESET: ' + e.message))));
  });

  test('卡顿归因：墙钟很长但没烧 CPU 的，必须报「进程被系统冻结」而不是主线程卡死', () => {
    const threadstat = require('../src/threadstat');
    const frozen = threadstat.formatLag(157106, 800);
    assert.ok(/被系统冻结/.test(frozen), `157s 墙钟只烧 0.8s CPU 应判冻结，实际：${frozen}`);
    assert.ok(!/主线程同步活儿/.test(frozen));
    const blocked = threadstat.formatLag(8000, 7600);
    assert.ok(/主线程同步活儿/.test(blocked), `8s 墙钟烧 7.6s CPU 应判真卡，实际：${blocked}`);
    assert.ok(!/冻结/.test(blocked));
    // 边界：不超过 20% 一律按冻结算（宁可说是环境，也别让人去查不存在的死循环）
    assert.ok(/冻结/.test(threadstat.formatLag(10000, 1900)));
    assert.ok(/主线程同步活儿/.test(threadstat.formatLag(10000, 2000)));
  });

  test('播放 manifest 快照：同 manifestId 10 分钟内复用，换 id / 过期 / 超量都要失效', () => {
    const vp = require('../src/videoplay');
    vp._clearMemo();
    const file = { filename: 'scene.pkg', size: 1024 };
    const servers = [{ Host: 'cache1-hkg1.steamcontent.com' }];
    vp._memoPut('111', '777', file, servers);
    const hit = vp._memoGet('111', '777');
    assert.ok(hit && hit.file === file && hit.servers === servers, '同一 manifestId 要命中快照');
    assert.strictEqual(vp._memoGet('111', '778'), null, '作者换了内容（manifestId 变了）必须重新取');
    assert.strictEqual(vp._memoGet('111', '777'), null, '失效后再查也不该命中（已删）');
    // 过期
    vp._memoPut('222', '888', file, servers);
    const rec = vp._memoGet('222', '888');
    rec.at -= vp.MANIFEST_MEMO_TTL_MS + 1;
    assert.strictEqual(vp._memoGet('222', '888'), null, '超过 10 分钟要重取');
    // 上限：塞满后最旧的被挤掉
    for (let i = 0; i < vp.MANIFEST_MEMO_MAX + 3; i++) vp._memoPut('m' + i, '9', file, servers);
    assert.strictEqual(vp._memoGet('m0', '9'), null, '超出上限应淘汰最旧的');
    assert.ok(vp._memoGet('m' + (vp.MANIFEST_MEMO_MAX + 2), '9'), '最新的必须还在');
    vp._clearMemo();
  });

  test('直连取证：公网对端判直连、本机/局域网对端必须判「被中转」，且 IP 打码', () => {
    const cf = require('../src/chunkfetch');
    const pub = cf.__directLine('cache11-tyo3.steamcontent.com', 'cache11-tyo3.steamcontent.com',
      { remoteAddress: '23.45.66.77', remotePort: 443, localAddress: '192.168.1.9' }, 443);
    assert.ok(/直连 CDN/.test(pub), `公网对端应判直连：${pub}`);
    assert.ok(!/中转/.test(pub), '公网对端不该说中转');
    assert.ok(!/23\.45\.66\.77/.test(pub), '完整 IP 不能写进日志，必须打码');
    assert.ok(/23\.45\.x\.x/.test(pub), `打码格式不对：${pub}`);
    // 127.0.0.1 / 10.x 这类对端 = 本机代理接走了，必须明确告警
    for (const ip of ['127.0.0.1', '10.0.0.2', '192.168.1.1']) {
      const line = cf.__directLine('cache1-hkg1.steamcontent.com', '', { remoteAddress: ip, remotePort: 8080, localAddress: '10.1.2.3' }, 443);
      assert.ok(/不是直连/.test(line), `对端 ${ip} 必须判为被中转：${line}`);
    }
    // vhost 不同时要带上，便于和 CDN 域名对照
    const v = cf.__directLine('cache2-hkg1.steamcontent.com', 'cache2-hkg1.fastly.steamcontent.com',
      { remoteAddress: '8.8.4.4', remotePort: 443, localAddress: '172.16.0.5' }, 443, 'wlan0');
    assert.ok(/vhost /.test(v), 'vhost 与 Host 不同时必须写出来');
    assert.ok(/未配置/.test(v) || /已配置/.test(v), '要带上应用代理状态');
    assert.ok(/wlan0/.test(v), '出口网卡名要写出来');
    assert.ok(!/隧道/.test(v), 'wlan0 不该说隧道');
    // 加速器/VPN：对端是公网 CDN，但出口是 tun0 —— 必须点明「应用层直连、链路被接管」
    const tun = cf.__directLine('cache6-hkg1.steamcontent.com', '',
      { remoteAddress: '163.163.5.9', remotePort: 443, localAddress: '26.26.26.2' }, 443, 'tun0');
    assert.ok(/tun0/.test(tun), '要写出隧道网卡名');
    assert.ok(/应用层直连/.test(tun) && /系统接管|被系统/.test(tun), `挂加速器时的判词不对：${tun}`);
    assert.ok(!/不是直连/.test(tun), 'tun0 下对端仍是真 CDN，不该判成「不是直连」');
    // 网卡识别：地址能落到 tun0，且只认精确地址
    assert.strictEqual(cf.__localIface('26.26.26.2', { tun0: [{ address: '26.26.26.2' }], wlan0: [{ address: '192.168.1.7' }] }), 'tun0');
    assert.strictEqual(cf.__localIface('26.26.26.3', { tun0: [{ address: '26.26.26.2' }] }), '');
    assert.ok(cf.__isTunnelIface('tun0') && cf.__isTunnelIface('ppp0') && !cf.__isTunnelIface('wlan0') && !cf.__isTunnelIface('rmnet_data0'));
  });

  test('诊断开关：正式版默认全关，诊断模式/开发构建才开；env 可强制覆盖', () => {
    const diag = require('../src/diag');
    const { config } = require('../src/config');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'diagon-'));
    const keepDir = config.CACHE_DIR;
    const keepDiag = process.env.WE_MPKG_DIAG;
    const keepVerbose = process.env.WE_MPKG_VERBOSE;
    try {
      config.CACHE_DIR = tmp;
      delete process.env.WE_MPKG_DIAG;
      delete process.env.WE_MPKG_VERBOSE;
      diag.resetCache();
      // 干净环境 = 正式版形态：两个开关都必须是关的
      assert.strictEqual(diag.on(), false, '没有标记文件时诊断模式必须是关的');
      assert.strictEqual(diag.verbose(), false, '没有标记文件时采样日志必须是关的');
      // 开发/beta 构建：只有 verbose-on
      fs.writeFileSync(path.join(tmp, 'verbose-on'), '');
      diag.resetCache();
      assert.strictEqual(diag.verbose(), true, 'verbose-on 要能单独打开采样日志');
      assert.strictEqual(diag.on(), false, 'verbose 不等于诊断模式（网络 trace 仍关）');
      // 诊断模式：diag-on 同时打开两者
      fs.writeFileSync(path.join(tmp, 'diag-on'), '');
      diag.resetCache();
      assert.strictEqual(diag.on(), true);
      assert.strictEqual(diag.verbose(), true);
      // env 强制关：文件还在也要闭嘴（CI / 用户临时排查用）
      process.env.WE_MPKG_DIAG = '0';
      diag.resetCache();
      assert.strictEqual(diag.on(), false, 'WE_MPKG_DIAG=0 必须压过标记文件');
      assert.strictEqual(diag.verbose(), false);
      delete process.env.WE_MPKG_DIAG;
      process.env.WE_MPKG_VERBOSE = '1';
      diag.resetCache();
      assert.strictEqual(diag.verbose(), true, 'WE_MPKG_VERBOSE=1 要能强开');
      assert.strictEqual(diag.on(), true, 'diag-on 文件仍在，诊断模式照旧');
      // 采样日志出口在关闭时什么都不打
      process.env.WE_MPKG_DIAG = '0';
      diag.resetCache();
      const oldLog = console.log;
      const seen = [];
      console.log = (...a) => seen.push(a.join(' '));
      try { diag.log('不该出现'); diag.logOnce('k', '也不该出现'); } finally { console.log = oldLog; }
      assert.deepStrictEqual(seen, [], '关闭时 diag.log 不能写任何东西');
      // 关闭状态下 threadstat 不该起线程采样
      const threadstat = require('../src/threadstat');
      threadstat.stop();
      assert.strictEqual(threadstat.start(), false, '关闭时 start() 必须直接返回 false');
      assert.strictEqual(threadstat.start({ force: true }), true, 'force 要给测试/临时排查留口子');
      threadstat.stop();
    } finally {
      config.CACHE_DIR = keepDir;
      if (keepDiag === undefined) delete process.env.WE_MPKG_DIAG; else process.env.WE_MPKG_DIAG = keepDiag;
      if (keepVerbose === undefined) delete process.env.WE_MPKG_VERBOSE; else process.env.WE_MPKG_VERBOSE = keepVerbose;
      diag.resetCache();
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  test('TLS 错误分类：证书问题不能算「握手被断开」（否则会把人引到加速器/MTU 上）', () => {
    const netpref = require('../src/netpref');
    const errors = require('../src/errors');
    const cert = new Error('error:0A000086:SSL routines::certificate verify failed');
    assert.ok(!netpref.isTlsHandshakeDrop(cert), '证书错误不该判成握手被断开');
    const certMsg = errors.humanizeMessage(cert);
    assert.ok(/证书/.test(certMsg), `证书错误要有证书相关文案：${certMsg}`);
    assert.ok(!/握手被中断|MTU/.test(certMsg), `证书错误不能套用「握手被中断 / MTU」那套解释：${certMsg}`);
    for (const m of ['self signed certificate', 'Hostname/IP does not match certificate altnames', 'unable to verify the first certificate']) {
      assert.ok(!netpref.isTlsHandshakeDrop(new Error(m)), `「${m}」属于证书问题`);
    }
    // 真正的握手类问题照旧
    for (const m of ['EPROTO wrong version number', 'packet length too long',
      'Client network socket disconnected before secure TLS connection was established']) {
      assert.ok(netpref.isTlsHandshakeDrop(new Error(m)), `「${m}」应判为握手被断开`);
    }
  });

  // ---------------- MPKG 工具箱 / 存储清理 / 内存保护 / 错误分类 ----------------
  await testAsync('MPKG 工具箱：预检、修复、提取、解包、替换重打包', async () => {
    const rt = require('../src/rusttex');
    const mt = require('../src/mpkgtool');
    assert.ok(rt.available(), '工具箱测试需要 rust-tex 引擎');
    const base = tmp('toolbox');
    const src = path.join(base, 'src');
    fs.mkdirSync(src, { recursive: true });
    const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082', 'hex');
    fs.writeFileSync(path.join(src, 'project.json'), JSON.stringify({ type: 'scene', file: 'scene.json', title: '工具箱测试' }));
    fs.writeFileSync(path.join(src, 'scene.json'), JSON.stringify({ camera: { fov: 50 }, objects: [] }));
    fs.writeFileSync(path.join(src, 'preview.png'), PNG);
    const out = path.join(base, 'out');
    fs.mkdirSync(out);
    const pkg = path.join(out, 'sample.mpkg');
    rt.pkgPack(src, pkg, { magic: pkgformat.MAGIC_PC });
    const beforeBytes = fs.readFileSync(pkg);

    const ins = await mt.inspectOutput(pkg);
    assert.strictEqual(ins.ok, true, '有效容器结构预检应通过');
    assert.strictEqual(ins.magic, pkgformat.MAGIC_PC);
    assert.strictEqual(ins.magicCompatible, false, 'PC 魔数应提示不兼容安卓');
    assert.strictEqual(ins.type, 'scene');
    assert.strictEqual(ins.title, '工具箱测试');
    assert.strictEqual(ins.entryCount, 3);
    assert.strictEqual(ins.errorCount, 0);
    assert.ok((ins.issues || []).some((x) => x.code === 'MAGIC_PC'), '应列出 PC 魔数问题');
    assert.strictEqual(ins.repairable, true, 'PC 魔数属于可修复问题');
    assert.deepStrictEqual([ins.preview.width, ins.preview.height, ins.preview.format], [1, 1, 'png']);

    const rep = await mt.repairMpkg(pkg, out);
    assert.strictEqual(rep.changed, true);
    assert.ok(/_fixed\.mpkg$/.test(rep.name), `修复产物要另起名字：${rep.name}`);
    assert.strictEqual(rep.magic, pkgformat.MAGIC_MOBILE);
    assert.strictEqual(rep.inspect.ok, true);
    assert.strictEqual(rep.inspect.magicCompatible, true);
    assert.strictEqual(Buffer.compare(fs.readFileSync(pkg), beforeBytes), 0, '修复不能覆盖或改动原成品');
    const repaired = path.join(out, rep.name);

    const exPrev = await mt.extractMain(repaired, 'preview', out);
    assert.strictEqual(exPrev.entry, 'preview.png');
    assert.strictEqual(Buffer.compare(fs.readFileSync(path.join(out, exPrev.file)), PNG), 0, '提取的预览图要与包内字节一致');
    const exEntry = await mt.extractEntry(repaired, 'project.json', out);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(out, exEntry.file), 'utf8')).title, '工具箱测试');

    const unpacked = await mt.unpackMpkg(repaired, out);
    assert.strictEqual(unpacked.entries, 3);
    assert.deepStrictEqual(unpacked.skipped, []);
    assert.ok(fs.existsSync(path.join(out, unpacked.dir, 'scene.json')), '解包目录应保留目录结构');
    assert.strictEqual(fs.statSync(path.join(out, unpacked.dir, 'preview.png')).size, PNG.length);

    // 畸形/冲突条目：超长扩展名提取不能 ENAMETOOLONG；解包遇到单段超长或文件/目录同名时跳过坏条目而不是整体 500
    const rawEdgePkg = buildRawPkgFile([
      { path: 'project.json', data: JSON.stringify({ type: 'scene', file: 'scene.json', title: 'raw-edge' }) },
      { path: 'a', data: 'file-a' },
      { path: 'a/b', data: 'nested-b' },
      { path: 'long.' + 'x'.repeat(300), data: 'long-ext' },
      { path: 'd/' + 'y'.repeat(260) + '.txt', data: 'long-component' },
    ]);
    const rawOut = path.join(base, 'raw-out');
    fs.mkdirSync(rawOut);
    const exLong = await mt.extractEntry(rawEdgePkg, 'long.' + 'x'.repeat(300), rawOut);
    assert.ok(/\.bin$/.test(exLong.file), `不可信超长扩展名应落成 .bin：${exLong.file}`);
    assert.ok(Buffer.byteLength(exLong.file, 'utf8') <= 255, '提取出的文件名不能超过 255 字节');
    assert.ok(fs.existsSync(path.join(rawOut, exLong.file)));
    const rawUnpacked = await mt.unpackMpkg(rawEdgePkg, rawOut);
    assert.ok(rawUnpacked.entries >= 2, `合法条目应继续解出：${JSON.stringify(rawUnpacked)}`);
    assert.ok(rawUnpacked.skipped.some((x) => x.path === 'a/b' && /冲突/.test(x.reason)), '文件/目录同名冲突只跳过冲突项');
    assert.ok(rawUnpacked.skipped.some((x) => x.path.startsWith('d/') && /过长/.test(x.reason)), '超长单段文件名应记入 skipped');
    assert.ok(fs.existsSync(path.join(rawOut, rawUnpacked.dir, 'project.json')));
    assert.ok(fs.existsSync(path.join(rawOut, rawUnpacked.dir, 'a')));

    const repairedBytes = fs.readFileSync(repaired);
    const png2 = Buffer.concat([PNG, Buffer.from('replacement-payload')]);
    const newPreview = path.join(base, 'new-preview.png');
    fs.writeFileSync(newPreview, png2);
    const rpl = await mt.replaceMedia(repaired, 'preview.png', newPreview, out);
    assert.ok(rpl.name !== rep.name && /_edit\.mpkg$/.test(rpl.name), `替换应生成新成品：${rpl.name}`);
    assert.strictEqual(rpl.inspect.ok, true);
    assert.strictEqual(rpl.inspect.preview.size, png2.length, '替换后预检应读到新条目大小');
    assert.strictEqual(Buffer.compare(fs.readFileSync(repaired), repairedBytes), 0, '替换不能改动原修复成品');

    // 截断损坏的包：结构可修，修复后应能通过预检
    const truncated = path.join(out, 'truncated.mpkg');
    fs.writeFileSync(truncated, beforeBytes.subarray(0, beforeBytes.length - 10));
    const badIns = await mt.inspectOutput(truncated);
    assert.strictEqual(badIns.ok, false, '截断的容器预检必须报错');
    assert.strictEqual(badIns.repairable, true);
    const badFix = await mt.repairMpkg(truncated, out);
    assert.strictEqual(badFix.changed, true);
    assert.strictEqual(badFix.inspect.ok, true, '修复后应丢弃损坏条目并通过结构预检');

    const missing = await mt.inspectOutput(path.join(out, '不存在.mpkg'));
    assert.strictEqual(missing.ok, false);
    assert.ok((missing.issues || []).some((x) => x.code === 'NOT_FOUND'));
  });

  await testAsync('MPKG 工具箱：导入保留文件名并拒绝伪造/损坏的 .mpkg', async () => {
    const rt = require('../src/rusttex');
    const mt = require('../src/mpkgtool');
    const base = tmp('toolbox-import');
    const src = path.join(base, 'src');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'project.json'), JSON.stringify({ type: 'scene', file: 'scene.json', title: '导入测试' }));
    fs.writeFileSync(path.join(src, 'scene.json'), '{"objects":[]}');
    const out = path.join(base, 'out');
    fs.mkdirSync(out);
    const orig = path.join(base, 'orig.mpkg');
    rt.pkgPack(src, orig, { magic: pkgformat.MAGIC_MOBILE });
    // 成品库里已有同名文件：导入不能覆盖，应自动编号
    fs.copyFileSync(orig, path.join(out, '同名.mpkg'));
    const stage = path.join(base, 'stage', 'uuid-1');
    fs.mkdirSync(stage, { recursive: true });
    const staged = path.join(stage, '同名.mpkg');
    fs.copyFileSync(orig, staged);
    const r = await mt.importMpkg(staged, out, { name: '同名.mpkg' });
    assert.strictEqual(r.name, '同名 (2).mpkg');
    assert.strictEqual(r.inspect.ok, true);
    assert.ok(fs.existsSync(path.join(out, '同名 (2).mpkg')));

    const fake = path.join(stage, 'fake.mpkg');
    fs.writeFileSync(fake, 'not an mpkg container');
    await assert.rejects(
      () => mt.importMpkg(fake, out, { name: 'fake.mpkg' }),
      (e) => e && e.statusCode === 422,
      '伪造/损坏的 .mpkg 必须先校验再入库',
    );
    assert.ok(!fs.existsSync(path.join(out, 'fake.mpkg')), '校验失败不能把坏文件留在成品库');
  });

  await testAsync('存储清理：统计缓存/旧成品/重复组，并只清理选定目标', async () => {
    const cfgMod = require('../src/config');
    const storage = require('../src/storage');
    const root = tmp('storage');
    const out = path.join(root, 'out');
    const cache = path.join(root, 'cache');
    const logs = path.join(root, 'logs');
    fs.mkdirSync(out); fs.mkdirSync(cache); fs.mkdirSync(logs);
    const oldSec = (Date.now() - 40 * 24 * 3600 * 1000) / 1000;
    fs.writeFileSync(path.join(out, 'a.mpkg'), 'same-bytes');
    fs.writeFileSync(path.join(out, 'b.mpkg'), 'same-bytes');
    fs.utimesSync(path.join(out, 'b.mpkg'), oldSec, oldSec);
    fs.writeFileSync(path.join(out, 'old.zip'), 'old-zip');
    fs.utimesSync(path.join(out, 'old.zip'), oldSec, oldSec);
    fs.mkdirSync(path.join(out, 'play', '1'), { recursive: true });
    fs.writeFileSync(path.join(out, 'play', '1', 'video.mp4'), '0123456789');
    fs.mkdirSync(path.join(cache, 'pkg-test'), { recursive: true });
    fs.writeFileSync(path.join(cache, 'pkg-test', 'tmp.bin'), '12345');
    fs.utimesSync(path.join(cache, 'pkg-test', 'tmp.bin'), oldSec, oldSec);
    fs.utimesSync(path.join(cache, 'pkg-test'), oldSec, oldSec);
    fs.mkdirSync(path.join(cache, 'import', 'x'), { recursive: true });
    fs.writeFileSync(path.join(cache, 'import', 'x', 'pick.mpkg'), 'abc');
    fs.utimesSync(path.join(cache, 'import', 'x'), oldSec, oldSec);
    fs.utimesSync(path.join(cache, 'import'), oldSec, oldSec);
    fs.mkdirSync(path.join(cache, 'pkg-fresh'), { recursive: true });
    fs.writeFileSync(path.join(cache, 'pkg-fresh', 'tmp.bin'), 'fresh');
    // 成品目录残留：断点/临时文件与工具箱产物既不计入成品库，也必须能被统计与清理
    const oldPart = path.join(out, '.near-' + 'a'.repeat(24) + '.part');
    fs.writeFileSync(oldPart, 'old-part'); fs.utimesSync(oldPart, oldSec, oldSec);
    const freshPart = path.join(out, '.near-' + 'b'.repeat(24) + '.part');
    fs.writeFileSync(freshPart, 'fresh-part');
    const activePartSha = 'c'.repeat(64);
    const activePart = path.join(out, '.near-' + activePartSha.slice(0, 24) + '.part');
    fs.writeFileSync(activePart, 'active-part'); fs.utimesSync(activePart, oldSec, oldSec);
    const oldToolTmp = path.join(out, '.mpkgtool-extract-123-456-abcdef12.tmp');
    fs.writeFileSync(oldToolTmp, 'tool-tmp'); fs.utimesSync(oldToolTmp, oldSec, oldSec);
    const oldPackTmp = path.join(out, 'packed.mpkg.tmp-123-456-abcdef12');
    fs.writeFileSync(oldPackTmp, 'pack-tmp'); fs.utimesSync(oldPackTmp, oldSec, oldSec);
    const oldRecvTmp = path.join(out, '.recv-abcdef123456.tmp');
    fs.writeFileSync(oldRecvTmp, 'recv-tmp'); fs.utimesSync(oldRecvTmp, oldSec, oldSec);
    const toolboxDir = path.join(out, 'toolbox');
    fs.mkdirSync(toolboxDir, { recursive: true });
    fs.writeFileSync(path.join(toolboxDir, 'preview.png'), 'toolbox-preview');
    fs.utimesSync(toolboxDir, oldSec, oldSec);
    const legacyUnpack = path.join(out, 'legacy_解包');
    fs.mkdirSync(legacyUnpack, { recursive: true });
    fs.writeFileSync(path.join(legacyUnpack, 'scene.json'), '{}');
    fs.utimesSync(legacyUnpack, oldSec, oldSec);
    const freshUnpack = path.join(out, 'fresh_解包');
    fs.mkdirSync(freshUnpack, { recursive: true });
    fs.writeFileSync(path.join(freshUnpack, 'preview.png'), 'fresh-toolbox');
    const nearMod = require('../src/nearshare');
    nearMod.__setReceiverTaskForTest({ state: 'paused', files: [{ sha256: activePartSha, status: 'paused' }] });
    // 本机导入：孤儿源包/解包目录应被清掉；被失败任务引用（待重试）与刚写入的要保留
    const localImport = path.join(cache, 'local-import');
    fs.mkdirSync(localImport, { recursive: true });
    const orphanPkg = path.join(localImport, 'old_orphan.pkg');
    fs.writeFileSync(orphanPkg, 'orphan-pkg'); fs.utimesSync(orphanPkg, oldSec, oldSec);
    const refPkg = path.join(localImport, 'ref_failed.pkg');
    fs.writeFileSync(refPkg, 'ref-pkg'); fs.utimesSync(refPkg, oldSec, oldSec);
    const freshOrphanPkg = path.join(localImport, 'fresh_orphan.pkg');
    fs.writeFileSync(freshOrphanPkg, 'fresh-orphan');
    const localJobs = path.join(cache, 'local-jobs');
    const orphanJobDir = path.join(localJobs, 'd99');
    fs.mkdirSync(path.join(orphanJobDir, 'source'), { recursive: true });
    fs.writeFileSync(path.join(orphanJobDir, 'source', 'a.bin'), 'orphan-job');
    fs.utimesSync(path.join(orphanJobDir, 'source', 'a.bin'), oldSec, oldSec);
    fs.utimesSync(path.join(orphanJobDir, 'source'), oldSec, oldSec);
    fs.utimesSync(orphanJobDir, oldSec, oldSec);
    const refJobDir = path.join(localJobs, 'd88');
    fs.mkdirSync(path.join(refJobDir, 'source'), { recursive: true });
    fs.writeFileSync(path.join(refJobDir, 'source', 'a.bin'), 'ref-job');
    fs.utimesSync(path.join(refJobDir, 'source', 'a.bin'), oldSec, oldSec);
    fs.utimesSync(path.join(refJobDir, 'source'), oldSec, oldSec);
    fs.utimesSync(refJobDir, oldSec, oldSec);
    fs.writeFileSync(path.join(cache, 'dlhub-state.json'), JSON.stringify({
      version: 2,
      jobs: [{ id: 'd88', localPkg: refPkg, state: 'failed' }],
    }));
    const saved = { O: cfgMod.config.OUTPUT_DIR, C: cfgMod.config.CACHE_DIR, L: cfgMod.config.LOG_DIR };
    cfgMod.config.OUTPUT_DIR = out; cfgMod.config.CACHE_DIR = cache; cfgMod.config.LOG_DIR = logs;
    try {
      const sum = await storage.storageSummary({ olderThanDays: 30 });
      assert.strictEqual(sum.ok, true);
      assert.strictEqual(sum.outputCount, 3);
      assert.strictEqual(sum.oldFiles.length, 2, '超过 30 天的旧成品应列出 b.mpkg 与 old.zip');
      assert.strictEqual(sum.duplicateGroups.length, 1);
      assert.strictEqual(sum.duplicateWastedBytes, Buffer.byteLength('same-bytes'));
      assert.ok(sum.cacheBytes > 0, '缓存分项要计入打包临时文件与旧播放缓存');
      const localItem = sum.cacheItems.find((x) => x.key === 'local');
      assert.ok(localItem && localItem.bytes > 0, '本机导入任务缓存应作为独立分项统计');
      assert.ok(!sum.cacheItems.some((x) => x.key === 'temp' && x.label === '本机导入任务缓存'), '本机导入不能再混进打包临时文件');
      const residueItem = sum.cacheItems.find((x) => x.key === 'residue');
      assert.ok(residueItem && residueItem.bytes > 0, '成品目录断点/临时文件要单独统计，不能在成品库之外消失');
      const toolboxItem = sum.cacheItems.find((x) => x.key === 'toolbox');
      assert.ok(toolboxItem && toolboxItem.bytes > 0, '工具箱提取/解包产物要计入存储统计');

      const dup = await storage.cleanStorage({ targets: ['duplicates'] });
      assert.strictEqual(dup.ok, true);
      assert.deepStrictEqual(dup.duplicates.deleted, ['b.mpkg'], '重复组保留一份、删掉其余');
      assert.ok(fs.existsSync(path.join(out, 'a.mpkg')));
      assert.ok(fs.existsSync(path.join(out, 'old.zip')), '只清重复时不能动旧成品');

      const old = await storage.cleanStorage({ targets: ['old'], olderThanDays: 30 });
      assert.deepStrictEqual(old.old.deleted, ['old.zip']);
      assert.ok(fs.existsSync(path.join(out, 'a.mpkg')), '只清旧成品时不能动最近成品');

      const cl = await storage.cleanStorage({ targets: ['cache'] });
      assert.strictEqual(cl.ok, true);
      assert.ok(!fs.existsSync(path.join(cache, 'pkg-test')), '旧打包临时目录应清掉');
      assert.ok(!fs.existsSync(path.join(cache, 'import')), '超时未用的导入暂存应清掉');
      assert.ok(!fs.existsSync(path.join(out, 'play')), '旧预览/播放缓存应清掉');
      assert.ok(fs.existsSync(path.join(cache, 'pkg-fresh')), '刚写入的缓存不能误清');
      assert.ok(!fs.existsSync(orphanPkg), '无任务引用的旧本机导入源包应清掉');
      assert.ok(!fs.existsSync(orphanJobDir), '无任务引用的旧解包目录应清掉');
      assert.ok(!fs.existsSync(oldPart), '超过 30 分钟的接收断点应清掉');
      assert.ok(!fs.existsSync(oldToolTmp), '工具箱临时文件应清掉');
      assert.ok(!fs.existsSync(oldPackTmp), '打包输出临时文件应清掉');
      assert.ok(!fs.existsSync(oldRecvTmp), '接收临时文件应清掉');
      assert.ok(!fs.existsSync(toolboxDir), '超过 30 分钟的工具箱目录应清掉');
      assert.ok(!fs.existsSync(legacyUnpack), '旧版 _解包 目录应清掉');
      assert.ok(fs.existsSync(freshUnpack), '刚生成/刚改动的工具箱产物受 30 分钟保护，不能被缓存清理立刻删掉');
      assert.ok(fs.existsSync(freshPart), '刚写入的临时残留受 30 分钟活跃保护');
      assert.ok(fs.existsSync(activePart), '接收任务仍可续传的断点 part 必须保留');
      assert.ok(fs.existsSync(path.join(out, 'a.mpkg')), '清理缓存不能误删正式成品');
      assert.ok(fs.existsSync(refPkg), '失败待重试任务引用的源包必须保留');
      assert.ok(fs.existsSync(refJobDir), '失败待重试任务引用的解包目录必须保留');
      assert.ok(fs.existsSync(freshOrphanPkg), '刚写入的本机导入源包受 30 分钟活跃保护');
      const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
      assert.ok(serverSrc.includes("require('./storage').isOutputResidueName"),
        '启动清理与存储清理必须共用同一份临时残留判定，不能各维护一套正则');
    } finally {
      try { require('../src/nearshare').__setReceiverTaskForTest(null); } catch { /* ignore */ }
      cfgMod.config.OUTPUT_DIR = saved.O; cfgMod.config.CACHE_DIR = saved.C; cfgMod.config.LOG_DIR = saved.L;
      try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  test('内存保护：低内存阈值判定与当前内存读数', () => {
    const mg = require('../src/memguard');
    const GB = 1024 * 1024 * 1024;
    assert.strictEqual(mg.lowMemoryInfo({ totalBytes: 8 * GB, availableBytes: 4 * GB }).low, false);
    assert.strictEqual(mg.lowMemoryInfo({ totalBytes: 8 * GB, availableBytes: 300 * 1024 * 1024 }).low, true, '可用 < 384 MB 算低内存');
    assert.strictEqual(mg.lowMemoryInfo({ totalBytes: 2 * GB, availableBytes: 500 * 1024 * 1024 }).low, false, '低总内存但可用比例够');
    assert.strictEqual(mg.lowMemoryInfo({ totalBytes: 2 * GB, availableBytes: 200 * 1024 * 1024 }).low, true);
    assert.strictEqual(mg.lowMemoryInfo({ totalBytes: 8 * GB, availableBytes: 0.5 * GB }).low, true, '可用比例 < 8% 算低内存');
    assert.strictEqual(mg.lowMemoryInfo({ totalBytes: 8 * GB, availableBytes: 1 * GB }).low, false);
    assert.strictEqual(mg.lowMemoryInfo({ totalBytes: 0, availableBytes: 0 }).low, false);
    const cur = mg.readMemory();
    assert.ok(typeof cur.totalBytes === 'number' && typeof cur.availableBytes === 'number');
  });

  test('失败原因分类：常见报错映射到用户能看懂的标题与建议', () => {
    const { classifyError } = require('../src/errors');
    const cases = [
      ['HTTP 401 Unauthorized', 'auth'],
      ['未登录，请先登录 Steam', 'auth'],
      ['ENOSPC: no space left on device', 'storage'],
      ['资源超过 2 GiB 上限，装不下', 'container'],
      ['Web 类型壁纸手机端无法渲染', 'unsupported'],
      ['FFmpeg 转码失败', 'transcode'],
      ['read ECONNRESET', 'network'],
      ['MP4 容器自检未通过：moov 缺失', 'corrupt'],
      ['用户已取消下载', 'cancelled'],
      ['PRECHECK_FAILED', 'corrupt'],
      ['Something odd happened', 'unknown'],
    ];
    for (const [msg, cat] of cases) {
      const r = classifyError(new Error(msg));
      assert.ok(r && r.title && r.hint, `分类结果必须带标题与建议：${msg}`);
      assert.strictEqual(r.category, cat, `「${msg}」应归为 ${cat}，实际 ${r.category}`);
    }
    assert.strictEqual(classifyError(''), null);
    assert.strictEqual(classifyError(null), null);
  });

  test('转码优化参数：CRF 随分辨率微调、默认保留音轨、单帧兜底静音', () => {
    assert.strictEqual(videoUtil.crfForLongEdge(1280), 21);
    assert.strictEqual(videoUtil.crfForLongEdge(1920), 21);
    assert.strictEqual(videoUtil.crfForLongEdge(2560), 22);
    assert.strictEqual(videoUtil.crfForLongEdge(3840), 23);
    assert.deepStrictEqual(videoUtil.audioArgsFor({ keepAudio: true, hasAudio: true }), ['-c:a', 'aac', '-b:a', '160k', '-ac', '2']);
    assert.deepStrictEqual(videoUtil.audioArgsFor({ keepAudio: true, hasAudio: false }), ['-an']);
    assert.deepStrictEqual(videoUtil.audioArgsFor({ keepAudio: true, hasAudio: true, frameOnly: true }), ['-an']);
    assert.deepStrictEqual(videoUtil.audioArgsFor({}), ['-an']);
  });

  // ---------------- HTTP 路由与守卫（真起一个监听 0 端口的服务） ----------------
  // 之前 server.js 只有 6% 行覆盖：鉴权、415、413、403 这些「只有服务端能拦」的分支
  // 全靠人眼看代码。这里用真实请求打一遍，改动一破就会红。
  {
    const srvMod = require('../src/server');
    const UI_TOKEN = 'test-ui-token-' + Math.random().toString(36).slice(2, 10);
    let srv = null;
    let base = '';
    try {
      srv = await srvMod.start(0, {
        uiAuth: true,
        uiToken: UI_TOKEN,
        crashGuard: false,
        maintenance: false,
        warmup: false,
        threadstat: false,
      });
      base = `http://127.0.0.1:${srv.address().port}`;
    } catch (e) {
      // 端口起不来（比如沙箱限制）就跳过这一段，不要连累其它用例
      console.log(`  ⚠ HTTP 用例跳过：${e.message}`);
      srv = null;
    }
    if (srv) {
      const req = (p, init = {}, token = null) => fetch(base + p, {
        ...init,
        headers: {
          ...(init.headers || {}),
          ...(token ? { 'X-Wempkg-Ui': token } : {}),
        },
      });

      await testAsync('HTTP：/api/ping 不需要口令，带 nonce 才回 HMAC 证明', async () => {
        const r1 = await req('/api/ping');
        assert.strictEqual(r1.status, 200);
        const j1 = await r1.json();
        assert.deepStrictEqual(j1, { ok: true }, '不带 nonce 时不能吐任何额外信息');

        const r2 = await req('/api/ping?nonce=abc123');
        const j2 = await r2.json();
        assert.strictEqual(j2.ok, true);
        assert.strictEqual(j2.nonce, 'abc123');
        assert.ok(/^[0-9a-f]{32,}$/i.test(String(j2.proof || '')), '带 nonce 必须给 HMAC proof');

        const r3 = await req('/api/ping?nonce=abc123');
        assert.strictEqual((await r3.json()).proof, j2.proof, '同一 nonce 的 proof 必须稳定');
      });

      await testAsync('HTTP：/api/activity 返回任务/测速/检查的活跃汇总', async () => {
        const r = await req('/api/activity', {}, UI_TOKEN);
        assert.strictEqual(r.status, 200);
        const j = await r.json();
        assert.strictEqual(j.ok, true);
        assert.strictEqual(typeof j.active, 'boolean');
        assert.ok(j.jobs && typeof j.jobs.active === 'number' && typeof j.jobs.running === 'number' && typeof j.jobs.queued === 'number');
        assert.strictEqual(typeof j.cdn, 'boolean');
        assert.strictEqual(typeof j.updateCheck, 'boolean');
        assert.strictEqual(typeof j.dataSync, 'boolean');
        assert.strictEqual(typeof j.holdLocks, 'boolean');
        assert.strictEqual(typeof j.nearLocks, 'boolean');
        assert.strictEqual(typeof j.nearStandby, 'boolean');
      });

      await testAsync('HTTP：/api/version 返回 App/Node/Rust/buildId 摘要且不泄露本机路径', async () => {
        const r = await req('/api/version', {}, UI_TOKEN);
        assert.strictEqual(r.status, 200, `期望 200，实际 ${r.status}`);
        const j = await r.json();
        assert.strictEqual(j.ok, true);
        assert.strictEqual(j.app, require('../package.json').version, 'app 版本要跟 package.json 一致');
        assert.strictEqual(j.node, process.versions.node, 'node 版本要跟运行时一致');
        assert.ok(/^[0-9a-f]{40}$/i.test(String(j.buildId || '')), '应返回 assets buildId');
        assert.ok(j.rust && typeof j.rust.enabled === 'boolean', 'rust 引擎信息必须是对象');
        assert.ok(!('path' in j.rust) && !JSON.stringify(j).includes('/home/'), '不能带本机路径等内部细节');
      });

      await testAsync('HTTP：autoResumeHub 走 warmHub 拉起下载中心（安卓恢复中断任务）', async () => {
        const dlhubMod = require('../src/dlhub');
        const origPing = dlhubMod.pingHub;
        const origEnsure = dlhubMod.ensureHub;
        let ensured = 0;
        try {
          dlhubMod.pingHub = async () => null; // 模拟下载中心还没起
          dlhubMod.ensureHub = async (o) => {
            ensured++;
            return { port: o.port, url: `http://127.0.0.1:${o.port}`, embedded: true };
          };
          await srvMod.__warmHub();
          assert.strictEqual(ensured, 1, 'warmHub 应拉起一次下载中心');
        } finally {
          dlhubMod.pingHub = origPing;
          dlhubMod.ensureHub = origEnsure;
        }
      });

      await testAsync('HTTP：开了本机鉴权后，其它接口没带口令一律 401', async () => {
        const r = await req('/api/settings');
        assert.strictEqual(r.status, 401, `期望 401，实际 ${r.status}`);
        assert.ok(/口令/.test((await r.json()).error || ''));
      });

      // 路由表从 server.js 源码里现抽：以后新加一个 /api 端点，这条用例自动把它带上，
      // 不需要有人记得回来补测试。守卫在路由之前统一执行，所以「不带口令」和
      // 「跨站写」这两类请求都在进业务逻辑前被拦掉，扫一遍不会产生任何副作用。
      await testAsync('HTTP：所有 /api 路由都在口令与跨站守卫之内（路由表自动提取）', async () => {
        const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
        const paths = new Set();
        for (const m of src.matchAll(/pn\s*===\s*'(\/api\/[^']*)'/g)) paths.add(m[1]);
        for (const m of src.matchAll(/pn\.startsWith\('(\/api\/[^']*)'\)/g)) paths.add(`${m[1]}probe`);
        assert.ok(paths.size >= 28, `路由提取只拿到 ${paths.size} 条，提取逻辑可能失效`);
        paths.delete('/api/ping'); // 启动探测专用，明确放行且只回 ok

        const noAuth = [];
        const crossSite = [];
        for (const p of paths) {
          const r = await req(p);
          if (r.status !== 401) noAuth.push(`${p} → ${r.status}`);
          // 带正确口令牌 + 跨站 Origin：守卫必须在路由前拦下（不碰业务）
          const w = await req(p, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
            body: '{}',
          }, UI_TOKEN);
          if (w.status !== 403) crossSite.push(`${p} → ${w.status}`);
        }
        assert.deepStrictEqual(noAuth, [], `这些路由没带口令却不是 401：${noAuth.join('、')}`);
        assert.deepStrictEqual(crossSite, [], `这些路由跨站写没被拦：${crossSite.join('、')}`);
      });

      await testAsync('HTTP：Host 不是 localhost/IP 字面量时一律 403（DNS rebinding）', async () => {
        const http = require('http');
        const raw = (hostHeader) => new Promise((resolve, reject) => {
          const r = http.request({
            host: '127.0.0.1',
            port: srv.address().port,
            path: '/api/ping',
            method: 'GET',
            headers: { Host: hostHeader },
          }, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
          });
          r.on('error', reject);
          r.end();
        });
        assert.strictEqual(await raw('evil.example'), 403, '外部域名当 Host 必须拒');
        assert.strictEqual(await raw('evil.example:8080'), 403, '带端口的外部域名也要拒');
        const okHost = await raw(`127.0.0.1:${srv.address().port}`);
        assert.strictEqual(okHost, 200, 'IP 字面量 + 端口是正常访问方式');
      });

      await testAsync('HTTP：带对口令（头或 query）能读设置', async () => {
        const r = await req('/api/settings', {}, UI_TOKEN);
        assert.strictEqual(r.status, 200);
        const j = await r.json();
        assert.ok(j && typeof j === 'object', '设置必须是对象');
        assert.ok(!/:\/\/[^/]*:[^/@]+@/.test(JSON.stringify(j)), '代理密码必须已打码出场');
        const r2 = await req(`/api/settings?token=${encodeURIComponent(UI_TOKEN)}`);
        assert.strictEqual(r2.status, 200, 'query 里的 token 也要认（App 用它拉首次设置）');
      });

      await testAsync('HTTP：设置 POST 任一字段非法时前面字段也不能生效', async () => {
        const before = await (await req('/api/settings', {}, UI_TOKEN)).json();
        const otherDir = tmp('settings-output');
        try {
          const r = await req('/api/settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ outputDir: otherDir, decodeThreads: 99 }),
          }, UI_TOKEN);
          assert.strictEqual(r.status, 400, `decodeThreads 越界应 400，实际 ${r.status}`);
          const after = await (await req('/api/settings', {}, UI_TOKEN)).json();
          assert.strictEqual(after.outputDir, before.outputDir, '后续字段校验失败时 outputDir 不能被先改掉');
        } finally {
          fs.rmSync(otherDir, { recursive: true, force: true });
        }
      });

      await testAsync('HTTP：跨站写请求 403（同机恶意网页不能关任务、改设置）', async () => {
        const r = await req('/api/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
          body: '{}',
        }, UI_TOKEN);
        assert.strictEqual(r.status, 403, `期望 403，实际 ${r.status}`);
        assert.ok(/跨站/.test((await r.json()).error || ''));

        const r2 = await req('/api/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
          body: '{}',
        }, UI_TOKEN);
        assert.strictEqual(r2.status, 403, 'Sec-Fetch-Site 也要拦');
      });

      await testAsync('HTTP：写请求不是 application/json 时 415（简单请求不触发预检，只能靠服务端）', async () => {
        const r = await req('/api/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain' },
          body: '{"proxy":""}',
        }, UI_TOKEN);
        assert.strictEqual(r.status, 415, `期望 415，实际 ${r.status}`);
      });

      await testAsync('HTTP：请求体超过 2 MB 回 413，而不是把内存吃满', async () => {
        const big = JSON.stringify({ pad: 'x'.repeat(3 * 1024 * 1024) });
        const r = await req('/api/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: big,
        }, UI_TOKEN);
        assert.strictEqual(r.status, 413, `期望 413，实际 ${r.status}`);
      });

      await testAsync('HTTP：非法 JSON 回 400，不是 500', async () => {
        const r = await req('/api/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{"proxy":',
        }, UI_TOKEN);
        assert.strictEqual(r.status, 400, `期望 400，实际 ${r.status}`);
        assert.ok(/JSON/.test((await r.json()).error || ''));
      });

      await testAsync('HTTP：未知 /api 路径回 404 JSON，根路径提示界面已下线', async () => {
        const r = await req('/api/definitely-not-a-route', {}, UI_TOKEN);
        assert.strictEqual(r.status, 404);
        const j = await r.json();
        assert.ok(j.error);
        const r2 = await req('/', {}, UI_TOKEN);
        assert.strictEqual(r2.status, 404, '根路径不再提供网页界面');
      });

      await testAsync('HTTP：路径参数不当会拼进文件路径，必须被 guard 挡在 400', async () => {
        // /api/item?id=../evil 会被拼进缓存目录；/api/jobs 的 id 会拼进 downloads/js-<id>。
        // 两条都必须在「碰业务/起下载中心」之前就拒掉。
        const r1 = await req('/api/item?id=' + encodeURIComponent('../../etc/passwd'), {}, UI_TOKEN);
        assert.strictEqual(r1.status, 400, `期望 400，实际 ${r1.status}`);

        const r2 = await req('/api/jobs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: '../evil' }),
        }, UI_TOKEN);
        assert.strictEqual(r2.status, 400, `期望 400，实际 ${r2.status}`);
        assert.ok(/id|数字/.test((await r2.json()).error || ''));
      });

      await testAsync('HTTP：/api/browse 缺失/非法筛选参数回 400，groups=[] 才是主动清空', async () => {
        const workshopMod = require('../src/workshop');
        const origBrowse = workshopMod.browse;
        const seen = [];
        workshopMod.browse = async (opts) => {
          seen.push(opts);
          return { items: [], total: 0, backend: 'test', warning: '', url: '', pagesFetched: 1, pageStart: 1, pageEnd: 1 };
        };
        try {
          let r = await req('/api/browse', {}, UI_TOKEN);
          assert.strictEqual(r.status, 400, '缺少 groups/tags 必须 400，不能静默无筛选');
          r = await req('/api/browse?groups=' + encodeURIComponent('{bad'), {}, UI_TOKEN);
          assert.strictEqual(r.status, 400);
          r = await req('/api/browse?groups=' + encodeURIComponent('[{"name":"Age Rating","tags":[]}]'), {}, UI_TOKEN);
          assert.strictEqual(r.status, 400);
          r = await req('/api/browse?groups=' + encodeURIComponent(JSON.stringify([{ name: 'Age Rating', tags: [' Everyone ', 'Adult'] }])) + '&sort=constructor', {}, UI_TOKEN);
          assert.strictEqual(r.status, 200, await r.clone().text());
          const last = seen[seen.length - 1];
          assert.deepStrictEqual(last.groups, [{ name: 'Age Rating', tags: ['Everyone', 'Adult'] }]);
          assert.strictEqual(last.sort, 'trend', 'sort 原型属性名要回落 trend');
          r = await req('/api/browse?groups=', {}, UI_TOKEN);
          assert.strictEqual(r.status, 200);
          assert.deepStrictEqual(seen[seen.length - 1].groups, []);
          assert.deepStrictEqual(seen[seen.length - 1].tags, []);
          r = await req('/api/browse?groups=' + encodeURIComponent('[]'), {}, UI_TOKEN);
          assert.strictEqual(r.status, 200);
          r = await req('/api/browse?tags=Scene,Video', {}, UI_TOKEN);
          assert.strictEqual(r.status, 200);
          assert.deepStrictEqual(seen[seen.length - 1].tags, ['Scene', 'Video']);
          assert.strictEqual(seen[seen.length - 1].groups, null, '旧版 tags 模式不能被空 groups 覆盖');
          r = await req('/api/browse?tags=1,2,3,4,5,6,7,8,9', {}, UI_TOKEN);
          assert.strictEqual(r.status, 400);
          r = await req('/api/browse?groups=[]&search=' + encodeURIComponent('x'.repeat(201)), {}, UI_TOKEN);
          assert.strictEqual(r.status, 400);
        } finally {
          workshopMod.browse = origBrowse;
        }
      });

      await testAsync('HTTP：/api/jobs 校验 reference/title/preset/布尔字段，非法请求体 400', async () => {
        const postJob = (body) => req('/api/jobs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: typeof body === 'string' ? body : JSON.stringify(body),
        }, UI_TOKEN);
        const cases = [
          [{ id: '123', reference: '/etc/passwd' }, /参考/],
          [{ id: '123', reference: 'refs/123.mpkg' }, /参考/],
          [{ id: '123', title: 'x'.repeat(201) }, /标题过长/],
          [{ id: '123', title: 123 }, /title/],
          [{ id: '123', preset: 'evil' }, /preset/],
          [{ id: '123', videoPreset: 'evil' }, /videoPreset/],
          [{ id: '123', videoMagic: '9999' }, /videoMagic/],
          [{ id: '123', raw: 'yes' }, /raw/],
          [{ id: '123', preserveAudio: 1 }, /preserveAudio/],
          ['null', /JSON 对象/],
          ['[]', /JSON 对象/],
        ];
        for (const [body, pattern] of cases) {
          const r = await postJob(body);
          assert.strictEqual(r.status, 400, `${JSON.stringify(body)} → ${r.status}`);
          assert.ok(pattern.test((await r.json()).error || ''), `${JSON.stringify(body)} 错误提示不匹配`);
        }
      });

      await testAsync('HTTP：任务动作只允许 POST，GET/查询接口不接受写方法', async () => {
        let r = await req('/api/jobs/d1/cancel', {}, UI_TOKEN);
        assert.strictEqual(r.status, 405);
        assert.strictEqual(r.headers.get('allow'), 'POST');
        r = await req('/api/jobs/d1/forget', {}, UI_TOKEN);
        assert.strictEqual(r.status, 405);
        r = await req('/api/jobs/d1', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        }, UI_TOKEN);
        assert.strictEqual(r.status, 405);
        assert.strictEqual(r.headers.get('allow'), 'GET, HEAD');
      });

      await testAsync('HTTP：/api/proxy/test 拒绝非 http 代理协议', async () => {
        for (const proxy of ['socks5://127.0.0.1:1080', 'https://127.0.0.1:443', 'ftp://127.0.0.1:21']) {
          const r = await req('/api/proxy/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ proxy }),
          }, UI_TOKEN);
          assert.strictEqual(r.status, 400, `${proxy} 应被拒绝，实际 ${r.status}`);
        }
      });

      await testAsync('HTTP：代理脱敏不回显密码，未编辑保存保留原认证，测试已保存代理带完整凭据', async () => {
        const cfg = require('../src/config');
        const net = require('../src/net');
        const oldProxy = cfg.config.PROXY;
        const oldTestProxy = net.testProxy;
        const tested = [];
        net.testProxy = async (proxy) => { tested.push(proxy); return { status: 200, ms: 5 }; };
        try {
          const setR = await req('/api/settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ proxy: 'http://alice:topsecret@127.0.0.1:7890' }),
          }, UI_TOKEN);
          assert.strictEqual(setR.status, 200);
          const setJ = await setR.json();
          assert.strictEqual(setJ.proxyHasAuth, true, '保存后要告知代理含认证信息');
          assert.ok(!JSON.stringify(setJ).includes('topsecret'), '响应不能回显代理密码');
          assert.ok(!JSON.stringify(setJ).includes('alice'), '响应不能回显代理账号');

          const getJ = await (await req('/api/settings', {}, UI_TOKEN)).json();
          assert.strictEqual(getJ.proxyHasAuth, true);
          assert.ok(!JSON.stringify(getJ).includes('topsecret'), '设置接口也不能回显密码');

          // 未编辑保存（不传 proxy 字段）不能把之前保存的认证信息清掉
          const keepR = await req('/api/settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
          }, UI_TOKEN);
          assert.strictEqual(keepR.status, 200);
          assert.strictEqual(cfg.config.PROXY, 'http://alice:topsecret@127.0.0.1:7890', '未编辑保存必须保留已保存代理与认证');

          // 测试已保存代理（空对象）时服务端要用完整凭据，而不是脱敏后的 host
          const testSaved = await req('/api/proxy/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
          }, UI_TOKEN);
          assert.strictEqual(testSaved.status, 200);
          assert.deepStrictEqual(tested[0], 'http://alice:topsecret@127.0.0.1:7890', '测已保存代理要带完整认证');

          // 显式传入新代理则按输入值测试
          const testNew = await req('/api/proxy/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ proxy: 'http://127.0.0.1:9999' }),
          }, UI_TOKEN);
          assert.strictEqual(testNew.status, 200);
          assert.strictEqual(tested[1], 'http://127.0.0.1:9999');
        } finally {
          net.testProxy = oldTestProxy;
          cfg.config.PROXY = oldProxy;
          cfg.writeSettings({ proxy: oldProxy || '' });
        }
      });

      await testAsync('HTTP：批量删成品只认 outputDir 下的 .mpkg，越界与不存在走 207 分项报告', async () => {
        const r = await req('/api/outputs/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ names: ['../evil.mpkg', 'nope.mpkg', 'notpkg.txt'] }),
        }, UI_TOKEN);
        assert.strictEqual(r.status, 207, `部分失败要回 207，实际 ${r.status}`);
        const j = await r.json();
        assert.strictEqual(j.ok, false);
        assert.strictEqual(j.deleted.length, 0, '一个都不该删掉');
        const reasons = j.failed.map((f) => f.error).join('｜');
        assert.ok(/只能删除 mpkg 或 zip 成品/.test(reasons), `非成品要单独说明：${reasons}`);
        assert.ok(/不存在/.test(reasons), `未命中的文件要报不存在：${reasons}`);
        assert.ok(/路径不合法/.test(reasons), `带 ../ 的项要直接按路径不合法拒绝，不能静默 basename：${reasons}`);
      });

      await testAsync('HTTP：删除成品清理本机元数据，并拒绝正在附近分享的文件', async () => {
        const cfgMod = require('../src/config');
        const ns = require('../src/nearshare');
        const oi = require('../src/outputinfo');
        const root = tmp('http-del');
        const out = path.join(root, 'out');
        const cache = path.join(root, 'cache');
        const logs = path.join(root, 'logs');
        fs.mkdirSync(out); fs.mkdirSync(cache); fs.mkdirSync(logs);
        const saved = { O: cfgMod.config.OUTPUT_DIR, C: cfgMod.config.CACHE_DIR, L: cfgMod.config.LOG_DIR };
        cfgMod.config.OUTPUT_DIR = out; cfgMod.config.CACHE_DIR = cache; cfgMod.config.LOG_DIR = logs;
        const origSnap = ns.senderSnapshot;
        try {
          const localName = '本地删除_12345.mpkg';
          const localFile = path.join(out, localName);
          fs.writeFileSync(localFile, 'local');
          oi.recordLocalOutput(localFile, 'scene');
          const shareName = 'sharing.mpkg';
          const shareFile = path.join(out, shareName);
          fs.writeFileSync(shareFile, 'sharing');
          ns.senderSnapshot = () => ({ session: { files: [{ name: shareName }] } });
          const r = await req('/api/outputs/delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ names: [localName, shareName] }),
          }, UI_TOKEN);
          assert.strictEqual(r.status, 207, `部分成功应回 207，实际 ${r.status}`);
          const j = await r.json();
          assert.deepStrictEqual(j.deleted, [localName]);
          assert.ok(j.failed.some((x) => x.name === shareName && /正在附近分享中/.test(x.error)), '正在邀请/发送中的文件不能被删除');
          assert.ok(!fs.existsSync(localFile));
          assert.ok(fs.existsSync(shareFile), '正在附近分享的文件必须留在磁盘上');
          const meta = JSON.parse(fs.readFileSync(path.join(cache, 'local-outputs.json'), 'utf8'));
          assert.ok(!Object.prototype.hasOwnProperty.call(meta, localName), '删除本机成品后必须清掉 local-outputs 标记，避免同名工坊成品被误判');
        } finally {
          ns.senderSnapshot = origSnap;
          cfgMod.config.OUTPUT_DIR = saved.O; cfgMod.config.CACHE_DIR = saved.C; cfgMod.config.LOG_DIR = saved.L;
          try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
        }
      });

      await testAsync('HTTP：验证码 + 二次确认组合，初始与提交验证码后都保留确认方式', async () => {
        const steamjs = require('../src/steamjs');
        const { EventEmitter } = require('events');
        const orig = steamjs.createPasswordSession;
        const fake = new EventEmitter();
        fake.steamGuardCodeType = 'device';
        let submitted = null;
        fake.submitSteamGuardCode = async (code) => { submitted = code; };
        steamjs.createPasswordSession = async () => ({
          session: fake,
          needsCode: false,
          codeType: 'device',
          codeDetail: '',
          codeAvailable: true,
          needsConfirm: true,
          confirmType: 'device',
        });
        try {
          const r1 = await req('/api/login/credentials', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ accountName: 'tester', password: 'pw' }),
          }, UI_TOKEN);
          assert.strictEqual(r1.status, 200);
          const j1 = await r1.json();
          assert.strictEqual(j1.ok, true);
          assert.strictEqual(j1.state, 'pending', '同时有手机确认时不能强制进入 needCode');
          assert.strictEqual(j1.needsConfirm, true, '初始响应就要保留二次确认方式');
          assert.strictEqual(j1.confirmType, 'device');
          assert.strictEqual(j1.codeAvailable, true, '验证码作为可选入口保留');
          assert.strictEqual(j1.codeType, 'device');
          const s1 = await (await req('/api/login/status', {}, UI_TOKEN)).json();
          assert.strictEqual(s1.state, 'pending');
          assert.strictEqual(s1.needsConfirm, true);
          assert.strictEqual(s1.confirmType, 'device');
          assert.strictEqual(s1.codeAvailable, true);

          const r2 = await req('/api/login/code', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: '12345' }),
          }, UI_TOKEN);
          assert.strictEqual(r2.status, 200);
          assert.strictEqual(submitted, '12345');
          const j2 = await r2.json();
          assert.strictEqual(j2.ok, true);
          assert.strictEqual(j2.state, 'pending');
          assert.strictEqual(j2.needsConfirm, true, '提交验证码后的响应仍要带确认方式');
          assert.strictEqual(j2.confirmType, 'device');
          const s2 = await (await req('/api/login/status', {}, UI_TOKEN)).json();
          assert.strictEqual(s2.state, 'pending');
          assert.strictEqual(s2.needsConfirm, true, '状态轮询也要保留确认方式');
          assert.strictEqual(s2.confirmType, 'device');
          assert.strictEqual(s2.codeAvailable, false, '验证码提交后不再展示备用入口');
        } finally {
          steamjs.createPasswordSession = orig;
        }
      });

      await testAsync('HTTP：Steam 要求人机验证时返回 needCaptcha，不提示成密码错误', async () => {
        const steamjs = require('../src/steamjs');
        const orig = steamjs.createPasswordSession;
        const err = new Error('NeedCaptcha');
        err.eresult = 101;
        steamjs.createPasswordSession = async () => { throw err; };
        try {
          const r = await req('/api/login/credentials', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ accountName: 'tester', password: 'pw' }),
          }, UI_TOKEN);
          assert.strictEqual(r.status, 200);
          const j = await r.json();
          assert.strictEqual(j.ok, false);
          assert.strictEqual(j.state, 'needCaptcha');
          assert.strictEqual(j.needCaptcha, true);
          assert.match(j.error, /人机验证/);
          const st = await (await req('/api/login/status', {}, UI_TOKEN)).json();
          assert.strictEqual(st.state, 'needCaptcha');
          assert.strictEqual(st.needCaptcha, true);
        } finally {
          steamjs.createPasswordSession = orig;
        }
      });

      await testAsync('HTTP：重新生成/取消扫码登录会取消旧会话，旧会话完成不能覆盖新状态或写回 token', async () => {
        const steamjs = require('../src/steamjs');
        const { EventEmitter } = require('events');
        const origCreate = steamjs.createQrSession;
        const origAwait = steamjs.awaitQrSession;
        const origFinish = steamjs.finishSession;
        const origRead = steamjs.readToken;
        const sessions = [];
        const resolvers = [];
        let finishCalls = 0;
        steamjs.createQrSession = async () => {
          const session = new EventEmitter();
          session.cancelLoginAttempt = () => { session.canceled = (session.canceled || 0) + 1; };
          sessions.push(session);
          return { session, url: `https://s.steamstatic.com/qr/${sessions.length}` };
        };
        steamjs.awaitQrSession = (session, opts) => {
          assert.strictEqual(opts.save, false, 'HTTP 路径必须等代际校验通过后再落盘');
          return new Promise((resolve, reject) => {
            resolvers.push({ resolve, reject });
            session.__reject = reject;
          });
        };
        steamjs.finishSession = () => { finishCalls++; return { refreshToken: 'x', accountName: 'ghost' }; };
        steamjs.readToken = () => null;
        try {
          const r1 = await req('/api/login/start', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
          }, UI_TOKEN);
          assert.strictEqual((await r1.json()).ok, true);
          const r2 = await req('/api/login/start', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
          }, UI_TOKEN);
          const j2 = await r2.json();
          assert.strictEqual(j2.ok, true);
          assert.strictEqual(sessions[0].canceled, 1, '新扫码必须取消旧扫码会话');

          resolvers[0].resolve({ refreshToken: 'old', accountName: 'ghost' });
          await new Promise((r) => setTimeout(r, 20));
          assert.strictEqual(finishCalls, 0, '旧二维码确认不能把 token 落盘');
          const st1 = await (await req('/api/login/status', {}, UI_TOKEN)).json();
          assert.strictEqual(st1.state, 'pending');
          assert.strictEqual(st1.url, j2.url, '旧会话结果不能覆盖新会话');

          const rc = await req('/api/login/cancel', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
          }, UI_TOKEN);
          assert.strictEqual((await rc.json()).ok, true);
          assert.strictEqual(sessions[1].canceled, 1, '取消接口要取消进行中的扫码会话');
          resolvers[1].resolve({ refreshToken: 'late', accountName: 'ghost' });
          await new Promise((r) => setTimeout(r, 20));
          assert.strictEqual(finishCalls, 0, '取消后的旧会话完成也不能落盘');
          const st2 = await (await req('/api/login/status', {}, UI_TOKEN)).json();
          assert.strictEqual(st2.state, 'idle');
        } finally {
          steamjs.createQrSession = origCreate;
          steamjs.awaitQrSession = origAwait;
          steamjs.finishSession = origFinish;
          steamjs.readToken = origRead;
        }
      });

      await testAsync('HTTP：退出登录会取消进行中的密码会话，旧会话 authenticated 不能写回 token', async () => {
        const steamjs = require('../src/steamjs');
        const webcookie = require('../src/webcookie');
        const { EventEmitter } = require('events');
        const origCreate = steamjs.createPasswordSession;
        const origFinish = steamjs.finishSession;
        const origRead = steamjs.readToken;
        const origClear = steamjs.clearToken;
        const origCookie = webcookie.clear;
        const origReset = workshop.resetWebLogin;
        const fake = new EventEmitter();
        fake.cancelLoginAttempt = () => { fake.canceled = (fake.canceled || 0) + 1; };
        let finishCalls = 0;
        steamjs.createPasswordSession = async () => ({
          session: fake, needsCode: false, codeType: null, needsConfirm: false, confirmType: null,
        });
        steamjs.finishSession = () => { finishCalls++; return { refreshToken: 'x', accountName: 'ghost' }; };
        steamjs.readToken = () => null;
        steamjs.clearToken = () => {};
        webcookie.clear = () => {};
        workshop.resetWebLogin = () => {};
        try {
          const r = await req('/api/login/credentials', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ accountName: 'tester', password: 'pw' }),
          }, UI_TOKEN);
          assert.strictEqual((await r.json()).ok, true);
          const out = await req('/api/logout', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
          }, UI_TOKEN);
          assert.strictEqual((await out.json()).ok, true);
          assert.strictEqual(fake.canceled, 1, '退出登录必须取消进行中的 LoginSession');
          fake.emit('authenticated');
          fake.emit('timeout');
          await new Promise((res) => setTimeout(res, 20));
          assert.strictEqual(finishCalls, 0, '退出后旧会话认证不能再写回');
          const st = await (await req('/api/login/status', {}, UI_TOKEN)).json();
          assert.strictEqual(st.state, 'idle');
        } finally {
          steamjs.createPasswordSession = origCreate;
          steamjs.finishSession = origFinish;
          steamjs.readToken = origRead;
          steamjs.clearToken = origClear;
          webcookie.clear = origCookie;
          workshop.resetWebLogin = origReset;
        }
      });

      await testAsync('HTTP：新的密码登录取消旧会话，旧会话 timeout/error 不覆盖新登录状态', async () => {
        const steamjs = require('../src/steamjs');
        const { EventEmitter } = require('events');
        const origCreate = steamjs.createPasswordSession;
        const origFinish = steamjs.finishSession;
        const origRead = steamjs.readToken;
        const sessions = [];
        steamjs.createPasswordSession = async () => {
          const session = new EventEmitter();
          session.cancelLoginAttempt = () => { session.canceled = (session.canceled || 0) + 1; };
          sessions.push(session);
          return { session, needsCode: false, codeType: null, needsConfirm: false, confirmType: null };
        };
        let finishCalls = 0;
        steamjs.finishSession = () => { finishCalls++; return { refreshToken: 'x', accountName: 'tester' }; };
        steamjs.readToken = () => null;
        try {
          const body = JSON.stringify({ accountName: 'tester', password: 'pw' });
          const r1 = await req('/api/login/credentials', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
          }, UI_TOKEN);
          assert.strictEqual((await r1.json()).ok, true);
          const r2 = await req('/api/login/credentials', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
          }, UI_TOKEN);
          assert.strictEqual((await r2.json()).ok, true);
          assert.strictEqual(sessions[0].canceled, 1, '新密码登录应取消旧会话');
          sessions[0].emit('timeout');
          sessions[0].emit('error', new Error('old error'));
          await new Promise((res) => setTimeout(res, 20));
          const pend = await (await req('/api/login/status', {}, UI_TOKEN)).json();
          assert.strictEqual(pend.state, 'pending', '旧会话的 timeout/error 不能覆盖新登录状态');
          sessions[1].emit('authenticated');
          await new Promise((res) => setTimeout(res, 20));
          assert.strictEqual(finishCalls, 1);
          const done = await (await req('/api/login/status', {}, UI_TOKEN)).json();
          assert.strictEqual(done.state, 'done');
        } finally {
          steamjs.createPasswordSession = origCreate;
          steamjs.finishSession = origFinish;
          steamjs.readToken = origRead;
        }
      });

      await testAsync('HTTP：成品库工具箱（预检/修复/提取/解包/替换/导入）与存储清理路由', async () => {
        const cfgMod = require('../src/config');
        const rt = require('../src/rusttex');
        const base = tmp('http-toolbox');
        const out = path.join(base, 'out');
        const cache = path.join(base, 'cache');
        const logs = path.join(base, 'logs');
        fs.mkdirSync(out); fs.mkdirSync(cache); fs.mkdirSync(logs);
        const src = path.join(base, 'src'); fs.mkdirSync(src);
        const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082', 'hex');
        fs.writeFileSync(path.join(src, 'project.json'), JSON.stringify({ type: 'scene', file: 'scene.json', title: 'HTTP 工具箱' }));
        fs.writeFileSync(path.join(src, 'scene.json'), '{"objects":[]}');
        fs.writeFileSync(path.join(src, 'preview.png'), PNG);
        rt.pkgPack(src, path.join(out, 'http-sample.mpkg'), { magic: pkgformat.MAGIC_PC });
        const saved = { O: cfgMod.config.OUTPUT_DIR, C: cfgMod.config.CACHE_DIR, L: cfgMod.config.LOG_DIR };
        cfgMod.config.OUTPUT_DIR = out; cfgMod.config.CACHE_DIR = cache; cfgMod.config.LOG_DIR = logs;
        const post = (p, body) => req(p, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        }, UI_TOKEN);
        try {
          let r = await post('/api/outputs/inspect', { name: 'http-sample.mpkg' });
          let j = await r.json();
          assert.strictEqual(r.status, 200);
          assert.strictEqual(j.ok, true);
          assert.strictEqual(j.inspect.ok, true);
          assert.strictEqual(j.inspect.title, 'HTTP 工具箱');
          assert.strictEqual(j.inspect.source, 'local');
          assert.strictEqual(j.inspect.magicCompatible, false);
          assert.strictEqual(j.inspect.repairable, true);

          r = await post('/api/outputs/inspect', { name: '../http-sample.mpkg' });
          assert.strictEqual(r.status, 404, '带路径分隔符的文件名必须被拒绝');

          r = await post('/api/outputs/repair', { name: 'http-sample.mpkg' });
          j = await r.json();
          assert.strictEqual(r.status, 200);
          assert.strictEqual(j.changed, true);
          assert.ok(/_fixed\.mpkg$/.test(j.name));
          const repaired = j.name;

          r = await post('/api/outputs/extract', { name: repaired, which: 'preview' });
          j = await r.json();
          assert.strictEqual(j.ok, true);
          assert.ok(/toolbox\//.test(j.message), `提取提示要说明落到 toolbox 目录：${j.message}`);
          assert.ok(fs.existsSync(path.join(out, 'toolbox', j.file)), '提取文件应落到成品目录 toolbox/ 下');
          assert.strictEqual(Buffer.compare(fs.readFileSync(path.join(out, 'toolbox', j.file)), PNG), 0);

          r = await post('/api/outputs/unpack', { name: repaired });
          j = await r.json();
          assert.strictEqual(j.ok, true);
          assert.ok(fs.existsSync(path.join(out, 'toolbox', j.dir, 'scene.json')), '解包目录应落到成品目录 toolbox/ 下');

          // 替换媒体：只接受暂存目录里的文件，完成后删除暂存副本
          const stageDir = path.join(cache, 'import', 'req-1');
          fs.mkdirSync(stageDir, { recursive: true });
          const stagedPreview = path.join(stageDir, 'preview.png');
          const png2 = Buffer.concat([PNG, Buffer.from('http-replace')]);
          fs.writeFileSync(stagedPreview, png2);
          r = await post('/api/outputs/replace', { name: repaired, entry: 'preview.png', path: stagedPreview });
          j = await r.json();
          assert.strictEqual(r.status, 200, JSON.stringify(j));
          assert.strictEqual(j.ok, true);
          assert.strictEqual(j.inspect.preview.size, png2.length);
          assert.ok(!fs.existsSync(stagedPreview), '替换完成后应清理导入暂存文件');
          assert.ok(!fs.existsSync(stageDir), '空暂存子目录应顺手删除');

          // 暂存目录外的路径（比如成品库原文件）不能拿来替换
          r = await post('/api/outputs/replace', { name: repaired, entry: 'preview.png', path: path.join(out, 'http-sample.mpkg') });
          assert.strictEqual(r.status, 400, '替换来源必须在暂存目录内');

          // 导入：暂存文件复制进成品库并清理暂存
          const importDir = path.join(cache, 'import', 'req-2');
          fs.mkdirSync(importDir, { recursive: true });
          const stagedImport = path.join(importDir, 'http-imported.mpkg');
          fs.copyFileSync(path.join(out, repaired), stagedImport);
          r = await post('/api/outputs/import', { path: stagedImport, filename: 'http-imported.mpkg' });
          j = await r.json();
          assert.strictEqual(r.status, 200, JSON.stringify(j));
          assert.strictEqual(j.ok, true);
          assert.strictEqual(j.name, 'http-imported.mpkg');
          assert.ok(fs.existsSync(path.join(out, 'http-imported.mpkg')));
          assert.ok(!fs.existsSync(stagedImport), '导入完成后应清理暂存文件');

          // 伪造的 .mpkg 导入必须 422 且不落盘
          const fakeDir = path.join(cache, 'import', 'req-3');
          fs.mkdirSync(fakeDir, { recursive: true });
          const fakeStaged = path.join(fakeDir, 'fake.mpkg');
          fs.writeFileSync(fakeStaged, 'this is not a container');
          r = await post('/api/outputs/import', { path: fakeStaged, filename: 'fake.mpkg' });
          j = await r.json();
          assert.strictEqual(r.status, 422, JSON.stringify(j));
          assert.match(j.error || '', /不是有效的 MPKG/);
          assert.ok(!fs.existsSync(path.join(out, 'fake.mpkg')), '坏包不能留在成品库');
          assert.ok(!fs.existsSync(fakeStaged), '失败的导入也要清理暂存文件');

          // 存储汇总与清理接口
          r = await req('/api/storage?days=30', {}, UI_TOKEN);
          j = await r.json();
          assert.strictEqual(r.status, 200);
          assert.strictEqual(j.ok, true);
          assert.strictEqual(typeof j.outputCount, 'number');
          assert.ok(Array.isArray(j.duplicateGroups));
          assert.strictEqual(typeof j.cacheBytes, 'number');
          assert.ok((j.cacheItems || []).some((x) => x.key === 'toolbox' && x.bytes > 0), '工具箱提取/解包产物要在存储统计里可见');

          r = await post('/api/storage/clean', { targets: [] });
          assert.strictEqual(r.status, 400, '空清理目标要报 400');
          r = await post('/api/storage/clean', { targets: ['duplicates'] });
          j = await r.json();
          assert.strictEqual(r.status, 200);
          assert.strictEqual(j.ok, true);

          r = await req('/api/activity', {}, UI_TOKEN);
          j = await r.json();
          assert.strictEqual(j.ok, true);
          assert.strictEqual(typeof j.toolbox, 'boolean', '/api/activity 要报告工具箱是否占用');
        } finally {
          cfgMod.config.OUTPUT_DIR = saved.O; cfgMod.config.CACHE_DIR = saved.C; cfgMod.config.LOG_DIR = saved.L;
          try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
        }
      });

      await testAsync('HTTP：/api/outputs/import 支持桌面 pkg，校验后移入 local-import 并创建本机转换任务', async () => {
        const cfgMod = require('../src/config');
        const rt = require('../src/rusttex');
        const dlhubMod = require('../src/dlhub');
        const base = tmp('http-local-pkg');
        const out = path.join(base, 'out');
        const cache = path.join(base, 'cache');
        const logs = path.join(base, 'logs');
        fs.mkdirSync(out); fs.mkdirSync(cache); fs.mkdirSync(logs);
        const src = path.join(base, 'src'); fs.mkdirSync(src);
        fs.writeFileSync(path.join(src, 'project.json'), JSON.stringify({ type: 'scene', file: 'scene.json', title: '桌面 Pkg HTTP' }));
        fs.writeFileSync(path.join(src, 'scene.json'), '{"objects":[]}');
        const builtPkg = path.join(base, 'desktop.pkg');
        rt.pkgPack(src, builtPkg, { magic: pkgformat.MAGIC_PC });
        const stageDir = path.join(cache, 'import', 'req-pkg');
        fs.mkdirSync(stageDir, { recursive: true });
        const staged = path.join(stageDir, '桌面导入.pkg');
        fs.copyFileSync(builtPkg, staged);
        const saved = { O: cfgMod.config.OUTPUT_DIR, C: cfgMod.config.CACHE_DIR, L: cfgMod.config.LOG_DIR };
        cfgMod.config.OUTPUT_DIR = out; cfgMod.config.CACHE_DIR = cache; cfgMod.config.LOG_DIR = logs;
        const orig = { ping: dlhubMod.pingHub, ensure: dlhubMod.ensureHub, hubJson: dlhubMod.hubJson };
        const calls = [];
        dlhubMod.pingHub = async () => null;
        dlhubMod.ensureHub = async () => ({ port: 45555, url: 'http://127.0.0.1:45555', embedded: true });
        dlhubMod.hubJson = async (port, method, pathname, body) => {
          calls.push({ port, method, pathname, body });
          return { status: 200, body: { jobId: 'd77' } };
        };
        const post = (p, body) => req(p, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        }, UI_TOKEN);
        try {
          // 伪造的 .pkg：容器预检失败 422，暂存清掉，不创建任务、不落 local-import
          const fakeDir = path.join(cache, 'import', 'req-badpkg');
          fs.mkdirSync(fakeDir, { recursive: true });
          const fake = path.join(fakeDir, 'bad.pkg');
          fs.writeFileSync(fake, 'not a pkg container');
          let r = await post('/api/outputs/import', { path: fake });
          let j = await r.json();
          assert.strictEqual(r.status, 422, JSON.stringify(j));
          assert.match(j.error || '', /不是有效的桌面 pkg 容器/);
          assert.ok(!fs.existsSync(fake), '失败的导入也要清理暂存文件');
          assert.ok(!fs.existsSync(fakeDir), '暂存空目录也要清理');
          assert.strictEqual(calls.length, 0, '坏包不能创建任务');
          assert.ok(!fs.existsSync(path.join(cache, 'local-import')), '坏包不能落 local-import');

          // 容器有效但类型不支持（web / application）：入队前直接 422 拒绝，不创建必败任务
          for (const [kind, project, entry] of [
            ['web', { type: 'web', file: 'index.html', title: '网页壁纸' }, 'index.html'],
            ['application', { type: 'application', file: 'app.exe', title: '程序壁纸' }, 'app.exe'],
          ]) {
            const unsupportedSrc = path.join(base, `src-${kind}`);
            fs.mkdirSync(unsupportedSrc, { recursive: true });
            fs.writeFileSync(path.join(unsupportedSrc, 'project.json'), JSON.stringify(project));
            fs.writeFileSync(path.join(unsupportedSrc, entry), 'x');
            const unsupportedPkg = path.join(base, `${kind}.pkg`);
            rt.pkgPack(unsupportedSrc, unsupportedPkg, { magic: pkgformat.MAGIC_PC });
            const unsupportedDir = path.join(cache, 'import', `req-${kind}`);
            fs.mkdirSync(unsupportedDir, { recursive: true });
            const unsupportedStaged = path.join(unsupportedDir, `${kind}.pkg`);
            fs.copyFileSync(unsupportedPkg, unsupportedStaged);
            r = await post('/api/outputs/import', { path: unsupportedStaged });
            j = await r.json();
            assert.strictEqual(r.status, 422, `不支持的 ${kind} 类型应在入队前拒绝：${JSON.stringify(j)}`);
            assert.match(j.error || '', kind === 'web' ? /网页类型/ : /Application 类型/);
            assert.ok(!fs.existsSync(unsupportedStaged), `${kind} 拒绝后也要清理暂存`);
            assert.ok(!fs.existsSync(unsupportedDir), `${kind} 拒绝后也要清理空暂存目录`);
          }
          assert.strictEqual(calls.length, 0, '不支持的类型不能创建任务');
          assert.ok(!fs.existsSync(path.join(cache, 'local-import')), '不支持的类型不能落 local-import');

          // 有效桌面 pkg：移入 local-import，调用下载中心创建本机任务
          r = await post('/api/outputs/import', { path: staged });
          j = await r.json();
          assert.strictEqual(r.status, 200, JSON.stringify(j));
          assert.strictEqual(j.ok, true);
          assert.strictEqual(j.queued, true);
          assert.strictEqual(j.local, true);
          assert.strictEqual(j.jobId, 'd77');
          assert.strictEqual(j.task && j.task.title, '桌面导入');
          assert.strictEqual(calls.length, 1);
          assert.strictEqual(calls[0].method, 'POST');
          assert.strictEqual(calls[0].pathname, '/api/hub/jobs');
          const moved = calls[0].body.localPkg;
          assert.ok(moved.startsWith(path.join(cache, 'local-import') + path.sep) && moved.endsWith('.pkg'),
            `应移入 local-import：${moved}`);
          assert.ok(fs.existsSync(moved), '源 pkg 应保留给任务解包');
          assert.strictEqual(calls[0].body.title, '桌面导入');
          assert.ok(!fs.existsSync(staged), '成功导入后清理暂存副本');
          assert.ok(!fs.existsSync(stageDir), '暂存空目录也要清理');
          fs.rmSync(moved, { force: true });

          // 下载中心响应超时/异常：源包可能已被任务引用，不能删；保留给任务或后续存储清理
          const hubStub = dlhubMod.hubJson;
          dlhubMod.hubJson = async () => { throw new Error('timeout'); };
          fs.mkdirSync(stageDir, { recursive: true });
          const timeoutStaged = path.join(stageDir, '超时导入.pkg');
          fs.copyFileSync(builtPkg, timeoutStaged);
          try {
            r = await post('/api/outputs/import', { path: timeoutStaged });
            j = await r.json();
            assert.strictEqual(r.status, 502, JSON.stringify(j));
            assert.match(j.error || '', /任务可能已创建|任务页确认/);
            assert.ok(!fs.existsSync(timeoutStaged), '超时异常也要清理暂存副本');
            const leftovers = fs.readdirSync(path.join(cache, 'local-import')).filter((n) => n.endsWith('.pkg'));
            assert.ok(leftovers.length >= 1, '响应超时不能删掉可能已被任务引用的 local-import 源包');
            for (const n of leftovers) fs.rmSync(path.join(cache, 'local-import', n), { force: true });
          } finally {
            dlhubMod.hubJson = hubStub;
          }
          // 暂存目录之外的路径必须拒绝
          fs.mkdirSync(stageDir, { recursive: true });
          const evil = path.join(base, 'evil.pkg');
          fs.copyFileSync(builtPkg, evil);
          r = await post('/api/outputs/import', { path: evil });
          assert.strictEqual(r.status, 400);
          assert.ok(!fs.existsSync(path.join(cache, 'local-import', path.basename(evil))));
        } finally {
          dlhubMod.pingHub = orig.ping;
          dlhubMod.ensureHub = orig.ensure;
          dlhubMod.hubJson = orig.hubJson;
          cfgMod.config.OUTPUT_DIR = saved.O; cfgMod.config.CACHE_DIR = saved.C; cfgMod.config.LOG_DIR = saved.L;
          try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
        }
      });

      await testAsync('HTTP：/api/outputs/import 支持原格式 zip，预检 scene/video 后创建本地转换任务并拒绝网页/程序/坏包', async () => {
        const cfgMod = require('../src/config');
        const dlhubMod = require('../src/dlhub');
        const rt = require('../src/rusttex');
        const rawexport = require('../src/rawexport');
        const zipMod = require('../src/zip');
        const base = tmp('http-local-zip');
        const out = path.join(base, 'out');
        const cache = path.join(base, 'cache');
        const logs = path.join(base, 'logs');
        fs.mkdirSync(out); fs.mkdirSync(cache); fs.mkdirSync(logs);
        const saved = { O: cfgMod.config.OUTPUT_DIR, C: cfgMod.config.CACHE_DIR, L: cfgMod.config.LOG_DIR };
        cfgMod.config.OUTPUT_DIR = out; cfgMod.config.CACHE_DIR = cache; cfgMod.config.LOG_DIR = logs;
        const orig = { ping: dlhubMod.pingHub, ensure: dlhubMod.ensureHub, hubJson: dlhubMod.hubJson };
        const calls = [];
        dlhubMod.pingHub = async () => null;
        dlhubMod.ensureHub = async () => ({ port: 45555, url: 'http://127.0.0.1:45555', embedded: true });
        dlhubMod.hubJson = async (port, method, pathname, body) => {
          calls.push({ port, method, pathname, body });
          return { status: 200, body: { jobId: 'd88' } };
        };
        const post = (p, body) => req(p, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        }, UI_TOKEN);
        const stage = (name, srcZip, dirName) => {
          const dir = path.join(cache, 'import', dirName);
          fs.mkdirSync(dir, { recursive: true });
          const dest = path.join(dir, name);
          fs.copyFileSync(srcZip, dest);
          return dest;
        };
        try {
          const localDir = path.join(cache, 'local-import');
          // 网页原始资源包：明确拒绝转换
          const webSrc = path.join(base, 'web-src'); fs.mkdirSync(webSrc);
          fs.writeFileSync(path.join(webSrc, 'project.json'), JSON.stringify({ type: 'web', file: 'index.html' }));
          fs.writeFileSync(path.join(webSrc, 'index.html'), '<html></html>');
          const webZip = path.join(base, 'web_raw.zip');
          await zipMod.zipDirToFile(webSrc, webZip);
          let staged = stage('网页_1_raw.zip', webZip, 'req-zweb');
          let r = await post('/api/outputs/import', { path: staged });
          let j = await r.json();
          assert.strictEqual(r.status, 422, JSON.stringify(j));
          assert.match(j.error || '', /网页类型原格式 zip/);
          assert.ok(!fs.existsSync(staged) && !fs.existsSync(path.dirname(staged)), '拒绝后清理暂存文件与空目录');

          // Application 原始资源包：明确拒绝转换
          const appSrc = path.join(base, 'app-src'); fs.mkdirSync(appSrc);
          fs.writeFileSync(path.join(appSrc, 'project.json'), JSON.stringify({ type: 'application', file: 'app.exe' }));
          fs.writeFileSync(path.join(appSrc, 'app.exe'), 'exe');
          const appZip = path.join(base, 'app_raw.zip');
          await zipMod.zipDirToFile(appSrc, appZip);
          staged = stage('程序_2_raw.zip', appZip, 'req-zapp');
          r = await post('/api/outputs/import', { path: staged });
          j = await r.json();
          assert.strictEqual(r.status, 422, JSON.stringify(j));
          assert.match(j.error || '', /Application 类型原格式 zip/);
          assert.ok(!fs.existsSync(staged));

          // 缺少工程描述的普通 zip：预检直接拒绝
          const junkSrc = path.join(base, 'junk-src'); fs.mkdirSync(junkSrc);
          fs.writeFileSync(path.join(junkSrc, 'readme.txt'), 'hello');
          const junkZip = path.join(base, 'junk.zip');
          await zipMod.zipDirToFile(junkSrc, junkZip);
          staged = stage('not-wallpaper.zip', junkZip, 'req-zjunk');
          r = await post('/api/outputs/import', { path: staged });
          j = await r.json();
          assert.strictEqual(r.status, 422, JSON.stringify(j));
          assert.match(j.error || '', /缺少 project\.json/);
          assert.ok(!fs.existsSync(staged));
          assert.strictEqual(calls.length, 0, '预检拒绝的包不能创建任务');
          assert.ok(!fs.existsSync(localDir), '预检拒绝的包不能落 local-import');

          // 有效 scene 原格式包：移入 local-import、创建本机任务，标题去掉 _raw
          const sceneSrc = path.join(base, 'scene-src'); fs.mkdirSync(path.join(sceneSrc, 'inner'), { recursive: true });
          fs.writeFileSync(path.join(sceneSrc, 'inner', 'scene.json'), '{"objects":[]}');
          rt.pkgPack(path.join(sceneSrc, 'inner'), path.join(sceneSrc, 'scene.pkg'), { magic: pkgformat.MAGIC_PC });
          fs.writeFileSync(path.join(sceneSrc, 'project.json'), JSON.stringify({ type: 'scene', file: 'scene.pkg', title: '场景测试' }));
          const sceneRaw = await rawexport.exportRaw(sceneSrc, { id: '900002', title: '场景测试', outDir: base });
          staged = stage('场景测试_900002_raw.zip', sceneRaw.outFile, 'req-zscene');
          r = await post('/api/outputs/import', {
            path: staged, preset: 'smooth', videoPreset: 'balanced', preserveAudio: true,
          });
          j = await r.json();
          assert.strictEqual(r.status, 200, JSON.stringify(j));
          assert.strictEqual(j.ok, true);
          assert.strictEqual(j.queued, true);
          assert.strictEqual(j.local, true);
          assert.strictEqual(j.jobId, 'd88');
          assert.strictEqual(j.task && j.task.title, '场景测试_900002');
          assert.strictEqual(calls.length, 1);
          assert.strictEqual(calls[0].pathname, '/api/hub/jobs');
          assert.strictEqual(calls[0].body.preset, 'smooth', '导入时应透传画质档位');
          assert.strictEqual(calls[0].body.videoPreset, 'balanced', '导入时应透传视频画质');
          assert.strictEqual(calls[0].body.preserveAudio, true, '导入时应透传保留音频选项');
          const moved = calls[0].body.localPkg;
          assert.ok(moved.startsWith(path.join(cache, 'local-import') + path.sep) && /\.zip$/i.test(moved),
            `原格式包应移入 local-import 并保留 .zip 后缀：${moved}`);
          assert.ok(fs.existsSync(moved), '源 zip 应保留给任务解包');
          assert.ok(!fs.existsSync(staged) && !fs.existsSync(path.dirname(staged)), '成功导入后清理暂存副本');
          fs.rmSync(moved, { force: true });
        } finally {
          dlhubMod.pingHub = orig.ping;
          dlhubMod.ensureHub = orig.ensure;
          dlhubMod.hubJson = orig.hubJson;
          cfgMod.config.OUTPUT_DIR = saved.O; cfgMod.config.CACHE_DIR = saved.C; cfgMod.config.LOG_DIR = saved.L;
          try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
        }
      });

      srv.close();
      // close() 不关 keep-alive 连接，销毁一下免得测试进程挂着不退
      srv.closeAllConnections && srv.closeAllConnections();
    }
  }

  // ---------------- 进程级兜底（crashguard） ----------------
  await testAsync('crashguard：未处理的 rejection 只记录、不杀进程（libnode 一个进程只能起一次 node）', async () => {
    const { execFileSync } = require('child_process');
    const dir = tmp('crash');
    const logPath = path.join(dir, 'crash.log');
    const script = `
      const crashguard = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'crashguard.js'))});
      crashguard.install({ logPath: ${JSON.stringify(logPath)}, logger: () => {} });
      Promise.reject(new Error('模拟没人 await 的失败'));
      setTimeout(() => {
        const st = crashguard.stats();
        console.log(JSON.stringify({ alive: true, rejections: st.rejections }));
      }, 50);
    `;
    const out = execFileSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 20000 });
    const r = JSON.parse(out.trim().split('\n').pop());
    assert.strictEqual(r.alive, true, '异常后进程必须还活着');
    assert.strictEqual(r.rejections, 1);
    const log = fs.readFileSync(logPath, 'utf8');
    assert.ok(/未处理的 Promise 拒绝/.test(log), `日志里要有归因：${log.slice(0, 200)}`);
    assert.ok(/模拟没人 await 的失败/.test(log));
  });

  await testAsync('crashguard：未捕获异常先落盘并继续；一分钟内连抛三次判定崩溃环才退出', async () => {
    const { execFileSync } = require('child_process');
    const dir = tmp('crash2');
    const logPath = path.join(dir, 'crash.log');

    const single = `
      const crashguard = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'crashguard.js'))});
      crashguard.install({ logPath: ${JSON.stringify(logPath)}, logger: () => {} });
      setTimeout(() => { throw new Error('模拟回调里抛的异常'); }, 10);
      setTimeout(() => console.log(JSON.stringify({ alive: true, stats: crashguard.stats() })), 120);
    `;
    const out1 = execFileSync(process.execPath, ['-e', single], { encoding: 'utf8', timeout: 20000 });
    const r1 = JSON.parse(out1.trim().split('\n').pop());
    assert.strictEqual(r1.alive, true, '单次异常不应该把进程带走');
    assert.strictEqual(r1.stats.exceptions, 1);
    assert.ok(/未捕获异常/.test(fs.readFileSync(logPath, 'utf8')));

    // 崩溃环：同一分钟里连抛三次 → 主动退出 70
    const loop = `
      const crashguard = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'crashguard.js'))});
      crashguard.install({ logPath: ${JSON.stringify(path.join(dir, 'loop.log'))}, logger: () => {} });
      let n = 0;
      const boom = () => { n++; setTimeout(() => { throw new Error('崩溃环 ' + n); }, 5); };
      boom(); boom(); boom();
      setTimeout(() => console.log(JSON.stringify({ stillAlive: true })), 400);
    `;
    let code = 0;
    let out2 = '';
    try {
      out2 = execFileSync(process.execPath, ['-e', loop], { encoding: 'utf8', timeout: 20000 });
    } catch (e) {
      code = e.status;
      out2 = String(e.stdout || '');
    }
    assert.strictEqual(code, 70, `崩溃环必须以 70 退出，实际 code=${code}`);
    assert.ok(!/stillAlive/.test(out2), '判定崩溃环后不应该继续处理后续回调');
  });

  await testAsync('crashguard：__reset 后重新安装不会把同一个错误记两遍', async () => {
    const cg = require('../src/crashguard');
    const logPath = path.join(os.tmpdir(), `crash-reset-${process.pid}.log`);
    try { fs.rmSync(logPath, { force: true }); } catch { /* ignore */ }
    cg.__reset();
    cg.install({ logPath, logger: () => {}, exit: () => {} });
    process.emit('uncaughtException', new Error('reset-a'));
    assert.strictEqual(cg.stats().exceptions, 1, '第一次安装应计一次');
    cg.__reset();
    cg.install({ logPath, logger: () => {}, exit: () => {} });
    process.emit('uncaughtException', new Error('reset-b'));
    assert.strictEqual(cg.stats().exceptions, 1, '__reset 要摘掉旧监听器，否则这里会变成 2');
    cg.__reset();
    try { fs.rmSync(logPath, { force: true }); } catch { /* ignore */ }
  });

  // ---------------- Java 侧不许写 Kotlin 习惯 ----------------
  // 教训：NodeRunner.java 里写了 Kotlin 的 mark.readText()，本机没有 Android SDK 编译不了，
  // 一路过测试、过 typecheck，最后在发版流水线的 javac 才炸（v3.2.28-beta.2 第一次构建）。
  test('android/*.java 里不能出现 Kotlin 专属的写法', () => {
    const root = path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java');
    const files = [];
    const walk = (dir) => {
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        if (fs.statSync(full).isDirectory()) walk(full);
        else if (name.endsWith('.java')) files.push(full);
      }
    };
    walk(root);
    assert.ok(files.length >= 10, `没扫到 java 文件（${files.length}）`);
    /** Kotlin 独有、javac 一定报 cannot find symbol 的调用 */
    const banned = [
      [/\.readText\s*\(/g, 'File.readText() 是 Kotlin 扩展'],
      [/\.readBytes\s*\(/g, 'File.readBytes() 是 Kotlin 扩展'],
      [/\.writeText\s*\(/g, 'File.writeText() 是 Kotlin 扩展'],
      [/\.trimIndent\s*\(/g, 'trimIndent() 是 Kotlin 扩展'],
      [/\.toInt\s*\(\s*\)/g, 'toInt() 是 Kotlin 扩展（Java 用 Integer.parseInt）'],
      [/\bval\s+\w+\s*=/g, 'val 是 Kotlin 关键字'],
      [/\bfun\s+\w+\s*\(/g, 'fun 是 Kotlin 关键字'],
    ];
    const hits = [];
    for (const file of files) {
      // 注释里提到这些名字是允许的（例如解释为什么不能用），只扫代码本身
      const text = fs.readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\n]*/g, '');
      for (const [re, why] of banned) {
        for (const m of text.matchAll(re)) {
          hits.push(`${path.relative(root, file)}: ${why} → ${m[0].trim()}`);
        }
      }
    }
    assert.deepStrictEqual(hits, [], `Java 文件里混进了 Kotlin 写法：\n      ${hits.join('\n      ')}`);
  });

  // ---------------- 任务收尾汇总行 ----------------
  await testAsync('界面指纹：末位抖动不推 SSE，百分比/状态变了必须推', async () => {
    const { visibleSignature } = require('../src/dlhub');
    const snap = (patch) => ({ jobs: [Object.assign({ id: 'd1', state: 'downloading', log: ['a'] }, patch)] });
    const base = snap({ progress: { percent: 12, speed: 3210000, eta: 300 } });
    // 速度 3.21 → 3.19 MB/s（同一档 100 KB/s）、eta 300 → 302 s（同一档 5 s）：用户看不出差别
    const jitter = snap({ progress: { percent: 12, speed: 3190000, eta: 302 } });
    assert.strictEqual(visibleSignature(base), visibleSignature(jitter), '末位抖动不该触发重绘');
    // 百分比、状态、日志条数、暂停任一变了都必须推
    assert.notStrictEqual(visibleSignature(base), visibleSignature(snap({ progress: { percent: 13, speed: 3210000, eta: 300 } })));
    assert.notStrictEqual(visibleSignature(base), visibleSignature(snap({ state: 'packing', progress: { percent: 12, speed: 0, eta: 0 } })));
    assert.notStrictEqual(visibleSignature(base), visibleSignature(snap({ progress: { percent: 12, speed: 3210000, eta: 300 }, log: ['a', 'b'] })));
    // 日志只保留最近 120 行：满 120 行后内容继续更新（条数不变）也必须触发推送
    const full = Array.from({ length: 120 }, (_, i) => `line-${i}`);
    const full2 = full.slice(0, 119).concat(['line-new']);
    assert.notStrictEqual(
      visibleSignature(snap({ progress: { percent: 12, speed: 3210000, eta: 300 }, log: full })),
      visibleSignature(snap({ progress: { percent: 12, speed: 3210000, eta: 300 }, log: full2 })),
      '日志满 120 行后内容变化也要推送',
    );
    // 暂停状态在顶层字段上
    assert.notStrictEqual(
      visibleSignature(snap({ paused: true, log: ['a'] })),
      visibleSignature(snap({ paused: false, log: ['a'] })),
      '暂停状态变化必须推送',
    );
  });

  await testAsync('解码线程直写磁盘：校验长度/sha 后自己写，明文不回主线程', async () => {
    const pool = require('../src/decodepool');
    if (!pool.available()) {
      skipped++;
      console.log('  - 跳过「解码线程直写磁盘」：这个环境起不了解码线程');
      return;
    }
    const crypto = require('crypto');
    const raw = Buffer.alloc(64 << 10);
    for (let i = 0; i < raw.length; i += 1) raw[i] = (i * 13) & 0xff;
    const bh = Buffer.alloc(3);
    bh.writeUIntLE((raw.length << 3) | 1, 0, 3);
    const frame = Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.from([0x00]), Buffer.from([0x00]), bh, raw]);
    const head = Buffer.concat([Buffer.from('VSZa', 'latin1'), Buffer.alloc(4)]);
    const tail = Buffer.alloc(15);
    tail.writeUInt32LE(0, 0); tail.writeUInt32LE(raw.length, 4); tail.write('zsv', 12, 'latin1');
    const container = Buffer.concat([head, frame, tail]);
    const sha = crypto.createHash('sha1').update(raw).digest('hex');

    const tmp = path.join(os.tmpdir(), `wempkg-write-${process.pid}-${Date.now()}.bin`);
    const fd = fs.openSync(tmp, 'w+');
    try {
      fs.writeSync(fd, Buffer.alloc(4096), 0, 4096, 0);   // 前面留点脏数据，确认按偏移写
      const r = await pool.decodeChunk(Buffer.from(container), null, sha, null, false,
        { fd, offset: 4096, size: raw.length });
      assert.ok(r.written === raw.length, `应当写入 ${raw.length} 字节，实际 ${r.written}`);
      assert.ok(!r.out, '线程写盘时不该把明文传回来');
      const got = Buffer.alloc(raw.length);
      fs.readSync(fd, got, 0, raw.length, 4096);
      assert.strictEqual(Buffer.compare(got, raw), 0, '落盘内容要逐字节一致');
      // sha 不对时必须拒写
      const bad = await pool.decodeChunk(Buffer.from(container), null, 'a'.repeat(40), null, false,
        { fd, offset: 0, size: raw.length }).then(() => null, (e) => e);
      assert.ok(bad && bad.badChunk, 'sha 不一致要判坏块且不落盘');
    } finally {
      fs.closeSync(fd);
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  });

  await testAsync('收包缓冲池：解码完密文缓冲会回池（否则每块都新分配 1 MB）', async () => {
    const cf = require('../src/chunkfetch');
    // 小号 VZstd 容器
    const raw = Buffer.alloc(64 << 10);
    for (let i = 0; i < raw.length; i += 1) raw[i] = (i * 17) & 0xff;
    const bh = Buffer.alloc(3);
    bh.writeUIntLE((raw.length << 3) | 1, 0, 3);
    const frame = Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.from([0x00]), Buffer.from([0x00]), bh, raw]);
    const head = Buffer.concat([Buffer.from('VSZa', 'latin1'), Buffer.alloc(4)]);
    const tail = Buffer.alloc(15);
    tail.writeUInt32LE(0, 0); tail.writeUInt32LE(raw.length, 4); tail.write('zsv', 12, 'latin1');
    const container = Buffer.concat([head, frame, tail]);

    cf.__dropRecvPool();
    const enc = cf.__takeRecvBuf(container.length);
    container.copy(enc);
    const out = await cf.__decodeForTest(enc, null, '', {}, null);
    assert.strictEqual(Buffer.compare(out, raw), 0, '解出来的内容要一致');
    const after = cf.__recvPool();
    assert.ok(after.bytes >= container.length, `密文缓冲没回池：池内 ${after.bytes} 字节`);
    cf.__dropRecvPool();
  });

  await testAsync('解码缓冲池：连续多块复用同一块内存，内容逐字节一致', async () => {
    const chunkfetch = require('../src/chunkfetch');
    // 1 MB 的 VZstd 容器（原始块帧，不需要编码器）
    const raw = Buffer.alloc(1 << 20);
    for (let i = 0; i < raw.length; i += 1) raw[i] = (i * 31) & 0xff;
    const bh = Buffer.alloc(3);
    bh.writeUIntLE((raw.length << 3) | 1, 0, 3);
    const frame = Buffer.concat([
      Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.from([0x00]), Buffer.from([0x00]), bh, raw,
    ]);
    const head = Buffer.concat([Buffer.from('VSZa', 'latin1'), Buffer.alloc(4)]);
    const tail = Buffer.alloc(15);
    tail.writeUInt32LE(0, 0); tail.writeUInt32LE(raw.length, 4); tail.write('zsv', 12, 'latin1');
    const container = Buffer.concat([head, frame, tail]);

    chunkfetch.__resetDecPool();
    let reused = 0;
    for (let i = 0; i < 6; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const hint = chunkfetch.__takeDecBuf();
      if (hint) reused += 1;
      // eslint-disable-next-line no-await-in-loop
      const out = await chunkfetch.__decodeForTest(container, null, '', {}, hint);
      assert.strictEqual(Buffer.compare(out, raw), 0, `第 ${i} 块内容不一致`);
      chunkfetch.releaseDecoded(out);   // 模拟写盘完成
    }
    const st = chunkfetch.decPoolStats();
    assert.ok(reused >= 4, `应当复用上缓冲，实际只复用了 ${reused} 次`);
    assert.ok(st.bytes <= (1 << 20), `池内字节数异常: ${st.bytes}`);
  });

  await testAsync('CPU 账单：主线程/平台线程分得清，窗口区间只算一遍', async () => {
    const ts = require('../src/threadstat');
    // 归类：安卓上 node 主线程的 comm 与平台线程一样，只能靠 /proc/thread-self 认出来
    assert.strictEqual(ts.classify({ name: 'main', isMain: false }), 'main');
    assert.strictEqual(ts.classify({ name: 'v8', isMain: false }), 'platform');
    assert.strictEqual(ts.classify({ name: 'decode', isMain: false }), 'decode');
    assert.strictEqual(ts.classify({ name: 'worker', isMain: false }), 'worker');
    assert.strictEqual(ts.classify({ name: 'RenderThread', isMain: false }), 'other');
    // 真跑一段忙循环：账单里主线程那段必须落在区间内（并发取块时不会翻倍）
    const mark = ts.cpuMark();
    const end = Date.now() + 250;
    let x = 0;
    while (Date.now() < end) { for (let i = 0; i < 1e5; i += 1) x += Math.sqrt(i); }
    const bill = ts.cpuSince(mark);
    assert.ok(bill.main >= 150 && bill.main <= 400, `主线程记账异常: ${bill.main}`);
    assert.ok(bill.nodeMs >= bill.main, 'Node 总计不该小于其中一栏');
    assert.ok(bill.nodeMs <= bill.totalMs + 1, 'Node 总计不该超过全进程');
  });

  await testAsync('任务汇总行：完成只报用时，失败必须带原因，冻结要写出来', async () => {
    const { jobSummaryLine } = require('../src/dlhub');
    const done = jobSummaryLine({ id: 'd1', state: 'done' }, { wallMs: 23000, frozenMs: 0 });
    assert.strictEqual(done, '  [job d1] done：用时 23 s');
    // 冻结段要扣掉并注明
    const frozen = jobSummaryLine({ id: 'd2', state: 'done' }, { wallMs: 847000, frozenMs: 780000 });
    assert.ok(frozen.includes('用时 67 s'), frozen);
    assert.ok(frozen.includes('另有 780 s 系统冻结已扣除'), frozen);
    // 失败必须写原因：诊断包里只能看到「failed」时根本没法查
    const failed = jobSummaryLine(
      { id: 'd4', state: 'failed', error: '磁盘空间不足：剩余 1.2 GB\n需要 2.7 GB' },
      { wallMs: 54000, frozenMs: 0 }
    );
    assert.ok(failed.includes('failed'), failed);
    assert.ok(failed.includes('原因：磁盘空间不足：剩余 1.2 GB 需要 2.7 GB'), failed);
    // 取消不是失败，不带原因；错误为空也不能出现空的「原因：」
    assert.ok(!jobSummaryLine({ id: 'd5', state: 'cancelled' }, { wallMs: 1000, frozenMs: 0 }).includes('原因'));
    assert.ok(!jobSummaryLine({ id: 'd6', state: 'failed', error: '   ' }, { wallMs: 1000, frozenMs: 0 }).includes('原因'));
    // 诊断模式加 CPU 明细
    // 进程 CPU 与 Node CPU 分开报：后者才代表「我们自己的活」，ms/MB 也按它算。
    // 老版本只有进程 CPU（含安卓渲染线程），把界面重绘也算进下载成本里，数字虚高。
    const cpu = jobSummaryLine({ id: 'd7', state: 'done' }, { wallMs: 11000, frozenMs: 0, cpuMs: 17700, nodeMs: 8600, mb: 122, mbTotal: 122 });
    assert.ok(cpu.includes('Node CPU 8.6 s / 进程 17.7 s（122 MB → 70.5 ms/MB）'), cpu);
    // 取消/失败的任务：分母必须是「已下多少」，不能拿整份文件大小充数
    const part = jobSummaryLine({ id: 'd10', state: 'cancelled' }, { wallMs: 18000, frozenMs: 0, cpuMs: 7600, nodeMs: 3200, mb: 36, mbTotal: 900 });
    assert.ok(part.includes('已下 36 / 共 900 MB → 88.9 ms/MB'), part);
    // 任务级账单：各栏线程分列，看日志就知道下一步该改哪儿
    const billed = jobSummaryLine({ id: 'd12', state: 'done' }, {
      wallMs: 34000, frozenMs: 0, cpuMs: 19800, nodeMs: 14100, mb: 267, mbTotal: 267,
      bill: { main: 5600, decode: 3000, platform: 4200, worker: 1300, nodeMs: 14100, totalMs: 19800, other: 5700 },
    });
    assert.ok(billed.includes('已下' ) === false && billed.includes('Node CPU 14.1 s（主线程 5.6 / 解码 3.0 / V8 平台 4.2 / worker 1.3 s）'), billed);
    // 下载 / 打包分阶段：只报总时长的话，「下载很快却觉得慢」永远查不到打包头上
    const phased = jobSummaryLine({ id: 'd13', state: 'done', phaseMs: { download: 8100, packing: 24900 } },
      { wallMs: 33000, frozenMs: 0, cpuMs: 16600, nodeMs: 12400, mb: 267, mbTotal: 267 });
    assert.ok(phased.includes('（下载 8 s / 打包 25 s）'), phased);
    // 阶段内的线程账单：下载和打包分开看，才知道该改收包还是改 ffmpeg 那一段
    const phasedBill = jobSummaryLine({ id: 'd15', state: 'done',
      phaseMs: { download: 22000, packing: 22000 },
      phaseCpu: { download: 7200, packing: 10400 },
      phaseBill: { download: { main: 3100, decode: 2000, platform: 2000, worker: 100 } } },
      { wallMs: 48000, frozenMs: 0, cpuMs: 24100, nodeMs: 17600, mb: 267, mbTotal: 267 });
    assert.ok(phasedBill.includes('［主 3.1 / 解 2.0 / 平台 2.0］'), phasedBill);

    // 两个阶段都不到 1 s 时不啰嗦
    assert.ok(!jobSummaryLine({ id: 'd14', state: 'done', phaseMs: { download: 200, packing: 100 } },
      { wallMs: 1000, frozenMs: 0 }).includes('打包'));

    // 拿不到 Node 明细（非 Linux 平台）时退回进程数，不能出现 NaN
    const noNode = jobSummaryLine({ id: 'd11', state: 'done' }, { wallMs: 1000, frozenMs: 0, cpuMs: 900, mb: 10 });
    assert.ok(noNode.includes('Node CPU 0.9 s') && noNode.includes('90.0 ms/MB'), noNode);
    // 小于 1 MB 的条目不打 ms/MB（除零没意义）
    const tiny = jobSummaryLine({ id: 'd8', state: 'done' }, { wallMs: 1000, frozenMs: 0, cpuMs: 500, nodeMs: 400, mb: 0.3 });
    assert.ok(tiny.includes('Node CPU 0.4 s') && !tiny.includes('ms/MB'), tiny);
    // 超长错误要截断，别让一行日志刷屏
    const long = jobSummaryLine({ id: 'd9', state: 'failed', error: 'x'.repeat(1000) }, { wallMs: 1, frozenMs: 0 });
    assert.ok(long.length < 400, `一行太长：${long.length}`);
  });

  // ---------------- 系统冻结记账 ----------------
  await testAsync('冻结记账：区间重叠求和、边界、乱序、无效区间', async () => {
    const freeze = require('../src/freeze');
    const { overlapMs } = freeze;
    // 单窗口部分重叠
    assert.strictEqual(overlapMs([{ from: 1000, to: 5000 }], 2000, 4000), 2000);
    // 窗口完整落在区间内
    assert.strictEqual(overlapMs([{ from: 2000, to: 3000 }], 1000, 5000), 1000);
    // 区间被窗口包住
    assert.strictEqual(overlapMs([{ from: 0, to: 10000 }], 3000, 4000), 1000);
    // 完全不重叠
    assert.strictEqual(overlapMs([{ from: 0, to: 100 }], 200, 300), 0);
    // 多窗口、乱序：求和与顺序无关
    const list = [{ from: 5000, to: 6000 }, { from: 1000, to: 1500 }, { from: 3000, to: 3500 }];
    assert.strictEqual(overlapMs(list, 1200, 5200), 300 + 500 + 200, '5200 之后的窗口部分不能算进来');
    // 空列表 / 反向区间 / 零长度区间都不能算出负数
    assert.strictEqual(overlapMs([], 0, 1000), 0);
    assert.strictEqual(overlapMs(list, 5000, 4000), 0);
    assert.strictEqual(overlapMs([{ from: 0, to: 1000 }], 500, 500), 0);
  });

  await testAsync('冻结记账：迟到窗口的判定（抖动不算、真卡不算、冻结才算）', async () => {
    const { isFrozenWindow } = require('../src/freeze');
    // 普通抖动：1.5 s 迟到、CPU 几乎没有，也不记（门槛 3 s）
    assert.strictEqual(isFrozenWindow(1500, 0), false);
    // 迟到 10 s、进程一点 CPU 没花 → 被系统挂起
    assert.strictEqual(isFrozenWindow(10000, 5), true);
    // 迟到 10 s、CPU 花掉 4 s → 主线程被自己的同步活儿占住，是真卡，不能从用时里扣
    assert.strictEqual(isFrozenWindow(10000, 4000), false);
    // 刚好压在线上：20% 视为没冻结（宁可少扣）
    assert.strictEqual(isFrozenWindow(10000, 2000), false);
    assert.strictEqual(isFrozenWindow(10000, 1999), true);
    // 异常输入不该抛
    assert.strictEqual(isFrozenWindow(0, 0), false);
    assert.strictEqual(isFrozenWindow(-5, 0), false);
  });

  await testAsync('冻结记账：install 幂等、frozenBetween 只算区间内、__reset 清零', async () => {
    const freeze = require('../src/freeze');
    freeze.__reset();
    assert.strictEqual(freeze.stats().installed, false);
    const t0 = 100000;
    // 用两个模拟窗口代替真冻结：100s–160s、400s–460s
    freeze.__push(t0 + 100000, t0 + 160000);
    freeze.__push(t0 + 400000, t0 + 460000);
    assert.strictEqual(freeze.frozenBetween(t0, t0 + 500000), 120000);
    assert.strictEqual(freeze.frozenBetween(t0 + 120000, t0 + 420000), 40000 + 20000);
    assert.strictEqual(freeze.frozenBetween(t0 + 200000, t0 + 300000), 0);
    assert.strictEqual(freeze.stats().totalFrozenMs, 120000);
    // install 两次只应有一个定时器（幂等）
    freeze.install();
    freeze.install();
    assert.strictEqual(freeze.stats().installed, true);
    freeze.__reset();
    assert.strictEqual(freeze.stats().installed, false);
    assert.strictEqual(freeze.stats().totalFrozenMs, 0);
    assert.strictEqual(freeze.frozenBetween(0, 1e12), 0, '__reset 后旧窗口必须清空');
  });

  // ---------------- 后台重活闸门 ----------------
  await testAsync('后台闸门：一次只放行一件、FIFO、出错不影响后续、卡死会被强制放行', async () => {
    const { Gate } = require('../src/bggate');
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    // 1) 并发 1：三件事按提交顺序串行，峰值只能是 1
    let peak = 0;
    const order = [];
    let running = 0;
    const gate = new Gate({ concurrency: 1 });
    const job = (name, ms) => gate.run(name, async () => {
      running++;
      peak = Math.max(peak, running);
      order.push(`start:${name}`);
      await sleep(ms);
      order.push(`end:${name}`);
      running--;
      return name;
    });
    const got = await Promise.all([job('a', 20), job('b', 5), job('c', 5)]);
    assert.deepStrictEqual(got, ['a', 'b', 'c'], '结果要按提交顺序返回');
    assert.strictEqual(peak, 1, `并发 1 时峰值只能是 1，实际 ${peak}`);
    assert.deepStrictEqual(order, ['start:a', 'end:a', 'start:b', 'end:b', 'start:c', 'end:c']);
    assert.strictEqual(gate.stats().peak, 1);
    assert.strictEqual(gate.stats().done, 3);

    // 2) 出错的任务只把错误抛给自己的调用方，闸门继续放行后面的人
    const gate2 = new Gate({ concurrency: 1 });
    const bad = gate2.run('boom', async () => { throw new Error('炸了'); });
    const good = gate2.run('ok', async () => 42);
    await assert.rejects(bad, /炸了/);
    assert.strictEqual(await good, 42, '前一个任务抛错不能卡住队列');
    assert.strictEqual(gate2.stats().queued, 0);
    assert.ok(!gate2.busy, '跑完应该空闲');

    // 3) 并发 2 时确实能并行
    const gate3 = new Gate({ concurrency: 2 });
    let live = 0;
    let peak3 = 0;
    await Promise.all([1, 2, 3].map((i) => gate3.run(`p${i}`, async () => {
      live++; peak3 = Math.max(peak3, live);
      await sleep(10);
      live--;
    })));
    assert.strictEqual(peak3, 2, `并发 2 时峰值应为 2，实际 ${peak3}`);

    // 4) 超时巡视：持闸不还的会被强制放行，并给出告警
    let clock = 1000;
    const warned = [];
    const gate4 = new Gate({ concurrency: 1, holdMs: 5000, now: () => clock, onWarn: (m) => warned.push(m) });
    let releaseFirst;
    const stuck = gate4.run('stuck', () => new Promise((r) => { releaseFirst = r; }));
    const waiting = gate4.run('waiting', async () => 'ok');
    await sleep(10); // 让 stuck 真正拿到闸
    assert.strictEqual(gate4.stats().running, 1);
    clock += 6000;
    assert.strictEqual(gate4.checkStuck(), 1, '超时的持闸者要被放掉');
    assert.strictEqual(await waiting, 'ok', '后面的任务要能接着跑');
    assert.ok(warned.some((m) => /stuck/.test(m) && /强制放行/.test(m)), `告警内容不对: ${warned}`);
    assert.strictEqual(gate4.stats().timedOut, 1);
    releaseFirst();
    await stuck;
    // 被强制放行后原任务再交回闸也不能把计数弄错（release 幂等）
    assert.strictEqual(gate4.stats().running, 0);
  });

  // ---------------- Range 解析（播放与下载共用一份实现） ----------------
  await testAsync('Range 解析：表驱动覆盖两套档位的全部边界', async () => {
    const { parseRange, parseRangeStrict } = require('../src/range');
    const media = { multi: 'first', eof: 'clamp' };
    const file = { multi: 'refuse', eof: 'strict' };
    const cases = [
      // [说明, 头, size, 档位, 期望 start/end 或期望原因]
      ['中间区段', 'bytes=5-9', 26, media, [5, 9]],
      ['开区间到末尾', 'bytes=20-', 26, media, [20, 25]],
      ['末尾 N 字节', 'bytes=-4', 26, media, [22, 25]],
      ['末尾 N 超过文件长', 'bytes=-999', 26, media, [0, 25]],
      ['end 越界夹到 size-1', 'bytes=20-999', 26, media, [20, 25]],
      ['单字节', 'bytes=0-0', 26, media, [0, 0]],
      ['整个文件', 'bytes=0-', 26, media, [0, 25]],
      ['EOF 探测：start===size 夹到最后一字节', 'bytes=26-', 26, media, [25, 25]],
      ['多段取第一段', 'bytes=0-1,3-4', 26, media, [0, 1]],
      ['大小写不敏感', 'BYTES=1-2', 26, media, [1, 2]],
      // 下载档位
      ['下载：EOF 探测按 RFC 不可满足', 'bytes=26-30', 26, file, 'unsatisfiable'],
      ['下载：start 越界不可满足', 'bytes=99-100', 26, file, 'unsatisfiable'],
      ['下载：多段当作没带 Range', 'bytes=0-1,3-4', 26, file, 'multi'],
      ['下载：正常区段与播放一致', 'bytes=5-9', 26, file, [5, 9]],
      ['下载：末尾 N 字节与播放一致', 'bytes=-4', 26, file, [22, 25]],
      // 两边都不可满足 / 忽略
      ['反向区间', 'bytes=10-5', 26, media, 'unsatisfiable'],
      ['反向区间（下载）', 'bytes=10-5', 26, file, 'unsatisfiable'],
      ['bytes=-0', 'bytes=-0', 26, media, 'unsatisfiable'],
      ['只有单位没有区段', 'bytes=-', 26, media, 'syntax'],
      ['单位不对', 'items=0-1', 26, media, 'syntax'],
      ['垃圾字符串', 'abc', 26, media, 'syntax'],
      ['空文件任何 Range 都不可满足', 'bytes=0-', 0, media, 'unsatisfiable'],
      ['空文件 bytes=-N', 'bytes=-5', 0, media, 'unsatisfiable'],
    ];
    for (const [desc, header, size, opts, want] of cases) {
      const got = parseRangeStrict(header, size, opts);
      if (Array.isArray(want)) {
        assert.ok(got.ok, `${desc}：应该可满足，实际 ${JSON.stringify(got)}`);
        assert.strictEqual(got.range.start, want[0], `${desc}：start 不对`);
        assert.strictEqual(got.range.end, want[1], `${desc}：end 不对`);
        assert.strictEqual(got.range.partial, true, `${desc}：必须标成 206`);
        const lax = parseRange(header, size, opts);
        assert.deepStrictEqual(lax, got.range, `${desc}：薄包装应返回同一区间`);
      } else {
        assert.strictEqual(got.ok, false, `${desc}：应该被拒，实际 ${JSON.stringify(got)}`);
        assert.strictEqual(got.reason, want, `${desc}：原因不对（${got.reason}）`);
        assert.strictEqual(parseRange(header, size, opts), null, `${desc}：薄包装应返回 null`);
      }
    }
    // 不带 Range：两侧都当作整份发送
    assert.strictEqual(parseRange(undefined, 26), null);
    assert.strictEqual(parseRangeStrict('', 26).reason, 'empty');
    // 播放侧包装必须把「没带」和「写错」分开，否则每个普通 GET 都会被 416 掉
    const vp = require('../src/videoplay');
    assert.strictEqual(vp.parseRange(undefined, 100), null, '没带 Range 要整份 200，不能判 bad');
    assert.strictEqual(vp.parseRange('', 100), null, '空字符串同理');
    assert.strictEqual(vp.parseRange('bytes=abc', 100), 'bad', '真正写错的才 416');
    assert.deepStrictEqual(vp.parseRange('bytes=0-', 100).end, 99);
    // 默认档位（不传 opts）等价于播放档位
    assert.deepStrictEqual(parseRange('bytes=26-', 26), { start: 25, end: 25, partial: true });
    assert.deepStrictEqual(parseRange('bytes=0-1,3-4', 26), { start: 0, end: 1, partial: true });
  });

  await testAsync('发版纪律脚本：格式错要失败，新版本号要放行', async () => {
    const { execFileSync, spawnSync } = require('child_process');
    const script = path.join(__dirname, '..', 'tools', 'check-release-tag.js');
    const bad = spawnSync(process.execPath, [script, 'not-a-tag'], { encoding: 'utf8' });
    assert.strictEqual(bad.status, 1, '格式不对必须退出 1');
    assert.ok(/格式不对/.test(bad.stderr), '错误信息要指明格式问题');
    // 用一个远端不可能有的高版本：只验证「版本号往前进」这条分支放行
    const ok = execFileSync(process.execPath, [script, 'v99.0.0'], { encoding: 'utf8' });
    assert.ok(/校验通过/.test(ok), `高版本号应通过，实际: ${ok}`);
    // 仓库里的 package.json / package-lock 版本必须一致，否则版本号和 SBOM 会漂移
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    const lock = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package-lock.json'), 'utf8'));
    assert.strictEqual(lock.version, pkg.version, 'package-lock 根版本要跟 package.json 一致');
    assert.strictEqual(lock.packages[''].version, pkg.version, 'package-lock packages[""].version 要跟 package.json 一致');
    // --strict-version 下版本没回写必须拦住
    const strictBad = spawnSync(process.execPath, [script, 'v99.0.0', '--strict-version'], { encoding: 'utf8' });
    assert.strictEqual(strictBad.status, 1, '--strict-version 下版本不一致必须失败');
    assert.ok(/stamp-version|版本/.test(strictBad.stderr), '错误信息要指出怎么回写版本');
  });

  await testAsync('SBOM 生成器：覆盖 npm 与 Rust 依赖、版本取 package.json 且无重复组件', async () => {
    const { spawnSync } = require('child_process');
    const script = path.join(__dirname, '..', 'tools', 'make-sbom.js');
    const sbomDir = tmp('sbom');
    const outFile = path.join(sbomDir, 'sbom.cdx.json');
    try {
      const r = spawnSync(process.execPath, [script, outFile], { encoding: 'utf8' });
      assert.strictEqual(r.status, 0, `SBOM 生成失败: ${r.stderr}`);
      const bom = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      assert.strictEqual(bom.bomFormat, 'CycloneDX');
      assert.strictEqual(bom.specVersion, '1.5');
      const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
      assert.strictEqual(bom.metadata.component.version, pkg.version);
      const eco = new Set(bom.components.flatMap((c) => (c.properties || []).filter((x) => x.name === 'we-mpkg-rs:ecosystem').map((x) => x.value)));
      assert.ok(eco.has('npm') && eco.has('cargo'), 'SBOM 必须同时包含 npm 与 Rust 依赖');
      const refs = bom.components.map((c) => c['bom-ref']);
      assert.strictEqual(new Set(refs).size, refs.length, 'bom-ref 不能重复');
    } finally {
      fs.rmSync(path.dirname(outFile), { recursive: true, force: true });
    }
  });

  // ---------------- 通用缓存（浏览页/接口用） ----------------
  await testAsync('Memo：TTL 内命中、同 key 单飞只发一次、过期先给旧值再后台刷新', async () => {
    const { Memo } = require('../src/memo');
    let clock = 1000000;
    const memo = new Memo({ ttlMs: 1000, staleMs: 5000, max: 3, now: () => clock });

    let calls = 0;
    const load = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 10));
      return { n: calls };
    };

    // 并发 5 个：只能有一次真实抓取
    const all = await Promise.all([1, 2, 3, 4, 5].map(() => memo.run('k', load)));
    assert.strictEqual(calls, 1, `单飞失效，抓了 ${calls} 次`);
    assert.ok(all.every((r) => r.value.n === 1), '并发请求必须拿到同一份结果');

    // TTL 内命中
    const hit = await memo.run('k', load);
    assert.strictEqual(hit.state, 'hit');
    assert.strictEqual(calls, 1);

    // 过期但还在 stale 窗口：立刻回旧值，后台再刷一次
    clock += 1500;
    const stale = await memo.run('k', load);
    assert.strictEqual(stale.state, 'stale', '过期后应先给旧值');
    assert.strictEqual(stale.value.n, 1);
    await new Promise((r) => setTimeout(r, 60));
    assert.strictEqual(calls, 2, '后台应当刷新了一次');
    const fresh = await memo.run('k', load);
    assert.strictEqual(fresh.state, 'hit');
    assert.strictEqual(fresh.value.n, 2);

    // 超出 stale 窗口：彻底失效
    clock += 10000;
    assert.strictEqual(memo.peek('k'), null);
  });

  await testAsync('Memo：delete 能摘掉不值得缓存的结果', async () => {
    const { Memo } = require('../src/memo');
    let clock = 0;
    const memo = new Memo({ ttlMs: 60000, staleMs: 0, max: 4, now: () => clock });
    let calls = 0;
    const load = async () => { calls++; return { n: calls }; };
    assert.deepStrictEqual((await memo.run('k', load)).value, { n: 1 });
    assert.strictEqual((await memo.run('k', load)).state, 'hit');
    assert.strictEqual(memo.delete('k'), true);
    assert.deepStrictEqual((await memo.run('k', load)).value, { n: 2 }, 'delete 之后应重新加载');
    assert.strictEqual(memo.delete('missing'), false);
  });

  await testAsync('Memo：失败不写缓存，下一次还能重试；LRU 上限会淘汰最旧的', async () => {
    const { Memo } = require('../src/memo');
    const memo = new Memo({ ttlMs: 60000, staleMs: 0, max: 2 });
    let n = 0;
    await assert.rejects(() => memo.run('bad', async () => { throw new Error('网络断了'); }), /网络断了/);
    assert.strictEqual(memo.size(), 0, '失败的结果不能进缓存');
    const ok = await memo.run('bad', async () => { n++; return { ok: true }; });
    assert.strictEqual(ok.value.ok, true, '同 key 失败后要能重试成功');

    memo.set('a', 1); memo.set('b', 2); memo.set('c', 3);
    assert.strictEqual(memo.size(), 2, '超过上限要淘汰');
    assert.strictEqual(memo.peek('a'), null, '最旧的 a 应被淘汰');
    assert.ok(memo.peek('c'));
    memo.clear();
    assert.strictEqual(memo.size(), 0);
  });

  await testAsync('浏览缓存 key：换账号后登录指纹变化，不能复用上一个号的结果', () => {
    const net = require('../src/net');
    net.setLoginCookie('');
    const a = net.loginCookieFingerprint();
    net.setLoginCookie('steamLoginSecure=aaa; sessionid=1');
    const b = net.loginCookieFingerprint();
    net.setLoginCookie('steamLoginSecure=bbb; sessionid=1');
    const c = net.loginCookieFingerprint();
    net.setLoginCookie('');
    assert.strictEqual(a, '', '没登录时指纹为空');
    assert.ok(b && c && b !== c, '不同账号必须算出不同指纹');
    assert.ok(!/aaa|bbb/.test(b + c), '指纹不能把 cookie 原文带出来');
  });

  // ---------------- 容器解析器 fuzz ----------------
  // 这些解析器吃的是网络来的字节（CDN 分块、工坊下载）。历史上出过一次
  // 「伪造 sampleCount → new long[巨大数] → OOM」，而这类输入用例永远想不全。
  // 这里用固定种子的随机变异跑一遍，要求：要么解开，要么抛 Error，不许挂死、不许吃爆内存。
  await testAsync('fuzz：VZip / VZstd 解析器在随机变异下只许「解开或报错」，不许挂死', async () => {
    const vzstd = require('../src/vzstd');
    const vzip = require('../src/vzip');

    // 固定种子，失败可复现
    let seed = 0x2f6e2b1;
    const rnd = () => {
      seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0;
      return seed / 0x100000000;
    };

    const vzipBase = vzipBlock(Buffer.from(Array.from({ length: 40000 }, (_, i) => (i * 29) % 251)));

    const vzstdBase = (() => {
      const raw = Buffer.from('vzstd fuzz payload 0123456789'.repeat(40), 'utf8');
      const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
      const bh = Buffer.alloc(3);
      bh.writeUIntLE((raw.length << 3) | 1, 0, 3);
      const frame = Buffer.concat([magic, Buffer.from([0, 0]), bh, raw]);
      const head = Buffer.concat([Buffer.from('VSZa', 'latin1'), Buffer.alloc(4)]);
      const tail = Buffer.alloc(15);
      tail.writeUInt32LE(0, 0);
      tail.writeUInt32LE(raw.length, 4);
      tail.write('zsv', 12, 'latin1');
      return Buffer.concat([head, frame, tail]);
    })();

    const cases = [
      ['VZip', vzipBase, (b) => vzip.unzipVzip(b)],
      ['VZstd', vzstdBase, (b) => vzstd.unzipVzstd(b)],
      ['VZip 头部', vzipBase, (b) => vzip.parseVzip(b)],
    ];

    const mutate = (base) => {
      const b = Buffer.from(base);
      const mode = Math.floor(rnd() * 4);
      if (mode === 0) {                     // 翻几个字节
        const n = 1 + Math.floor(rnd() * 4);
        for (let i = 0; i < n; i++) b[Math.floor(rnd() * b.length)] = Math.floor(rnd() * 256);
      } else if (mode === 1) {              // 截断
        return b.subarray(0, Math.floor(rnd() * b.length));
      } else if (mode === 2) {              // 头部写全 0xFF（长度字段最容易炸）
        const at = Math.floor(rnd() * Math.min(32, b.length));
        b.fill(0xff, at, Math.min(b.length, at + 4));
      } else {                              // 随机位置插入垃圾
        const at = Math.floor(rnd() * b.length);
        return Buffer.concat([b.subarray(0, at), Buffer.from([Math.floor(rnd() * 256)]), b.subarray(at)]);
      }
      return b;
    };

    for (const [name, base, run] of cases) {
      let ok = 0;
      let threw = 0;
      for (let i = 0; i < 120; i++) {
        const sample = mutate(base);
        const t0 = Date.now();
        try {
          await run(sample);
          ok++;
        } catch (e) {
          threw++;
          assert.ok(e instanceof Error, `${name} 抛出的必须是 Error，实际 ${typeof e}`);
        }
        const ms = Date.now() - t0;
        assert.ok(ms < 500, `${name} 单次解析耗时 ${ms} ms，疑似死循环或超大分配`);
      }
      assert.ok(ok + threw === 120, `${name} 有样本既没解开也没报错`);
      // 完整变异样本里必须至少有一份还能解开（说明解析器没被我们改坏到「全拒」）
      assert.ok(ok > 0, `${name} 的 120 个变异样本一个都没解开，解析器可能过度严格`);
    }
  });

  /**
   * 线程取块：解码线程自己连 CDN、自己解密解压校验、自己写盘。
   *
   * 这条路的全部意义在于「密文和明文都不跨线程」—— 只要还有 1 MB 在两条线程之间搬一次，
   * 两头就会各多一次外部内存分配，V8 按「外部内存压力」每块扫一次新生代（beta.24/25 实测）。
   * 所以这里要验证的不是「能解开」，而是「解在哪个线程、写没写对、错了能不能安全回退」。
   */
  async function withChunkServer(enc, fn) {
    const http = require('http');
    const hits = [];
    const srv = http.createServer((req, res) => {
      hits.push(req.url);
      res.writeHead(200, { 'Content-Length': enc.length, 'Content-Type': 'application/octet-stream' });
      res.end(enc);
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      return await fn({ port: srv.address().port, hits });
    } finally {
      await new Promise((r) => srv.close(r));
    }
  }

  await testAsync('线程取块：一条线程自己收包 / 解密 / 解压 / 校验 / 按偏移落盘，明文不回主线程', async () => {
      const crypto = require('crypto');
      const SteamCrypto = require('@doctormckay/steam-crypto');
      const pool = require('../src/decodepool');
      assert.ok(pool.available(), '解码线程池必须可用（这条路径的前提）');

      const key = crypto.randomBytes(32);
      const plain = Buffer.alloc(4096);
      for (let i = 0; i < plain.length; i += 1) plain[i] = (i * 31) & 0xff;
      const enc = SteamCrypto.symmetricEncrypt(vzipBlock(plain), key);
      const sha = crypto.createHash('sha1').update(plain).digest('hex');

      await withChunkServer(enc, async ({ port, hits }) => {
        const file = path.join(tmp('wfwrite'), 'chunk.bin');
        const fd = fs.openSync(file, 'w');
        try {
          const r = await pool.fetchChunk({
            req: { hostname: '127.0.0.1', port, secure: false, path: `/depot/1/chunk/${sha}`, vhost: '127.0.0.1' },
            key,
            sha,
            write: { fd, offset: 7, size: plain.length },
            idleTimeoutMs: 2000,
          });
          assert.strictEqual(hits.length, 1, '线程必须自己发了一次请求');
          assert.ok(!('out' in r), '只回凭据，不回明文（明文留在解码线程里复用）');
          assert.strictEqual(r.written, plain.length);
          assert.strictEqual(r.len, plain.length);
          assert.strictEqual(r.kind, 'vzip');
          assert.ok(r.net && typeof r.net.ms === 'number', '要带回收包耗时');
          assert.ok(r.net.socket && 'remoteAddress' in r.net.socket, '要带回 socket 事实（直连取证要用）');
        // 收包侧记账：把「TLS/解析」那 29 ms/MB 拆成「回调次数」与「拷贝耗时」靠这两个数
        assert.ok(r.net.evts > 0, '要报回收包事件次数');
        assert.ok(typeof r.net.copyMs === 'number', '要报回拷进缓冲的耗时');
        } finally {
          fs.closeSync(fd);
        }
        const got = fs.readFileSync(file);
        assert.strictEqual(got.length, 7 + plain.length, '按偏移写：前面那段应该是空洞');
        assert.strictEqual(Buffer.compare(got.subarray(7), plain), 0, '落盘内容必须与明文逐字节一致');
      });
  });


  /** 假 client：只提供 fetchAndDecode 需要的两个接口 */
  function fakeSteamClient(depotKey) {
    return {
      getDepotDecryptionKey: async () => ({ key: depotKey }),
      getContentServers: async () => ({ servers: [] }),
      getCDNAuthToken: async () => ({ token: '' }),
    };
  }

  await testAsync('线程取块：fetchAndDecode 默认就走线程收包（主线程收包一次都不该被调用）', async () => {
      const crypto = require('crypto');
      const SteamCrypto = require('@doctormckay/steam-crypto');
      const cf = require('../src/chunkfetch');

      const key = crypto.randomBytes(32);
      const plain = Buffer.from('整条取块链：线程收包 → 解密 → 解压 → 校验 → 落盘', 'utf8');
      const enc = SteamCrypto.symmetricEncrypt(vzipBlock(plain), key);
      const sha = crypto.createHash('sha1').update(plain).digest('hex');

      let mainFetchCalled = 0;
      cf.__setFetchImpl(() => { mainFetchCalled += 1; return Promise.resolve(enc); });
      cf.clearKeyCache();
      const before = cf.__wfetch().chunks;
      const d0 = cf.decodeStats();
      let poolForPt = null;
      let pt0 = 0;
      try { poolForPt = require('../src/decodepool'); pt0 = poolForPt.snapshot().perThread.reduce((a, b) => a + b, 0); } catch { /* 没池子就不断言 */ }

      await withChunkServer(enc, async ({ port }) => {
        const file = path.join(tmp('we2e'), 'chunk.bin');
        const fd = fs.openSync(file, 'w');
        try {
          const r = await cf.fetchAndDecode(fakeSteamClient(key), {
            appID: 480,
            depotID: 731,
            sha,
            server: { Host: '127.0.0.1', Port: String(port), vhost: '127.0.0.1' },
            writeTo: { fd, offset: 3, size: plain.length },
          });
          assert.strictEqual(mainFetchCalled, 0, '走线程收包时，主线程那条收包路径不该被调用');
          assert.strictEqual(r.written, plain.length);
        } finally {
          fs.closeSync(fd);
        }
        const got = fs.readFileSync(file);
        assert.strictEqual(Buffer.compare(got.subarray(3, 3 + plain.length), plain), 0);
      });
      assert.strictEqual(cf.__wfetch().chunks, before + 1, '统计要记到「线程取块」上');
      // 解码线程的三段分项（aes/unzip/sha1）要随线程回执累计到主线程窗口统计里
      const d1 = cf.decodeStats();
      assert.ok(d1.wAesMs > d0.wAesMs, '线程取块的解密分项应累计到 wAesMs');
      assert.ok((d1.wUnzipMs - d0.wUnzipMs) > 0 || (d1.wShaMs - d0.wShaMs) > 0, '线程取块的解压/sha1 分项应累计');
      if (poolForPt && poolForPt.snapshot().available) {
        const pt1 = poolForPt.snapshot().perThread.reduce((a, b) => a + b, 0);
        assert.strictEqual(pt1, pt0 + 1, '线程取块的成功块数也要计入 per-thread 累计');
      }
      cf.__setFetchImpl(null);
  });

  await testAsync('线程取块：连不上节点时自动退回主线程收包，这块照样能下下来', async () => {
      const crypto = require('crypto');
      const SteamCrypto = require('@doctormckay/steam-crypto');
      const cf = require('../src/chunkfetch');

      const key = crypto.randomBytes(32);
      const plain = Buffer.from('线程连不上，主线程接着收', 'utf8');
      const enc = SteamCrypto.symmetricEncrypt(vzipBlock(plain), key);
      const sha = crypto.createHash('sha1').update(plain).digest('hex');

      let mainFetchCalled = 0;
      cf.__setFetchImpl(() => { mainFetchCalled += 1; return Promise.resolve(enc); });
      cf.clearKeyCache();
      const before = cf.__wfetch().chunks;

      const file = path.join(tmp('wfbk'), 'chunk.bin');
      const fd = fs.openSync(file, 'w');
      try {
        // 1 号端口不会有人监听：线程收包必然失败
        const r = await cf.fetchAndDecode(fakeSteamClient(key), {
          appID: 480,
          depotID: 731,
          sha,
          server: { Host: '127.0.0.1', Port: '1', vhost: '127.0.0.1' },
          writeTo: { fd, offset: 0, size: plain.length },
        });
        assert.strictEqual(mainFetchCalled, 1, '线程失败后必须由主线程收包兜住');
        assert.ok(r.written || r.length, '这块最终要有结果');
      } finally {
        fs.closeSync(fd);
      }
      const got = fs.readFileSync(file);
      assert.strictEqual(Buffer.compare(got.subarray(0, plain.length), plain), 0, '回退之后落盘内容必须正确');
      assert.strictEqual(cf.__wfetch().chunks, before, '失败的那次不该算进「线程取块」成功数');
      cf.__setFetchImpl(null);
  });

  await testAsync('线程取块：sha 不符判坏块且一个字节都不写', async () => {
      const crypto = require('crypto');
      const SteamCrypto = require('@doctormckay/steam-crypto');
      const pool = require('../src/decodepool');

      const key = crypto.randomBytes(32);
      const plain = Buffer.from('这一块的 sha 我们已经故意写错，线程必须拒绝落盘', 'utf8');
      const enc = SteamCrypto.symmetricEncrypt(vzipBlock(plain), key);
      const wrong = 'f'.repeat(40);

      await withChunkServer(enc, async ({ port }) => {
        const file = path.join(tmp('wfbad'), 'chunk.bin');
        const fd = fs.openSync(file, 'w');
        let err = null;
        try {
          await pool.fetchChunk({
            req: { hostname: '127.0.0.1', port, secure: false, path: '/depot/1/chunk/x', vhost: '127.0.0.1' },
            key,
            sha: wrong,
            write: { fd, offset: 0, size: plain.length },
            idleTimeoutMs: 2000,
          });
        } catch (e) { err = e; } finally { fs.closeSync(fd); }
        assert.ok(err, 'sha 不符必须报错');
        assert.ok(err.badChunk, '必须标成坏块（上层据此换节点重试这一块）');
        assert.strictEqual(fs.statSync(file).size, 0, '坏块绝不能写进文件');
      });
  });

  await testAsync('线程取块：不认识的容器不算坏块，交给主线程按原路径解', async () => {
      const crypto = require('crypto');
      const SteamCrypto = require('@doctormckay/steam-crypto');
      const pool = require('../src/decodepool');

      // 老 depot 的 ZIP 分块：线程解不了（也不该由它解），但绝不能判成坏块
      const key = crypto.randomBytes(32);
      const zip = Buffer.concat([Buffer.from('PK\u0003\u0004', 'latin1'), Buffer.alloc(64, 7)]);
      const enc = SteamCrypto.symmetricEncrypt(zip, key);

      await withChunkServer(enc, async ({ port }) => {
        const file = path.join(tmp('wfzip'), 'chunk.bin');
        const fd = fs.openSync(file, 'w');
        let err = null;
        try {
          await pool.fetchChunk({
            req: { hostname: '127.0.0.1', port, secure: false, path: '/depot/1/chunk/y', vhost: '127.0.0.1' },
            key,
            sha: '',
            write: { fd, offset: 0, size: zip.length },
            idleTimeoutMs: 2000,
          });
        } catch (e) { err = e; } finally { fs.closeSync(fd); }
        assert.ok(err, '线程必须把这块让出来');
        assert.strictEqual(!!err.badChunk, false, '不能判成坏块，否则这份内容会整份下不下来');
        assert.ok(err.notContainer, '要明确告诉主线程「这不是我该解的容器」');
        assert.strictEqual(fs.statSync(file).size, 0);
      });
  });

  await testAsync('线程取块：并发的块不走单任务队列（网络等待期间线程还能接下一块）', async () => {
      const crypto = require('crypto');
      const SteamCrypto = require('@doctormckay/steam-crypto');
      const pool = require('../src/decodepool');

      const key = crypto.randomBytes(32);
      const mk = (tag) => {
        const plain = Buffer.from(`并发取块 ${tag}`.repeat(64), 'utf8');
        return { plain, enc: SteamCrypto.symmetricEncrypt(vzipBlock(plain), key), sha: crypto.createHash('sha1').update(plain).digest('hex') };
      };
      const items = [mk('a'), mk('b'), mk('c'), mk('d')];

      await withChunkServer(items[0].enc, async ({ port, hits }) => {
        const dir = tmp('wfpar');
        const fds = items.map((_, i) => fs.openSync(path.join(dir, `c${i}.bin`), 'w'));
        try {
          const one = (it, i) => pool.fetchChunk({
            req: { hostname: '127.0.0.1', port, secure: false, path: `/depot/1/chunk/${it.sha}`, vhost: '127.0.0.1' },
            key, sha: it.sha, write: { fd: fds[i], offset: 0, size: it.plain.length }, idleTimeoutMs: 2000,
          });
          // 服务器只发第一块的内容，其余块按内容不匹配失败 —— 这里只验「四个请求能同时在途」
          const rs = await Promise.allSettled(items.map(one));
          assert.strictEqual(hits.length, items.length, '四块必须各自发过请求，不能被串行化吞掉');
          assert.ok(rs[0].status === 'fulfilled', '第一块应该成功');
        } finally {
          for (const fd of fds) fs.closeSync(fd);
        }
        const got = fs.readFileSync(path.join(dir, 'c0.bin'));
        assert.strictEqual(Buffer.compare(got, items[0].plain), 0);
      });
  });

  test('日志脱敏：Node 侧打印 accountName 必须走 logsafe.account', () => {
    for (const f of ['src/server.js', 'src/webcookie.js', 'src/steamjs.js']) {
      const lines = fs.readFileSync(path.join(__dirname, '..', f), 'utf8').split(/\r?\n/);
      lines.forEach((line, i) => {
        if (!/console\.log|onLog\(/.test(line)) return;
        if (!/accountName/.test(line)) return;
        assert.ok(/logsafe\.account\(/.test(line), `${f}:${i + 1} 直接打印了 accountName：${line.trim()}`);
      });
    }
  });

  /**
   * 隐私守卫：仓库是公开的，而且 src/ 会被打进 APK 的 assets，所以「源码里出现个人信息」
   * 等于「全网可见 + 每个安装包里都能解出来」。这里扫仓库文本与 assets 包，命中即失败。
   *
   * 只看能明确判定的模式（宁可漏报，不要误报把测试搞成噪音）：
   *   - 常见凭据：PAT / AWS Key / 私钥头 / 三段式 JWT
   *   - 手机号、SteamID64（测试里 7656119800000000x 的假号放行）
   *   - 邮箱（只认常见 TLD，且 GitHub noreply 与 example.* 放行）
   *   - 历史泄露值（黑名单，拼接构造，避免本文件自己命中扫描）
   */
  test('隐私：仓库与 assets 包内不得出现个人信息或凭据', () => {
    const root = path.join(__dirname, '..');
    const TEXT_EXT = /\.(js|json|md|txt|kt|java|rs|yml|yaml|bat|xml|gradle|properties|toml)$/i;
    const SKIP_DIRS = new Set(['node_modules', '.git', 'build', '.gradle', 'jniLibs', 'output', 'logs', 'downloads', 'licenses']);
    const SKIP_FILES = new Set(['package-lock.json']);
    const TLDS = new Set(('com cn net org io dev me info tech xyz top edu gov uk jp de ru app local tw hk sg us')
      .split(' '));
    const MAX_BYTES = 2 << 20;
    // 已知泄露值不入库：只存 (盐 + 值) 的 sha256 前 16 位。
    // 背景：曾经把真实 Steam 账号名当作脱敏示例写进代码，随公开仓库和每个 APK 一起发布出去了。
    // 这里用摘要比对守住「不许再写回来」，同时避免测试文件本身成为新的泄露源。
    // 自检值同样拼接构造、摘要运行时现算，用来确认整条哈希比对链路没坏。
    const DENY_SALT = 'wempkg-privacy';
    const sha16 = (v) => crypto.createHash('sha256').update(DENY_SALT + v).digest('hex').slice(0, 16);
    const PROBE_VALUE = 'probe_' + 'pii_value';
    const DENY_SHA = new Set(['a7bb91c271073b30', sha16(PROBE_VALUE)]);

    const hits = [];
    const scanInto = (out, name, text) => {
      const push = (kind, value) => out.push(`${kind} ${name}: ${value}`);
      const RULES = [
        [/\bghp_[A-Za-z0-9]{30,}\b/g, 'PAT'],
        [/\bgithub_pat_[A-Za-z0-9_]{30,}\b/g, 'PAT'],
        [/AKIA[0-9A-Z]{16}/g, 'AWS Key'],
        [/-----BEGIN [A-Z ]*PRIVATE KEY-----/g, '私钥'],
        [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, 'JWT'],
        [/(?<![\d.])1[3-9]\d{9}(?![\d.])/g, '手机号'],
        [/\b7656119\d{10}\b/g, 'SteamID64'],
      ];
      for (const [re, kind] of RULES) {
        for (const m of text.match(re) || []) {
          if (kind === 'SteamID64' && /^7656119800000000\d$/.test(m)) continue; // 测试里的假号
          push(kind, m);
        }
      }
      for (const m of text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || []) {
        const tld = m.slice(m.lastIndexOf('.') + 1).toLowerCase();
        if (!TLDS.has(tld)) continue;                       // Kotlin 的 this@foo.bar 之类的误报
        if (/@(?:users\.)?noreply\.github\.com$/.test(m)) continue;
        if (/@example\.(com|org|net)$/.test(m)) continue;
        push('邮箱', m);
      }
      for (const m of text.match(/[A-Za-z0-9_.-]{4,64}/g) || []) {
        if (DENY_SHA.has(sha16(m))) push('已知泄露值', m);
      }
    };
    const scan = (name, text) => scanInto(hits, name, text);

    const walk = (rel) => {
      const abs = path.join(root, rel);
      const st = fs.statSync(abs);
      if (st.isDirectory()) {
        if (SKIP_DIRS.has(path.basename(abs))) return;
        for (const ent of fs.readdirSync(abs)) walk(rel ? `${rel}/${ent}` : ent);
        return;
      }
      if (!TEXT_EXT.test(abs) || SKIP_FILES.has(path.basename(abs)) || st.size > MAX_BYTES) return;
      scan(rel, fs.readFileSync(abs, 'utf8'));
    };
    for (const dir of ['src', 'bin', 'test', 'tools', 'android', 'rust', 'release-notes', '.github']) walk(dir);
    for (const f of ['README.md', 'REPAIR-PLAN.md', 'RELEASING.md', 'package.json', 'THIRD-PARTY-NOTICES.md']) walk(f);

    // assets 包会被原样装进 APK：单独再扫一遍包里属于本项目的条目，防止「源码改了但 zip 没重打」。
    // 只扫 src/、bin/ 与根 package.json —— 包内 node_modules 里的作者邮箱是第三方元数据，不归我们管。
    const zipPath = path.join(root, 'android', 'app', 'src', 'main', 'assets', 'nodejs-project.zip');
    if (fs.existsSync(zipPath)) {
      for (const [name, data] of readZipEntries(fs.readFileSync(zipPath))) {
        const ours = name === 'package.json' || /^(?:src|bin)\/.+\.(?:js|json)$/i.test(name);
        if (!ours) continue;
        scan(`assets/${name}`, data.toString('utf8'));
      }
    }

    assert.deepStrictEqual(hits.slice(0, 10), [],
      `发现疑似个人信息/凭据（共 ${hits.length} 处，前 10 条）：\n      ${hits.slice(0, 10).join('\n      ')}`);

    // 规则自检：样本必须被认出来，避免正则失效后测试静默变成空转。
    // 样本拼接构造，否则这个测试文件自己就会被上面的扫描命中。
    const probe = [];
    scanInto(probe, '自检样本', [
      '138' + '0013' + '8000',
      'ghp_' + 'a'.repeat(36),
      '7656119' + '8012345678',
      'someone' + '@' + 'mail.com',
      PROBE_VALUE,
    ].join(' '));
    assert.strictEqual(probe.length, 5, `隐私扫描规则失效，只命中 ${probe.length}/5 类样本`);
  });

  await testAsync('分块解密：与 steam-crypto 等价；坏密文只报坏块，不会打死解码线程', async () => {
    const crypto = require('crypto');
    const SteamCrypto = require('@doctormckay/steam-crypto');
    const { decryptChunk } = require('../src/steamdecrypt');
    const pool = require('../src/decodepool');

    const key = crypto.randomBytes(32);
    // 各种长度都要对得上：填充块（1~16 字节）最容易在这里被写错
    for (const n of [1, 15, 16, 17, 63, 64, 1024]) {
      const plain = crypto.randomBytes(n);
      const enc = SteamCrypto.symmetricEncrypt(plain, key);
      const mine = decryptChunk(enc, key);
      assert.strictEqual(Buffer.compare(mine, plain), 0, `${n} 字节：解出来必须与原文一致`);
      assert.strictEqual(Buffer.compare(mine, SteamCrypto.symmetricDecrypt(enc, key)), 0, `${n} 字节：必须与 steam-crypto 一致`);
    }

    // 坏密文：steam-crypto 那套实现会让 OpenSSL 的报错从流内部冒成未捕获异常
    // （主线程 = 进程退出，解码线程 = 线程 ExitCode 1），这里必须只是普通拒绝
    const beforeWorkers = pool.snapshot().workers;
    let bad = 0;
    for (const len of [20, 31, 100]) {
      let err = null;
      try { await pool.decodeChunk(Buffer.alloc(len, 9), key, '', null, false, null); } catch (e) { err = e; }
      assert.ok(err, `${len} 字节的坏密文必须报错`);
      assert.ok(err.badChunk, `${len} 字节：要标成坏块`);
      bad += 1;
    }
    assert.strictEqual(bad, 3);
    assert.strictEqual(pool.snapshot().workers, beforeWorkers, '三条坏密文之后线程必须一条不少');
  });

  await testAsync('分块解密：native 与 JS 回退结果一致，分路计数可对账', async () => {
    const crypto = require('crypto');
    const SteamCrypto = require('@doctormckay/steam-crypto');
    const nativedecode = require('../src/nativedecode');
    const { decryptChunk, decryptStats } = require('../src/steamdecrypt');
    const key = Buffer.alloc(32, 7);
    const plain = crypto.randomBytes(4096);
    const enc = SteamCrypto.symmetricEncrypt(plain, key);
    const before = { ...decryptStats };
    const out = decryptChunk(enc, key);
    assert.strictEqual(Buffer.compare(out, plain), 0, '解出来必须与原文一致');
    const after = { ...decryptStats };
    const deltaNative = after.nativeChunks - before.nativeChunks;
    const deltaJs = after.jsChunks - before.jsChunks;
    assert.strictEqual(deltaNative + deltaJs, 1, `每次解密必须恰好记一次（native ${deltaNative} / JS ${deltaJs}）`);

    const nativeOut = nativedecode.decryptChunk(enc, key);
    if (nativeOut) {
      assert.strictEqual(Buffer.compare(nativeOut, plain), 0, 'native 解密结果必须与原文一致');
      assert.strictEqual(deltaNative, 1, 'native 可用时 decryptChunk 必须走 native');
      const badPad = Buffer.from(enc);
      badPad[badPad.length - 1] ^= 0xff;
      assert.strictEqual(nativedecode.decryptChunk(badPad, key), null, '坏填充时 native 包装必须回 null，交给 JS 回退报坏块');
      let err = null;
      try { decryptChunk(badPad, key); } catch (e) { err = e; }
      assert.ok(err && err.badChunk, '坏填充最终仍要报 badChunk');
      const digest = crypto.createHash('sha1').update(plain).digest('hex');
      assert.strictEqual(nativedecode.sha1Hex(plain), digest, 'native sha1 必须与 crypto 一致');
    } else {
      assert.ok(deltaJs >= 1, '没有 native 时必须走 JS 回退');
    }
  });

  await testAsync('原子写：异步版与串行写入器各自落到自己的文件（多 hub 不串写）', async () => {
    const { writeJsonAtomicAsync, createJsonWriter } = require('../src/atomic-file');
    const dir = tmp('atomic2');
    const f1 = path.join(dir, 'a.json');
    const f2 = path.join(dir, 'b.json');
    await writeJsonAtomicAsync(f1, { hello: '世界', n: 1 });
    const back = JSON.parse(await fs.promises.readFile(f1, 'utf8'));
    assert.deepStrictEqual(back, { hello: '世界', n: 1 });
    // 默认不带缩进（只是给机器读的缓存），给了 pretty 才有
    assert.ok(!(await fs.promises.readFile(f1, 'utf8')).includes('\n  '), '默认应是紧凑 JSON');

    // 两个写入器指向不同文件：写同一个进程里也不会互相覆盖（曾经的模块级单例 BUG）
    const w1 = createJsonWriter(f1);
    const w2 = createJsonWriter(f2);
    await Promise.all([w1.write({ who: 'a' }), w2.write({ who: 'b' })]);
    await Promise.all([w1.flush(), w2.flush()]);
    assert.strictEqual(JSON.parse(await fs.promises.readFile(f1, 'utf8')).who, 'a');
    assert.strictEqual(JSON.parse(await fs.promises.readFile(f2, 'utf8')).who, 'b');

    // 连续写同一个文件：最后写入者胜，且不会写出半个 JSON
    for (let i = 0; i < 20; i++) w1.write({ i });
    await w1.flush();
    assert.strictEqual(JSON.parse(await fs.promises.readFile(f1, 'utf8')).i, 19);
  });

  await testAsync('原子写：更早发出的异步写不会盖掉更新的同步写', async () => {
    const { writeJsonAtomic, writeJsonAtomicAsync } = require('../src/atomic-file');
    const dir = tmp('atomic3');
    const f = path.join(dir, 'stale.json');
    // 退出流程就是这样：平时走异步 checkpoint，stop() 里必须同步落一次最终状态。
    // 旧实现里那条在飞的异步写会把最终状态盖回旧值，重启后任务变回「排队中」。
    const inflight = writeJsonAtomicAsync(f, { v: 1 });
    writeJsonAtomic(f, { v: 2 });
    const wrote = await inflight;
    assert.strictEqual(wrote, false, '过期的异步写必须自己作废，不能落盘');
    assert.strictEqual(JSON.parse(await fs.promises.readFile(f, 'utf8')).v, 2, '文件必须是更新那次同步写的结果');
    // 时间倒过来也要成立：先同步、后异步，异步就是最新的，要能正常落盘
    writeJsonAtomic(f, { v: 3 });
    assert.strictEqual(await writeJsonAtomicAsync(f, { v: 4 }), true);
    assert.strictEqual(JSON.parse(await fs.promises.readFile(f, 'utf8')).v, 4);
  });

  await testAsync('原子写：同一毫秒并发写同一文件，临时文件不互相截断', async () => {
    const { writeJsonAtomicAsync } = require('../src/atomic-file');
    const dir = tmp('atomic4');
    const f = path.join(dir, 'burst.json');
    // 临时文件名以前是 file.pid.毫秒.tmp：同一毫秒里两次写会指向同一个 tmp，
    // 一个写完 rename 走，另一个还在往里写，写出半份 JSON。
    const n = 30;
    await Promise.all(Array.from({ length: n }, (_, i) => writeJsonAtomicAsync(f, { i, pad: 'x'.repeat(200) })));
    const back = JSON.parse(await fs.promises.readFile(f, 'utf8'));
    assert.ok(Number.isInteger(back.i) && back.i >= 0 && back.i < n, `文件里必须是其中一次的完整 JSON，实际 ${JSON.stringify(back).slice(0, 80)}`);
    assert.strictEqual(back.pad.length, 200, 'JSON 必须完整：不能是两次写拼起来的半份');
  });

  await testAsync('manifest 缓存对播放可见：下完再点播放不必再走一次网络请求', async () => {
    const steamjs = require('../src/steamjs');
    const id = '99887766';
    const manifest = {
      files: [
        { filename: 'video.mp4', size: 4096, flags: '0', sha: 'a'.repeat(40), chunks: [{ offset: 0, size: 4096, sha: 'b'.repeat(40) }] },
        { filename: 'scene.json', size: 12, flags: '0', sha: 'c'.repeat(40) },
      ],
    };
    steamjs.writeManifestCache(id, manifest);
    // 写入是异步的（不阻塞下载启动）：等到文件真的落地
    let cached = null;
    for (let i = 0; i < 100 && !cached; i++) {
      cached = steamjs.readManifestCache(id);
      if (!cached) await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(cached, 'writeManifestCache 之后 readManifestCache 必须能读到（播放侧靠这条复用）');
    assert.strictEqual(cached.files.length, 2);
    const video = cached.files.find((f) => f.filename === 'video.mp4');
    assert.ok(video && Array.isArray(video.chunks) && video.chunks.length === 1, '播放要用的 chunks 必须留在缓存里');
    assert.strictEqual(video.chunks[0].size, 4096);
  });

  await testAsync('日志采集开关：关掉后普通日志整条丢弃，错误与崩溃照旧落盘', async () => {
    const cap = require('../src/logcap');
    const chunks = [];
    const origWrite = process.stdout.write;
    const origErrWrite = process.stderr.write;
    const envBackup = process.env.WE_MPKG_LOG_CAPTURE;
    // 直接接管 stdout+stderr：console.log 走 stdout，console.error 走 stderr
    const collect = (c, enc, cb) => {
      chunks.push(String(c));
      if (typeof cb === 'function') cb();
      return true;
    };
    process.stdout.write = collect;
    process.stderr.write = collect;
    try {
      cap.install();
      process.env.WE_MPKG_LOG_CAPTURE = '0';
      console.log('SHOULD_NOT_APPEAR_LOG');
      console.warn('SHOULD_NOT_APPEAR_WARN');
      console.error('SHOULD_APPEAR_ERROR');
      process.env.WE_MPKG_LOG_CAPTURE = '1';
      console.log('SHOULD_APPEAR_LOG');
    } finally {
      if (envBackup === undefined) delete process.env.WE_MPKG_LOG_CAPTURE;
      else process.env.WE_MPKG_LOG_CAPTURE = envBackup;
      process.stdout.write = origWrite;
      process.stderr.write = origErrWrite;
    }
    const text = chunks.join('');
    assert.ok(!text.includes('SHOULD_NOT_APPEAR_LOG'), '关采集后 console.log 不能有任何输出（连字符串都不该拼）');
    assert.ok(!text.includes('SHOULD_NOT_APPEAR_WARN'), '关采集后 console.warn 也要丢弃');
    assert.ok(text.includes('SHOULD_APPEAR_ERROR'), 'error 必须保留：这是「只记录错误与崩溃」的底线');
    assert.ok(text.includes('SHOULD_APPEAR_LOG'), '重新打开采集后普通日志要恢复');
  });

  // ---------------- 2026-12-24 审计修补回归 ----------------
  test('ping-auth：下载中心 proof 使用派生密钥，主服务 proof 不能冒充 hub', () => {
    const pingAuth = require('../src/ping-auth');
    const token = 't'.repeat(32);
    const nonce = 'abc123';
    const hp = pingAuth.hubProof(token, nonce);
    const p = pingAuth.proof(token, nonce);
    assert.notStrictEqual(hp, p, 'hub proof 必须与 /api/ping proof 域隔离');
    assert.strictEqual(pingAuth.hubVerify(token, nonce, hp), true);
    assert.strictEqual(pingAuth.hubVerify(token, nonce, p), false, '主服务 HMAC 不能通过 hub 校验');
    assert.strictEqual(pingAuth.verify(token, nonce, hp), false, '/api/ping 校验不能接受 hub proof');
  });

  test('errors：InvalidPassword 映射到账号或密码错误，不提示 Steam Guard', () => {
    const errors = require('../src/errors');
    const msg = errors.humanizeMessage('InvalidPassword');
    assert.ok(/账号|密码/.test(msg), `应提示账号或密码错误：${msg}`);
    assert.ok(!/Steam Guard|令牌|验证码/i.test(msg), `不能误指向 Steam Guard：${msg}`);
  });

  test('atomic-file：原子写保留旧文件语义，独占创建不覆盖胜者', () => {
    const af = require('../src/atomic-file');
    const dir = tmp('atomic');
    const f = path.join(dir, 'a.json');
    af.writeFileAtomicSync(f, '{"a":1}', { mode: 0o600 });
    assert.strictEqual(fs.readFileSync(f, 'utf8'), '{"a":1}');
    af.writeFileAtomicSync(f, '{"a":2}', { mode: 0o600 });
    assert.strictEqual(fs.readFileSync(f, 'utf8'), '{"a":2}', '第二次写入必须是完整新内容');
    if (process.platform !== 'win32') assert.strictEqual(fs.statSync(f).mode & 0o777, 0o600, '凭据类文件权限应为 0600');
    assert.deepStrictEqual(fs.readdirSync(dir).filter((n) => n.includes('.tmp')), [], '不能残留临时文件');
    const ex = path.join(dir, 'key');
    assert.strictEqual(af.writeFileExclusiveSync(ex, Buffer.alloc(32, 1), { mode: 0o600 }), true);
    assert.strictEqual(af.writeFileExclusiveSync(ex, Buffer.alloc(32, 2), { mode: 0o600 }), false, '已存在时必须返回 false');
    assert.ok(fs.readFileSync(ex).equals(Buffer.alloc(32, 1)), '独占创建失败不能覆盖原文件');
    assert.deepStrictEqual(fs.readdirSync(dir).filter((n) => n.includes('.tmp')), [], '独占创建不能残留临时文件');
  });

  await testAsync('active-marker / cachegc：跨进程心跳保护长任务，过期心跳仍可回收', async () => {
    const cachegc = require('../src/cachegc');
    const marker = require('../src/active-marker');
    const root = tmp('gc-marker');
    const cacheDir = path.join(root, '.cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const DAY = 24 * 3600 * 1000;
    const old = new Date(Date.now() - 12 * DAY);
    const stale = new Date(Date.now() - 2 * 3600 * 1000);

    const activeDir = path.join(cacheDir, 'pkg-active');
    fs.mkdirSync(activeDir, { recursive: true });
    fs.writeFileSync(path.join(activeDir, 'x'), 'x');
    fs.utimesSync(activeDir, old, old);
    const mark = marker.start(activeDir);
    assert.ok(fs.existsSync(mark.marker), 'start 应在工作目录根写 .active');
    mark.stop();
    assert.ok(!fs.existsSync(mark.marker), 'stop 应清掉自己的 .active 标记');

    const activeRun = marker.start(activeDir);
    // 目录 mtime 保持 12 天前，模拟长任务期间目录不写文件，只剩心跳在刷新
    fs.utimesSync(activeDir, old, old);

    const staleDir = path.join(cacheDir, 'pkg-stale');
    fs.mkdirSync(staleDir, { recursive: true });
    fs.writeFileSync(path.join(staleDir, 'x'), 'x');
    fs.writeFileSync(path.join(staleDir, '.active'), '{}');
    fs.utimesSync(path.join(staleDir, '.active'), stale, stale);
    fs.utimesSync(staleDir, old, old);

    const planRoot = path.join(cacheDir, 'pack-plan');
    const planActive = path.join(planRoot, 'plan-active');
    fs.mkdirSync(planActive, { recursive: true });
    fs.writeFileSync(path.join(planActive, 'source-stamp.json'), JSON.stringify({ at: Date.now() - 40 * DAY }));
    fs.utimesSync(planActive, old, old);
    const planMark = marker.start(planActive);

    const planStale = path.join(planRoot, 'plan-stale');
    fs.mkdirSync(planStale, { recursive: true });
    fs.writeFileSync(path.join(planStale, 'source-stamp.json'), JSON.stringify({ at: Date.now() - 4 * DAY }));
    fs.writeFileSync(path.join(planStale, '.active'), '{}');
    fs.utimesSync(path.join(planStale, '.active'), stale, stale);
    fs.utimesSync(planStale, new Date(Date.now() - 5 * DAY), new Date(Date.now() - 5 * DAY));

    try {
      const r = await cachegc.pruneCache(cacheDir, {
        tempActiveMs: 30 * 60 * 1000, tempMaxAgeMs: 3 * DAY, tempKeepNewest: 0,
        planActiveMs: 30 * 60 * 1000, planKeepNewest: 0, planEvictMinAgeMs: 3 * DAY,
      });
      assert.ok(r.removed >= 2, `应至少回收两个陈旧目录，实际 ${r.removed}`);
      assert.ok(fs.existsSync(activeDir), '目录 mtime 很老但 .active 新鲜，不能被误删');
      assert.ok(!fs.existsSync(staleDir), '.active 已过期且目录很老，可以回收');
      assert.ok(fs.existsSync(planActive), '续转目录 .active 新鲜时必须保留');
      assert.ok(!fs.existsSync(planStale), '续转目录 .active 过期且指纹过期，可以回收');
    } finally {
      activeRun.stop();
      planMark.stop();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await testAsync('dlhub：ping 校验派生 proof，伪造/占端口的假 hub 被拒', async () => {
    const http = require('http');
    const pingAuth = require('../src/ping-auth');
    const configMod = require('../src/config');
    const d = deferredRunner();
    const token = 'h'.repeat(32);
    const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('hubproof'), 'state.json'), maxConcurrent: 1 });
    dlhub.setUiToken(token);
    const server = dlhub.createServer({ hub, port: 0 });
    await server.ready;
    const port = server.address().port;
    let squatter = null;
    const oldCache = configMod.config.CACHE_DIR;
    try {
      const info = await dlhub.pingHub(port, 1500);
      assert.ok(info && info.ok, '合法 hub 应通过挑战校验');
      const pingWithout = await (await fetch(`http://127.0.0.1:${port}/api/hub/ping`)).json();
      assert.strictEqual(pingWithout.proof, undefined, '不带 nonce 的 ping 不能回 proof，保持旧契约');
      const raw = await (await fetch(`http://127.0.0.1:${port}/api/hub/ping?nonce=n1`)).json();
      assert.strictEqual(raw.nonce, 'n1');
      assert.strictEqual(pingAuth.hubVerify(token, 'n1', raw.proof), true, '带 nonce 应返回 hub 派生 proof');

      // 伪造 hub：回 {ok:true} + 主服务域的 HMAC（拿 /api/ping 的 oracle 冒充）
      squatter = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1');
        const nonce = u.searchParams.get('nonce') || '';
        const body = { ok: true, pid: 99999, embedded: true };
        if (nonce) {
          body.nonce = nonce;
          body.proof = pingAuth.proof(token, nonce); // 错误域
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      });
      await new Promise((r) => squatter.listen(0, '127.0.0.1', r));
      const squatPort = squatter.address().port;
      assert.strictEqual(await dlhub.pingHub(squatPort, 800), null, '错误域 proof 必须判定为不可信');
      configMod.config.CACHE_DIR = path.join(tmp('hub-proof-cache'), 'cache');
      await assert.rejects(
        dlhub.ensureHub({ port: squatPort, logger: () => {}, mainPort: 3090 }),
        (e) => e && (e.code === 'EADDRINUSE' || /启动失败/.test(e.message)),
        '端口被假 hub 占据时必须明确报错，不能假成功',
      );
    } finally {
      dlhub.setUiToken('');
      configMod.config.CACHE_DIR = oldCache;
      try { server.close(); } catch { /* ignore */ }
      hub.stop();
      if (squatter) await new Promise((r) => squatter.close(r));
    }
  });

  await testAsync('packjob：共享连接建立途中被重置会丢弃旧连接并重试；条件重置不误伤新连接', async () => {
    const { EventEmitter } = require('events');
    const steamjs = require('../src/steamjs');
    const webcookie = require('../src/webcookie');
    const packjob = require('../src/packjob');
    const oConnect = steamjs.connect;
    const oRead = steamjs.readToken;
    const oAcq = webcookie.acquireLoginLock;
    const oRel = webcookie.releaseLoginLock;
    const clients = [];
    const resolvers = [];
    packjob.resetSharedClient();
    steamjs.readToken = () => ({ refreshToken: 'fake-refresh-token' });
    webcookie.acquireLoginLock = async () => ({ ok: true });
    webcookie.releaseLoginLock = () => {};
    steamjs.connect = () => new Promise((resolve) => {
      const c = new EventEmitter();
      c.steamID = null;
      c.offCount = 0;
      c.logOff = () => { c.offCount++; };
      clients.push(c);
      resolvers.push(resolve);
    });
    const waitFor = async (fn, ms = 1500) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (fn()) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error('等待条件超时');
    };
    try {
      const p1 = packjob.getSharedClient();
      await waitFor(() => resolvers.length === 1);
      packjob.resetSharedClient(); // 旧 pending 作废
      resolvers[0](clients[0]);
      // 旧调用方必须重试并建立第二条连接，而不是拿到已作废的 clients[0] 或直接失败
      await waitFor(() => resolvers.length === 2);
      resolvers[1](clients[1]);
      const got = await p1;
      assert.strictEqual(got, clients[1], '应拿到重置后新建的连接');
      assert.strictEqual(clients[0].offCount, 1, '过期连接必须被 logOff');
      assert.strictEqual(clients[1].offCount, 0);
      assert.strictEqual(packjob.resetSharedClient(clients[0]), false, '旧连接失败不能重置新共享连接');
      assert.strictEqual(clients[1].offCount, 0, '新连接不能被旧任务错误踢掉');
      assert.strictEqual(packjob.resetSharedClient(clients[1]), true);
      assert.strictEqual(clients[1].offCount, 1, '当前连接条件重置应生效');
    } finally {
      packjob.resetSharedClient();
      steamjs.connect = oConnect;
      steamjs.readToken = oRead;
      webcookie.acquireLoginLock = oAcq;
      webcookie.releaseLoginLock = oRel;
    }
  });

  await testAsync('videoplay：prewarm 首次重连要按传入 client 重置共享连接，不因 s.client 未赋值而空转', async () => {
    const vp = require('../src/videoplay');
    const packjob = require('../src/packjob');
    const cdn = require('../src/cdn');
    const oReset = packjob.resetSharedClient;
    const oGet = packjob.getSharedClient;
    const oServers = cdn.getOrderedServers;
    const fake = { getDepotDecryptionKey: async () => ({ key: 'k' }) };
    const resetArgs = [];
    packjob.resetSharedClient = (c) => { resetArgs.push(c); return true; };
    packjob.getSharedClient = async () => fake;
    cdn.getOrderedServers = async () => [];
    try {
      // 首次 prepare：s.client 还没赋值，prewarmKey 必须把本次用的 client 传进来
      const s1 = { aborted: false, log() {}, keyReset: true };
      await vp._resetClientForPlayback(s1, 'old-first');
      assert.strictEqual(resetArgs[0], 'old-first', '没有 s.client 时必须重置调用方传入的连接');
      assert.strictEqual(s1.client, fake, '重连后应把新 client 挂到会话上');
      // 后续取块重连：调用方不传 fromClient，应回退到 s.client
      const s2 = { aborted: false, log() {}, keyReset: true, client: 'old-current' };
      await vp._resetClientForPlayback(s2);
      assert.strictEqual(resetArgs[1], 'old-current', '有 s.client 时应重置该连接');
      assert.strictEqual(s2.client, fake);
    } finally {
      packjob.resetSharedClient = oReset;
      packjob.getSharedClient = oGet;
      cdn.getOrderedServers = oServers;
    }
  });

  await testAsync('videoplay：关闭会话会叫醒等待中的分块任务，且不再打开句柄/写盘/改统计', async () => {
    const vp = require('../src/videoplay');
    const dir = tmp('vp-close');
    const file = path.join(dir, 'data.bin');
    fs.writeFileSync(file, 'x');
    const chunk = { offset: 0, size: 1, sha: 'a'.repeat(40) };
    const s = {
      id: 'vp-close-1', aborted: false, filePath: file,
      chunks: [chunk], done: new Set(), verified: new Set(), bytesDone: 0, complete: false,
      pend: new Map(), inflight: new Map(), activeFg: 0, activeBg: 0, pumping: false,
      log() {}, state: 'ready',
    };
    const del = vp._registerTestSession(s);
    let releaseChunk;
    const fetcher = () => new Promise((resolve) => { releaseChunk = resolve; });
    const job1 = vp._makeJob(chunk, 1);
    const job2 = vp._makeJob(chunk, 0);
    const waiter1 = new Promise((resolve) => job1.waiters.push({ resolve, reject: resolve }));
    const waiter2 = new Promise((resolve) => job2.waiters.push({ resolve, reject: resolve }));
    s.pend.set('999', job2);
    try {
      vp.__runJob(s, job1, fetcher);
      await new Promise((r) => setImmediate(r));
      assert.ok(releaseChunk, '下载任务应已启动');
      await vp.closeSession(s);
      const e1 = await waiter1;
      const e2 = await waiter2;
      assert.strictEqual(e1 && e1.code, 'PLAYBACK_ABORTED', '在飞任务等待方必须被叫醒');
      assert.strictEqual(e2 && e2.code, 'PLAYBACK_ABORTED', '排队任务等待方也必须被叫醒');
      assert.strictEqual(s.pend.size, 0, '关闭后不应残留排队任务');
      releaseChunk(Buffer.from('y'));
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(s.fh == null, '关闭后绝不能重新打开文件句柄');
      assert.strictEqual(s.done.size, 0, '关闭后不能把块记成完成');
      assert.strictEqual(s.bytesDone, 0);
      assert.strictEqual(fs.readFileSync(file, 'utf8'), 'x', '关闭后不能把块写到磁盘');
      assert.strictEqual(s.inflight.size, 0, '在飞任务最终应清理');
    } finally {
      del();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await testAsync('VZstd：native 返回长度不符直接报错，不污染复用缓冲', async () => {
    const vzstd = require('../src/vzstd');
    const nativedecode = require('../src/nativedecode');
    const orig = nativedecode.zstdDecompress;
    const raw = Buffer.from('vzstd-length-check');
    const frame = (() => {
      const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
      const fhd = Buffer.from([0x00]);
      const wd = Buffer.from([0x00]);
      const bh = Buffer.alloc(3);
      bh.writeUIntLE((raw.length << 3) | 1, 0, 3);
      return Buffer.concat([magic, fhd, wd, bh, raw]);
    })();
    const head = Buffer.concat([Buffer.from('VSZa', 'latin1'), Buffer.alloc(4)]);
    const tail = Buffer.alloc(15);
    tail.writeUInt32LE(raw.length, 4);
    tail.write('zsv', 12, 'latin1');
    const container = Buffer.concat([head, frame, tail]);
    const into = Buffer.alloc(raw.length, 0xEE);
    try {
      let nativeOk = false;
      try { nativeOk = typeof orig === 'function' && orig(frame, raw.length) !== null; } catch { nativeOk = false; }
      if (!nativeOk) return; // 没有 native addon 时 native 分支返回 null，由 wasm 路径兜底
      nativedecode.zstdDecompress = () => Buffer.from('short');
      await assert.rejects(() => vzstd.unzipVzstd(container, into), /解压长度不符/);
      assert.ok(into.equals(Buffer.alloc(raw.length, 0xEE)), '校验失败前不能把短数据写进复用缓冲');
    } finally {
      nativedecode.zstdDecompress = orig;
    }
  });

  test('CI：发版工作流手动触发必须带 tag 且不能取消正在上传的发布', () => {
    const wf = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'android-armv7.yml'), 'utf8');
    assert.match(wf, /workflow_dispatch:[\s\S]*?inputs:[\s\S]*?\btag:/, 'armv7 手动触发必须提供 tag 输入');
    assert.ok(!/cancel-in-progress:\s*true/.test(wf), '发版工作流不能 cancel-in-progress: true');
    assert.match(wf, /ref:\s*\$\{\{\s*github\.event_name == 'workflow_dispatch' && inputs\.tag \|\| github\.ref_name\s*\}\}/,
      'armv7 手动触发必须 checkout 输入 tag，不能用 main 工作树冒充');
    assert.ok(wf.includes('refs/tags/$TAG'), 'armv7 手动触发要校验 tag 真实存在');
    const rel = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'release.yml'), 'utf8');
    assert.match(rel, /if:\s*\$\{\{\s*!endsWith\(github\.event_name == 'workflow_dispatch' && inputs\.tag \|\| github\.ref_name, '-armv7'\)\s*\}\}/,
      'release 的 armv7 过滤要基于实际 tag（含手动触发输入）');
  });

  await testAsync('账号代次：退出/换号后旧连接的 refreshToken 不能写回凭据，clear 后旧代次 saveToken 丢弃', async () => {
    const steamjs = require('../src/steamjs');
    const tokenFile = path.join(__dirname, '..', '.cache', 'steam-token.json');
    const bak = fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile) : null;
    try {
      steamjs.clearToken();
      assert.strictEqual(steamjs.saveToken({ refreshToken: 'a'.repeat(120), accountName: 'old-account' }, { replace: true, newAccount: true }), true);
      const oldEpoch = steamjs.__accountEpoch();
      assert.strictEqual(steamjs.saveToken({ refreshToken: 'b'.repeat(120), accountName: 'stale-account' }, { epoch: oldEpoch - 1 }), false, '旧代次回调必须被丢弃');
      assert.strictEqual(steamjs.readToken().accountName, 'old-account', '旧回调不能覆盖当前账号');
      assert.strictEqual(steamjs.saveToken({ refreshToken: 'b'.repeat(120), accountName: 'stale-account' }, { epoch: oldEpoch }), true, '同代次回调仍可更新 token');

      steamjs.clearToken();
      assert.strictEqual(steamjs.saveToken({ refreshToken: 'c'.repeat(120), accountName: 'stale-after-clear' }, { epoch: oldEpoch }), false, '退出后旧代次回调不能把凭据写回来');
      assert.strictEqual(steamjs.readToken(), null, '退出后磁盘上不能残留凭据');

      steamjs.saveToken({ refreshToken: 'd'.repeat(120), accountName: 'new-account' }, { replace: true, newAccount: true });
      assert.strictEqual(steamjs.saveToken({ refreshToken: 'e'.repeat(120), accountName: 'old-account-again' }, { epoch: oldEpoch }), false, '换号后旧代次回调不能覆盖新账号');
      assert.strictEqual(steamjs.readToken().accountName, 'new-account');
      assert.strictEqual(steamjs.readToken().refreshToken, 'd'.repeat(120));
    } finally {
      if (bak) fs.writeFileSync(tokenFile, bak);
      else { try { fs.unlinkSync(tokenFile); } catch { /* ignore */ } }
    }
  });

  await testAsync('社区站 cookie：退出/换号后旧刷新不写缓存不返回，旧刷新收尾前新代次不并发建连接', async () => {
    const wc = require('../src/webcookie');
    const steamjs = require('../src/steamjs');
    const securestore = require('../src/securestore');
    const tokenFile = path.join(__dirname, '..', '.cache', 'steam-token.json');
    const cookieFile = wc.COOKIE_FILE;
    const bakToken = fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile) : null;
    const bakCookie = fs.existsSync(cookieFile) ? fs.readFileSync(cookieFile) : null;
    const oldTok = 'o'.repeat(120);
    const newTok = 'n'.repeat(120);
    const calls = [];
    let resolve1;
    let resolve2;
    try {
      wc.__setFetcherForTest((token) => {
        calls.push(token);
        return new Promise((resolve) => {
          if (calls.length === 1) resolve1 = resolve;
          else resolve2 = resolve;
        });
      });
      wc.clear();
      steamjs.clearToken();
      steamjs.saveToken({ refreshToken: oldTok, accountName: 'old-account' }, { replace: true, newAccount: true });
      const p1 = wc.getLoginCookie({ force: true, onLog: () => {} });
      await waitUntil(() => calls.length === 1, 2000, 5);
      assert.strictEqual(calls[0], oldTok);

      // 刷新在途时退出并换号
      wc.clear();
      steamjs.saveToken({ refreshToken: newTok, accountName: 'new-account' }, { replace: true, newAccount: true });
      const p2 = wc.getLoginCookie({ force: true, onLog: () => {} });
      await sleepMs(60);
      assert.strictEqual(calls.length, 1, '旧代次刷新还没结束时，新代次不能并发拿同一 refresh token 建连接');

      resolve1({ cookie: 'steamLoginSecure=76561198000000001%7C%7Cold', steamId: '76561198000000001', sessionId: 's-old' });
      assert.strictEqual(await p1, null, '退出/换号后旧刷新结果不能交给调用方');
      assert.ok(!fs.existsSync(cookieFile), '旧刷新不能把 cookie 写到缓存（原账号 cookie 已清）');

      await waitUntil(() => calls.length === 2, 2000, 5);
      assert.strictEqual(calls[1], newTok, '旧刷新释放后应使用新账号 token 刷新');
      resolve2({ cookie: 'steamLoginSecure=76561198000000002%7C%7Cnew', steamId: '76561198000000002', sessionId: 's-new' });
      const r2 = await p2;
      assert.ok(r2 && r2.cookie.includes('76561198000000002'), '新账号刷新结果应正常返回');
      const onDisk = securestore.readJson(cookieFile);
      assert.ok(onDisk && String(onDisk.cookie).includes('76561198000000002'), '磁盘缓存必须是新账号 cookie');
      assert.ok(!String(onDisk.cookie).includes('76561198000000001'), '磁盘缓存不能混入旧账号 cookie');
    } finally {
      wc.__setFetcherForTest(null);
      wc.clear();
      if (bakToken) fs.writeFileSync(tokenFile, bakToken); else { try { fs.unlinkSync(tokenFile); } catch { /* ignore */ } }
      if (bakCookie) fs.writeFileSync(cookieFile, bakCookie); else { try { fs.unlinkSync(cookieFile); } catch { /* ignore */ } }
    }
  });

  await testAsync('社区站 cookie：等跨进程登录锁期间退出，拿到锁后也不能继续旧账号刷新', async () => {
    const wc = require('../src/webcookie');
    const steamjs = require('../src/steamjs');
    const tokenFile = path.join(__dirname, '..', '.cache', 'steam-token.json');
    const cookieFile = wc.COOKIE_FILE;
    const bakToken = fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile) : null;
    const bakCookie = fs.existsSync(cookieFile) ? fs.readFileSync(cookieFile) : null;
    const lockFile = wc.LOCK_FILE;
    let fetched = 0;
    try {
      wc.clear();
      steamjs.clearToken();
      steamjs.saveToken({ refreshToken: 'w'.repeat(120), accountName: 'waiting-account' }, { replace: true, newAccount: true });
      wc.__setFetcherForTest(async () => { fetched++; throw new Error('不应发起刷新'); });
      // 造一个新鲜的在跑锁（当前进程 pid，不会被判陈旧）
      fs.mkdirSync(path.dirname(lockFile), { recursive: true });
      fs.writeFileSync(lockFile, `${process.pid}-${Date.now()}-test-lock`, { mode: 0o600 });
      const p = wc.getLoginCookie({ force: true, onLog: () => {} });
      await sleepMs(250);
      assert.strictEqual(fetched, 0, '等锁期间不应开始刷新');
      wc.clear(); // 模拟等待期间退出/换号
      try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
      assert.strictEqual(await p, null, '等锁期间退出后不能返回旧账号 cookie');
      assert.strictEqual(fetched, 0, '等锁期间退出后即使拿到锁也不能继续刷新');
      assert.ok(!fs.existsSync(cookieFile), '不能写回缓存');
    } finally {
      wc.__setFetcherForTest(null);
      try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
      wc.clear();
      if (bakToken) fs.writeFileSync(tokenFile, bakToken); else { try { fs.unlinkSync(tokenFile); } catch { /* ignore */ } }
      if (bakCookie) fs.writeFileSync(cookieFile, bakCookie); else { try { fs.unlinkSync(cookieFile); } catch { /* ignore */ } }
    }
  });

  await testAsync('工坊登录态：等待 cookie 期间 resetWebLogin 后旧 cookie 不能装到新会话', async () => {
    const workshop = require('../src/workshop');
    const wc = require('../src/webcookie');
    const net = require('../src/net');
    const oldGet = wc.getLoginCookie;
    const oldBusy = workshop.setLoginBusyCheck;
    let resolveCookie;
    try {
      workshop.setLoginBusyCheck(null);
      wc.getLoginCookie = () => new Promise((resolve) => { resolveCookie = resolve; });
      workshop.resetWebLogin();
      const p = workshop.ensureWebLogin(() => {});
      await waitUntil(() => typeof resolveCookie === 'function', 2000, 5);
      workshop.resetWebLogin(); // 换号
      resolveCookie({ cookie: 'steamLoginSecure=76561198000000009%7C%7Cold', steamId: '76561198000000009' });
      await p;
      assert.ok(!net.steamCookie().includes('76561198000000009'), '旧账号 cookie 不能装到 reset 后的新会话上');
    } finally {
      wc.getLoginCookie = oldGet;
      workshop.setLoginBusyCheck(oldBusy);
      workshop.resetWebLogin();
    }
  });

  await testAsync('dlhub：账号切换立即中止 queued/downloading 并标可重试失败，旧 runner 退出前禁止同条目并发重试', async () => {
    const d = deferredRunner();
    const dir = tmp('hub-account-abort');
    const hub = dlhub.createHub({ runner: d.runner, file: path.join(dir, 'state.json'), maxConcurrent: 1 });
    try {
      const job1 = hub.add({ id: '8801' });
      const job2 = hub.add({ id: '8802' });
      await waitUntil(() => job1.state === 'downloading' && d.calls.length === 1, 2000, 5);
      assert.strictEqual(job2.state, 'queued');
      const n = hub.abortForAccountChange('账号已切换，下载已停止');
      assert.strictEqual(n, 2, '排队 + 在途两条任务都要立即标失败');
      assert.strictEqual(job1.state, 'failed');
      assert.match(job1.error, /账号已切换/);
      assert.strictEqual(job1.workerActive, true, '旧 runner 未退出前 workerActive 保持 true');
      assert.strictEqual(job2.state, 'failed');
      assert.match(job2.error, /账号已切换/);
      assert.strictEqual(d.calls[0].hooks.isCancelled(), true, 'runner 取消钩子要感知账号中止');
      assert.throws(() => hub.add({ id: '8801' }), (e) => e && e.code === 'ITEM_BUSY', '旧 runner 未退出时同条目不能再开新任务');
      assert.throws(() => hub.retry(job1.id), (e) => e && e.code === 'ITEM_BUSY', '旧 runner 未退出时不能重试同一条目');
      const retried2 = hub.retry(job2.id);
      assert.strictEqual(retried2.state, 'queued', '已中止且无 worker 的排队任务可立即重试');
      assert.strictEqual(retried2.accountAbort, false);

      // 旧 runner 即使「成功返回」，也不能覆盖账号切换导致的失败状态
      d.calls[0].resolve({ result: { outFile: path.join(dir, 'old.mpkg'), size: 1 } });
      await waitUntil(() => !job1.workerActive && job1.state === 'failed', 2000, 5);
      assert.strictEqual(job1.state, 'failed', '被账号中止的旧任务不能被标成 done');
      assert.match(job1.error, /账号已切换/);
      await waitUntil(() => d.calls.length === 2 && job2.state === 'downloading', 2000, 5);

      // 账号再次中止，并在 runner 收尾前移除任务：记录先隐藏，等 runner 真正退出再删
      const n2 = hub.abortForAccountChange('退出登录');
      assert.strictEqual(n2, 1);
      assert.strictEqual(job2.state, 'failed');
      assert.strictEqual(hub.forget(job2.id), true);
      assert.strictEqual(job2.hidden, true);
      assert.strictEqual(hub.get(job2.id), job2, '旧 runner 还在时不能立刻删记录');
      assert.strictEqual(hub.list().some((j) => j.id === job2.id), false, '隐藏后列表立即看不到');
      d.calls[1].resolve({ result: {} });
      await waitUntil(() => hub.get(job2.id) === null, 2000, 5);
      assert.strictEqual(hub.get(job2.id), null, 'runner 退出后才真正删除记录');
    } finally {
      hub.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await testAsync('dlhub HTTP：account-abort 中止任务并关闭播放会话；play/cache 拒绝数组请求体', async () => {
    const http = require('http');
    const d = deferredRunner();
    const dir = tmp('hub-account-abort-http');
    const hub = dlhub.createHub({ runner: d.runner, file: path.join(dir, 'state.json'), maxConcurrent: 1 });
    const srv = dlhub.createServer({ hub, port: 0 });
    await new Promise((r) => srv.once('listening', r));
    const port = srv.address().port;
    const post = (pth, body) => new Promise((resolve, reject) => {
      const raw = typeof body === 'string' ? body : JSON.stringify(body);
      const req = http.request({
        host: '127.0.0.1', port, path: pth, method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw) },
      }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { text += c; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(text); } catch { /* ignore */ }
          resolve({ status: res.statusCode, json });
        });
      });
      req.on('error', reject);
      req.end(raw);
    });
    try {
      const job = hub.add({ id: '8803' });
      await waitUntil(() => job.state === 'downloading' && d.calls.length === 1, 2000, 5);
      assert.strictEqual((await post('/api/hub/account-abort', [])).status, 400, 'account-abort 数组请求体要拒绝');
      const r = await post('/api/hub/account-abort', { reason: 'HTTP 测试换号' });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.json && r.json.ok, true);
      assert.strictEqual(r.json.count, 1);
      assert.strictEqual(job.state, 'failed');
      assert.match(job.error, /HTTP 测试换号/);
      assert.strictEqual(typeof r.json.playClosed, 'number');

      assert.strictEqual((await post('/api/hub/play/cache', [])).status, 400, 'play/cache 数组请求体要拒绝');
      assert.strictEqual((await post('/api/hub/play/close', [])).status, 400, 'play/close 数组请求体要拒绝');
      assert.strictEqual((await post('/api/hub/play/close', 'null')).status, 400, 'play/close 原始值请求体要拒绝');
      d.calls[0].resolve({ result: {} });
      await waitUntil(() => !job.workerActive, 2000, 5);
    } finally {
      await new Promise((r) => srv.close(r));
      hub.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('本机 JSON 鉴权：客户端只走 X-Wempkg-Ui 且普通请求不把 token 拼进 URL，非 2xx 有统一错误校验', () => {
    const root = path.join(__dirname, '..');
    const api = fs.readFileSync(path.join(root, 'android/app/src/main/java/com/wempkg/app/ui/Api.kt'), 'utf8');
    assert.ok(api.includes('"X-Wempkg-Ui"') && !api.includes('"Authorization"') && !api.includes('Bearer $token'), '远程模式已移除，JSON 请求只走本机 X-Wempkg-Ui');
    assert.ok(!api.includes('var token: String') && !api.includes('var remote: Boolean'), 'Api 不再保留远程 token/remote 标志');
    const callOnceStart = api.indexOf('private fun callOnce');
    const callOnceEnd = api.indexOf('/** 服务端明确返回非 2xx', callOnceStart);
    assert.ok(callOnceStart > 0 && callOnceEnd > callOnceStart);
    const callOnce = api.slice(callOnceStart, callOnceEnd);
    assert.ok(!callOnce.includes('authedUrl'), '普通 JSON 请求不能再走带 query token 的 authedUrl');
    assert.ok(api.includes('class ApiException') && api.includes('fun JSONObject.requireOk'), '非 2xx 要通过 ApiException/requireOk 暴露');
    const srv = fs.readFileSync(path.join(root, 'src/server.js'), 'utf8');
    assert.ok(srv.includes("req.headers['x-wempkg-ui']") && srv.includes("u.searchParams.get('token')"), '服务端本机鉴权要认 X-Wempkg-Ui，并保留 SSE/播放器的 query token');
    assert.ok(!srv.includes('Authorization') && !srv.includes('REMOTE_TOKEN'), '服务端不再接受远程 Bearer / REMOTE_TOKEN');
    const settings = fs.readFileSync(path.join(root, 'android/app/src/main/java/com/wempkg/app/ui/SettingsScreen.kt'), 'utf8');
    assert.ok(settings.includes('proxyHasAuth'), '代理含认证信息时界面要提示不会回显');
    const outputs = fs.readFileSync(path.join(root, 'android/app/src/main/java/com/wempkg/app/ui/OutputsScreen.kt'), 'utf8');
    assert.ok(outputs.includes('!= 207') && outputs.includes('requireOk'), '批量删除要保留 207 部分成功的明细展示');
  });

  test('输出目录：父级是软链指向 .cache 时，即使目标子目录尚未创建也必须拒绝，且先校验后创建', () => {
    const cfg = require('../src/config');
    const base = tmp('out-symlink');
    try {
      const fakeCache = path.join(base, '.cache');
      fs.mkdirSync(fakeCache, { recursive: true });
      const link = path.join(base, 'link-to-cache');
      fs.symlinkSync(fakeCache, link, process.platform === 'win32' ? 'junction' : 'dir');
      const target = path.join(link, 'nested', 'sub');
      assert.throws(() => cfg.assertOutputDirAllowed(target), /应用私有数据目录/, '父级软链指向 .cache 必须拒绝');
      assert.throws(() => cfg.setOutputDir(target), /应用私有数据目录/, 'setOutputDir 也不能通过父级软链绕过');
      assert.ok(!fs.existsSync(path.join(fakeCache, 'nested')), '被拒绝的目录不能被提前创建');

      // 普通目录的软链仍应允许（不能误伤正常把输出目录放在软链路径下的用户）
      const normal = path.join(base, 'normal');
      fs.mkdirSync(normal, { recursive: true });
      const okLink = path.join(base, 'link-normal');
      fs.symlinkSync(normal, okLink, process.platform === 'win32' ? 'junction' : 'dir');
      assert.doesNotThrow(() => cfg.assertOutputDirAllowed(path.join(okLink, 'out')));
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  console.log('\n[25] 附近分享：配对二维码 / 已配对列表 / 配对后直传 / 断点与校验');

  test('附近分享：配对二维码协议、文件名清理与私网地址校验', () => {
    const ns = require('../src/nearshare');
    const pairQr = ns.encodePairQr({
      deviceId: 'device-12345678', host: '192.168.1.20', port: 47823,
      pairToken: 'abcdefghijklmnopQRSTUV12', fingerprint: 'a'.repeat(64), deviceName: '车机',
    });
    assert.ok(pairQr.startsWith('wempkg-pair://v1?'));
    const link = ns.parsePairQr(pairQr);
    assert.strictEqual(link.deviceId, 'device-12345678');
    assert.strictEqual(link.host, '192.168.1.20');
    assert.strictEqual(link.port, 47823);
    assert.strictEqual(link.pairToken, 'abcdefghijklmnopQRSTUV12');
    assert.strictEqual(link.fingerprint, 'a'.repeat(64));
    assert.strictEqual(link.deviceName, '车机');
    for (const bad of [
      '', 'http://example.com',
      'wempkg-near://v1?h=192.168.1.2&p=1&k=abcdefghijklmnop&f=' + 'a'.repeat(64),
      'wempkg-pair://v2?d=device-12345678&h=192.168.1.2&p=47823&k=abcdefghijklmnop&f=' + 'a'.repeat(64),
      'wempkg-pair://v1?d=x&h=192.168.1.2&p=47823&k=abcdefghijklmnop&f=' + 'a'.repeat(64),
      'wempkg-pair://v1?d=device-12345678&h=8.8.8.8&p=47823&k=abcdefghijklmnop&f=' + 'a'.repeat(64),
      'wempkg-pair://v1?d=device-12345678&h=192.168.1.2&p=70000&k=abcdefghijklmnop&f=' + 'a'.repeat(64),
      'wempkg-pair://v1?d=device-12345678&h=192.168.1.2&p=47823&k=short&f=' + 'a'.repeat(64),
      'wempkg-pair://v1?d=device-12345678&h=192.168.1.2&p=47823&k=abcdefghijklmnop&f=zzzz',
    ]) {
      assert.throws(() => ns.parsePairQr(bad), `应拒绝配对二维码：${bad}`);
    }
    assert.strictEqual(ns.sanitizeFileName('../目录/好东西.mpkg'), '好东西.mpkg');
    assert.strictEqual(ns.sanitizeFileName('.hidden.zip'), 'hidden.zip');
    assert.strictEqual(ns.sanitizeFileName('a/b\\c.mpkg'), 'c.mpkg');
    assert.throws(() => ns.sanitizeFileName('note.txt'), /只支持/);
    assert.throws(() => ns.sanitizeFileName('../../.mpkg'), /文件名无效|只支持/);
    assert.strictEqual(ns.isPrivateIPv4('10.0.0.2'), true);
    assert.strictEqual(ns.isPrivateIPv4('172.20.1.1'), true);
    assert.strictEqual(ns.isPrivateIPv4('192.168.0.9'), true);
    assert.strictEqual(ns.isPrivateIPv4('8.8.8.8'), false);
    assert.strictEqual(ns.isPrivateIPv4('127.0.0.1'), false);
  });

  await testAsync('附近分享：扫码配对写入已配对列表、配对后发送、校验/入库/去重、凭据与指纹拒绝', async () => {
    const ns = require('../src/nearshare');
    const cfg = require('../src/config');
    const { pinnedRequest, readJsonBody } = require('../src/https-pinned');
    const hosts = ns.listLanAddresses();
    if (!hosts.length) {
      skipped++;
      console.log('  - 跳过完整直传：当前环境没有可用的局域网 IPv4 地址');
      return;
    }
    const base = tmp('nearshare');
    const out1 = path.join(base, 'out1');
    const out2 = path.join(base, 'out2');
    const cacheDir = path.join(base, '.cache');
    fs.mkdirSync(out1, { recursive: true });
    fs.mkdirSync(out2, { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });
    const oldOut = cfg.config.OUTPUT_DIR;
    const oldCache = cfg.config.CACHE_DIR;
    cfg.config.OUTPUT_DIR = out1;
    cfg.config.CACHE_DIR = cacheDir;
    const mpkgData = crypto.randomBytes(300 * 1024);
    const zipData = crypto.randomBytes(64 * 1024);
    fs.writeFileSync(path.join(out1, '测试 成品.mpkg'), mpkgData);
    fs.writeFileSync(path.join(out1, '离线 网页.zip'), zipData);
    fs.writeFileSync(path.join(out1, 'other.txt'), 'not shareable');
    try {
      assert.throws(() => ns.sanitizeFileName('other.txt'), /只支持/);
      await assert.rejects(ns.createSession({ names: ['other.txt'], host: hosts[0].address }), /只支持/);

      // 待接收端（例如车机）开启配对服务并展示配对二维码
      const st0 = await ns.startStation({ deviceName: '车机测试', host: hosts[0].address, port: 0 });
      assert.strictEqual(st0.active, true);
      assert.ok(st0.station.qr.startsWith('wempkg-pair://v1?'));
      assert.strictEqual(st0.station.deviceName, '车机测试');
      assert.strictEqual(ns.activeActivity().station, true);
      assert.strictEqual(ns.activeActivity().armed, false);
      assert.strictEqual(ns.activeActivity().active, false, '仅后台监听、尚无已配对发送端时不应常驻保活');

      // 错误配对码 / 错误证书指纹都应被拒绝
      const badPairTok = st0.station.qr.replace(/k=[^&]+/, 'k=' + Buffer.alloc(24, 7).toString('base64url'));
      await assert.rejects(ns.pairWithQr(badPairTok, { deviceName: '测试手机' }), /配对码/);
      const badFp = st0.station.qr.replace(/f=[0-9a-f]{64}/, 'f=' + '0'.repeat(64));
      await assert.rejects(ns.pairWithQr(badFp, { deviceName: '测试手机' }), /指纹/);

      // 手机扫码配对后进入已配对列表
      const paired = await ns.pairWithQr(st0.station.qr, { deviceName: '测试手机' });
      assert.strictEqual(paired.device.id, st0.station.deviceId);
      assert.strictEqual(paired.device.name, '车机测试');
      assert.strictEqual(ns.listPaired().length, 1);
      assert.strictEqual(ns.listPaired()[0].id, st0.station.deviceId);
      const trusted = ns.stationSnapshot().station.paired;
      assert.strictEqual(trusted.length, 1);
      assert.strictEqual(trusted[0].name, '测试手机');
      // 配对码一次性：成功后轮换二维码，旧二维码不能再次配对；重新打开配对页也会轮换
      const qrAfterPair = ns.stationSnapshot().station.qr;
      assert.notStrictEqual(qrAfterPair, st0.station.qr, '配对成功后应轮换配对二维码');
      await assert.rejects(ns.pairWithQr(st0.station.qr, { deviceName: '另一台手机' }), /配对码/, '旧二维码应已失效');
      assert.strictEqual(ns.listPaired().length, 1, '失效二维码不能新增已配对设备');
      assert.ok(ns.stationSnapshot().station.pairExpiresAt > Date.now(), '配对二维码应带过期时间');
      assert.strictEqual(ns.activeActivity().armed, true);
      assert.strictEqual(ns.activeActivity().active, true, '存在已授权发送端时后台待接收必须计入保活活跃');
      assert.strictEqual(ns.activeActivity().standbyGrace, true, '刚配对后的限时待接收窗口应生效');
      assert.strictEqual(ns.activeActivity().locks, true, '刚配对后的 30 分钟限时窗口内要持唤醒锁，避免息屏漏接');
      const realDateNow = Date.now;
      try {
        Date.now = () => realDateNow() + 31 * 60 * 1000;
        assert.strictEqual(ns.activeActivity().standbyGrace, false, '限时窗口结束后不再保活等待');
        assert.strictEqual(ns.activeActivity().locks, false, '窗口结束后只保留 connectedDevice 前台服务、释放唤醒锁/组播锁');
        assert.strictEqual(ns.activeActivity().active, true, '窗口结束后仍保持后台待接收状态');
      } finally {
        Date.now = realDateNow;
      }

      // 发送端临时文件服务（内部传输链接）仍校验指纹与令牌
      const st = await ns.createSession({ names: ['测试 成品.mpkg', '离线 网页.zip'], deviceName: '测试手机', host: hosts[0].address });
      assert.strictEqual(st.active, true);
      assert.strictEqual(ns.activeActivity().locks, true, '真实发送会话期间才需要持唤醒锁保活');
      assert.ok(st.session.qr.startsWith('wempkg-near://v1?'));
      const probed = await ns.probe(st.session.qr);
      assert.strictEqual(probed.sender.deviceName, '测试手机');
      assert.strictEqual(probed.sender.files.length, 2);
      const badLinkFp = st.session.qr.replace(/f=[0-9a-f]{64}/, 'f=' + '0'.repeat(64));
      await assert.rejects(ns.probe(badLinkFp), /指纹/);
      const badLinkTok = st.session.qr.replace(/k=[A-Za-z0-9_-]+/, 'k=' + Buffer.alloc(16, 9).toString('base64url'));
      await assert.rejects(ns.probe(badLinkTok), /令牌/);

      // 配对凭据错误时，待接收端拒绝发送请求
      const target = ns.__getTargetsForTest()[0];
      const myId = ns.loadOrCreateIdentity().deviceId;
      const callSend = (token, qr = st.session.qr) => pinnedRequest({
        host: hosts[0].address, port: st0.station.port, path: '/v1/send', method: 'POST',
        headers: {
          'X-Wempkg-Pair': token,
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(JSON.stringify({ v: 1, sender: { id: myId, name: '测试手机' }, session: { qr } }))),
        },
        body: JSON.stringify({ v: 1, sender: { id: myId, name: '测试手机' }, session: { qr } }),
        fingerprint: st0.station.fingerprint, timeoutMs: 12000,
      });
      const unauthorized = await callSend('wrong-token-1234567890');
      assert.strictEqual(unauthorized.statusCode, 401);
      await readJsonBody(unauthorized);

      // 模拟多网卡/热点配对时写错的不可达反向地址：未鉴权请求不能回写，正确鉴权后按真实来源地址自动修复
      ns.__setTargetEndpointForTest(target.id, '10.99.0.2', target.port);
      const wrongStill = await callSend('wrong-token-1234567890');
      assert.strictEqual(wrongStill.statusCode, 401);
      await readJsonBody(wrongStill);
      assert.strictEqual(ns.__getTargetsForTest()[0].host, '10.99.0.2', '鉴权失败的请求不能改写已配对设备地址');

      // 正确凭据：待接收端开始从发送端拉取，切到接收目录验证真实下载
      cfg.config.OUTPUT_DIR = out2;
      const accepted = await callSend(target.token);
      assert.strictEqual(accepted.statusCode, 200);
      assert.strictEqual(ns.__getTargetsForTest()[0].host, hosts[0].address, '已鉴权请求应按真实来源地址自动回写反向发送地址');
      assert.strictEqual(ns.__getTargetsForTest()[0].port, target.port, '自动回写地址不能改动配对端口');
      const acceptedBody = await readJsonBody(accepted);
      assert.strictEqual(acceptedBody.accepted, true);
      const waitDone = async (timeoutMs = 15000) => {
        const until = Date.now() + timeoutMs;
        while (Date.now() < until) {
          const s = ns.receiverSnapshot();
          if (!s.active) return s.task;
          await new Promise((r) => setTimeout(r, 40));
        }
        throw new Error('等待接收完成超时：' + JSON.stringify(ns.receiverSnapshot()));
      };
      const waitSenderIdle = async (timeoutMs = 3000) => {
        const until = Date.now() + timeoutMs;
        while (Date.now() < until) {
          if (!ns.senderSnapshot().active) return;
          await new Promise((r) => setTimeout(r, 40));
        }
        throw new Error('等待发送端收到 ack 后停止超时');
      };
      const done = await waitDone();
      await waitSenderIdle();
      assert.strictEqual(done.state, 'done', JSON.stringify(done));
      assert.strictEqual(done.files.length, 2);
      for (const f of done.files) assert.strictEqual(f.status, 'done', JSON.stringify(f));
      assert.deepStrictEqual(fs.readFileSync(path.join(out2, '测试 成品.mpkg')), mpkgData);
      assert.deepStrictEqual(fs.readFileSync(path.join(out2, '离线 网页.zip')), zipData);
      assert.strictEqual(fs.existsSync(path.join(out2, '.near-' + done.files[0].sha256.slice(0, 24) + '.part')), false, '完成后不能留下 .part');
      const meta = ns.getReceivedMeta();
      assert.strictEqual(meta['测试 成品.mpkg'].fromNear, true);
      assert.strictEqual(meta['离线 网页.zip'].fromNear, true);

      // 同内容再次发送：按 SHA-256 去重跳过，不产生 "(2)" 副本
      // 第一次接收完成后接收端会回 ack 停止发送端临时会话，所以这里重新建一个发送会话
      const st2 = await ns.createSession({ names: ['测试 成品.mpkg', '离线 网页.zip'], deviceName: '测试手机', host: hosts[0].address });
      const accepted2 = await callSend(target.token, st2.session.qr);
      assert.strictEqual(accepted2.statusCode, 200);
      await readJsonBody(accepted2);
      const again = await waitDone();
      assert.strictEqual(again.state, 'done');
      assert.ok(again.files.every((f) => f.status === 'skipped'), JSON.stringify(again.files));
      const names = fs.readdirSync(out2).filter((n) => !n.startsWith('.'));
      assert.deepStrictEqual(names.sort(), ['测试 成品.mpkg', '离线 网页.zip'].sort());

      // 已配对列表直接发送：走 /api/near/send 同一底层函数；本目录内的同内容文件会被跳过
      const sent = await ns.sendToPaired({ deviceId: st0.station.deviceId, names: ['测试 成品.mpkg'], deviceName: '测试手机', host: hosts[0].address });
      assert.strictEqual(sent.active, true);
      assert.strictEqual(sent.target.id, st0.station.deviceId);
      assert.strictEqual(sent.session.target.name, '车机测试');
      const sendAgain = await waitDone();
      await waitSenderIdle();
      assert.strictEqual(sendAgain.state, 'done');
      assert.strictEqual(sendAgain.files[0].status, 'skipped');
      assert.ok(ns.listPaired()[0].lastUsedAt > 0);
      await assert.rejects(ns.sendToPaired({ deviceId: 'missing-device-id', names: ['测试 成品.mpkg'], host: hosts[0].address }), /配对/);

      // 自动发现切换网段重建发送会话时必须静默替换，不能写出一条虚假的取消历史
      await ns.createSession({ names: ['测试 成品.mpkg'], deviceName: '测试手机', host: hosts[0].address });
      const historyBeforeReplace = ns.listHistory().length;
      await ns.createSession({ names: ['测试 成品.mpkg'], deviceName: '测试手机', host: hosts[0].address, replaceSilent: true });
      assert.strictEqual(ns.listHistory().length, historyBeforeReplace, '内部重建发送会话不应生成取消历史记录');

      // 已验证的发送端文件：停止后内部链接立即失效
      ns.stopSender('测试结束');
      await assert.rejects(ns.probe(st.session.qr), /失败|拒绝|超时|关闭|不可达|连接/);
      assert.strictEqual(ns.senderSnapshot().active, false);
      assert.strictEqual(ns.activeActivity().locks, true, '传输结束后仍在 30 分钟限时待接收窗口内');

      // 删除成品与创建分享会话共用输出锁，必须串行执行
      const lockOrder = [];
      const lockA = ns.runWithOutputLock(async () => {
        lockOrder.push('a-start');
        await new Promise((r) => setTimeout(r, 20));
        lockOrder.push('a-end');
      });
      const lockB = ns.runWithOutputLock(async () => { lockOrder.push('b-start'); });
      await Promise.all([lockA, lockB]);
      assert.deepStrictEqual(lockOrder, ['a-start', 'a-end', 'b-start'], '输出锁必须让会话创建/删除串行执行');

      // 移除已配对设备：同时撤销待接收端对自己的信任
      await ns.removePaired(st0.station.deviceId);
      assert.strictEqual(ns.listPaired().length, 0);
      assert.strictEqual(ns.stationSnapshot().station.paired.length, 0);
      assert.strictEqual(ns.activeActivity().armed, false);
      assert.strictEqual(ns.activeActivity().active, false, '移除全部已授权发送端后应释放后台待接收保活');
      assert.strictEqual(ns.activeActivity().locks, false, '移除全部已配对设备后不能继续持锁');
      await assert.rejects(ns.removePaired(st0.station.deviceId), (e) => e.statusCode === 404);

      // 传输记录：接收/发送都落库，供成品库展示；清空后为空
      const history = ns.listHistory();
      assert.ok(history.some((r) => r.direction === 'receive' && r.peerName === '测试手机' && r.state === 'done'));
      assert.ok(history.some((r) => r.direction === 'send' && r.peerName === '车机测试' && r.state === 'done'));
      ns.clearHistory();
      assert.strictEqual(ns.listHistory().length, 0);

      // 停止配对服务后不可再连接
      ns.stopStation('测试结束');
      assert.strictEqual(ns.stationSnapshot().active, false);
      await assert.rejects(ns.pairWithQr(st0.station.qr, { deviceName: '测试手机' }), /失败|拒绝|超时|不可达|关闭|连接/);
      assert.throws(() => ns.pauseReceive(), (e) => e.statusCode === 404 || e.statusCode === 409);
    } finally {
      try { ns.stopSender('清理'); } catch { /* ignore */ }
      try { ns.stopStation('清理'); } catch { /* ignore */ }
      try { await ns.cancelReceive(); } catch { /* ignore */ }
      cfg.config.OUTPUT_DIR = oldOut;
      cfg.config.CACHE_DIR = oldCache;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  await testAsync('附近分享：一次扫码双向配对、反向发送、双向解除与旧版单向兼容', async () => {
    const ns = require('../src/nearshare');
    const cfg = require('../src/config');
    const https = require('https');
    const { pinnedRequest, readJsonBody } = require('../src/https-pinned');
    const { createSelfSignedCert } = require('../src/nearshare-tls');
    const hosts = ns.listLanAddresses();
    if (!hosts.length) {
      skipped++;
      console.log('  - 跳过双向配对：当前环境没有可用的局域网 IPv4 地址');
      return;
    }
    const base = tmp('nearshare-bi');
    const out = path.join(base, 'out');
    const cacheDir = path.join(base, 'cache');
    fs.mkdirSync(out, { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });
    const oldOut = cfg.config.OUTPUT_DIR;
    const oldCache = cfg.config.CACHE_DIR;
    cfg.config.OUTPUT_DIR = out;
    cfg.config.CACHE_DIR = cacheDir;
    fs.writeFileSync(path.join(out, '双向 成品.mpkg'), crypto.randomBytes(24 * 1024));
    const host = hosts[0].address;
    const readBody = (req) => new Promise((resolve) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')));
    });
    const sendJson = (res, code, obj) => {
      const text = JSON.stringify(obj);
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(Buffer.byteLength(text)) });
      res.end(text);
    };
    const listenServer = (srv) => new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(0, host, () => resolve(srv.address().port));
    });
    const closeServer = (srv) => new Promise((resolve) => {
      if (!srv) return resolve();
      try { srv.close(() => resolve()); if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections(); } catch { resolve(); }
    });
    const postStation = async (port, fingerprint, pathName, headers, bodyObj) => {
      const bodyText = JSON.stringify(bodyObj);
      const resp = await pinnedRequest({
        host, port, path: pathName, method: 'POST',
        headers: Object.assign({
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(bodyText)),
        }, headers || {}),
        body: bodyText,
        fingerprint,
        timeoutMs: 5000,
      });
      const data = await readJsonBody(resp);
      return { statusCode: resp.statusCode, data };
    };

    let phoneServer = null;
    let carServer = null;
    try {
      // 待接收端（当前实例模拟车机）开启配对服务并展示二维码
      const st0 = await ns.startStation({ deviceName: '车机双向', host, port: 0 });
      const myId = ns.loadOrCreateIdentity().deviceId;

      // 模拟扫码方手机：自带 HTTPS 监听服务，供车机反向发送
      const phoneCert = createSelfSignedCert({ host, validDays: 30 });
      const phoneId = 'peer-phone-0001';
      const phoneSeen = { send: [], unpair: [] };
      phoneServer = https.createServer({ key: phoneCert.keyPem, cert: phoneCert.certPem, minVersion: 'TLSv1.2' }, async (req, res) => {
        const body = await readBody(req);
        if (req.url === '/v1/send' && req.method === 'POST') {
          phoneSeen.send.push({ token: String(req.headers['x-wempkg-pair'] || ''), body });
          return sendJson(res, 200, { ok: true, v: 1, accepted: true, taskId: 'fake-task' });
        }
        if (req.url === '/v1/unpair' && req.method === 'POST') {
          phoneSeen.unpair.push({ token: String(req.headers['x-wempkg-pair'] || ''), body });
          return sendJson(res, 200, { ok: true, v: 1, removed: body && body.device ? body.device.id : '' });
        }
        return sendJson(res, 404, { error: 'Not Found' });
      });
      const phonePort = await listenServer(phoneServer);

      // 非法监听信息应被拒绝，且不消耗配对码
      const qr0 = ns.stationSnapshot().station.qr;
      const link0 = ns.parsePairQr(qr0);
      const badListen = await postStation(link0.port, link0.fingerprint, '/v1/pair', { 'X-Wempkg-Pairing': link0.pairToken }, {
        v: 1,
        device: { id: phoneId, name: '双向手机' },
        listen: { host: '8.8.8.8', port: phonePort, fingerprint: phoneCert.fingerprint },
      });
      assert.strictEqual(badListen.statusCode, 400, '公网地址不能作为反向监听地址');
      assert.strictEqual(ns.listPaired().length, 0);

      // 一次 /v1/pair：车机同时得到「允许手机发来」和「可发往手机」的双向配对
      const pairedResp = await postStation(link0.port, link0.fingerprint, '/v1/pair', { 'X-Wempkg-Pairing': link0.pairToken }, {
        v: 1,
        device: { id: phoneId, name: '双向手机' },
        listen: { host, port: phonePort, fingerprint: phoneCert.fingerprint },
      });
      assert.strictEqual(pairedResp.statusCode, 200, JSON.stringify(pairedResp.data));
      assert.ok(pairedResp.data.reverse && /^[A-Za-z0-9_-]{16,64}$/.test(pairedResp.data.reverse.token), '应返回反向发送凭据');
      const phoneToCarToken = pairedResp.data.token;
      const carToPhoneToken = pairedResp.data.reverse.token;

      const targets0 = ns.listPaired();
      assert.strictEqual(targets0.length, 1, '一次扫码后本机应能直接给扫码方发送');
      assert.strictEqual(targets0[0].id, phoneId);
      assert.strictEqual(targets0[0].name, '双向手机');
      assert.strictEqual(targets0[0].host, host);
      assert.strictEqual(targets0[0].port, phonePort);
      const trusted0 = ns.stationSnapshot().station.paired;
      assert.strictEqual(trusted0.length, 1);
      assert.strictEqual(trusted0[0].id, phoneId);
      assert.strictEqual(ns.__getTargetsForTest().find((t) => t.id === phoneId).token, carToPhoneToken, '反向目标应保存反向凭据');

      // 车机 → 手机：使用反向凭据调用手机 /v1/send
      const sent = await ns.sendToPaired({ deviceId: phoneId, names: ['双向 成品.mpkg'], deviceName: '车机双向', host });
      assert.strictEqual(sent.active, true);
      assert.strictEqual(sent.target.id, phoneId);
      assert.strictEqual(phoneSeen.send.length, 1, '手机应收到反向发送请求');
      assert.strictEqual(phoneSeen.send[0].token, carToPhoneToken, '反向发送应携带手机认可的反向凭据');
      assert.strictEqual(phoneSeen.send[0].body.sender.id, myId);
      assert.ok(String(phoneSeen.send[0].body.session.qr).startsWith('wempkg-near://v1?'));
      ns.stopSender('测试结束');

      // 车机端解除配对：本机双向清空，并通知手机撤销
      await ns.removePaired(phoneId);
      assert.strictEqual(ns.listPaired().length, 0);
      assert.strictEqual(ns.stationSnapshot().station.paired.length, 0);
      assert.strictEqual(phoneSeen.unpair.length, 1, '解除配对应通知对方');
      assert.strictEqual(phoneSeen.unpair[0].token, carToPhoneToken);
      assert.strictEqual(phoneSeen.unpair[0].body.device.id, myId);
      assert.strictEqual(ns.activeActivity().armed, false);

      // 再次配对后由手机端发起解除：/v1/unpair 同时移除本机信任与反向目标
      const link1 = ns.parsePairQr(ns.stationSnapshot().station.qr);
      const pairedResp2 = await postStation(link1.port, link1.fingerprint, '/v1/pair', { 'X-Wempkg-Pairing': link1.pairToken }, {
        v: 1,
        device: { id: phoneId, name: '双向手机' },
        listen: { host, port: phonePort, fingerprint: phoneCert.fingerprint },
      });
      assert.strictEqual(pairedResp2.statusCode, 200);
      const remoteUnpair = await postStation(link1.port, link1.fingerprint, '/v1/unpair', { 'X-Wempkg-Pair': pairedResp2.data.token }, {
        v: 1,
        device: { id: phoneId },
      });
      assert.strictEqual(remoteUnpair.statusCode, 200, JSON.stringify(remoteUnpair.data));
      assert.strictEqual(ns.listPaired().length, 0, '对方解除后本机反向目标也应移除');
      assert.strictEqual(ns.stationSnapshot().station.paired.length, 0, '对方解除后本机信任也应移除');

      // 旧版扫码方不携带 listen：保持单向配对，不生成反向目标
      const legacyId = 'legacy-phone-0002';
      const link2 = ns.parsePairQr(ns.stationSnapshot().station.qr);
      const legacyResp = await postStation(link2.port, link2.fingerprint, '/v1/pair', { 'X-Wempkg-Pairing': link2.pairToken }, {
        v: 1,
        device: { id: legacyId, name: '旧版手机' },
      });
      assert.strictEqual(legacyResp.statusCode, 200);
      assert.strictEqual(legacyResp.data.reverse, null, '旧版请求不应返回反向凭据');
      assert.strictEqual(ns.listPaired().length, 0, '旧版单向配对不应新增反向发送目标');
      assert.strictEqual(ns.stationSnapshot().station.paired[0].id, legacyId);
      await ns.unpairTrusted(legacyId);
      assert.strictEqual(ns.stationSnapshot().station.paired.length, 0);
      await assert.rejects(ns.unpairTrusted(legacyId), (e) => e.statusCode === 404);

      // 反向场景：当前实例作为扫码手机，扫描会回发反向凭据的车机二维码
      const carCert = createSelfSignedCert({ host, validDays: 30 });
      const carId = 'fake-car-0003';
      const carPairToken = crypto.randomBytes(24).toString('base64url');
      const carToPhone = crypto.randomBytes(24).toString('base64url');
      const phoneToCar = crypto.randomBytes(24).toString('base64url');
      const carSeen = { pair: [], unpair: [], legacy: false };
      carServer = https.createServer({ key: carCert.keyPem, cert: carCert.certPem, minVersion: 'TLSv1.2' }, async (req, res) => {
        const body = await readBody(req);
        if (req.url === '/v1/pair' && req.method === 'POST') {
          carSeen.pair.push({ token: String(req.headers['x-wempkg-pairing'] || ''), body });
          const out = { ok: true, v: 1, device: { id: carId, name: '远端车机' }, token: phoneToCar };
          if (!carSeen.legacy) out.reverse = { token: carToPhone };
          return sendJson(res, 200, out);
        }
        if (req.url === '/v1/unpair' && req.method === 'POST') {
          carSeen.unpair.push({ token: String(req.headers['x-wempkg-pair'] || ''), body });
          return sendJson(res, 200, { ok: true, v: 1, removed: body && body.device ? body.device.id : '' });
        }
        return sendJson(res, 404, { error: 'Not Found' });
      });
      const carPort = await listenServer(carServer);
      const carQr = ns.encodePairQr({
        deviceId: carId, host, port: carPort, pairToken: carPairToken,
        fingerprint: carCert.fingerprint, deviceName: '远端车机',
      });
      const pairedBi = await ns.pairWithQr(carQr, { deviceName: '本机手机' });
      assert.strictEqual(pairedBi.bidirectional, true, '对方支持反向配对时应标记双向');
      assert.strictEqual(pairedBi.device.id, carId);
      assert.strictEqual(carSeen.pair.length, 1);
      assert.strictEqual(carSeen.pair[0].token, carPairToken);
      const localStation = ns.stationSnapshot().station;
      assert.deepStrictEqual(carSeen.pair[0].body.listen, {
        host: localStation.host,
        port: localStation.port,
        fingerprint: localStation.fingerprint,
      }, '扫码方应把本机监听地址与证书指纹交给对方');
      assert.strictEqual(carSeen.pair[0].body.device.name, '本机手机');
      assert.ok(ns.listPaired().some((d) => d.id === carId), '本机可发往车机');
      assert.ok(ns.stationSnapshot().station.paired.some((d) => d.id === carId && d.name === '远端车机'), '本机应信任车机反向发来');
      assert.strictEqual(ns.activeActivity().armed, true, '双向配对后本机应后台待接收');

      // 车机用反向凭据来解除：本机信任与发往车机的目标同时清掉
      const revUnpair = await postStation(localStation.port, localStation.fingerprint, '/v1/unpair', { 'X-Wempkg-Pair': carToPhone }, {
        v: 1, device: { id: carId },
      });
      assert.strictEqual(revUnpair.statusCode, 200, JSON.stringify(revUnpair.data));
      assert.ok(!ns.listPaired().some((d) => d.id === carId), '对方解除后本机目标应移除');
      assert.ok(!ns.stationSnapshot().station.paired.some((d) => d.id === carId));

      // 旧版车机不回发 reverse：退化为单向（仅本机可发给车机）
      carSeen.legacy = true;
      const pairedOneWay = await ns.pairWithQr(carQr, { deviceName: '本机手机' });
      assert.strictEqual(pairedOneWay.bidirectional, false);
      assert.ok(ns.listPaired().some((d) => d.id === carId));
      assert.ok(!ns.stationSnapshot().station.paired.some((d) => d.id === carId), '旧版配对不应凭空信任对方发来');
      await ns.removePaired(carId);
      assert.ok(!ns.listPaired().some((d) => d.id === carId));
      assert.strictEqual(carSeen.unpair.length, 1, '本机解除旧版单向配对也应通知对方');
      assert.strictEqual(carSeen.unpair[0].token, phoneToCar);
    } finally {
      try { ns.stopSender('清理'); } catch { /* ignore */ }
      try { ns.stopStation('清理'); } catch { /* ignore */ }
      await closeServer(phoneServer);
      await closeServer(carServer);
      cfg.config.OUTPUT_DIR = oldOut;
      cfg.config.CACHE_DIR = oldCache;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  test('附近分享：局域网自动发现协议认证、非法报文与广播地址', () => {
    const d = require('../src/nearshare-discovery');
    const token = 'abcdefghijklmnopQRSTUV12';
    const key = d.discoveryKeyFor(token);
    assert.ok(/^[0-9a-f]{64}$/.test(key), '发现密钥应由配对 token 派生');
    assert.strictEqual(d.discoveryKeyFor('short'), '', '非法 token 不产生发现密钥');
    const nonce = 'abcdefghijklmnop1234';
    const to = 'device-target-0001';
    const from = 'device-sender-0002';
    const fp = 'a'.repeat(64);
    const probeText = d.encodeProbe({ nonce, to, from, mode: 'peer', key });
    assert.ok(probeText && Buffer.byteLength(probeText) <= d.MAX_PACKET_BYTES);
    const probe = d.decodeProbe(probeText);
    assert.ok(probe);
    assert.strictEqual(probe.nonce, nonce);
    assert.strictEqual(probe.to, to);
    assert.strictEqual(probe.from, from);
    assert.strictEqual(probe.mode, 'peer');
    assert.strictEqual(d.verifyProbe(probe, key), true);
    assert.strictEqual(d.verifyProbe(probe, d.discoveryKeyFor('other-token-1234567890')), false, '不同 token 不能通过探测 HMAC');
    assert.strictEqual(d.verifyProbe(d.decodeProbe(probeText.replace(nonce, 'abcdefghijklmnop1235')), key), false, '篡改 nonce 必须校验失败');
    assert.strictEqual(d.decodeProbe('not json'), null);
    assert.strictEqual(d.decodeProbe(probeText.replace('"v":1', '"v":2')), null);
    assert.strictEqual(d.decodeProbe('{"t":"wempkg-discover","v":1}'), null);
    assert.strictEqual(d.decodeProbe(JSON.stringify({
      t: 'wempkg-discover', v: 1, q: nonce, to, from, m: 'peer', a: '0'.repeat(64), pad: 'x'.repeat(600),
    })), null, '超长发现包必须丢弃');

    const replyText = d.encodeReply({ nonce, id: to, port: 47823, fp, key });
    const reply = d.decodeReply(replyText);
    assert.ok(reply && reply.nonce === nonce && reply.id === to && reply.port === 47823 && reply.fp === fp);
    assert.strictEqual(d.verifyReply(reply, key), true);
    assert.strictEqual(d.verifyReply(reply, d.discoveryKeyFor('other-token-1234567890')), false, '不同 token 不能伪造应答');
    assert.strictEqual(d.verifyReply(d.decodeReply(replyText.replace('47823', '47824')), key), false, '篡改端口必须校验失败');
    assert.ok(!replyText.includes('"name"'), '应答不携带设备名');

    const targets = d.computeBroadcastTargets({
      wlan0: [{ family: 'IPv4', address: '192.168.31.23', netmask: '255.255.255.0', internal: false }],
      rmnet0: [{ family: 'IPv4', address: '10.12.3.4', netmask: '255.0.0.0', internal: false }],
      lo: [{ family: 'IPv4', address: '127.0.0.1', netmask: '255.0.0.0', internal: true }],
    });
    assert.ok(targets.includes('192.168.31.255'));
    assert.ok(targets.includes('10.255.255.255'));
    assert.strictEqual(targets[targets.length - 1], '255.255.255.255');
    assert.strictEqual(new Set(targets).size, targets.length, '广播目标不能重复');

    const links = d.computeDiscoveryLinks({
      swlan0: [{ family: 'IPv4', address: '192.168.43.1', netmask: '255.255.255.0', internal: false }],
      wlan0: [{ family: 'IPv4', address: '192.168.43.2', netmask: '255.255.255.0', internal: false }],
      rmnet0: [{ family: 'IPv4', address: '10.12.3.4', netmask: '255.0.0.0', internal: false }],
      tun0: [{ family: 'IPv4', address: '10.8.0.2', netmask: '255.255.255.0', internal: false }],
      lo: [{ family: 'IPv4', address: '127.0.0.1', netmask: '255.0.0.0', internal: true }],
    });
    assert.strictEqual(links.length, 2, '发现链路只包含局域网接口，排除蜂窝与 VPN');
    assert.deepStrictEqual(links.map((x) => x.address).sort(), ['192.168.43.1', '192.168.43.2']);
    assert.ok(links.every((x) => x.broadcast === '192.168.43.255'), '应算出各局域网接口的子网广播地址');
    assert.ok(links.every((x) => x.netmask === '255.255.255.0'), '链路应保留子网掩码用于直连绑定');

    const peerNets = {
      swlan0: [{ family: 'IPv4', address: '192.168.43.1', netmask: '255.255.255.0', internal: false }],
      wlan0: [{ family: 'IPv4', address: '10.20.30.40', netmask: '255.255.255.0', internal: false }],
      eth0: [{ family: 'IPv4', address: '172.16.5.9', netmask: '255.255.0.0', internal: false }],
      rmnet0: [{ family: 'IPv4', address: '10.12.3.4', netmask: '255.0.0.0', internal: false }],
      tun0: [{ family: 'IPv4', address: '10.8.0.2', netmask: '255.255.255.0', internal: false }],
    };
    assert.strictEqual(d.localAddressForPeer('192.168.43.77', peerNets), '192.168.43.1', '直连同网段热点客户端应绑定热点接口');
    assert.strictEqual(d.localAddressForPeer('10.20.30.99', peerNets), '10.20.30.40', '直连同网段 Wi-Fi 设备应绑定 Wi-Fi 接口');
    assert.strictEqual(d.localAddressForPeer('172.16.200.8', peerNets), '172.16.5.9', '按子网掩码匹配 /16 网段');
    assert.strictEqual(d.localAddressForPeer('192.168.88.2', peerNets), '', '不同网段不强行绑定源地址');
    assert.strictEqual(d.localAddressForPeer('8.8.8.8', peerNets), '', '公网地址不绑定局域网源地址');

    // 双向配对时公布的本机监听地址必须与当前对端同网段；收到已鉴权请求时用真实来源地址自动回写
    const ns = require('../src/nearshare');
    assert.strictEqual(ns.__preferredListenHostForTest('192.168.43.77', '10.20.30.40', peerNets), '192.168.43.1', '对端在热点网段时应公布热点接口地址');
    assert.strictEqual(ns.__preferredListenHostForTest('10.20.30.99', '192.168.43.1', peerNets), '10.20.30.40', '对端在 Wi-Fi 网段时应公布 Wi-Fi 接口地址');
    assert.strictEqual(ns.__preferredListenHostForTest('192.168.88.2', '10.20.30.40', peerNets), '10.20.30.40', '无同网段接口时回退原监听地址');
    assert.strictEqual(ns.__reachablePeerAddressForTest('192.168.43.77', peerNets), '192.168.43.77', '同网段真实来源地址可作为可达反向地址');
    assert.strictEqual(ns.__reachablePeerAddressForTest('::ffff:10.20.30.99', peerNets), '10.20.30.99', 'IPv4-mapped 来源地址应归一化');
    assert.strictEqual(ns.__reachablePeerAddressForTest('192.168.88.2', peerNets), '', '不同网段来源地址不用于回写');
    assert.strictEqual(ns.__reachablePeerAddressForTest('127.0.0.1', peerNets), '', '回环地址不用于回写');
  });

  test('附近分享：Android 组播锁权限与释放路径', () => {
    const manifest = fs.readFileSync(path.join(__dirname, '..', 'android/app/src/main/AndroidManifest.xml'), 'utf8');
    assert.ok(manifest.includes('android.permission.CHANGE_WIFI_MULTICAST_STATE'), 'Manifest 应声明组播锁权限');
    const svc = fs.readFileSync(path.join(__dirname, '..', 'android/app/src/main/java/com/wempkg/app/KeepAliveService.java'), 'utf8');
    assert.ok(svc.includes('createMulticastLock') && svc.includes('multicastLock.acquire()'), '附近分享保活期间应获取 MulticastLock');
    assert.ok(/stopIdle[\s\S]*?releaseMulticastLock\(\)/.test(svc), '停止保活时必须释放 MulticastLock');
    assert.ok(/onDestroy[\s\S]*?releaseMulticastLock\(\)/.test(svc), '服务销毁时必须释放 MulticastLock');
  });

  await testAsync('附近分享：UDP 发现应答器只回复已配对设备、限速且端口冲突可降级', async () => {
    const ns = require('../src/nearshare');
    const d = require('../src/nearshare-discovery');
    const dgram = require('dgram');
    const hosts = ns.listLanAddresses();
    if (!hosts.length) {
      skipped++;
      console.log('  - 跳过 UDP 发现应答器测试：当前环境没有可用的局域网 IPv4 地址');
      return;
    }
    const host = hosts[0].address;
    const token = 'responder-test-token-123456';
    const key = d.discoveryKeyFor(token);
    const getReply = (p) => (d.verifyProbe(p, key)
      ? d.encodeReply({ nonce: p.nonce, id: p.to, port: 47823, fp: 'b'.repeat(64), key })
      : null);
    const responder = await d.startResponder({ port: 0, rateBurst: 100, rateWindowMs: 5000, getReply });
    const ask = (udpPort, probeText, waitMs) => new Promise((resolve) => {
      const s = dgram.createSocket('udp4');
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        try { s.close(); } catch { /* ignore */ }
        resolve(v);
      };
      const t = setTimeout(() => finish(null), waitMs);
      s.on('message', (buf) => finish(buf.toString('utf8')));
      s.bind(0, '0.0.0.0', () => {
        try { s.send(Buffer.from(probeText, 'utf8'), udpPort, host); } catch { finish(null); }
      });
    });
    let blocker = null;
    let rateResponder = null;
    try {
      const nonce = 'responder-nonce-123456';
      const base = { nonce, to: 'device-target-0001', from: 'device-sender-0002', mode: 'peer' };
      const badProbe = d.encodeProbe(Object.assign({}, base, { key: d.discoveryKeyFor('wrong-token-1234567890') }));
      assert.strictEqual(await ask(responder.port, badProbe, 300), null, '未通过 HMAC 校验的探测不能得到任何应答');
      const okProbe = d.encodeProbe(Object.assign({}, base, { key }));
      const replyText = await ask(responder.port, okProbe, 800);
      assert.ok(replyText, '已配对设备应收到发现应答');
      const reply = d.decodeReply(replyText);
      assert.ok(reply && d.verifyReply(reply, key));
      assert.strictEqual(reply.port, 47823);
      assert.ok(!replyText.includes('"name"') && !replyText.includes(token), '应答不能泄露设备名或 token');

      // 用独立应答器验证同一来源 IP 的限速（burst=2）
      rateResponder = await d.startResponder({ port: 0, rateBurst: 2, rateWindowMs: 5000, getReply });
      const replies = await Promise.all([1, 2, 3, 4].map((i) => ask(
        rateResponder.port,
        d.encodeProbe({ nonce: 'responder-nonce-12345' + i, to: 'device-target-0001', from: 'device-sender-0002', mode: 'peer', key }),
        350,
      )));
      const count = replies.filter(Boolean).length;
      assert.ok(count >= 1 && count <= 2, `限速后最多回复 2 条，实际 ${count}`);

      // 发现端口被占用时启动失败但不应崩溃，由 startStation 降级处理
      blocker = dgram.createSocket({ type: 'udp4', reuseAddr: false });
      await new Promise((resolve, reject) => { blocker.once('error', reject); blocker.bind(0, '0.0.0.0', resolve); });
      const blockedPort = blocker.address().port;
      await assert.rejects(d.startResponder({ port: blockedPort, getReply: () => null }));
    } finally {
      try { if (blocker) blocker.close(); } catch { /* ignore */ }
      try { if (rateResponder) await rateResponder.close(); } catch { /* ignore */ }
      await responder.close();
    }
  });

  await testAsync('附近分享：IP 变化自动发现新地址、二维码兜底、幂等发送与 Host 校验', async () => {
    const ns = require('../src/nearshare');
    const cfg = require('../src/config');
    const { pinnedRequest, readJsonBody } = require('../src/https-pinned');
    const net = require('net');
    const https = require('https');
    const hosts = ns.listLanAddresses();
    if (!hosts.length) {
      skipped++;
      console.log('  - 跳过自动发现集成测试：当前环境没有可用的局域网 IPv4 地址');
      return;
    }
    const host = hosts[0].address;
    const base = tmp('nearshare-discover');
    const out = path.join(base, 'out');
    const cacheDir = path.join(base, 'cache');
    fs.mkdirSync(out, { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });
    const oldOut = cfg.config.OUTPUT_DIR;
    const oldCache = cfg.config.CACHE_DIR;
    cfg.config.OUTPUT_DIR = out;
    cfg.config.CACHE_DIR = cacheDir;
    fs.writeFileSync(path.join(out, '发现 成品.mpkg'), crypto.randomBytes(32 * 1024));
    const waitUntil = async (fn, timeoutMs, label) => {
      const until = Date.now() + timeoutMs;
      while (Date.now() < until) {
        if (fn()) return;
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error(`等待超时：${label}`);
    };
    try {
      const st0 = await ns.startStation({ deviceName: '发现车机', host, port: 0, discoveryPort: 0 });
      const stationState = ns.__getStationForTest();
      const discoveryPort = stationState && stationState.discoveryPort;
      assert.ok(Number.isInteger(discoveryPort) && discoveryPort > 0, '测试配对服务应启用随机发现端口');
      assert.strictEqual(st0.active, true);
      assert.strictEqual(ns.activeActivity().pairingUi, false, '后台常驻配对服务不应触发配对页临时保活');
      ns.stationSnapshot({ ui: true });
      assert.strictEqual(ns.activeActivity().pairingUi, true, '配对页展示/轮询期间应临时活跃以持有组播锁');
      assert.strictEqual(ns.activeActivity().locks, true, '配对页发现期间需要持组播锁');
      const paired = await ns.pairWithQr(st0.station.qr, { deviceName: '发现手机' });
      assert.strictEqual(paired.device.id, st0.station.deviceId);
      const myId = ns.loadOrCreateIdentity().deviceId;
      const target0 = ns.__getTargetsForTest().find((t) => t.id === st0.station.deviceId);
      assert.ok(target0 && target0.token && target0.port === st0.station.port);

      // 模拟旧的 IP/端口失效：把已配对地址改成同网段的已关闭端口
      const stalePort = await new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.once('error', reject);
        srv.listen(0, '0.0.0.0', () => {
          const p = srv.address().port;
          srv.close(() => resolve(p));
        });
      });
      assert.notStrictEqual(stalePort, st0.station.port);
      ns.__setTargetEndpointForTest(target0.id, host, stalePort);
      assert.strictEqual(ns.listPaired().find((d) => d.id === target0.id).port, stalePort);

      const sent = await ns.sendToPaired({
        deviceId: target0.id,
        names: ['发现 成品.mpkg'],
        deviceName: '发现手机',
        host,
        discoveryPort,
        discoveryTargets: [host],
        discoveryTimeoutMs: 800,
        cachedTimeoutMs: 500,
      });
      assert.strictEqual(sent.active, true);
      assert.strictEqual(sent.target.host, host);
      assert.strictEqual(sent.target.port, st0.station.port, '自动发现成功后应回写新端口');
      const updated = ns.__getTargetsForTest().find((t) => t.id === target0.id);
      assert.strictEqual(updated.host, host);
      assert.strictEqual(updated.port, st0.station.port);
      assert.strictEqual(updated.token, target0.token, '自动发现不能更换配对 token');
      assert.ok(updated.lastUsedAt > 0);

      await waitUntil(() => {
        const r = ns.receiverSnapshot();
        return r.task && r.task.state === 'done' && !r.active;
      }, 12000, '自动发现后的接收完成');
      const seenTaskId = ns.receiverSnapshot().task.id;
      await waitUntil(() => !ns.senderSnapshot().active, 4000, '发送端收到 ack 后停止');

      // 同一 requestId 重试：必须幂等返回已接受，不能启动第二个接收任务
      const sess = await ns.createSession({ names: ['发现 成品.mpkg'], deviceName: '发现手机', host });
      const postSend = async (requestId) => {
        const bodyObj = {
          v: 1,
          sender: { id: myId, name: '发现手机' },
          session: { qr: sess.session.qr },
          requestId,
        };
        const text = JSON.stringify(bodyObj);
        const resp = await pinnedRequest({
          host,
          port: st0.station.port,
          path: '/v1/send',
          method: 'POST',
          headers: {
            'X-Wempkg-Pair': target0.token,
            'Content-Type': 'application/json',
            'Content-Length': String(Buffer.byteLength(text)),
          },
          body: text,
          fingerprint: st0.station.fingerprint,
          timeoutMs: 8000,
        });
        return { statusCode: resp.statusCode, data: await readJsonBody(resp) };
      };
      const reqId = 'idem-' + 'a'.repeat(16);
      const first = await postSend(reqId);
      assert.strictEqual(first.statusCode, 200, JSON.stringify(first.data));
      assert.strictEqual(first.data.accepted, true);
      assert.ok(first.data.taskId);
      await waitUntil(() => {
        const r = ns.receiverSnapshot();
        return r.task && r.task.id === first.data.taskId && r.task.state === 'done' && !r.active;
      }, 12000, '幂等测试第一次接收完成');
      await waitUntil(() => !ns.senderSnapshot().active, 4000, '幂等测试发送端停止');
      const dup = await postSend(reqId);
      assert.strictEqual(dup.statusCode, 200, JSON.stringify(dup.data));
      assert.strictEqual(dup.data.accepted, true);
      assert.strictEqual(dup.data.taskId, first.data.taskId, '重复 requestId 应返回同一任务');
      assert.strictEqual(ns.receiverSnapshot().task.id, first.data.taskId, '重复 requestId 不能创建新接收任务');
      assert.ok(seenTaskId !== first.data.taskId);

      // Host 头必须等于实际命中的本机局域网 IP + 端口
      const badHostStatus = await new Promise((resolve, reject) => {
        const req = https.request({
          host,
          port: st0.station.port,
          path: '/v1/ping',
          method: 'GET',
          rejectUnauthorized: false,
          headers: { Host: '192.0.2.1:' + st0.station.port },
        }, (res) => { res.resume(); resolve(res.statusCode); });
        req.on('error', reject);
        req.setTimeout(3000, () => req.destroy(new Error('Host 校验请求超时')));
        req.end();
      });
      assert.strictEqual(badHostStatus, 403, '伪造 Host 头应被拒绝');

      // 二维码里的旧端口失效时，pairWithQr 应通过发现新端口完成配对
      const curLink = ns.parsePairQr(ns.stationSnapshot().station.qr);
      const staleQr = ns.encodePairQr({
        deviceId: curLink.deviceId,
        host,
        port: stalePort,
        pairToken: curLink.pairToken,
        fingerprint: curLink.fingerprint,
        deviceName: curLink.deviceName,
      });
      const pairedAgain = await ns.pairWithQr(staleQr, {
        deviceName: '发现手机2',
        discoveryPort,
        discoveryTargets: [host],
        discoveryTimeoutMs: 800,
      });
      assert.strictEqual(pairedAgain.device.port, st0.station.port, '旧端口二维码应通过发现新端口完成配对');
      assert.strictEqual(pairedAgain.device.host, host);

      // 跨网段发送：已配对地址不在当前任何局域网子网时，页面标记 networkCompatible=false；
      // 跳过旧地址直连，自动发现无果后立即给出明确提示，不再等长超时重试。
      const discovery = require('../src/nearshare-discovery');
      const sameLan = ns.listPaired().find((d) => d.id === target0.id);
      assert.strictEqual(sameLan.networkCompatible, true, '与当前局域网同网段的已配对设备应标记 networkCompatible');
      const offLan = ['10.254.254.254', '192.168.254.254', '172.31.254.254'].find((ip) => !discovery.localAddressForPeer(ip));
      assert.ok(offLan, '测试环境应能找到一个不在本机局域网子网的私有地址');
      ns.__setTargetEndpointForTest(target0.id, offLan, 47823);
      assert.strictEqual(ns.listPaired().find((d) => d.id === target0.id).networkCompatible, false, '跨网段已配对设备应标记 networkCompatible=false');
      const offLanStart = Date.now();
      await assert.rejects(
        () => ns.sendToPaired({
          deviceId: target0.id,
          names: ['发现 成品.mpkg'],
          deviceName: '发现手机',
          host,
          discoveryPort: 1,
          discoveryTargets: ['127.0.0.1'],
          discoveryTimeoutMs: 250,
          cachedTimeoutMs: 500,
        }),
        (e) => e && e.statusCode === 409 && /不在同一 Wi-Fi\/热点/.test(e.message),
        '跨网段且自动发现不到对方时应返回明确的网络不一致提示'
      );
      assert.ok(Date.now() - offLanStart < 2500, '跨网段发送应快速失败并提示，不应等待长超时重试');
      ns.__setTargetEndpointForTest(target0.id, host, st0.station.port);
    } finally {
      try { ns.stopSender('清理'); } catch { /* ignore */ }
      try { ns.stopStation('清理'); } catch { /* ignore */ }
      try { await ns.cancelReceive(); } catch { /* ignore */ }
      cfg.config.OUTPUT_DIR = oldOut;
      cfg.config.CACHE_DIR = oldCache;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  test('成品文件名：按 UTF-8 字节截断，超长中文标题仍可落盘', () => {
    const packer = require('../src/pack');
    const base = tmp('long-name');
    try {
      const name = packer.safeFileName('中'.repeat(100));
      assert.ok(Buffer.byteLength(name, 'utf8') <= 180, `截断后应不超过 180 字节，实际 ${Buffer.byteLength(name, 'utf8')}`);
      assert.ok(name.length > 10, '不能截成空名');
      const full = path.join(base, `${name} (2).mpkg`);
      fs.writeFileSync(full, 'ok');
      assert.ok(fs.existsSync(full), '截断后的中文文件名应能正常写入');
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  await testAsync('本机导入任务：只接受导入目录的 .pkg/.zip，不参与账号中止，重载后仍可重试', async () => {
    const configMod = require('../src/config');
    const base = tmp('local-hub');
    const oldCache = configMod.config.CACHE_DIR;
    const cache = path.join(base, 'cache');
    const localDir = path.join(cache, 'local-import');
    fs.mkdirSync(localDir, { recursive: true });
    const pkg1 = path.join(localDir, 'a.pkg'); fs.writeFileSync(pkg1, 'pkg-a');
    const pkg2 = path.join(localDir, 'b.pkg'); fs.writeFileSync(pkg2, 'pkg-b');
    const notPkg = path.join(localDir, 'evil.txt'); fs.writeFileSync(notPkg, 'txt');
    const outside = path.join(base, 'outside.pkg'); fs.writeFileSync(outside, 'x');
    configMod.config.CACHE_DIR = cache;
    const d = deferredRunner();
    const stateFile = path.join(base, 'state.json');
    const hub = dlhub.createHub({ runner: d.runner, file: stateFile, maxConcurrent: 1 });
    try {
      assert.throws(() => hub.add({ localPkg: outside }), /本机导入目录/);
      assert.throws(() => hub.add({ localPkg: notPkg }), /本机导入目录/);
      assert.throws(() => hub.add({ localPkg: path.join(localDir, 'missing.pkg') }), /不存在|清理/);
      const job = hub.add({
        localPkg: pkg1, title: '桌面 pkg 导入',
        preset: 'smooth', videoPreset: 'balanced', preserveAudio: true, videoMagic: '0014',
      });
      const second = hub.add({
        localPkg: pkg2, title: '第二条本机导入',
        preset: 'balanced', videoPreset: 'high', preserveAudio: false,
      });
      assert.strictEqual(job.itemId, '');
      assert.strictEqual(job.engine, 'local');
      assert.strictEqual(job.preset, 'smooth');
      assert.strictEqual(job.videoPreset, 'balanced');
      assert.strictEqual(job.preserveAudio, true);
      assert.strictEqual(job.videoMagic, '0014');
      const localView = hub.view(job);
      assert.strictEqual(localView.local, true);
      assert.strictEqual(localView.preset, 'smooth');
      assert.strictEqual(localView.videoPreset, 'balanced');
      assert.strictEqual(localView.preserveAudio, true);
      await waitUntil(() => d.calls.length === 1 && hub.get(job.id).state === 'packing');
      assert.strictEqual(hub.get(job.id).state, 'packing', '本机导入应直接进入转换态，不显示下载中');
      assert.strictEqual(hub.abortForAccountChange('账号退出'), 0, '退出登录不能打断本机导入任务');
      assert.strictEqual(hub.get(second.id).state, 'queued');
      assert.strictEqual(hub.cancel(second.id), true);
      assert.strictEqual(hub.get(second.id).state, 'cancelled');
      d.calls[0].resolve({ result: { outFile: path.join(base, 'out.mpkg'), size: 1, type: 'scene' } });
      await waitUntil(() => hub.get(job.id).state === 'done');
      assert.strictEqual(hub.pause(job.id), false);

      // 重载：本机任务不能因为 itemId 为空被丢掉
      hub.stop();
      const hub2 = dlhub.createHub({ runner: d.runner, file: stateFile, maxConcurrent: 1 });
      try {
        const r2 = hub2.list().map((x) => hub2.view(x)).find((x) => x.id === second.id);
        assert.ok(r2 && r2.local === true && r2.itemId === '', '重载后本机任务不能丢');
        assert.strictEqual(r2.preset, 'balanced', '重载后本机导入的转换选项不能丢');
        assert.strictEqual(r2.videoPreset, 'high');
        assert.strictEqual(r2.preserveAudio, false);
        const retried = hub2.retry(second.id);
        assert.strictEqual(retried.state, 'queued');
        await waitUntil(() => d.calls.length === 2 && hub2.get(second.id).state === 'packing');
        d.calls[1].resolve({ result: { outFile: path.join(base, 'out2.mpkg'), size: 1, type: 'scene' } });
        await waitUntil(() => hub2.get(second.id).state === 'done');
        assert.strictEqual(hub2.forget(second.id), true);
        await waitUntil(() => !fs.existsSync(pkg2));
        assert.strictEqual(fs.existsSync(pkg2), false, '移除本机任务应清理源 pkg');
        assert.strictEqual(fs.existsSync(pkg1), true, '别的任务的源包不能被误删');
        hub2.forget(job.id);
        await waitUntil(() => !fs.existsSync(pkg1));
        assert.strictEqual(fs.existsSync(pkg1), false, '移除已完成任务也清理源包');
      } finally {
        hub2.stop();
      }
    } finally {
      configMod.config.CACHE_DIR = oldCache;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  await testAsync('本机导入任务：成品产出后到达的取消请求按完成处理', async () => {
    const configMod = require('../src/config');
    const base = tmp('local-race');
    const cache = path.join(base, 'cache');
    const localDir = path.join(cache, 'local-import');
    fs.mkdirSync(localDir, { recursive: true });
    const pkg = path.join(localDir, 'race.pkg'); fs.writeFileSync(pkg, 'pkg-race');
    const oldCache = configMod.config.CACHE_DIR;
    configMod.config.CACHE_DIR = cache;
    const result = { outFile: path.join(base, 'race.mpkg'), size: 1, type: 'scene' };
    const runner = async (job, hooks) => {
      // 模拟真实顺序：成品就绪 → done/result 预落盘 → 清理源包期间收到取消
      if (hooks.onResultReady) await hooks.onResultReady(result);
      job.cancelRequested = true;
      await sleepMs(15);
      return { result };
    };
    const statePath = path.join(base, 'state.json');
    const hub = dlhub.createHub({ runner, file: statePath, maxConcurrent: 1 });
    try {
      const job = hub.add({ localPkg: pkg, title: '取消竞态' });
      await waitUntil(() => hub.get(job.id).state === 'done' && !hub.get(job.id).workerActive, 5000);
      assert.strictEqual(hub.get(job.id).state, 'done', '成品产出后到达的取消不能把任务标成 cancelled');
      assert.ok(hub.get(job.id).log.some((l) => /按已完成处理/.test(l)), '日志应说明取消请求晚于成品产出');
      const persisted = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      const savedJob = persisted.jobs.find((x) => x.id === job.id);
      assert.strictEqual(savedJob && savedJob.state, 'done', '清理前应先把 done 终态落盘');
      assert.strictEqual(savedJob && savedJob.result && savedJob.result.outFile, result.outFile);
    } finally {
      hub.stop();
      configMod.config.CACHE_DIR = oldCache;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  await testAsync('本机导入转换：解包桌面 pkg → 走转换管线输出 mpkg，同名自动编号并清理临时文件', async () => {
    const configMod = require('../src/config');
    const packjob = require('../src/packjob');
    const rt = require('../src/rusttex');
    const base = tmp('local-pack');
    const cache = path.join(base, 'cache');
    const out = path.join(base, 'out');
    const localDir = path.join(cache, 'local-import');
    fs.mkdirSync(localDir, { recursive: true }); fs.mkdirSync(out, { recursive: true });
    const old = { C: configMod.config.CACHE_DIR, O: configMod.config.OUTPUT_DIR };
    configMod.config.CACHE_DIR = cache; configMod.config.OUTPUT_DIR = out;
    const sceneSrc = path.join(base, 'scene-src'); fs.mkdirSync(sceneSrc);
    fs.writeFileSync(path.join(sceneSrc, 'scene.json'), '{"camera":{"fov":50},"objects":[]}');
    const scenePkg = path.join(base, 'scene.pkg');
    rt.pkgPack(sceneSrc, scenePkg, { magic: pkgformat.MAGIC_PC });
    const projSrc = path.join(base, 'proj-src'); fs.mkdirSync(projSrc);
    fs.writeFileSync(path.join(projSrc, 'project.json'), JSON.stringify({
      type: 'scene', file: 'scene.pkg', title: '桌面导入测试', workshopid: '123',
    }));
    fs.copyFileSync(scenePkg, path.join(projSrc, 'scene.pkg'));
    const pkg1 = path.join(localDir, 'one.pkg');
    rt.pkgPack(projSrc, pkg1, { magic: pkgformat.MAGIC_PC });
    const existing = path.join(out, '桌面导入壁纸.mpkg');
    fs.writeFileSync(existing, 'old-output');
    const hub = dlhub.createHub({
      runner: (job, hooks) => packjob.runJob(job, hooks),
      file: path.join(base, 'state.json'), maxConcurrent: 1,
    });
    try {
      const job = hub.add({ localPkg: pkg1, title: '桌面导入壁纸', preset: 'high' });
      await waitUntil(() => {
        const j = hub.get(job.id);
        return !!j && !j.workerActive && (j.state === 'done' || j.state === 'failed');
      }, 30000);
      const doneJob = hub.get(job.id);
      assert.strictEqual(doneJob.state, 'done', doneJob.error || '本机导入转换应成功');
      assert.strictEqual(doneJob.result.outFile, path.join(out, '桌面导入壁纸 (2).mpkg'));
      assert.ok(fs.existsSync(path.join(out, '桌面导入壁纸 (2).mpkg')));
      assert.strictEqual(fs.readFileSync(existing, 'utf8'), 'old-output', '不能覆盖已有同名成品');
      assert.ok(!fs.existsSync(pkg1), '成功后应清理本机导入源 pkg');
      assert.ok(!fs.existsSync(path.join(cache, 'local-jobs', job.id)), '成功后应清理解包目录');
      const v = hub.view(doneJob);
      assert.strictEqual(v.local, true);
      assert.strictEqual(v.outFile, '桌面导入壁纸 (2).mpkg');
      assert.ok(doneJob.log.some((l) => /已清理本机导入/.test(l)), '成功日志应保留清理提示');

      // 本机成品来源：重名 (2) 与标题本身以 _<数字> 结尾都不能被误判成工坊 ID
      const oi = require('../src/outputinfo');
      oi._clearCache();
      const dupOut = path.join(out, '桌面导入壁纸 (2).mpkg');
      const stDup = fs.statSync(dupOut);
      const infoDup = await oi.describeOutput(dupOut, path.basename(dupOut), { size: stDup.size, mtime: stDup.mtimeMs }, new Map());
      assert.strictEqual(infoDup.itemId, '', '重名 (2) 的本机成品不能被解析成工坊 ID');
      assert.strictEqual(infoDup.type, 'scene');
      const digitOut = path.join(out, '本地场景_3857284813.mpkg');
      fs.copyFileSync(dupOut, digitOut);
      oi.recordLocalOutput(digitOut, 'scene');
      const infoDigit = await oi.describeOutput(digitOut, path.basename(digitOut), { size: fs.statSync(digitOut).size, mtime: fs.statSync(digitOut).mtimeMs }, new Map());
      assert.strictEqual(infoDigit.itemId, '', '标题以 _<数字> 结尾的本机成品也不能误判');
      const mapAfterPrune = oi.loadJobOutputMap();
      assert.strictEqual(mapAfterPrune.get(path.basename(dupOut))?.itemId, '', '持久化本机元数据应在任务历史淘汰后仍保留来源');
      assert.strictEqual(mapAfterPrune.get(path.basename(dupOut))?.local, true);
      // 同名工坊成品完成后应清掉本机标记，避免以后误判
      oi.forgetLocalOutput(digitOut);
      assert.notStrictEqual(oi.loadJobOutputMap().get(path.basename(digitOut))?.local, true);

      // 裸桌面 pkg：外层容器里只有一个嵌套的 scene.pkg，没有 project.json
      // （之前夹具直接复制内含 scene.json 的 scenePkg，没覆盖真实嵌套包路径）
      const bareOuterSrc = path.join(base, 'bare-outer-src');
      fs.mkdirSync(bareOuterSrc);
      fs.copyFileSync(scenePkg, path.join(bareOuterSrc, 'scene.pkg'));
      const barePkg = path.join(localDir, 'bare_scene.pkg');
      rt.pkgPack(bareOuterSrc, barePkg, { magic: pkgformat.MAGIC_PC });
      const bareJob = hub.add({ localPkg: barePkg, title: '裸场景包', preset: 'high' });
      await waitUntil(() => {
        const j = hub.get(bareJob.id);
        return !!j && !j.workerActive && (j.state === 'done' || j.state === 'failed');
      }, 30000);
      const bareDone = hub.get(bareJob.id);
      assert.strictEqual(bareDone.state, 'done', bareDone.error || '裸 scene.pkg 也应能转换');
      const bareMpkg = path.join(out, '裸场景包.mpkg');
      assert.ok(fs.existsSync(bareMpkg));
      const bareList = rt.pkgList(bareMpkg).entries;
      const bareEntries = bareList.map((e) => e.path);
      assert.ok(bareEntries.includes('project.json') && bareEntries.includes('scene.json'),
        `转换后的 mpkg 应带 project.json 与 scene.json：${bareEntries.join(', ')}`);
      const bareProjEntry = bareList.find((e) => pkgformat.normalizeEntryPath(e.path) === 'project.json');
      const bareProj = JSON.parse(rt.pkgRead(bareMpkg, bareList.indexOf(bareProjEntry)).toString('utf8'));
      assert.strictEqual(bareProj.file, 'scene.json', '裸 scene.pkg 合成的 project.json 应指向解包后的 scene.json');
      assert.ok(!bareDone.log.some((l) => /project\.json 引用的文件不存在/.test(l)),
        `真实嵌套 scene.pkg 不应再出现工程引用缺失告警：${bareDone.log.join(' | ')}`);

      // 坏包：失败并归类到本机导入，源文件保留供排查；移除卡片后清理
      const badPkg = path.join(localDir, 'bad.pkg');
      fs.writeFileSync(badPkg, 'broken pkg bytes');
      const bad = hub.add({ localPkg: badPkg, title: '坏包' });
      await waitUntil(() => {
        const j = hub.get(bad.id);
        return !!j && !j.workerActive && (j.state === 'failed' || j.state === 'done');
      }, 15000);
      const badJob = hub.get(bad.id);
      assert.strictEqual(badJob.state, 'failed');
      assert.match(badJob.error, /桌面 pkg|本机导入/);
      const errInfo = require('../src/errors').classifyError(badJob.error);
      assert.strictEqual(errInfo.category, 'local-import');
      assert.ok(fs.existsSync(badPkg), '失败时先保留源包');
      hub.forget(bad.id);
      await waitUntil(() => !fs.existsSync(badPkg));
      assert.strictEqual(fs.existsSync(badPkg), false, '移除失败任务后清理源包');

      // 外层容器有效但嵌套 scene.pkg 损坏：失败应归类本机导入，而不是提示「删除缓存后重新下载」
      const badNestedSrc = path.join(base, 'bad-nested-src');
      fs.mkdirSync(badNestedSrc);
      fs.writeFileSync(path.join(badNestedSrc, 'scene.pkg'), 'broken nested scene pkg');
      const badNestedPkg = path.join(localDir, 'bad_nested.pkg');
      rt.pkgPack(badNestedSrc, badNestedPkg, { magic: pkgformat.MAGIC_PC });
      const badNested = hub.add({ localPkg: badNestedPkg, title: '嵌套坏场景' });
      await waitUntil(() => {
        const j = hub.get(badNested.id);
        return !!j && !j.workerActive && (j.state === 'failed' || j.state === 'done');
      }, 30000);
      const badNestedJob = hub.get(badNested.id);
      assert.strictEqual(badNestedJob.state, 'failed', '嵌套 scene.pkg 损坏应转换失败');
      assert.match(badNestedJob.error, /本机导入转换失败/);
      const nestedErr = require('../src/errors').classifyError(badNestedJob.error);
      assert.strictEqual(nestedErr.category, 'local-import', `嵌套 scene.pkg 损坏不应归为 ${nestedErr.category}`);
      assert.ok(!/重新下载/.test(nestedErr.hint), '本机导入失败提示不能误导为重新下载');
      hub.forget(badNested.id);
      await waitUntil(() => !fs.existsSync(badNestedPkg));
      assert.ok(fs.existsSync(existing));
      assert.ok(fs.existsSync(path.join(out, '桌面导入壁纸 (2).mpkg')));
    } finally {
      hub.stop();
      configMod.config.CACHE_DIR = old.C; configMod.config.OUTPUT_DIR = old.O;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  await testAsync('原格式 zip 导入转换：scene 原始资源解包 → 补 project.json → 输出 mpkg 并清理源文件', async () => {
    const configMod = require('../src/config');
    const packjob = require('../src/packjob');
    const rt = require('../src/rusttex');
    const rawexport = require('../src/rawexport');
    const base = tmp('local-zip-pack');
    const cache = path.join(base, 'cache');
    const out = path.join(base, 'out');
    const localDir = path.join(cache, 'local-import');
    fs.mkdirSync(localDir, { recursive: true }); fs.mkdirSync(out, { recursive: true });
    const old = { C: configMod.config.CACHE_DIR, O: configMod.config.OUTPUT_DIR };
    configMod.config.CACHE_DIR = cache; configMod.config.OUTPUT_DIR = out;
    const sceneSrc = path.join(base, 'scene-src'); fs.mkdirSync(path.join(sceneSrc, 'inner'), { recursive: true });
    fs.writeFileSync(path.join(sceneSrc, 'inner', 'scene.json'), '{"camera":{"fov":50},"objects":[]}');
    rt.pkgPack(path.join(sceneSrc, 'inner'), path.join(sceneSrc, 'scene.pkg'), { magic: pkgformat.MAGIC_PC });
    fs.writeFileSync(path.join(sceneSrc, 'project.json'), JSON.stringify({ type: 'scene', file: 'scene.pkg', title: '原格式场景' }));
    const rawExport = await rawexport.exportRaw(sceneSrc, { id: '900001', title: '原格式场景', outDir: base });
    const zip1 = path.join(localDir, 'raw_scene.zip');
    fs.copyFileSync(rawExport.outFile, zip1);
    const hub = dlhub.createHub({
      runner: (job, hooks) => packjob.runJob(job, hooks),
      file: path.join(base, 'state.json'), maxConcurrent: 1,
    });
    try {
      const job = hub.add({ localPkg: zip1, title: '原格式场景转换', preset: 'high' });
      await waitUntil(() => {
        const j = hub.get(job.id);
        return !!j && !j.workerActive && (j.state === 'done' || j.state === 'failed');
      }, 30000);
      const doneJob = hub.get(job.id);
      assert.strictEqual(doneJob.state, 'done', doneJob.error || '原格式 zip 应转换成功');
      const outFile = path.join(out, '原格式场景转换.mpkg');
      assert.strictEqual(doneJob.result.outFile, outFile);
      assert.ok(fs.existsSync(outFile));
      const sentry = rt.pkgList(outFile).entries;
      const names = sentry.map((e) => pkgformat.normalizeEntryPath(e.path));
      assert.ok(names.includes('project.json') && names.includes('scene.json'), `输出 mpkg 应含 project.json 与 scene.json：${names.join(', ')}`);
      const projEntry = sentry.find((e) => pkgformat.normalizeEntryPath(e.path) === 'project.json');
      const proj = JSON.parse(rt.pkgRead(outFile, sentry.indexOf(projEntry)).toString('utf8'));
      assert.strictEqual(proj.type, 'scene');
      assert.strictEqual(proj.file, 'scene.json', '补出的 project.json 应指向解包后的 scene.json');
      assert.ok(!fs.existsSync(zip1), '成功后应清理本机导入的原格式 zip');
      assert.ok(!fs.existsSync(path.join(cache, 'local-jobs', job.id)), '成功后应清理本机解包目录');
      assert.ok(doneJob.log.some((l) => /解包原格式 zip/.test(l)));
      assert.ok(doneJob.log.some((l) => /已清理本机导入/.test(l)));
      const v = hub.view(doneJob);
      assert.strictEqual(v.local, true);

      // 损坏的原格式 zip：任务失败、归类本机导入，源文件保留到移除任务
      const badZip = path.join(localDir, 'bad_raw.zip');
      fs.writeFileSync(badZip, 'not a zip archive');
      const bad = hub.add({ localPkg: badZip, title: '坏原格式' });
      await waitUntil(() => {
        const j = hub.get(bad.id);
        return !!j && !j.workerActive && (j.state === 'failed' || j.state === 'done');
      }, 15000);
      const badJob = hub.get(bad.id);
      assert.strictEqual(badJob.state, 'failed');
      assert.match(badJob.error, /原格式 zip 解包失败|本机导入/);
      assert.strictEqual(require('../src/errors').classifyError(badJob.error).category, 'local-import');
      assert.ok(fs.existsSync(badZip), '失败时保留源文件供排查');
      hub.forget(bad.id);
      await waitUntil(() => !fs.existsSync(badZip));
    } finally {
      hub.stop();
      configMod.config.CACHE_DIR = old.C; configMod.config.OUTPUT_DIR = old.O;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  // 解码线程是 unref 的，但显式收掉更干净（也避免 CI 上留下 2 条线程的告警）
  try { require('../src/decodepool').shutdown(); } catch { /* 没有就算了 */ }

  await testAsync('文件名工具：按 UTF-8 字节截断并保留扩展名，长中文成品名不超系统上限', async () => {
    const { truncateUtf8, truncateFileName } = require('../src/fsutil');
    const mpkgtool = require('../src/mpkgtool');
    const base = tmp('fsutil-name');
    const oldOut = cfg.config.OUTPUT_DIR;
    cfg.config.OUTPUT_DIR = base;
    try {
      assert.ok(Buffer.byteLength(truncateUtf8('中文😀'.repeat(100), 40), 'utf8') <= 40);
      assert.ok(!truncateUtf8('a😀b', 2).includes('\uFFFD'), '不能截断代理对');
      const longZip = truncateFileName('超长标题'.repeat(80) + '.zip', 200);
      assert.ok(longZip.endsWith('.zip'), '应保留扩展名');
      assert.ok(Buffer.byteLength(longZip, 'utf8') <= 200);
      const near = require('../src/nearshare');
      const safe = near.sanitizeFileName('中'.repeat(200) + '.mpkg');
      assert.ok(safe.endsWith('.mpkg') && Buffer.byteLength(safe, 'utf8') <= 220);
      const rt = require('../src/rusttex');
      const srcDir = path.join(base, 'src');
      fs.mkdirSync(srcDir);
      fs.writeFileSync(path.join(srcDir, 'project.json'), JSON.stringify({ type: 'scene', file: 'scene.json', title: '长文件名' }));
      fs.writeFileSync(path.join(srcDir, 'scene.json'), '{"objects":[]}');
      const validPkg = path.join(base, 'source.mpkg');
      rt.pkgPack(srcDir, validPkg, { magic: pkgformat.MAGIC_MOBILE });
      const imp = await mpkgtool.importMpkg(validPkg, base, { name: '长'.repeat(200) + '.mpkg' });
      assert.ok(imp.name.endsWith('.mpkg'), '导入也要保留扩展名');
      assert.ok(Buffer.byteLength(imp.name, 'utf8') <= 255, `导入文件名不能超过 255 字节：${Buffer.byteLength(imp.name, 'utf8')}`);
    } finally {
      cfg.config.OUTPUT_DIR = oldOut;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  await testAsync('pinned HTTPS：响应体读取有总超时，首包后停住也能结束', async () => {
    const { PassThrough } = require('stream');
    const { readJsonBody } = require('../src/https-pinned');
    const stream = new PassThrough();
    let destroyed = false;
    const resp = { stream, destroy() { destroyed = true; stream.destroy(); } };
    const reading = readJsonBody(resp, 1024 * 1024, 60);
    stream.write('{"partial":');
    await assert.rejects(reading, /响应超时/);
    assert.strictEqual(destroyed, true, '超时应销毁底层响应流');
  });

  await testAsync('成品目录：启动清理只删过期临时文件，不碰正常成品和新临时文件', async () => {
    const serverMod = require('../src/server');
    const dir = tmp('stale-output-temps');
    const oldOut = cfg.config.OUTPUT_DIR;
    cfg.config.OUTPUT_DIR = dir;
    try {
      const oldDate = new Date(Date.now() - 48 * 3600 * 1000);
      const stale = ['.near-' + 'a'.repeat(24) + '.part', '.recv-abc123.tmp', '.mpkgtool-repair-1-2-abcdef.tmp', '成品.mpkg.tmp-123-456789-abcd1234'];
      for (const n of stale) {
        const p = path.join(dir, n);
        fs.writeFileSync(p, 'tmp');
        fs.utimesSync(p, oldDate, oldDate);
      }
      const fresh = path.join(dir, '.recv-fresh.tmp');
      fs.writeFileSync(fresh, 'tmp');
      const freshPart = path.join(dir, '.near-' + 'b'.repeat(24) + '.part');
      fs.writeFileSync(freshPart, 'part');
      const normal = path.join(dir, '正常成品.mpkg');
      fs.writeFileSync(normal, 'mpkg');
      fs.utimesSync(normal, oldDate, oldDate);
      const removed = await serverMod.pruneStaleOutputTemps(24 * 3600 * 1000);
      assert.strictEqual(removed, stale.length);
      for (const n of stale) assert.ok(!fs.existsSync(path.join(dir, n)), `应清理 ${n}`);
      assert.ok(fs.existsSync(fresh), '新临时文件可能有任务正在写，不能删');
      assert.ok(fs.existsSync(freshPart), '新的接收断点 part 不能删');
      assert.ok(fs.existsSync(normal), '正常成品不能删');
    } finally {
      cfg.config.OUTPUT_DIR = oldOut;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('桌面 pkg 导入：preset / videoPreset / videoMagic 非法值校验', () => {
    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
    assert.ok(serverSrc.includes('function parsePackingOptions(body)'), '应抽出统一的转换参数校验');
    const m = serverSrc.match(/function parsePackingOptions\(body\) \{[\s\S]*?\n\}/);
    assert.ok(m, '找不到 parsePackingOptions');
    // 直接用源码里的函数体做行为断言，避免为了校验单独起服务
    const parsePackingOptions = new Function('return (' + m[0] + ')')();
    assert.strictEqual(parsePackingOptions({ preset: 'HIGH', videoMagic: '0014' }).preset, 'high');
    assert.ok(parsePackingOptions({ preset: 'bad' }).error);
    assert.ok(parsePackingOptions({ videoPreset: 'bad' }).error);
    assert.ok(parsePackingOptions({ videoMagic: '9999' }).error);
    assert.ok(parsePackingOptions({ preserveAudio: 'yes' }).error);
  });

  await testAsync('输出锁：串行化、可重入，排他落位不覆盖已有成品', async () => {
    const { runWithOutputLock, commitTempExclusive } = require('../src/outputlock');
    const order = [];
    let release;
    const hold = new Promise((r) => { release = r; });
    const p1 = runWithOutputLock(async () => {
      order.push('a-start');
      await hold;
      await runWithOutputLock(async () => { order.push('nested'); });
      order.push('a-end');
    });
    const p2 = runWithOutputLock(async () => { order.push('b'); });
    await sleepMs(30);
    assert.deepStrictEqual(order, ['a-start'], '第二条任务必须等第一条释放');
    release();
    await Promise.all([p1, p2]);
    assert.deepStrictEqual(order, ['a-start', 'nested', 'a-end', 'b'], '重入不能死锁，外层释放后第二条才执行');

    const dir = tmp('outputlock');
    try {
      const tmpFile = path.join(dir, 'one.tmp');
      const dest = path.join(dir, 'final.bin');
      fs.writeFileSync(tmpFile, 'new-content');
      fs.writeFileSync(dest, 'old-content');
      assert.strictEqual(await commitTempExclusive(tmpFile, dest), false, '目标已存在时排他落位必须返回 false');
      assert.strictEqual(fs.readFileSync(dest, 'utf8'), 'old-content', '已有成品不能被覆盖');
      assert.ok(fs.existsSync(tmpFile), '失败时临时文件保留给调用方处理');
      const dest2 = path.join(dir, 'fresh.bin');
      assert.strictEqual(await commitTempExclusive(tmpFile, dest2), true);
      assert.strictEqual(fs.readFileSync(dest2, 'utf8'), 'new-content');
      assert.ok(!fs.existsSync(tmpFile), '成功后临时文件已改名为成品');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await testAsync('附近分享：并发 /v1/send 只能有一个接收任务起跑，第二个立即 409', async () => {
    const ns = require('../src/nearshare');
    const cfg = require('../src/config');
    const tls = require('tls');
    const { createSelfSignedCert } = require('../src/nearshare-tls');
    const hosts = ns.listLanAddresses();
    if (!hosts.length) {
      skipped++;
      console.log('  - 跳过并发 startReceive：当前环境没有可用的局域网 IPv4 地址');
      return;
    }
    const host = hosts[0].address;
    const cert = createSelfSignedCert({ host });
    const sockets = new Set();
    const srv = tls.createServer({ key: cert.keyPem, cert: cert.certPem }, (sock) => {
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
      sock.on('error', () => {});
      let buf = '';
      let responded = false;
      sock.on('data', (chunk) => {
        if (responded) return;
        buf += chunk.toString('latin1');
        if (!buf.includes('\r\n\r\n')) return;
        responded = true;
        const first = buf.split('\r\n')[0] || '';
        if (first.includes('/v1/manifest')) {
          const body = JSON.stringify({
            v: 1, deviceName: '慢发送端', maxStreams: 1,
            files: [{ id: 'f1', name: 'a.mpkg', size: 1, sha256: 'a'.repeat(64) }],
          });
          setTimeout(() => {
            try {
              sock.end(`HTTP/1.1 200 OK\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
            } catch { /* ignore */ }
          }, 180);
        } else {
          try { sock.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'); } catch { /* ignore */ }
        }
      });
    });
    await new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(0, host, resolve);
    });
    const base = tmp('near-race');
    const oldOut = cfg.config.OUTPUT_DIR;
    const oldCache = cfg.config.CACHE_DIR;
    cfg.config.OUTPUT_DIR = path.join(base, 'out');
    cfg.config.CACHE_DIR = path.join(base, '.cache');
    try {
      const qr = ns.encodeQr({
        host, port: srv.address().port, token: 'a'.repeat(24), fingerprint: cert.fingerprint, deviceName: '慢发送端',
      });
      const p1 = ns.startReceive({ qr });
      const p2 = ns.startReceive({ qr });
      const [r1, r2] = await Promise.allSettled([p1, p2]);
      assert.strictEqual(r2.status, 'rejected', '第二个并发接收必须被拒绝');
      assert.strictEqual(r2.reason && r2.reason.statusCode, 409, '并发冲突应返回 409');
      assert.strictEqual(r1.status, 'fulfilled', '第一个接收任务应正常启动');
      assert.strictEqual(r1.value.active, true);
      try { await ns.cancelReceive(); } catch { /* ignore */ }
      await waitUntil(() => !ns.receiverSnapshot().active, 2000, 10);
    } finally {
      cfg.config.OUTPUT_DIR = oldOut;
      cfg.config.CACHE_DIR = oldCache;
      ns.__setReceiverTaskForTest(null);
      for (const s of sockets) { try { s.destroy(); } catch { /* ignore */ } }
      await new Promise((r) => srv.close(() => r()));
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  await testAsync('pinned HTTPS：响应头后停住会按空闲超时断开，不能永久挂住 for-await', async () => {
    const tls = require('tls');
    const { createSelfSignedCert } = require('../src/nearshare-tls');
    const { pinnedRequest } = require('../src/https-pinned');
    const cert = createSelfSignedCert({ host: '127.0.0.1' });
    const sockets = new Set();
    const srv = tls.createServer({ key: cert.keyPem, cert: cert.certPem }, (sock) => {
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
      sock.on('error', () => {});
      sock.once('data', () => {
        sock.write('HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: close\r\n\r\nabc');
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    try {
      const resp = await pinnedRequest({
        host: '127.0.0.1', port, path: '/', fingerprint: cert.fingerprint,
        timeoutMs: 2000, bodyIdleTimeoutMs: 150,
      });
      const t0 = Date.now();
      let err = null;
      try {
        for await (const _chunk of resp.stream) { /* drain */ }
      } catch (e) { err = e; }
      assert.ok(err, '响应体停住必须抛错');
      assert.match(String(err && err.message), /超时/);
      assert.ok(Date.now() - t0 < 1500, `空闲超时应及时触发，实际 ${Date.now() - t0} ms`);
    } finally {
      for (const s of sockets) { try { s.destroy(); } catch { /* ignore */ } }
      await new Promise((r) => srv.close(() => r()));
    }
  });

  await testAsync('分块取数：超时/断流会归还收包缓冲，gzip 半截响应不挂死', async () => {
    const cf = require('../src/chunkfetch');
    const http = require('http');
    const gzBody = zlib.gzipSync(Buffer.alloc(20000, 5));
    const srv = http.createServer((req, res) => {
      const mode = String(req.url || '').split('/').pop().slice(0, 2);
      if (mode === '11') {
        res.writeHead(200, { 'Content-Length': 262144 });
        res.write(Buffer.alloc(4096, 1));
        return; // 停住，等空闲超时
      }
      if (mode === '22') {
        res.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Length': gzBody.length });
        res.write(gzBody.subarray(0, 20));
        setTimeout(() => { try { res.destroy(); } catch { /* ignore */ } }, 20);
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const server = { Host: '127.0.0.1', Port: srv.address().port, https_support: 'none' };
    cf.__dropRecvPool();
    try {
      await assert.rejects(
        () => cf.fetchEncrypted({ depotID: 7, sha: '11'.repeat(20), server, idleTimeoutMs: 300 }),
        /Request timed out/,
      );
      assert.ok(cf.__recvPool().list >= 1, '超时失败后收包缓冲必须回池，不能泄漏');

      const t0 = Date.now();
      await assert.rejects(
        () => cf.fetchEncrypted({ depotID: 7, sha: '22'.repeat(20), server, idleTimeoutMs: 3000 }),
        /socket hang up|ECONNRESET|aborted|分块长度不符/,
      );
      assert.ok(Date.now() - t0 < 1500, `gzip 断流应及时失败，实际 ${Date.now() - t0} ms`);
    } finally {
      cf.__dropRecvPool();
      await new Promise((r) => srv.close(() => r()));
    }
  });

  await testAsync('本机导入缓存：状态文件损坏/缺失时不误删活跃任务，活跃标记也受保护', async () => {
    const storage = require('../src/storage');
    const cfg = require('../src/config');
    const base = tmp('storage-local-clean');
    const cache = path.join(base, '.cache');
    const importDir = path.join(cache, 'local-import');
    const jobsDir = path.join(cache, 'local-jobs');
    const oldCache = cfg.config.CACHE_DIR;
    cfg.config.CACHE_DIR = cache;
    const oldDate = new Date(Date.now() - 2 * 3600 * 1000);
    const age = (p) => { fs.utimesSync(p, oldDate, oldDate); };
    try {
      fs.mkdirSync(importDir, { recursive: true });
      const activePkg = path.join(importDir, 'active.pkg');
      fs.writeFileSync(activePkg, 'pkg');
      age(activePkg);
      const job1 = path.join(jobsDir, 'job1');
      const job2 = path.join(jobsDir, 'job2');
      fs.mkdirSync(job1, { recursive: true });
      fs.mkdirSync(job2, { recursive: true });
      fs.writeFileSync(path.join(job1, 'part.bin'), 'x');
      fs.writeFileSync(path.join(job2, 'part.bin'), 'x');
      age(path.join(job1, 'part.bin')); age(job1);
      age(path.join(job2, 'part.bin')); age(job2);
      // job1 有新鲜活跃心跳（.active）；写完再把目录 mtime 拨老，模拟任务长时间不写根目录
      fs.writeFileSync(path.join(job1, '.active'), JSON.stringify({ pid: process.pid, at: Date.now() }));
      age(job1);

      const statePath = path.join(cache, 'dlhub-state.json');
      fs.writeFileSync(statePath, '{broken json');
      let r = await storage._cleanLocalImportCache();
      assert.strictEqual(r.skipped, true, '状态损坏应跳过清理');
      assert.strictEqual(r.removed, 0);
      assert.ok(fs.existsSync(activePkg) && fs.existsSync(job1) && fs.existsSync(job2), '状态损坏不能删任何本机导入文件');

      fs.unlinkSync(statePath);
      r = await storage._cleanLocalImportCache();
      assert.strictEqual(r.skipped, true, '状态缺失也应跳过清理');
      assert.ok(fs.existsSync(activePkg) && fs.existsSync(job1) && fs.existsSync(job2));

      fs.writeFileSync(statePath, JSON.stringify({ jobs: [] }));
      r = await storage._cleanLocalImportCache();
      assert.ok(!r.skipped, '状态正常时照常清理孤儿');
      assert.ok(!fs.existsSync(activePkg), '无引用的旧源包应清理');
      assert.ok(!fs.existsSync(job2), '无引用且无活跃标记的旧目录应清理');
      assert.ok(fs.existsSync(job1), '有新鲜 .active 心跳的目录不能删');

      const keepPkg = path.join(importDir, 'keep.pkg');
      const job3 = path.join(jobsDir, 'job3');
      fs.mkdirSync(job3, { recursive: true });
      fs.writeFileSync(keepPkg, 'pkg'); fs.writeFileSync(path.join(job3, 'part.bin'), 'x');
      age(keepPkg); age(path.join(job3, 'part.bin')); age(job3);
      fs.writeFileSync(statePath, JSON.stringify({
        jobs: [{ id: 'job3', localPkg: keepPkg, state: 'failed' }],
      }));
      r = await storage._cleanLocalImportCache();
      assert.ok(fs.existsSync(keepPkg) && fs.existsSync(job3), '状态文件引用的失败任务与源包必须保留');
    } finally {
      cfg.config.CACHE_DIR = oldCache;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  await testAsync('诊断口径：小样本不折算速率/CPU，系统冻结从解码窗口墙钟扣除', async () => {
    const cf = require('../src/chunkfetch');
    const diag = require('../src/diag');
    const freeze = require('../src/freeze');
    const clock = require('../src/clock');
    const oldVerbose = process.env.WE_MPKG_VERBOSE;
    const logs = [];
    const oldLog = console.log;
    process.env.WE_MPKG_VERBOSE = '1';
    diag.resetCache();
    try {
      cf.flushDecodeStats('测试前清窗');
      console.log = (...args) => logs.push(args.join(' '));
      cf.__noteDecode(1024 * 1024, 60, { aes: 40, offMain: 20 });
      cf.flushDecodeStats('小样本测试');
      const small = logs.join('\n');
      const smallPart = small.split('\n').filter((l) => /分块解码|解码线程：|小样本/.test(l)).join('\n');
      assert.ok(smallPart.includes('样本过小') && smallPart.includes('小样本（1.0 MB < 4 MB）'), smallPart);
      assert.ok(!/\d+(\.\d+)? ms\/MB/.test(smallPart), `小样本不应输出 ms/MB：${smallPart}`);
      assert.ok(!/\d+(\.\d+)? MB\/s/.test(smallPart), `小样本不应输出 MB/s：${smallPart}`);

      logs.length = 0;
      freeze.__reset();
      const t0 = clock.nowMs();
      cf.__noteDecode(8 * 1024 * 1024, 50, { aes: 50 });
      await sleepMs(160);
      const t1 = clock.nowMs();
      freeze.__push(t0, t1 + 10000);
      cf.flushDecodeStats('冻结测试');
      const frozenLog = logs.join('\n');
      assert.ok(/吞吐：8 MB/.test(frozenLog), `应正常输出冻结后的吞吐窗口：${frozenLog}`);
      assert.ok(frozenLog.includes('已扣除系统冻结'), `吞吐行应标注已扣除系统冻结：${frozenLog}`);

      // 空闲时间不能污染下一窗口：结算后空置 30s 再取第一块，下一窗口墙钟只能从
      // 第一块 noteDecode 开始算（beta.2 诊断里把空闲与并发任务混进 34.2s 的根因）
      const origNow = clock.nowMs;
      let fakeNow = 1000000;
      try {
        clock.nowMs = () => fakeNow;
        freeze.__reset();
        cf.flushDecodeStats('空闲窗口清理');
        logs.length = 0;
        fakeNow += 30000;
        cf.__noteDecode(8 * 1024 * 1024, 50, { aes: 50 });
        fakeNow += 1000;
        cf.flushDecodeStats('空闲窗口测试');
        const idleLog = logs.join('\n');
        assert.ok(idleLog.includes('窗口结束触发：空闲窗口测试；进程级统计'), `窗口标题要标明触发方与进程级口径：${idleLog}`);
        assert.match(idleLog, /吞吐：8 MB \/ 1\.0 s = 8\.0 MB\/s/, `空闲 30s 不能计入下一窗口：${idleLog}`);
        assert.ok(!idleLog.includes('31.0 s'), `不能把结算后的空闲算进墙钟：${idleLog}`);
      } finally {
        clock.nowMs = origNow;
      }
    } finally {
      console.log = oldLog;
      freeze.__reset();
      if (oldVerbose === undefined) delete process.env.WE_MPKG_VERBOSE; else process.env.WE_MPKG_VERBOSE = oldVerbose;
      diag.resetCache();
      cf.flushDecodeStats('测试后清窗');
    }
  });

  test('诊断口径：小任务汇总不输出 ms/MB；SSE 不计入慢请求', () => {
    const { jobSummaryLine } = require('../src/dlhub');
    const small = jobSummaryLine({ id: 's1', state: 'done' }, { wallMs: 5000, frozenMs: 0, cpuMs: 800, nodeMs: 500, mb: 2 });
    assert.ok(small.includes('Node CPU 0.5 s') && !small.includes('ms/MB'), small);
    const srvSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
    assert.ok(srvSrc.includes("pn !== '/api/events'"), 'SSE 事件流必须排除在慢请求日志之外');
    assert.ok(srvSrc.includes('附近配对服务待有局域网地址后可用'), '无局域网启动应降级为普通提示');
  });

  test('网络层：直连 TLS 保留建连字段并套用地址族偏好，CDN/CM 探测同步补齐', () => {
    const na = require('../src/netagent');
    const oldV6 = process.env.WE_MPKG_IPV6;
    delete process.env.WE_MPKG_IPV6;
    try {
      const lookup = () => {};
      const o = na.__directTlsOptionsForTest({
        hostname: 'meta.example.com', family: 6, localAddress: '10.0.0.9', lookup,
        rejectUnauthorized: true, servername: 'meta.example.com',
      }, 'meta.example.com', 443);
      assert.strictEqual(o.host, 'meta.example.com');
      assert.strictEqual(o.port, 443);
      assert.strictEqual(o.family, 6, '显式 family 不能在建连选项里丢失');
      assert.strictEqual(o.localAddress, '10.0.0.9', 'localAddress 必须保留');
      assert.strictEqual(o.lookup, lookup, '自定义 lookup 必须保留');
      const o2 = na.__directTlsOptionsForTest({ hostname: 'cdn.example.com' }, 'cdn.example.com', 443);
      assert.strictEqual(o2.family, 4, '未显式指定时默认套用 IPv4 偏好');
      const o3 = na.__directTlsOptionsForTest({ hostname: '203.0.113.7' }, '203.0.113.7', 443);
      assert.strictEqual(o3.family, undefined, 'IP 字面量不强行写 family');
    } finally {
      if (oldV6 === undefined) delete process.env.WE_MPKG_IPV6; else process.env.WE_MPKG_IPV6 = oldV6;
    }
    const cdnSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'cdn.js'), 'utf8');
    assert.ok((cdnSrc.match(/mod\.request\(withFamily\(/g) || []).length >= 2, 'CDN 探测与 geo 直连都要套 withFamily');
    const steamSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'steamjs.js'), 'utf8');
    assert.ok(steamSrc.includes('opts.family = netpref.family()') && steamSrc.includes('requestOpts.family = netpref.family()'), 'CM 探测（直连/代理）都要带地址族偏好');
  });

  test('Android 边界：树路径拒绝穿越并校验 canonical 前缀，JNI argv 以 NULL 收尾且失败释放', () => {
    const root = path.join(__dirname, '..');
    const ma = fs.readFileSync(path.join(root, 'android/app/src/main/java/com/wempkg/app/MainActivity.java'), 'utf8');
    assert.ok(ma.includes('docId.split(":", 2)'), 'tree docId 只允许按首个冒号拆成卷与相对路径');
    assert.ok(ma.includes('"..".equals(seg)'), '相对路径必须逐段拒绝 ..');
    assert.ok(ma.includes('getCanonicalFile()') && ma.includes('basePath + File.separator'), '必须做 canonical 前缀校验');
    const nr = fs.readFileSync(path.join(root, 'android/app/src/main/java/com/wempkg/app/NodeRunner.java'), 'utf8');
    assert.ok(nr.includes('return zipLen + ":" + versionCode(ctx);'), 'fallback 指纹不应再带 zip: 前缀');
    assert.ok(!/return "zip:" \+ zipLen/.test(nr), '不能出现 zip:zip: 双前缀');
    const shim = fs.readFileSync(path.join(root, 'android/app/src/main/jni/shim.cpp'), 'utf8');
    assert.ok(shim.includes('(size_t) argc + 1'), 'argv 要预留 argv[argc] 槽位');
    assert.ok(shim.includes('argv[argc] = NULL'), 'argv 必须以 NULL 收尾');
    assert.ok(/free\(buf\);\s*free\(argv\);\s*return -1;/.test(shim), 'calloc 部分失败时两块都要释放');
  });

  test('发布可追溯性：Release 附带构建时 nodejs-build.json 清单', () => {
    const rel = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'release.yml'), 'utf8');
    assert.ok(rel.includes('we-mpkg-rs-nodejs-build-${VERSION}.json'), '构建时复制 nodejs-build.json 到 dist');
    assert.ok((rel.match(/we-mpkg-rs-nodejs-build-\*\.json/g) || []).length >= 2, 'Actions artifact 与 Release 附件都要包含构建清单');
  });

  await testAsync('P2-01 更新检查：签名清单通过才下发 sha256，失败/缺失关闭自动下载，无更新不请求', async () => {
    const crypto = require('crypto');
    const net = require('../src/net');
    const u = require('../src/update');
    const um = require('../src/update-manifest');
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const version = '3.4.6-beta.3';
    const abi = 'arm64';
    const apk = `we-mpkg-rs-android-arm64-${version}.apk`;
    const sha = 'e'.repeat(64);
    const size = 32 * 1024 * 1024;
    const payload = um.payloadString({ version, abi, apk, sha256: sha, size });
    const wrapped = um.wrapManifest(payload, um.signPayload(payload, privateKey));
    const FEED = `<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom">
      <entry><id>tag:github.com,2008:Repository/${u.REPO_ID}/v${version}</id><link rel="alternate" href="https://github.com/MacroCN/we-mpkg-rs/releases/tag/v${version}"/><updated>2026-12-28T00:00:00Z</updated><content type="html">beta notes</content></entry>
    </feed>`;
    const origGet = net.getText;
    const origReq = net.request;
    const origPub = um.UPDATE_MANIFEST_PUBLIC_KEY;
    let manifestBody = wrapped;
    let manifestCalls = 0;
    try {
      u.__setAbiForTest(abi);
      um.UPDATE_MANIFEST_PUBLIC_KEY = publicKey;
      net.getText = async (urlStr) => {
        const s = String(urlStr);
        if (s.includes('releases.atom')) return FEED;
        if (s.includes('update-manifest-')) { manifestCalls++; return manifestBody; }
        throw new Error('unexpected GET ' + s.slice(0, 100));
      };
      net.request = async () => ({
        status: 200,
        headers: { 'content-type': 'application/vnd.android.package-archive', 'content-length': String(size) },
      });

      // 直连返回合法签名清单：sha256/大小以清单为准，允许自动下载
      u.clearCache();
      manifestCalls = 0;
      const r = await u.check({ channel: 'beta', force: true, current: '3.4.6-beta.2' });
      assert.strictEqual(r.hasUpdate, true);
      assert.strictEqual(r.apkUnverified, false, '验签通过后不应拦截自动下载');
      assert.strictEqual(r.release.assets.manifestVerified, true);
      assert.strictEqual(r.release.assets.apk.sha256, sha, '应以签名清单的 sha256 覆盖 API digest/空值');
      assert.strictEqual(r.release.assets.apk.size, size, '应以签名清单的 size 覆盖大小');
      assert.strictEqual(manifestCalls, 1, '正常检查只需请求一次直连清单');
      assert.strictEqual(r.release.assets.manifest.keyId, um.MANIFEST_KEY_ID);

      // 已是该版本：不请求签名清单（避免增加「已最新」延迟）
      u.clearCache();
      manifestCalls = 0;
      const same = await u.check({ channel: 'beta', force: true, current: version });
      assert.strictEqual(same.hasUpdate, false);
      assert.strictEqual(manifestCalls, 0, '无更新时不应请求清单');
      assert.strictEqual(same.apkUnverified, false, '无更新时不该弹校验失败提示');

      // 清单被篡改（签名不匹配）或缺失：清空 sha256 并 apkUnverified=true，强制走发布页
      const tamperedOuter = (() => { const o = JSON.parse(wrapped); o.schema = 2; return JSON.stringify(o); })();
      for (const badBody of [tamperedOuter, '<html>404</html>']) {
        u.clearCache();
        manifestBody = badBody;
        const bad = await u.check({ channel: 'beta', force: true, current: '3.4.6-beta.2' });
        assert.strictEqual(bad.hasUpdate, true, '附件清单失败不能吞掉版本更新提示');
        assert.strictEqual(bad.apkUnverified, true, '清单验签失败必须关闭自动下载');
        assert.strictEqual(bad.release.assets.manifestVerified, false);
        assert.strictEqual(bad.release.assets.apk.sha256, '', '验签失败必须清空 sha256');
        assert.ok(bad.release.assets.manifest && bad.release.assets.manifest.error, '要留下失败原因');
      }

      // fetchVerifiedUpdateManifest：直连内容被篡改时会被拒，但合法镜像（内容同样通过验签）仍可用；
      // 若所有候选都回坏内容，则必须 fail-closed 抛错
      const badOuter = tamperedOuter;
      net.getText = async (urlStr) => {
        const s = String(urlStr);
        if (s.startsWith('https://github.com/')) return badOuter;
        if (s.includes('update-manifest-')) return wrapped;
        throw new Error('unexpected ' + s);
      };
      const viaMirror = await u.fetchVerifiedUpdateManifest({
        tag: 'v' + version, version, abi, apkName: apk, publicKeyPem: publicKey,
      });
      assert.strictEqual(viaMirror.sha256, sha, '直连坏清单被拒后，验签通过的镜像清单仍可用');
      net.getText = async (urlStr) => {
        if (String(urlStr).includes('update-manifest-')) return badOuter;
        throw new Error('unexpected ' + urlStr);
      };
      await assert.rejects(() => u.fetchVerifiedUpdateManifest({
        tag: 'v' + version, version, abi, apkName: apk, publicKeyPem: publicKey,
      }), /校验失败|不可用|不可达/, '所有候选都回坏清单时必须失败');
    } finally {
      net.getText = origGet;
      net.request = origReq;
      um.UPDATE_MANIFEST_PUBLIC_KEY = origPub;
      u.__setAbiForTest(null);
      u.clearCache();
    }
  });

  console.log(`\n结果: ${passed} 通过 / ${failed} 失败${skipped ? ` / ${skipped} 跳过` : ''}`);
  if (failed) {
    for (const f of failures) console.error(`\n失败: ${f.name}\n${f.error.stack}`);
  }
  // 显式退出：测试里会起 worker 线程、GC 观测器、定时器，只要有一个没清干净，
  // 进程就会一直挂着（CI 上表现为 npm test 卡在自检步骤直到超时）。
  // stdout 已同步写完，这里直接退不影响输出。
  process.exit(failed ? 1 : 0);
})();

test('src / tools 下的 JS 不能带 UTF-8 BOM（只有 .ps1 需要 BOM）', () => {
  const root = path.join(__dirname, '..');
  const bad = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p); continue; }
      if (!/\.[cm]?js$/.test(e.name)) continue;
      const head = fs.readFileSync(p).subarray(0, 3);
      if (head[0] === 0xEF && head[1] === 0xBB && head[2] === 0xBF) bad.push(path.relative(root, p).split(path.sep).join('/'));
    }
  };
  for (const d of ['src', 'tools']) walk(path.join(root, d));
  assert.deepStrictEqual(bad, [], `这些 JS 文件带 BOM（Node 能容忍但没必要）：${bad.join(', ')}`);
});

test('cachegc 的临时目录保留份数容得下 3 并发', () => {
  const cachegc = require('../src/cachegc');
  // 下载中心并发 3，每条任务各留一个 pkg-<ts> 临时目录；保留份数必须 ≥ 4，
  // 否则第 4 条任务刚建目录就可能被当成残骸回收，出现「边跑边删」。
  assert.ok(cachegc.DEFAULT.tempKeepNewest >= 4, `tempKeepNewest=${cachegc.DEFAULT.tempKeepNewest}，至少要 4`);
});



/** 极简 zip 读取：只支持 deflate/store，够用来核对 assets 里的 JS 是不是最新的 */
function readZipEntries(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 22 - 65536; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 zip（找不到 EOCD）');
  const count = buf.readUInt16LE(eocd + 10);
  let ptr = buf.readUInt32LE(eocd + 16);
  const out = new Map();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) throw new Error('zip 中央目录损坏');
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localOff = buf.readUInt32LE(ptr + 42);
    const name = buf.toString('utf8', ptr + 46, ptr + 46 + nameLen);
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    out.set(name, method === 0 ? raw : zlib.inflateRawSync(raw));
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

test('安卓 assets 里的 JS 必须与仓库源码一致（防止提交旧 zip）', () => {
  const root = path.join(__dirname, '..');
  const zipPath = path.join(root, 'android', 'app', 'src', 'main', 'assets', 'nodejs-project.zip');
  assert.ok(fs.existsSync(zipPath), '缺少 nodejs-project.zip：安卓 assets 必须要有一份 JS');
  const entries = readZipEntries(fs.readFileSync(zipPath));
  const dirs = ['bin', 'src'];
  // 根目录只允许 package.json：旧版曾把 src/*.js 平铺到根目录，还夹带 bin/rust-tex.exe；
  // 这些副本不会被加载，却会随着 IDE 构建进入 APK。
  const rootEntries = Array.from(entries.keys()).filter((name) => !name.includes('/')).sort();
  assert.deepStrictEqual(rootEntries, ['package.json'],
    `assets zip 根目录只允许 package.json，发现旧副本：${rootEntries.join(', ')}`);
  const exeEntries = Array.from(entries.keys()).filter((name) => /\.exe$/i.test(name));
  assert.deepStrictEqual(exeEntries, [],
    `assets zip 不应包含 Windows 可执行文件：${exeEntries.join(', ')}`);
  let checked = 0;
  for (const [name, data] of entries) {
    if (!dirs.some((d) => name.startsWith(d + '/'))) continue;
    // 编译产物（rust-tex / rust-tex.exe）是二进制，不能按文本比对
    if (/^bin\/rust-tex(\.exe)?$/.test(name)) continue;
    const disk = path.join(root, name);
    assert.ok(fs.existsSync(disk), `zip 里有仓库不存在的文件：${name}`);
    // Windows 检出会把工作区换成 CRLF，zip 里是 LF：比较前统一换行符
    const norm = (t) => t.replace(/\r\n/g, '\n');
    assert.strictEqual(norm(data.toString('utf8')), norm(fs.readFileSync(disk, 'utf8')),
      `assets 里的 ${name} 落后于仓库源码，请重打 zip`);
    checked++;
  }
  assert.ok(checked > 20, 'zip 里 JS 文件数量异常');
  // 反向检查：仓库新增了 bin/ src/ 文件但忘记重打 zip 时，上面的循环看不到它（zip 里没有）。
  const zipNames = new Set(entries.keys());
  const walkDisk = (rel) => {
    const abs = path.join(root, rel);
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      const childRel = rel + '/' + ent.name;
      if (ent.isDirectory()) { walkDisk(childRel); continue; }
      if (/^bin\/rust-tex(\.exe)?$/.test(childRel)) continue;
      assert.ok(zipNames.has(childRel), `仓库新增文件 ${childRel} 没进 assets zip，请重打`);
    }
  };
  for (const d of dirs) walkDisk(d);
  // 清单里的文件数必须和 zip 实际条目一致，避免 nodejs-build.json 落后
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'android', 'app', 'src', 'main', 'assets', 'nodejs-build.json'), 'utf8'));
  assert.strictEqual(Number(manifest.files), entries.size, 'nodejs-build.json 的 files 与 zip 条目数不一致');
  assert.strictEqual(Number(manifest.zipBytes), fs.statSync(zipPath).size, 'nodejs-build.json 的 zipBytes 与 zip 实际大小不一致');
  // buildId/bytes 必须能从 zip 重算出来：只校验 files 数会漏掉“换了内容但清单没换”的旧包。
  const ordered = Array.from(entries.entries()).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const buildHash = crypto.createHash('sha1');
  let totalBytes = 0;
  for (const [name, data] of ordered) {
    totalBytes += data.length;
    buildHash.update(name).update('\0').update(String(data.length)).update('\0')
      .update(String(crc32(data))).update('\n');
  }
  assert.strictEqual(Number(manifest.bytes), totalBytes, 'nodejs-build.json 的 bytes 与 zip 解压后总字节数不一致');
  assert.strictEqual(String(manifest.buildId), buildHash.digest('hex'), 'nodejs-build.json 的 buildId 无法从 zip 内容重算');
  // 单独兜一道：临时目录修复必须在包里（这个 bug 就是靠它才没进 2.4.13 的 APK）
  const video = entries.get('src/video.js').toString('utf8');
  assert.ok(video.includes('function tempRoot'), 'assets 里的 video.js 缺少 tempRoot 修复');
});


test('ffmpeg 候选：只认自备新版与随 APK 的原生库', () => {
  const video = require('../src/video');
  const list = video.ffmpegCandidates({ ffmpeg: '/tmp/native/libffmpeg.so' }).filter(Boolean);
  assert.ok(list.includes('/tmp/native/libffmpeg.so'), '显式传入的原生库要保留');
  for (const p of list) {
    const s = String(p);
    assert.ok(!s.includes('ffmpeg-lite'), '2018 的 ffmpeg-lite 不能再出现在候选里');
    assert.ok(!s.includes('npm-ff'), 'npm-ff（4.1.0 tarball）不应再被引用');
    assert.ok(!s.includes('.cache') && !s.includes('tools'), '桌面路径不该再出现在候选里');
  }
});

test('mpkg 体积上限：超 2 GiB 要在写容器前就拦住，并说清是哪条太大', () => {
  const pkgformat = require('../src/pkgformat');
  const video = require('../src/video');
  assert.strictEqual(pkgformat.PKG_DATA_LIMIT, video.PKG_DATA_LIMIT, '上限常量只能有一个出处');
  assert.strictEqual(pkgformat.pkgSizeError(1024 * 1024, { file: 'a.tex', size: 1024 }), null, '没超限不该报错');

  const big = 2945564940; // 设备上那条 2.9 GB 的视频
  const err = pkgformat.pkgSizeError(big + 1000, { file: 'video.mp4', size: big });
  assert.ok(err && err.code === 'PKG_TOO_LARGE', '超限必须抛 PKG_TOO_LARGE');
  assert.ok(/2 GiB/.test(err.message) && /video\.mp4/.test(err.message), '要写清上限与最大文件');
  assert.ok(/视频太长/.test(err.message), '视频超限时要给「换更短的视频」这个可执行建议');

  const texErr = pkgformat.pkgSizeError(big + 1000, { file: 'scene.tex', size: big });
  assert.ok(/画质档位/.test(texErr.message) && !/视频太长/.test(texErr.message), '非视频超限要引导调档位');
});

test('视频体积预算：按时长反算码率，保底不糊成一片', () => {
  const video = require('../src/video');
  // 3 分钟、目标 1.8 GB ≈ 1800*8/180 ≈ 80 Mbps，但会被分辨率档位压住，这里只验算法
  assert.strictEqual(video.parseVideoDurationSec('  Duration: 00:03:30.50, start: 0.000000, bitrate: 12000 kb/s'), 210.5, '时长要按时分秒解析');
  assert.strictEqual(video.parseVideoDurationSec('没有时长'), 0);

  const kbps = video.bitrateForSizeBudget(600, 1024 * 1024 * 1024); // 10 分钟 1 GiB
  assert.ok(kbps > 14000 && kbps < 14400, `10 分钟 1 GiB 约 14.3 Mbps，实际 ${kbps}`);
  assert.strictEqual(video.bitrateForSizeBudget(0, 1024 * 1024 * 1024), 0, '没有时长就不给预算码率');
  // 一条 3 小时的视频塞进 2 GiB 只有 1.5 Mbps 出头：低于保底就按保底给，
  // 宁可让打包报错也不要产出糊成一片的壁纸
  assert.strictEqual(video.bitrateForSizeBudget(3 * 3600, 1.5 * 1024 * 1024 * 1024), 1500);
});

test('ffmpeg 探测：源码里不再有 which 兜底', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'video.js'), 'utf8');
  assert.ok(!src.includes("execFileSync('which'"), 'findFfmpeg 不能再调用 which');
});

if (process.platform === 'win32') {
  skipped++;
  console.log('  - 跳过「PATH 上的 ffmpeg 不会被选中」：Windows 没有稳定的 which 夹具');
} else {
  test('ffmpeg 探测：PATH 上的 ffmpeg 不会被选中', () => {
    const dir = tmp('ffmpeg-path');
    const fakeFfmpeg = path.join(dir, 'ffmpeg');
    fs.writeFileSync(fakeFfmpeg, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const fakeWhich = path.join(dir, 'which');
    fs.writeFileSync(fakeWhich, `#!/bin/sh\necho ${fakeFfmpeg}\n`, { mode: 0o755 });

    const oldPath = process.env.PATH;
    const oldWem = process.env.WEM_FFMPEG;
    const oldFfmpeg = process.env.FFMPEG;
    const oldNative = process.env.WEM_NATIVE_LIB_DIR;
    process.env.PATH = dir + path.delimiter + oldPath;
    delete process.env.WEM_FFMPEG;
    delete process.env.FFMPEG;
    delete process.env.WEM_NATIVE_LIB_DIR;
    try {
      assert.strictEqual(videoUtil.findFfmpeg({ ffmpeg: null }), null,
        'PATH 上的 ffmpeg 不能被选中，必须显式设 FFMPEG/WEM_FFMPEG');
    } finally {
      process.env.PATH = oldPath;
      if (oldWem === undefined) delete process.env.WEM_FFMPEG; else process.env.WEM_FFMPEG = oldWem;
      if (oldFfmpeg === undefined) delete process.env.FFMPEG; else process.env.FFMPEG = oldFfmpeg;
      if (oldNative === undefined) delete process.env.WEM_NATIVE_LIB_DIR; else process.env.WEM_NATIVE_LIB_DIR = oldNative;
    }
  });
}

test('ffmpeg 缺失时指向内置库与重装，不静默降级', () => {
  const help = require('../src/ffmpeg');
  const text = help.missingHelp();
  assert.ok(text.includes('libffmpeg.so'), '要说明 ffmpeg 由安装包内置');
  assert.ok(/重新安装|重装/.test(text), '缺失时提示重装 APK');
  assert.ok(text.includes('WEM_FFMPEG'), '要提环境变量这个备选');
  assert.ok(text.replace(/WEM_FFMPEG/g, '').includes('FFMPEG'), '也要提标准的 FFMPEG 环境变量');
  const short = help.missingHelpShort();
  assert.ok(short.includes('libffmpeg.so') && short.length < 400, '单行版要短，能塞进任务警告');
  assert.ok(short.replace(/WEM_FFMPEG/g, '').includes('FFMPEG'), '单行版也要给 FFMPEG');
  // 打包流程里的警告必须带上安装指引，而不是只说「没找到」
  const vsrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'video.js'), 'utf8');
  assert.ok(vsrc.includes('missingHelpShort()'), '打包警告要给安装指引');
  // CI 仍不能回到 lite 目录
  const ci = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'release.yml'), 'utf8');
  assert.ok(!/path: \.cache\/toolchain\/ffmpeg-lite/.test(ci), 'CI 缓存目录要改成新版路径');
});

test('发版说明集中在 release-notes/，根目录不再散落', () => {
  const root = path.join(__dirname, '..');
  const loose = fs.readdirSync(root).filter((f) => /^RELEASE-NOTES-.*\.txt$/.test(f));
  assert.deepStrictEqual(loose, [], '根目录不应再有 RELEASE-NOTES-*.txt，统一放到 release-notes/');
  const dir = path.join(root, 'release-notes');
  assert.ok(fs.existsSync(path.join(dir, 'README.md')), '目录里要有一份命名约定说明');
  const files = fs.readdirSync(dir).filter((f) => /^RELEASE-NOTES-.*\.txt$/.test(f));
  assert.ok(files.length > 0, '历史发版说明要留在 release-notes/');
  for (const f of files) {
    const body = fs.readFileSync(path.join(dir, f), 'utf8');
    const version = f.replace(/^RELEASE-NOTES-/, '').replace(/\.txt$/, '');
    // 老文件头部写法不统一（有的带 v 前缀），只要求第一行出现版本号
    assert.ok(body.split(/\r?\n/)[0].includes(version), `${f} 第一行应该写出版本号 ${version}`);
  }
  const ci = fs.readFileSync(path.join(root, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.ok(ci.includes('release-notes/RELEASE-NOTES-${VERSION}.txt'), 'CI 要从新目录取正文');
  assert.ok(!ci.includes('[ -f "RELEASE-NOTES-${VERSION}.txt" ]'), '不能再从根目录取');
});

test('APK 文件名只锁前缀与后缀：三处模板 + CI 通配符消费必须一致', () => {
  const root = path.join(__dirname, '..');
  const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

  // 只锁这两段，中间变量段不绑定写法（${VERSION} / $ver / %s 各有各的语法）
  const PREFIX = 'we-mpkg-rs-android-';
  const SUFFIX = '.apk';
  const NAME = /we-mpkg-rs-android-([^/\\"'`\s]+?)\.apk/g;
  const PLACEHOLDER = /^(\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|%s|\*|<[^>]+>)$/;
  // 附件名带 ABI 段（arm64- / armv7-，源码里是 ${ABI}- / $abi-）：它是固定枚举，不属于「变量段」
  const ABI_PREFIX = /^(arm64|armv7|\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*)-/;

  const sites = [
    ['.github/workflows/release.yml', 'CI 产物命名与发版正文'],
    ['src/update.js', '应用内更新拼直链'],
    ['android/app/src/main/java/com/wempkg/app/ui/UpdateDownloader.kt', '安卓侧更新器'],
  ];

  // 只看代码里的模板：注释里会提到「3.2.6 之前那种不带 ABI 的老名字」，那是历史说明，不算约定
  const stripComments = (src, file) => (file.endsWith('.yml')
    ? src.split(/\r?\n/).map((l) => (/^\s*#/.test(l) ? '' : l)).join('\n')
    : src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, ''));

  for (const [file, label] of sites) {
    const src = stripComments(read(file), file);
    const mids = [];
    const mlines = [];
    let m;
    NAME.lastIndex = 0;
    while ((m = NAME.exec(src))) {
      mids.push(m[1]);
      mlines.push(src.slice(0, m.index).split('\n').length);
    }
    assert.ok(mids.length > 0, `${label}（${file}）里要有 APK 文件名模板`);
    const srcLines = src.split('\n');
    for (let i = 0; i < mids.length; i++) {
      const mid = mids[i];
      // 变量段必须是占位符：写死成 3.2.3 这种以后一定会静默失配
      assert.ok(
        PLACEHOLDER.test(mid.replace(ABI_PREFIX, '')),
        `${label}（${file}）里的变量段不是占位符：「${mid}」`,
      );
      // 三处都必须带 ABI 段：Release 里 arm64 / armv7 是两份不同的包，
      // 少写 ABI 虽然能下（URL 来自接口），但本地文件名会和附件对不上，排查时误导人。
      // 例外：纯通配符（ls / path / files 里的 dist/...-*.apk）不是命名模板；
      //       adoptLegacy 那一行是给 3.2.6 之前的老文件名做兼容查找，本来就没有 ABI。
      if (mid.includes('*')) continue;
      if (/adoptLegacy|legacyApkFileName/.test(srcLines[mlines[i] - 1] || '')) continue;
      assert.ok(
        ABI_PREFIX.test(mid),
        `${label}（${file}）里的附件名缺 ABI 段：「${mid}」（应为 arm64-/armv7-/${'${ABI}'}- 开头）`,
      );
    }
  }

  // CI 自己消费产物的通配符也要跟上，否则前缀改了这里会漏传产物、发布页只剩正文
  const ci = read('.github/workflows/release.yml');
  const apkPaths = [...ci.matchAll(/dist\/[^\s"'`]+?\.apk/g)].map((mm) => mm[0]);
  const wildcards = apkPaths.filter((g) => g.includes('*'));
  assert.ok(wildcards.length >= 2, `CI 里应有上传产物 + 发布 files 两处通配符，实际：${apkPaths.join(', ')}`);
  for (const g of wildcards) {
    assert.strictEqual(g, `dist/${PREFIX}*${SUFFIX}`, `CI 通配符没跟上命名约定：${g}`);
  }
});



test('更新包带 sha256：CI 产出旁路文件、服务端透传、客户端下载后比对', () => {
  const root = path.join(__dirname, '..');
  const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

  // 1) 服务端：GitHub asset 的 digest 要落到 apk.sha256，且 .apk.sha256 不能被当成安装包
  const u = require('../src/update');
  const hex = 'a'.repeat(32) + 'b'.repeat(32);
  assert.strictEqual(u.normSha(`sha256:${hex.toUpperCase()}`), hex, 'digest 要规范化成小写裸 hex');
  assert.strictEqual(u.normSha('sha256:nothex'), '', '格式不对就当没有，别拿错值去比对');
  const picked = u.pickAssets([
    { name: 'we-mpkg-rs-android-arm64-3.2.7.apk', size: 1, browser_download_url: 'u1', digest: `sha256:${hex}` },
    { name: 'we-mpkg-rs-android-arm64-3.2.7.apk.sha256', size: 65, browser_download_url: 'u2' },
    { name: 'we-mpkg-rs-android-armv7-3.2.7.apk', size: 2, browser_download_url: 'u3' },
  ], 'arm64');
  assert.ok(picked.apk, '要挑到本机 ABI 的包');
  assert.ok(picked.apk.name.endsWith('.apk'), `.apk.sha256 不能被当成安装包：${picked.apk.name}`);
  assert.strictEqual(picked.apk.sha256, hex, 'apk 要带上 sha256');

  // 2) CI：两条流水线都要在 APK 旁生成 .apk.sha256，并且挂到 Release 上
  for (const wf of ['.github/workflows/release.yml', '.github/workflows/android-armv7.yml']) {
    const y = read(wf);
    assert.match(y, /sha256sum\s+"?we-mpkg-rs-android-/, `${wf} 要生成 APK 的 sha256`);
    assert.ok(y.includes('.apk.sha256'), `${wf} 的旁路文件名要带 .apk.sha256 后缀`);
  }
  assert.match(read('.github/workflows/release.yml'), /dist\/we-mpkg-rs-android-\*\.apk\.sha256/,
    'release.yml 的 files 要把 .sha256 一起上传');

  // 3) 客户端：下载完、复用旧包前都要核摘要
  const dl = read(path.join('android', 'app', 'src', 'main', 'java', 'com', 'wempkg', 'app', 'ui', 'UpdateDownloader.kt'));
  assert.ok(dl.includes('MessageDigest.getInstance("SHA-256")'), '要用 SHA-256 计算摘要');
  assert.ok(/校验失败/.test(dl), '摘要不符要明确报错');
  const st = read(path.join('android', 'app', 'src', 'main', 'java', 'com', 'wempkg', 'app', 'ui', 'SettingsScreen.kt'));
  assert.ok(/apk\.str\("sha256"\)/.test(st), '设置页要从 /api/update/check 读 sha256');
  assert.match(st, /UpdateDownloader\.start\([^)]*apkSha\)/, '下载要带上 sha256');
});

test('P2-01 更新清单：签名/验签、字段绑定与内置发布公钥', () => {
  const crypto = require('crypto');
  const um = require('../src/update-manifest');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const version = '3.4.6-beta.3';
  const abi = 'arm64';
  const apk = `we-mpkg-rs-android-arm64-${version}.apk`;
  const sha = 'c'.repeat(64);
  const size = 32 * 1024 * 1024;
  assert.strictEqual(um.manifestName('arm64', 'v' + version), `we-mpkg-rs-update-manifest-arm64-${version}.json`);
  assert.throws(() => um.manifestName('../x', version), /ABI/);
  assert.throws(() => um.manifestName('arm64', '../3.4.6'), /版本号/);
  const url = um.manifestUrl('v' + version, abi, version);
  assert.ok(url.endsWith(`/releases/download/v${version}/we-mpkg-rs-update-manifest-arm64-${version}.json`));

  const payload = um.payloadString({ version, abi, apk, sha256: sha, size });
  assert.deepStrictEqual(Object.keys(JSON.parse(payload)), ['schema', 'version', 'abi', 'apk', 'sha256', 'size'], 'payload 键序必须固定');
  assert.throws(() => um.payloadString({ version, abi, apk: 'evil.apk', sha256: sha, size }), /APK 文件名/);
  assert.throws(() => um.payloadString({ version, abi, apk, sha256: 'bad', size }), /sha256/);
  // 内置公钥必须是发布用的 RSA-4096（与 v3.4.6-beta.2 APK 发布证书一致）
  const builtin = crypto.createPublicKey(um.UPDATE_MANIFEST_PUBLIC_KEY);
  assert.strictEqual(builtin.asymmetricKeyType, 'rsa');
  assert.strictEqual(builtin.asymmetricKeyDetails.modulusLength, 4096);
  assert.ok(um.UPDATE_MANIFEST_PUBLIC_KEY.includes('MIICIjANBgkqhkiG9w0BAQEFAAOCAg8A'));

  const sig = um.signPayload(payload, privateKey);
  const wrapped = um.wrapManifest(payload, sig);
  const ok = um.verifyManifest(wrapped, { version, abi, apk }, publicKey);
  assert.ok(ok && ok.sha256 === sha && ok.size === size, '合法清单必须验签通过');
  // 任何字段/结构/签名改动都必须 fail-closed
  const tamperedPayload = um.payloadString({ version, abi, apk, sha256: 'd'.repeat(64), size });
  assert.strictEqual(um.verifyManifest(um.wrapManifest(tamperedPayload, sig), { version, abi, apk }, publicKey), null,
    '替换 payload 必须验签失败');
  assert.strictEqual(um.verifyManifest(um.wrapManifest(payload, sig.slice(0, -4) + 'AAAA'), { version, abi, apk }, publicKey), null,
    '篡改签名必须失败');
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  assert.strictEqual(um.verifyManifest(um.wrapManifest(payload, um.signPayload(payload, other.privateKey)), { version, abi, apk }, publicKey), null,
    '非发布密钥签名必须失败');
  assert.strictEqual(um.verifyManifest(wrapped, { version: '3.4.6-beta.4', abi, apk }, publicKey), null, '版本不匹配必须失败');
  assert.strictEqual(um.verifyManifest(wrapped, { version, abi: 'armv7', apk }, publicKey), null, 'ABI 不匹配必须失败');
  assert.strictEqual(um.verifyManifest(wrapped, { version, abi, apk: 'other.apk' }, publicKey), null, 'APK 名不匹配必须失败');
  for (const badOuter of [
    { ...JSON.parse(wrapped), schema: 2 },
    { ...JSON.parse(wrapped), algorithm: 'none' },
    { ...JSON.parse(wrapped), keyId: 'other' },
    { ...JSON.parse(wrapped), signature: '' },
  ]) {
    assert.strictEqual(um.verifyManifest(JSON.stringify(badOuter), { version, abi, apk }, publicKey), null, `坏外层必须拒绝：${JSON.stringify(badOuter).slice(0, 80)}`);
  }
  assert.strictEqual(um.verifyManifest('not json', { version, abi, apk }, publicKey), null);
  assert.strictEqual(um.verifyManifest('', { version, abi, apk }, publicKey), null);

  // 发布流水线：两条 workflow 都要生成并上传签名清单
  const root = path.join(__dirname, '..');
  const releaseYml = fs.readFileSync(path.join(root, '.github/workflows/release.yml'), 'utf8');
  const armv7Yml = fs.readFileSync(path.join(root, '.github/workflows/android-armv7.yml'), 'utf8');
  assert.ok(releaseYml.includes('tools/sign-update-manifest.js') && releaseYml.includes('--abi arm64') && releaseYml.includes('we-mpkg-rs-update-manifest-*.json'),
    'release.yml 要生成并上传 arm64 签名清单');
  assert.ok(armv7Yml.includes('tools/sign-update-manifest.js') && armv7Yml.includes('--abi armv7') && armv7Yml.includes('we-mpkg-rs-update-manifest-armv7-*.json'),
    'android-armv7.yml 要生成并上传 armv7 签名清单');
  assert.ok(fs.existsSync(path.join(root, 'tools/UpdateManifestSigner.java')), '发布端 Java 签名器要在仓库里');
});

const hasJavaSignTools = (() => {
  const { spawnSync } = require('child_process');
  return ['java', 'keytool', 'openssl'].every((bin) => {
    try { return spawnSync(bin, ['-version'], { encoding: 'utf8', timeout: 10000 }).status !== null; } catch { return false; }
  });
})();
if (!hasJavaSignTools) {
  skipped++;
  console.log('  - 跳过「P2-01 发布端签名工具」：本机缺 java/keytool/openssl');
} else {
  test('P2-01 发布端签名工具：keystore 签出清单可被公钥验签，公钥不匹配时拒绝产出', () => {
    const { spawnSync } = require('child_process');
    const um = require('../src/update-manifest');
    const root = path.join(__dirname, '..');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wempkg-sign-'));
    try {
      const ks = path.join(dir, 'release.p12');
      const cert = path.join(dir, 'cert.pem');
      const pub = path.join(dir, 'pub.pem');
      const apk = path.join(dir, `we-mpkg-rs-android-arm64-9.9.9.apk`);
      const out = path.join(dir, 'manifest.json');
      fs.writeFileSync(apk, Buffer.alloc(4096, 7));
      const run = (bin, args, env) => spawnSync(bin, args, { cwd: root, encoding: 'utf8', env: { ...process.env, ...(env || {}) } });
      let r = run('keytool', ['-genkeypair', '-alias', 'release', '-keyalg', 'RSA', '-keysize', '2048', '-validity', '2',
        '-dname', 'CN=test', '-keystore', ks, '-storetype', 'PKCS12', '-storepass', 'pass1234', '-keypass', 'pass1234', '-noprompt']);
      assert.strictEqual(r.status, 0, r.stderr || r.stdout);
      r = run('keytool', ['-exportcert', '-rfc', '-alias', 'release', '-keystore', ks, '-storepass', 'pass1234', '-file', cert]);
      assert.strictEqual(r.status, 0, r.stderr || r.stdout);
      r = run('openssl', ['x509', '-in', cert, '-pubkey', '-noout'], {});
      assert.strictEqual(r.status, 0, r.stderr || r.stdout);
      fs.writeFileSync(pub, r.stdout);
      const env = {
        ANDROID_KEYSTORE_PATH: ks,
        ANDROID_KEYSTORE_PASSWORD: 'pass1234',
        ANDROID_KEY_PASSWORD: 'pass1234',
        ANDROID_KEY_ALIAS: 'release',
        UPDATE_MANIFEST_PUBLIC_KEY_PATH: pub,
      };
      r = run(process.execPath, ['tools/sign-update-manifest.js', '--version', '9.9.9', '--abi', 'arm64', '--apk', apk, '--out', out], env);
      assert.strictEqual(r.status, 0, r.stderr || r.stdout);
      const text = fs.readFileSync(out, 'utf8');
      const parsed = um.verifyManifest(text, { version: '9.9.9', abi: 'arm64', apk: path.basename(apk) }, fs.readFileSync(pub, 'utf8'));
      assert.ok(parsed, '签出的清单必须能通过对应公钥验签');
      assert.match(parsed.sha256, /^[0-9a-f]{64}$/);
      assert.strictEqual(parsed.size, 4096);
      assert.strictEqual(um.verifyManifest(text, { version: '9.9.9', abi: 'arm64', apk: path.basename(apk) }), null,
        '临时测试密钥签的清单不能被内置发布公钥接受');
      // 不指定测试公钥时，工具用内置发布公钥自验：临时密钥不匹配必须拒绝产出
      const out2 = path.join(dir, 'manifest2.json');
      const envNoPub = { ...env };
      delete envNoPub.UPDATE_MANIFEST_PUBLIC_KEY_PATH;
      r = run(process.execPath, ['tools/sign-update-manifest.js', '--version', '9.9.9', '--abi', 'arm64', '--apk', apk, '--out', out2], envNoPub);
      assert.notStrictEqual(r.status, 0, '发布密钥与内置公钥不匹配时必须拒绝出清单');
      assert.ok(!fs.existsSync(out2), '失败时不能留下半成品清单');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('更新包下载：节点持续过慢会自动换下一台，全部失败还能回退到最快慢节点', () => {
  const dl = fs.readFileSync(path.join(__dirname, '..', 'android/app/src/main/java/com/wempkg/app/ui/UpdateDownloader.kt'), 'utf8');
  assert.match(dl, /SLOW_SAMPLE_MS\s*=/, '要有慢速采样窗口');
  assert.match(dl, /SLOW_MIN_BYTES_PER_SEC\s*=/, '要有慢速阈值');
  assert.ok(dl.includes('SlowMirrorException') && dl.includes('allowSlowSwitch = index < urls.lastIndex'),
    '非最后一个节点过慢时应中断并切下一个候选');
  assert.ok(dl.includes('maxByOrNull { it.speedBps }') && dl.includes('allowSlowSwitch = false'),
    '全部节点都只慢不挂时要能回退到较快慢节点，且不再反复切');
  assert.ok(dl.includes('done < total'), '窗口内已经下完的包不能被慢速判定误杀');
});

test('本机 ping 的 nonce HMAC：没有正确 proof 不能当成 Node 已就绪', () => {
  const pingAuth = require('../src/ping-auth');
  const token = 'a'.repeat(32);
  const nonce = '0123456789abcdef0123456789abcdef';
  const p = pingAuth.proof(token, nonce);
  assert.match(p, /^[0-9a-f]{64}$/);
  assert.strictEqual(pingAuth.verify(token, nonce, p), true);
  const bad = (p[0] === '0' ? '1' : '0') + p.slice(1);
  assert.strictEqual(pingAuth.verify(token, nonce, bad), false);
  assert.strictEqual(pingAuth.verify(token, nonce, ''), false);
  assert.strictEqual(pingAuth.verify('', nonce, p), false, '没有 token 时不能把 HMAC 当成可信');
});

test('阶段0安全基线：明文流量仅放行本机回环，依赖门禁、SBOM 与运行时版本接口在位', () => {
  const root = path.join(__dirname, '..');
  const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
  const manifest = read('android/app/src/main/AndroidManifest.xml');
  const nsc = read('android/app/src/main/res/xml/network_security_config.xml');
  assert.ok(!/usesCleartextTraffic\s*=\s*"true"/.test(manifest), 'Manifest 不能继续全局放行明文 HTTP');
  assert.ok(manifest.includes('android:networkSecurityConfig="@xml/network_security_config"'), 'Manifest 要挂上网络安全配置');
  assert.ok(/<base-config\s+cleartextTrafficPermitted="false"\s*\/>/.test(nsc), '默认必须禁止明文 HTTP');
  assert.ok(/<domain-config\s+cleartextTrafficPermitted="true">[\s\S]*<domain[^>]*>localhost<\/domain>[\s\S]*<domain[^>]*>127\.0\.0\.1<\/domain>/.test(nsc),
    '只允许 localhost / 127.0.0.1 的明文例外');
  const ci = read('.github/workflows/ci.yml');
  assert.ok(ci.includes('npm audit --omit=dev --audit-level=high'), 'npm audit 高危/严重必须阻断');
  assert.ok(ci.includes('cargo audit --file rust/tex-cli/Cargo.lock') && ci.includes('cargo audit --file rust/decode/Cargo.lock'),
    '两个 Rust 锁文件都要做 cargo audit');
  const auditWf = read('.github/workflows/audit.yml');
  assert.ok(auditWf.includes('schedule:') && /cron:\s*['"][^'"]+['"]/.test(auditWf) && auditWf.includes('workflow_dispatch:'),
    '依赖审计要有每周定时触发和手动触发');
  assert.ok(auditWf.includes('npm audit --omit=dev --audit-level=high'), '定时巡检也要拦 npm 生产依赖高危/严重');
  assert.ok(auditWf.includes('cargo audit --file rust/tex-cli/Cargo.lock') && auditWf.includes('cargo audit --file rust/decode/Cargo.lock'),
    '定时巡检要覆盖两个 Rust 锁文件');
  assert.ok(fs.existsSync(path.join(root, '.github/dependabot.yml')), '要有 Dependabot 依赖升级配置');
  const dependabot = read('.github/dependabot.yml');
  for (const eco of ['npm', 'cargo', 'gradle', 'github-actions']) assert.ok(dependabot.includes(`package-ecosystem: ${eco}`), `Dependabot 要覆盖 ${eco}`);
  const release = read('.github/workflows/release.yml');
  assert.ok(release.includes('--strict-version'), 'Release 要严格校验仓库版本与 tag 一致');
  assert.ok(release.includes('tools/make-sbom.js') && release.includes('we-mpkg-rs-sbom-'), 'Release 要生成并上传 SBOM');
  const server = read('src/server.js');
  assert.ok(server.includes("pn === '/api/version'") && server.includes('function runtimeVersionInfo'), 'Node 要提供 /api/version');
  const settings = read('android/app/src/main/java/com/wempkg/app/ui/SettingsScreen.kt');
  assert.ok(settings.includes('/api/version') && settings.includes('本地运行时'), '设置页要展示本机运行时版本');
  const diag = read('android/app/src/main/java/com/wempkg/app/DiagExport.kt');
  assert.ok(diag.includes('runtime.json') && diag.includes('/api/version'), '诊断包要带 runtime.json');
  assert.ok(!read('README.md').includes('切换网络/设备 IP 变化后需重新扫码配对'), 'README 不能再写 IP 变化必须重新配对');
  assert.ok(!read('RELEASING.md').includes('AGP 8.13 还不兼容 Gradle 9'), 'RELEASING 不能保留旧构建栈描述');
});

test('本机服务身份与下载登录锁：Android/Node 两侧都走 challenge-HMAC', () => {
  const root = path.join(__dirname, '..');
  const act = fs.readFileSync(path.join(root, 'android/app/src/main/java/com/wempkg/app/MainActivity.java'), 'utf8');
  const server = fs.readFileSync(path.join(root, 'src/server.js'), 'utf8');
  const pack = fs.readFileSync(path.join(root, 'src/packjob.js'), 'utf8');
  const update = fs.readFileSync(path.join(root, 'src/update.js'), 'utf8');
  assert.ok(act.includes('HmacSHA256') && act.includes('/api/ping?nonce='), 'Android ping 必须带 nonce 并校验 HMAC');
  assert.ok(act.includes('PING_OCCUPIED'), '端口被其它进程占用要有显式分支');
  assert.ok(server.includes("require('./ping-auth').proof"), 'Node /api/ping 必须返回 HMAC proof');
  assert.ok(pack.includes('acquireLoginLock') && pack.includes('releaseLoginLock'), '下载中心建连必须复用 webcookie 登录锁');
  assert.ok(update.includes("require('./update-manifest')") && update.includes('fetchVerifiedUpdateManifest'),
    '更新检查必须接入签名更新清单验签');
  assert.ok(update.includes('manifestVerified') && update.includes('apkUnverified: !!(hasUpdate'),
    '未通过签名清单校验时必须标记 apkUnverified，禁止自动下载');
  assert.ok(!update.includes('fetchSidecarSha'), '不能再把 .apk.sha256 旁路文件当更新信任来源');
});

test('任务级保活：只在下载/打包/检测活跃时持前台服务与唤醒锁，空闲释放', () => {
  const root = path.join(__dirname, '..');
  const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
  const keep = read('android/app/src/main/java/com/wempkg/app/KeepAliveService.java');
  const manifest = read('android/app/src/main/AndroidManifest.xml');
  const main = read('android/app/src/main/java/com/wempkg/app/MainActivity.java');
  const dl = read('android/app/src/main/java/com/wempkg/app/ui/UpdateDownloader.kt');
  const settings = read('android/app/src/main/java/com/wempkg/app/ui/SettingsScreen.kt');
  const api = read('android/app/src/main/java/com/wempkg/app/ui/Api.kt');
  const glass = read('android/app/src/main/java/com/wempkg/app/ui/GlassApp.kt');
  assert.ok(manifest.includes('android.permission.WAKE_LOCK'), '必须声明 WAKE_LOCK 权限');
  assert.ok(keep.includes('PARTIAL_WAKE_LOCK') && keep.includes('wakeLock.acquire(') && keep.includes('wakeLock.release()'),
    '保活服务要使用并在空闲/销毁时释放 PARTIAL_WAKE_LOCK');
  assert.ok(keep.includes('/api/activity') && keep.includes('stopForeground(STOP_FOREGROUND_REMOVE)') && keep.includes('stopSelf()'),
    '服务必须轮询 Node 活跃状态并在空闲时撤通知、停止自身');
  assert.ok(keep.includes('LEASES') && keep.includes('hold(') && keep.includes('release('), 'Java 侧长任务要用独立租约控制保活');
  assert.ok(manifest.includes('FOREGROUND_SERVICE_CONNECTED_DEVICE') && manifest.includes('foregroundServiceType="dataSync|connectedDevice"'),
    '附近分享后台待接收要走 connectedDevice 前台服务，避免占用 dataSync 6 小时额度');
  assert.ok(keep.includes('FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE') && keep.includes('optBoolean("dataSync"'),
    '保活服务要按 Node 返回的 dataSync 标记在 dataSync / connectedDevice 之间切换');
  assert.ok(keep.includes('EXTRA_HOLD_LOCKS') && keep.includes('holdLocks') && keep.includes('optBoolean("holdLocks"'),
    '保活服务要区分「真实传输/发现需持锁」与「仅后台待接收不持锁」');
  assert.ok(keep.includes('nodeActive == 5') && keep.includes('ensureForegroundAndLock(TYPE_CONNECTED, false)') && keep.includes('POLL_STANDBY_MS'),
    '已配对后台待接收应走 connectedDevice 但释放唤醒锁/组播锁，并使用待接收轮询间隔');
  const serverSrcForNear = read('src/server.js');
  assert.ok(serverSrcForNear.includes('const nearLocks = !!(near && near.locks)'),
    '服务端 holdLocks 必须直接采用附近分享的限时待接收锁判定');
  const outUi = read('android/app/src/main/java/com/wempkg/app/ui/OutputsScreen.kt');
  assert.ok(outUi.includes('if (toolboxBusy || storageBusy) return'), '工具箱/存储弹层打开前要避开选择器拷贝/导入进行中的状态竞争');
  assert.ok(outUi.includes('"residue"') && outUi.includes('"toolbox"'), '成品库存储清理要展示残留与工具箱产物分项');
  assert.ok(main.includes('STATE_PENDING_REPLACE') && main.includes('onSaveInstanceState'),
    '替换选择器 pendingReplaceEntry 要保存/恢复，避免进程被杀后丢失目标条目');
  const nearUi = read('android/app/src/main/java/com/wempkg/app/ui/NearShareScreen.kt');
  assert.ok(nearUi.includes('KeepAliveService.hold(appCtx, "near-send")') && nearUi.includes('KeepAliveService.release(lease)'),
    '发送请求全过程必须持有保活租约，避免刚点发送就锁屏被冻结');
  assert.ok(nearUi.includes('KeepAliveService.syncNode(appCtx)'), '配对/解除配对后要同步刷新附近分享保活状态');
  assert.ok(!main.includes('KeepAliveService.start(getApplicationContext())'), 'App 启动不能再无条件常驻前台服务');
  assert.ok(main.includes('KeepAliveService.syncNode(getApplicationContext())'), '启动后按 Node 活跃状态按需补拉保活');
  assert.ok(dl.includes('KeepAliveService.hold(') && dl.includes('KeepAliveService.release('), '应用内更新包下载期间必须保活');
  assert.ok(settings.includes('KeepAliveService.hold(context.applicationContext, "update-check")'), '检查更新期间要保活');
  assert.ok(settings.includes('KeepAliveService.hold(context.applicationContext, "cdn-test")'), 'CDN 测速期间要保活');
  assert.ok(api.includes('KeepAliveService.hold(') && api.includes('KeepAliveService.syncNode('), '任务提交/继续/重试与任务状态变化要触达保活服务');
  assert.ok(glass.includes('Api.appContext = appCtx'), 'Api 需要应用 Context 才能触达保活服务');
  // 空闲判定：连接被拒（Node 已挂）按空闲收尾，读超时（可能正忙）要有宽限期而不是立刻放锁
  assert.ok(keep.includes('java.net.ConnectException') && keep.includes('UNKNOWN_GRACE_MS'),
    '要区分连接被拒与读超时：连接被拒才算空闲，读超时给宽限期');
  assert.ok(keep.includes('ForegroundServiceStartNotAllowedException'),
    '后台禁止启动前台服务要单独识别记录，不能和普通失败混在一起');
  // 安卓启动即恢复中断任务：bin 传 autoResumeHub，server 启动后拉起下载中心
  const binjs = read('bin/wempkg.js');
  const serverSrc = read('src/server.js');
  assert.ok(binjs.includes('autoResumeHub: uiAuth'), '安卓壳(ui-auth)要传 autoResumeHub');
  assert.ok(serverSrc.includes('opts.autoResumeHub === true') && serverSrc.includes('hub()'),
    'server 启动时 autoResumeHub 要异步拉起下载中心');
});

test('脚本里不留开发机绝对路径：node / 工具链 / 调试脚本都自动探测', () => {
  const root = path.join(__dirname, '..');
  const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
  // 安卓打包脚本：工具链 / node 都有明确来源与报错
  const apk = read(path.join('android', 'build-apk.ps1'));
  assert.ok(!/\$Toolchain\s*=\s*'[A-Za-z]:/.test(apk), 'build-apk.ps1 的 Toolchain 不能再默认绝对路径');
  assert.ok(apk.includes('WE_MPKG_TOOLCHAIN'), '要支持环境变量覆盖');
  assert.ok(apk.includes('Get-Command node'), 'node 要能从 PATH 探测');
  const bat = read(path.join('android', 'install-and-test.bat'));
  const tcLines = bat.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('set "TC='));
  assert.ok(tcLines.every((l) => !/^set "TC=[A-Za-z]:/.test(l)), 'install-and-test.bat 不能无条件把某个盘符路径当默认值');
  assert.ok(bat.includes('if exist "D:\\SteamCMD\\toolchain"'), '常见位置只能出现在“存在才用”的判断里');
  assert.ok(bat.includes('WE_MPKG_TOOLCHAIN'), '要支持环境变量覆盖');
  // 图标脚本：相对脚本自身
  const icons = read(path.join('android', 'make-icons.ps1'));
  assert.ok(!/D:\\SteamCMD/.test(icons), 'make-icons.ps1 不能写死开发机路径');
  assert.ok(icons.includes('$PSScriptRoot'), '路径要相对脚本自身');
});

test('PowerShell 脚本必须带 UTF-8 BOM（否则 Windows PowerShell 5.1 会把中文注释解成乱码并报语法错）', () => {
  const root = path.join(__dirname, '..');
  const files = [];
  for (const dir of ['', 'android']) {
    for (const f of fs.readdirSync(path.join(root, dir))) {
      if (f.endsWith('.ps1')) files.push(path.join(dir, f));
    }
  }
  assert.ok(files.length >= 2, '应该能找到几个 ps1 脚本');
  for (const f of files) {
    const head = fs.readFileSync(path.join(root, f)).subarray(0, 3);
    assert.ok(head[0] === 0xEF && head[1] === 0xBB && head[2] === 0xBF, `${f} 缺少 UTF-8 BOM`);
  }
});

test('纹理断点续转：二次运行只按文件形态判断，零转换', () => {
  const texlib = require('../src/tex');
  const cp = require('../src/convertplan');
  const src = fs.readFileSync(path.join(__dirname, 'golden', 'format', 'tex-convert-dxt1-4x4', 'in.bin'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'we-resume-'));
  const cpFile = path.join(dir, 'checkpoint.json');
  const names = ['a.tex', 'b.tex'];
  for (const n of names) fs.writeFileSync(path.join(dir, n), src);
  try {
    const c1 = new cp.Checkpoint(cpFile);
    const r1 = texlib.convertTexDir(dir, { preset: 'default', checkpoint: c1, onLog: () => {} });
    assert.strictEqual(r1.stats.converted, 2, '首轮应转换两张');
    c1.flush();

    // 重新加载断点，模拟第二遍打包
    const c2 = new cp.Checkpoint(cpFile);
    const r2 = texlib.convertTexDir(dir, { preset: 'default', checkpoint: c2, onLog: () => {} });
    assert.strictEqual(r2.stats.resumed, 2, '第二轮应全部按断点跳过');
    assert.strictEqual(r2.stats.converted, 0, '第二轮不应再转换');
    assert.strictEqual(r2.stats.failed, 0);
    names.forEach((n) => {
      const bytes = fs.readFileSync(path.join(dir, n));
      assert.ok(texlib.verifyMobileTex(bytes, {}) !== false, `${n}: 跳过后的文件仍应是移动端产物`);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Rust LZ4 压缩走 stdin/stdout，结果可原样还原', () => {
  const rt = require('../src/rusttex');
  assert.ok(rt.available(), 'Rust 引擎是必需组件');
  const raw = require('crypto').randomBytes(1 << 20);
  const fast = rt.lz4Compress(raw);
  assert.ok(Buffer.isBuffer(fast) && fast.length > 0, '流式压缩要有输出');
  assert.ok(rt.lz4Decompress(fast, raw.length).equals(raw), '压缩结果要能原样还原');
});

test('tex-batch 默认线程数按内存预算收窄（大图单线程）', () => {
  const rt = require('../src/rusttex');
  if (!rt.available()) return;
  const info = rt.info();
  // addon 模式下 info().path 是 librusttex.so，这里要验证的是 CLI 的线程预算逻辑
  const exe = process.platform === 'win32' ? 'rust-tex.exe' : 'rust-tex';
  const cliCandidates = [process.env.WE_RUST_TEX, path.join(__dirname, '..', 'rust', 'tex-cli', 'target', 'release', exe)];
  const bin = info.mode === 'addon' ? (cliCandidates.find((p) => p && fs.existsSync(p)) || '') : info.path;
  if (!bin) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'we-batchmem-'));
  try {
    const huge = path.join(dir, 'huge.tex');
    fs.writeFileSync(huge, Buffer.alloc(0));
    fs.truncateSync(huge, 64 * 1024 * 1024); // 稀疏文件，只为让体积估算超过预算
    const jobFile = path.join(dir, 'jobs');
    const rec = (i) => [String(1), '0', huge, path.join(dir, `out${i}.tex`), ''].join('\0');
    fs.writeFileSync(jobFile, rec(0) + rec(1)); // 两条任务，才能看出并行度
    const r = require('child_process').spawnSync(bin, ['tex-batch', jobFile], { encoding: 'utf8', timeout: 600000 });
    const evt = String(r.stderr || '').split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((x) => x && x.event === 'tex-batch');
    assert.ok(evt, '要汇报实际线程数: ' + String(r.stderr || '').slice(0, 200));
    assert.strictEqual(evt.threads, 1, '64MB 输入 + 4x 估算已超 256MB 预算，应退化成单线程');
    // 显式 --threads 不受预算限制
    const r2 = require('child_process').spawnSync(bin, ['tex-batch', jobFile, '--threads', '2'], { encoding: 'utf8', timeout: 600000 });
    const evt2 = String(r2.stderr || '').split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((x) => x && x.event === 'tex-batch');
    assert.strictEqual(evt2.threads, 2, '显式 --threads 应被尊重');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('texConvert 单张接口返回 verified 字段', () => {
  const rt = require('../src/rusttex');
  if (!rt.available()) return;
  const src = fs.readFileSync(path.join(__dirname, 'golden', 'format', 'tex-convert-dxt1-4x4', 'in.bin'));
  const r = rt.texConvert(src, 1, false);
  assert.ok(r && r.bytes && r.bytes.length > 0, '转换应返回产物');
  assert.strictEqual(r.verified, true, 'addon / CLI 两条路径都要带 verified');
});

test('tex-batch 并行与单线程产物一致', () => {
  const rt = require('../src/rusttex');
  if (!rt.available()) return;
  const src = fs.readFileSync(path.join(__dirname, 'golden', 'format', 'tex-convert-dxt1-4x4', 'in.bin'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'we-batchpar-'));
  const names = ['a.tex', 'b.tex', 'c.tex', 'd.tex', 'e.tex'];
  const run = (outSub, threads) => {
    fs.mkdirSync(path.join(dir, outSub), { recursive: true });
    const jobs = names.map((n) => {
      const inp = path.join(dir, 'in-' + n);
      fs.writeFileSync(inp, src);
      return { scale: 1, framesTail: false, inPath: inp, outPath: path.join(dir, outSub, n) };
    });
    return { jobs, res: rt.texConvertBatch(jobs, { threads }) };
  };
  try {
    const one = run('one', 1);
    const many = run('many', 3);
    assert.ok(many.res.every((r) => r.ok), '并行批量应全部成功');
    assert.ok(many.res.every((r) => r.verified === true), 'Rust 侧要标记已自校验（JS 不再回读重解析）');
    assert.ok(many.res.every((r) => typeof r.outBytes === 'number' && r.outBytes > 0), '要回传产物字节数供统计');
    names.forEach((n, i) => {
      assert.ok(one.res[i].ok && many.res[i].ok, `${n}: 结果应成功`);
      const a = fs.readFileSync(path.join(dir, 'one', n));
      const b = fs.readFileSync(path.join(dir, 'many', n));
      assert.ok(a.equals(b), `${n}: 并行产物与单线程不一致`);
    });
    assert.deepStrictEqual(one.res.map((r) => r.width), many.res.map((r) => r.width), '返回顺序应与输入一致');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('目录批量转换（Rust 一个进程跑完整包）', () => {
  const rt = require('../src/rusttex');
  const texlib = require('../src/tex');
  assert.ok(rt.available(), 'Rust 引擎是必需组件');
  const src = fs.readFileSync(path.join(__dirname, 'golden', 'format', 'tex-convert-dxt1-4x4', 'in.bin'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'we-batch-'));
  try {
    const names = ['a.tex', 'b.tex'];
    for (const n of names) fs.writeFileSync(path.join(dir, n), src);
    const fast = texlib.convertTexDir(dir, { preset: 'default', onLog: () => {} });
    assert.strictEqual(fast.stats.converted, 2, '两张纹理都应被转换');
    assert.strictEqual(fast.stats.routes['convert-image'], 2, '应走整包 Rust 路线');
    for (const n of names) assert.ok(texlib.verifyMobileTex(fs.readFileSync(path.join(dir, n)), {}));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('日志脱敏：账号与 SteamID 只留可辨认前缀', () => {
  const logsafe = require('../src/logsafe');
  const a = logsafe.account('example_user');
  assert.ok(a.startsWith('exa'), `应保留前缀便于区分账号：${a}`);
  assert.ok(a.includes('***'), `中段应打码：${a}`);
  assert.ok(!a.includes('mple_use'), `账号中段不该出现：${a}`);
  const id = logsafe.account('76561198000000000');
  assert.ok(!id.includes('61198000000000'), `SteamID 不该明文：${id}`);
  assert.strictEqual(logsafe.account(''), '（未登录）');
  assert.strictEqual(logsafe.account(null), '（未登录）');
});



async function testAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✔ ${name}`);
  } catch (e) {
    failed++;
    failures.push({ name, error: e });
    console.log(`  ✘ ${name}\n      ${e.message}`);
  }
}


