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

  await test('附近分享：网络层异常统一归类并映射中文提示，不透传 EHOSTUNREACH/ENETUNREACH', () => {
    const ns = require('../src/nearshare');
    const mk = (message, code) => Object.assign(new Error(message), code ? { code } : {});
    const cases = [
      [mk('connect EHOSTUNREACH 10.23.161.130:47823', 'EHOSTUNREACH'), 'host-unreachable'],
      [mk('connect EHOSTDOWN 192.168.0.123:47823', 'EHOSTDOWN'), 'host-unreachable'],
      [mk('connect ENETUNREACH 10.0.0.1:443', 'ENETUNREACH'), 'net-unreachable'],
      [mk('connect ECONNREFUSED 192.168.1.9:47823', 'ECONNREFUSED'), 'refused'],
      [mk('连接发送端超时'), 'timeout'],
      [mk('发送端证书指纹不匹配，已拒绝连接'), 'fingerprint'],
    ];
    for (const [err, expected] of cases) {
      assert.strictEqual(proto.classifyLanError(err), expected, err.message);
    }
    const aggregate = new AggregateError([
      mk('connect EHOSTUNREACH 10.23.161.130:47823', 'EHOSTUNREACH'),
      mk('connect ENETUNREACH 10.23.161.130:47823', 'ENETUNREACH'),
    ], 'connect failed');
    assert.strictEqual(proto.classifyLanError(aggregate), 'host-unreachable', '聚合连接错误应识别子错误码');
    assert.strictEqual(proto.classifyLanError(mk('other failure')), '');
    for (const err of [
      mk('connect EHOSTUNREACH 10.23.161.130:47823', 'EHOSTUNREACH'),
      mk('connect EHOSTDOWN 192.168.0.123:47823', 'EHOSTDOWN'),
      mk('connect ENETUNREACH 10.0.0.1:443', 'ENETUNREACH'),
    ]) {
      const mapped = [
        ['发送', ns.__mapPairedSendErrorForTest(err)],
        ['配对', ns.__mapPairErrorForTest(err)],
        ['拉清单', ns.__mapProbeConnectErrorForTest(err)],
      ];
      for (const [label, out] of mapped) {
        assert.strictEqual(out.statusCode, 502, label);
        assert.ok(!/EHOSTUNREACH|ENETUNREACH|EHOSTDOWN/i.test(out.message), `${label}不能透传原始错误：${out.message}`);
        assert.ok(/不可达|无法访问局域网/.test(out.message), `${label}应给出中文网络提示：${out.message}`);
      }
    }
    assert.strictEqual(ns.__mapPairedSendErrorForTest(mk('连接发送端超时')).statusCode, 504);
    assert.match(ns.__mapPairedSendErrorForTest(mk('发送端证书指纹不匹配，已拒绝连接')).message, /指纹/);
  });

  await test('附近分享：启动时无局域网会周期重试，联网后自动启动配对服务并停止重试', async () => {
    const { __ensureNearStationOnLanForTest } = require('../src/server');
    let attempts = 0;
    let active = false;
    const near = {
      isStationActive: () => active,
      startStation: async () => {
        attempts++;
        if (attempts < 3) throw new Error('没有找到局域网地址，请先连接 Wi-Fi 或开启热点');
        active = true;
        return { ok: true, active: true };
      },
      listLanAddresses: () => [{ iface: 'wlan0', address: '192.168.1.20' }],
    };
    const stop = __ensureNearStationOnLanForTest(near, 15);
    try {
      for (let i = 0; i < 100 && !active; i++) await new Promise((r) => setTimeout(r, 10));
      assert.strictEqual(active, true, '局域网就绪后应自动启动配对服务');
      assert.ok(attempts >= 3, `应经历至少两次无网失败重试，实际 ${attempts}`);
      const settledAt = attempts;
      await new Promise((r) => setTimeout(r, 60));
      assert.strictEqual(attempts, settledAt, '配对服务就绪后应停止周期重试');
    } finally {
      stop();
    }
  });

  await test('附近分享：冷启动仅在已有配对设备时才自动常驻配对服务', async () => {
    const { __hasPairedNearDevicesForTest: shouldAuto } = require('../src/server');
    assert.strictEqual(shouldAuto({ listPaired: () => [] }), false, '从未配对时不应自动常驻');
    assert.strictEqual(shouldAuto({ listPaired: () => [{ id: 'd1' }] }), true, '有已配对设备时应自动常驻');
    assert.strictEqual(shouldAuto({ listPaired: () => { throw new Error('坏数据'); } }), false, '读取配对列表失败时按不常驻处理');
    assert.strictEqual(shouldAuto(null), false);
  });

  console.log('\n[边界 3] 发布流水线安全守卫');

  await test('发布与安全 workflow：Actions 固定提交、checkout 不持久化凭据、发布权限分离', () => {
    const root = path.join(__dirname, '..');
    const wfDir = path.join(root, '.github', 'workflows');
    const files = fs.readdirSync(wfDir).filter((f) => f.endsWith('.yml'));
    assert.ok(files.length > 0, '应存在 workflow 文件');
    for (const f of files) {
      const y = fs.readFileSync(path.join(wfDir, f), 'utf8');
      for (const m of y.matchAll(/uses:\s*([^\s#]+)/g)) {
        assert.match(m[1], /^[^@]+@[0-9a-f]{40}$/, `${f} 的 Actions 必须固定到 40 位 commit SHA：${m[1]}`);
      }
      const checkouts = [...y.matchAll(/uses:\s*actions\/checkout@[0-9a-f]{40}[^\n]*\n((?:[ \t]+.*\n)*)/g)];
      for (const m of checkouts) {
        assert.match(m[1], /persist-credentials:\s*false/, `${f} 的 checkout 必须设置 persist-credentials: false`);
      }
    }
    const rel = fs.readFileSync(path.join(wfDir, 'release.yml'), 'utf8');
    assert.match(rel, /^permissions:\n  contents: read$/m, 'release 顶层默认只读');
    assert.match(rel, /  android:\n[\s\S]*?    permissions:\n      contents: read/, '构建 job 只读');
    assert.match(rel, /  publish:\n    name: Publish Release\n    needs: android[\s\S]*?    permissions:\n      contents: write/, '发布 job 独立持有写权限');
    assert.ok(rel.includes('actions/download-artifact@37930b1c2abaa49bbe596cd826c3c89aef350131'),
      '发布 job 通过固定版本的 download-artifact 消费构建产物');
    const bodyIdx = rel.indexOf('- name: Prepare release body');
    const androidArt = rel.indexOf('name: android', bodyIdx);
    assert.ok(bodyIdx > 0 && androidArt > bodyIdx, '发布正文在构建阶段生成并随 android 产物上传');
    assert.ok(rel.includes('dist/release-body.md'), '发布正文随 artifact 传递');
    assert.match(rel, /  publish:[\s\S]*?    environment: release/, '发布 job 绑定 release 环境以支持审批隔离');
    const relPublishIdx = rel.indexOf('  publish:');
    const relAndroid = rel.slice(0, relPublishIdx);
    assert.ok(!/secrets\.ANDROID_/.test(relAndroid), 'release 构建 job 不应接触签名密钥');
    assert.match(rel.slice(relPublishIdx), /secrets\.ANDROID_KEYSTORE_BASE64/, '签名密钥仅在 release 发布 job 使用');
    assert.ok(rel.includes('.apk.unsigned'), 'release 构建 job 只上传未签名 APK');

    const arm = fs.readFileSync(path.join(wfDir, 'android-armv7.yml'), 'utf8');
    assert.match(arm, /^permissions:\n  contents: read$/m, 'armv7 顶层默认只读');
    const armPublishIdx = arm.indexOf('\n  publish:\n');
    assert.ok(armPublishIdx > 0, 'armv7 应有独立发布 job');
    const armBuild = arm.slice(arm.indexOf('\n  armv7:\n'), armPublishIdx);
    const armPublish = arm.slice(armPublishIdx);
    assert.match(armBuild, /^    permissions:\n      contents: read$/m, 'armv7 构建 job 只读');
    assert.ok(!/secrets\.ANDROID_/.test(armBuild), 'armv7 构建 job 不应接触签名密钥');
    assert.match(armPublish, /    environment: release/, 'armv7 发布 job 绑定 release 环境');
    assert.match(armPublish, /^    permissions:\n      contents: write$/m, 'armv7 发布 job 才持有写权限');
    assert.match(armPublish, /secrets\.ANDROID_KEYSTORE_BASE64/, 'armv7 签名密钥仅在发布 job 使用');
    assert.ok(armBuild.includes('.apk.unsigned'), 'armv7 构建 job 只上传未签名 APK');
  });

  console.log('\n[边界 4] 不可信媒体隔离守卫');

  await test('解码 worker 限制 V8 堆/栈且不继承调试参数；ffmpeg 输出有大小上限', () => {
    const pool = require('../src/decodepool');
    const limits = pool.WORKER_RESOURCE_LIMITS;
    assert.ok(limits && limits.maxOldGenerationSizeMb > 0 && limits.maxOldGenerationSizeMb <= 256, '解码线程堆上限应在合理范围');
    assert.ok(limits.maxYoungGenerationSizeMb > 0 && limits.maxYoungGenerationSizeMb <= 64, '新生代上限应在合理范围');
    assert.ok(limits.stackSizeMb > 0 && limits.stackSizeMb <= 8, '栈上限应在合理范围');
    assert.ok(Object.isFrozen(limits), '资源上限应冻结');
    const poolSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'decodepool.js'), 'utf8');
    assert.match(poolSrc, /new Worker\(WORKER_FILE,\s*\{[^}]*resourceLimits:/, 'worker 必须传入 resourceLimits');
    assert.match(poolSrc, /execArgv:\s*\[\]/, 'worker 不应继承主进程 CLI 参数');
    const vid = require('../src/video');
    assert.strictEqual(vid.MAX_TRANSCODE_BYTES, vid.PKG_DATA_LIMIT, '转码输出上限应与包数据区上限一致');
    const vidSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'video.js'), 'utf8');
    assert.match(vidSrc, /'-fs',\s*String\(MAX_TRANSCODE_BYTES\)/, 'ffmpeg 转码必须限制输出大小');
    // 统一媒体沙箱：ffmpeg 不能继承令牌/代理凭据，且按扩展名锁定输入解复用器
    const sandbox = require('../src/mediasandbox');
    const oldSecret = process.env.WE_MPKG_TEST_SECRET;
    process.env.WE_MPKG_TEST_SECRET = 'must-not-leak';
    try {
      const env = sandbox.childEnv();
      assert.ok(!('WE_MPKG_TEST_SECRET' in env), '媒体子进程环境不能继承敏感变量');
      assert.ok(env.PATH !== undefined, '子进程仍需要 PATH 等最小系统变量');
    } finally {
      if (oldSecret === undefined) delete process.env.WE_MPKG_TEST_SECRET;
      else process.env.WE_MPKG_TEST_SECRET = oldSecret;
    }
    assert.ok(sandbox.spawnOptions().shell === false, '子进程不能经过 shell');
    assert.ok(vidSrc.includes("env: mediasandbox.childEnv()"), 'ffmpeg 调用必须使用最小环境变量');
    assert.ok(vid.inputGuardFor('/tmp/a.mp4').join(' ').includes('-f mov'), 'mp4 输入要强制 mov 解复用器');
    assert.ok(vid.inputGuardFor('/tmp/a.webm').join(' ').includes('-f matroska'), 'webm/mkv 输入要强制 matroska');
    assert.ok(vidSrc.includes('inputGuardFor(file)') && vidSrc.includes('inputGuardFor(src)'), '探测与转码都要带输入封装锁定');
    const vpSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'videoplay.js'), 'utf8');
    assert.ok((vpSrc.match(/env: mediasandbox\.childEnv\(\)/g) || []).length >= 2, '播放侧 ffmpeg 也要最小环境');
    assert.ok(vpSrc.includes('inputGuardFor('), '播放侧 ffmpeg 也要锁定输入解复用器');
    const rtSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'rusttex.js'), 'utf8');
    const ndSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'nativedecode.js'), 'utf8');
    assert.ok(rtSrc.includes("require('./mediasandbox')") && ndSrc.includes("require('./mediasandbox')"),
      'rust-tex/rust-decode 应共用媒体子进程环境白名单');
    assert.match(ndSrc, /SYNC_CALL_TIMEOUT_MS\s*=\s*\d+/, '同步解码 helper 必须有硬超时，卡死不能无限等管道');
  });

  console.log('\n[边界 5] rusttex 原生解码进程隔离守卫');

  await test('rusttex 不得在当前进程 dlopen，Android 打包独立 CLI 可执行文件', () => {
    const root = path.join(__dirname, '..');
    const rtSrc = fs.readFileSync(path.join(root, 'src', 'rusttex.js'), 'utf8');
    assert.ok(!rtSrc.includes('process.dlopen'), 'rusttex.js 不得在当前进程 dlopen 原生 addon');
    assert.ok(!rtSrc.includes('usableAddon'), '不应保留进程内 addon 探测逻辑');
    assert.ok(!rtSrc.includes('ensureAddon'), '不应保留进程内 addon 兼容空壳');
    assert.ok(rtSrc.includes('execFileSync') && rtSrc.includes('spawnSync'), '原生解码应通过子进程 CLI 执行');
    assert.ok(rtSrc.includes('function childEnv()') && rtSrc.includes('env: childEnv()'),
      'rust-tex 子进程必须使用最小环境变量，避免泄露令牌/密钥/代理凭据');
    assert.ok(rtSrc.includes("librusttex.so"), 'Android CLI 候选应使用 librusttex.so（Gradle 打包前替换为可执行文件）');
    const gradle = fs.readFileSync(path.join(root, 'android', 'app', 'build.gradle'), 'utf8');
    assert.ok(gradle.includes('patchRustTexCli'), 'Gradle 打包前应有替换原生库为 CLI 可执行文件的任务');
    assert.ok(/rust-tex CLI ->/.test(gradle), 'Gradle 任务应输出替换日志');
    assert.ok(/librusttex\.so/.test(gradle), 'Gradle 任务应覆盖 librusttex.so');
    // 原生 crate 也不能再残留 N-API addon 实现/依赖，避免以后误打回进程内 dlopen
    const texCargo = fs.readFileSync(path.join(root, 'rust', 'tex-cli', 'Cargo.toml'), 'utf8');
    assert.ok(!/napi/i.test(texCargo), 'rust/tex-cli 不能残留 N-API 依赖');
    assert.ok(!fs.existsSync(path.join(root, 'rust', 'tex-cli', 'build.rs')), '不应保留链接 libnode 的 build.rs');
    const texLib = fs.readFileSync(path.join(root, 'rust', 'tex-cli', 'src', 'lib.rs'), 'utf8');
    assert.ok(!/napi|napi_derive|JsObject|Env\b/.test(texLib), 'rust-tex 的 lib.rs 不能再实现 N-API addon（只允许空占位）');
  });

  console.log('\n[边界 6] rust-decode 原生解码进程隔离守卫');

  await test('rust-decode 不得在当前进程 dlopen，流水线打包独立 CLI 可执行文件', () => {
    const root = path.join(__dirname, '..');
    const ndSrc = fs.readFileSync(path.join(root, 'src', 'nativedecode.js'), 'utf8');
    assert.ok(!ndSrc.includes('process.dlopen'), 'nativedecode.js 不得在当前进程 dlopen 原生 addon');
    assert.ok(ndSrc.includes('function childEnv()') && ndSrc.includes('env: childEnv()'),
      'rust-decode 子进程必须使用最小环境变量，避免泄露令牌/密钥/代理凭据');
    assert.ok(ndSrc.includes("'helper'") && ndSrc.includes("'fetch-helper'"),
      'CPU 与收包应分别通过 helper / fetch-helper 子进程模式执行');
    const cargo = fs.readFileSync(path.join(root, 'rust', 'decode', 'Cargo.toml'), 'utf8');
    assert.match(cargo, /\[\[bin\]\]\s*name = "rust-decode"/, 'rust/decode 应产出 rust-decode 可执行文件');
    assert.ok(!/napi-derive|napi\s*=|crate-type\s*=\s*\[[^\]]*cdylib/.test(cargo),
      'rust/decode 不应再编译 N-API addon');
    assert.ok(!fs.existsSync(path.join(root, 'rust', 'decode', 'build.rs')),
      '不应保留为 N-API addon 链接 libnode 的 build.rs');
    const rel = fs.readFileSync(path.join(root, '.github', 'workflows', 'release.yml'), 'utf8');
    assert.ok(rel.includes('--bin rust-decode') && rel.includes('release/rust-decode') && rel.includes('librustdecode.so'),
      'release 流水线应构建并打包 rust-decode CLI 为 librustdecode.so');
    assert.ok(!rel.includes('libwempkg_decode.so'), 'release 流水线不应再打包 cdylib addon');
    const arm = fs.readFileSync(path.join(root, '.github', 'workflows', 'android-armv7.yml'), 'utf8');
    assert.ok(arm.includes('--bin rust-decode') && arm.includes('release/rust-decode') && arm.includes('librustdecode.so'),
      'armv7 流水线应构建并打包 rust-decode CLI 为 librustdecode.so');
    assert.ok(!arm.includes('libwempkg_decode.so'), 'armv7 流水线不应再打包 cdylib addon');
  });

  console.log(`\n边界结果: ${passed} 通过 / ${failed} 失败`);
  if (failed) {
    for (const f of failures) console.error(`\n失败: ${f.name}\n${f.error.stack}`);
    process.exit(1);
  }
})();
