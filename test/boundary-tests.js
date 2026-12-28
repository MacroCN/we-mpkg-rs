'use strict';
/**
 * 长稳/边界回归：大 .mpkg 清单与 Range 上限、异常文件名、反复切网后的地址回写、
 * 旧版配对凭据补齐，以及成品目录路径穿越/软链边界。
 * 不要求真实局域网或网络环境，可在 CI 中稳定运行。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const crypto = require('crypto');

const proto = require('../src/nearshare-protocol');
const store = require('../src/nearshare-store');
const { config } = require('../src/config');

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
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

function sha(seed) {
  return crypto.createHash('sha256').update(String(seed)).digest('hex');
}

(async () => {
  console.log('\n[边界 1] 协议与文件名上限');

  await test('Content-Range：32GB 大文件区间可用，畸形/越界/非安全整数一律拒绝', () => {
    const big = proto.MAX_FILE_BYTES; // 32 GiB
    const parsed = proto.parseContentRange(`bytes ${big - 8}-${big - 1}/${big}`);
    assert.deepStrictEqual(parsed, { start: big - 8, end: big - 1, total: big });
    assert.deepStrictEqual(proto.parseContentRange('bytes 0-0/1'), { start: 0, end: 0, total: 1 });
    assert.deepStrictEqual(proto.parseContentRange('bytes 1023-2047/*'), { start: 1023, end: 2047, total: -1 });
    for (const bad of [
      '', 'bytes 5-4/10', 'bytes 0-9/9', 'bytes 0-9/5', 'bytes -1-2/3',
      'bytes 0-9', 'items 0-9/10', 'bytes 0-9/9007199254740993',
      'bytes 9007199254740992-9007199254740993/9007199254740994',
    ]) {
      assert.strictEqual(proto.parseContentRange(bad), null, `应拒绝：${bad}`);
    }
  });

  await test('文件名：超长中文保留扩展名并限制在 200 字节内，危险路径被剥离', () => {
    const longName = '背景'.repeat(200) + '.mpkg';
    const safe = proto.sanitizeFileName(longName);
    assert.ok(Buffer.byteLength(safe, 'utf8') <= 200, `实际 ${Buffer.byteLength(safe, 'utf8')} 字节`);
    assert.ok(safe.endsWith('.mpkg'), '扩展名要保留');
    assert.strictEqual(proto.sanitizeFileName('..\\..\\evil.zip'), 'evil.zip');
    assert.strictEqual(proto.sanitizeFileName('folder/正常.MPKG'), '正常.MPKG');
    for (const bad of ['.mpkg', '.zip', 'a.exe', 'x', '']) {
      assert.throws(() => proto.sanitizeFileName(bad), /文件名无效|只支持分享/, `应拒绝：${bad}`);
    }
  });

  await test('清单：100 个文件/单文件 32GiB 可接受，超数量/超总大小/重复 ID 拒绝', () => {
    const one = (i, size = 1) => ({
      id: `f${i}`, name: `作品-${i}.mpkg`, size, sha256: sha(i),
    });
    const maxFiles = Array.from({ length: proto.MAX_FILES }, (_, i) => one(i));
    const ok = proto.validateManifest({ v: 1, deviceName: '车机', maxStreams: 99, files: maxFiles });
    assert.strictEqual(ok.files.length, proto.MAX_FILES);
    assert.strictEqual(ok.maxStreams, proto.MAX_STREAMS, '发送端自报并发数要钳制到协议上限');
    assert.throws(() => proto.validateManifest({ v: 1, files: maxFiles.concat([one(100)]) }), /清单无效/);
    assert.throws(() => proto.validateManifest({ v: 1, files: [one(1, proto.MAX_FILE_BYTES + 1)] }), /文件大小无效/);
    assert.throws(() => proto.validateManifest({
      v: 1,
      files: [one(1, proto.MAX_FILE_BYTES), one(2, proto.MAX_FILE_BYTES), one(3, 1)],
    }), /总大小超出上限/);
    assert.throws(() => proto.validateManifest({ v: 1, files: [one(1), one(1)] }), /文件清单 ID 无效/);
    assert.throws(() => proto.validateManifest({ v: 1, files: [{ ...one(1), sha256: 'x' }] }), /校验值无效/);
    assert.throws(() => proto.validateManifest({ v: 2, files: [one(1)] }), /协议版本不兼容/);
  });

  console.log('\n[边界 2] 切网回写与持久化兼容');

  await test('反复切网：更新目标地址保留凭据与配对时间，非法地址不改写旧值', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wempkg-boundary-store-'));
    const oldCache = config.CACHE_DIR;
    config.CACHE_DIR = dir;
    try {
      const added = store.upsertTarget({
        id: 'device-12345678', name: '客厅车机', host: '192.168.1.20', port: 47823,
        fingerprint: 'a'.repeat(64), token: 'abcdefghijklmnopQRSTUV12', pairedAt: 1000,
      });
      assert.ok(added);
      const moved = store.updateTargetEndpoint('device-12345678', '10.0.0.88', 50001, { used: true });
      assert.strictEqual(moved.host, '10.0.0.88');
      assert.strictEqual(moved.port, 50001);
      assert.strictEqual(moved.token, 'abcdefghijklmnopQRSTUV12');
      assert.strictEqual(moved.fingerprint, 'a'.repeat(64));
      assert.strictEqual(moved.pairedAt, 1000, '配对时间不应被地址回写覆盖');
      assert.ok(moved.lastUsedAt > 0);
      const before = store.loadTargets()[0];
      assert.strictEqual(store.updateTargetEndpoint('device-12345678', '8.8.8.8', 50002, {}), null, '公网地址拒绝回写');
      assert.strictEqual(store.updateTargetEndpoint('device-12345678', '10.0.0.88', 70000, {}), null, '非法端口拒绝回写');
      assert.deepStrictEqual(store.loadTargets()[0], before);
      // 连续切网多次仍只有一条目标记录
      for (const n of [1, 2, 3, 4, 5]) {
        assert.ok(store.updateTargetEndpoint('device-12345678', `192.168.2.${n}`, 47823, {}));
      }
      assert.strictEqual(store.loadTargets().length, 1);
      assert.strictEqual(store.loadTargets()[0].host, '192.168.2.5');
      assert.strictEqual(store.deleteTarget('device-12345678').id, 'device-12345678');
      assert.deepStrictEqual(store.loadTargets(), []);
    } finally {
      config.CACHE_DIR = oldCache;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('旧版 trusted 无 discoveryKey：校验通过后补齐，且不落盘 token 明文', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wempkg-boundary-trust-'));
    const oldCache = config.CACHE_DIR;
    config.CACHE_DIR = dir;
    try {
      const token = 'abcdefghijklmnopQRSTUV12';
      const id = 'device-legacy01';
      fs.writeFileSync(path.join(dir, 'near-trusted.json'), JSON.stringify({
        version: 1,
        devices: [{ id, name: '旧设备', tokenHash: sha(token), pairedAt: 123 }],
      }));
      const loaded = store.loadTrusted();
      assert.strictEqual(loaded[0].discoveryKey, '');
      assert.strictEqual(store.checkTrusted(id, token), true);
      assert.strictEqual(store.checkTrusted(id, token + 'x'), false);
      assert.strictEqual(store.learnTrustedDiscoveryKey(id, token), true);
      const learned = store.loadTrusted()[0];
      assert.match(learned.discoveryKey, /^[0-9a-f]{64}$/);
      assert.strictEqual(store.trustedDiscoveryKey(id), learned.discoveryKey);
      const disk = fs.readFileSync(path.join(dir, 'near-trusted.json'), 'utf8');
      assert.ok(!disk.includes(token), '磁盘上不能出现配对 token 明文');
      store.touchNearActivity(123456);
      assert.strictEqual(store.getLastNearActivityAt(), 123456);
    } finally {
      config.CACHE_DIR = oldCache;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('成品目录：拒绝路径穿越与指向目录外的软链，只认 .mpkg/.zip 普通文件', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wempkg-boundary-output-'));
    const out = path.join(base, 'out');
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(out, 'ok.mpkg'), 'x');
    fs.writeFileSync(path.join(base, 'outside.mpkg'), 'y');
    fs.symlinkSync(path.join(base, 'outside.mpkg'), path.join(out, 'leak.mpkg'));
    const oldOut = config.OUTPUT_DIR;
    config.OUTPUT_DIR = out;
    try {
      assert.strictEqual(store.resolveOutputFile('ok.mpkg').name, 'ok.mpkg');
      for (const bad of ['../outside.mpkg', 'sub/ok.mpkg', '.hidden.mpkg', 'ok.exe', '.']) {
        assert.throws(() => store.resolveOutputFile(bad), /不合法|不存在|只支持分享/);
      }
      assert.throws(() => store.resolveOutputFile('leak.mpkg'), /路径不合法/);
    } finally {
      config.OUTPUT_DIR = oldOut;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  console.log(`\n边界结果: ${passed} 通过 / ${failed} 失败`);
  if (failed) {
    for (const f of failures) console.error(`\n失败: ${f.name}\n${f.error.stack}`);
    process.exit(1);
  }
})();
