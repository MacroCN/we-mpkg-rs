'use strict';
/**
 * 附近分享集成测试（从 run-tests.js 拆出）：配对二维码、双向配对、UDP 自动发现、
 * 地址回写、断点续传、并发接收限制与 Android 保活衔接。
 *
 * 由 test/run-tests.js 在既有测试 harness 内调用，保持原有的共享 tmp/config 与顺序语义。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const pkgformat = require('../src/pkgformat');
const dlhub = require('../src/dlhub');
const cfg = require('../src/config');

module.exports = async function runNearShareTests(ctx) {
  const {
    test, testAsync, tmp, sleepMs, waitUntil, deferredRunner,
  } = ctx;
  let skipped = 0;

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
      const stationSrv = ns.__getStationForTest().server;
      assert.strictEqual(stationSrv.maxConnections, 16, '配对服务必须限制最大并发连接数');
      assert.ok(stationSrv.headersTimeout > 0 && stationSrv.requestTimeout > 0, '配对服务必须设置收头/整请求超时');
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
      let firstErr = null;
      const firstSend = ns.sendToPaired({
        deviceId: target0.id,
        names: ['发现 成品.mpkg'],
        deviceName: '发现手机',
        host,
        discoveryPort: 1,
        discoveryTargets: ['127.0.0.1'],
        discoveryTimeoutMs: 500,
        cachedTimeoutMs: 500,
      }).catch((e) => { firstErr = e; });
      // 并发发送必须立即拒绝，不能再次 createSession 覆盖前一个请求的会话
      await assert.rejects(
        () => ns.sendToPaired({
          deviceId: target0.id,
          names: ['发现 成品.mpkg'],
          deviceName: '发现手机',
          host,
          discoveryPort: 1,
          discoveryTargets: ['127.0.0.1'],
          discoveryTimeoutMs: 500,
          cachedTimeoutMs: 500,
        }),
        (e) => e && e.statusCode === 409 && /正在发送给已配对设备/.test(e.message),
        '并发的已配对发送请求应返回 409 忙碌提示'
      );
      await waitUntil(() => !!ns.__getSenderForTest(), 1500, '并发发送已建立临时会话');
      // 模拟用户在旧请求等待期间手动开启新分享：旧请求失败后不得误停新会话
      const manual = await ns.createSession({ names: ['发现 成品.mpkg'], deviceName: '手动会话', host });
      assert.strictEqual(manual.active, true);
      const manualId = manual.session.id;
      await firstSend;
      await waitUntil(() => !!firstErr, 3000, '旧配对发送失败返回');
      assert.strictEqual(firstErr.statusCode, 409, firstErr.message);
      assert.match(firstErr.message, /不在同一 Wi-Fi\/热点/);
      assert.ok(Date.now() - offLanStart < 2500, '跨网段发送应快速失败并提示，不应等待长超时重试');
      const still = ns.senderSnapshot();
      assert.strictEqual(still.active, true, '旧请求失败后不应误停新开启的分享会话');
      assert.strictEqual(still.session.id, manualId, '新会话必须保持不变');
      assert.strictEqual(ns.__getSenderForTest() && ns.__getSenderForTest().id, manualId);
      // 锁必须随失败请求释放：再次调用不应继续报忙碌 409，而是正常校验设备 ID
      await assert.rejects(
        () => ns.sendToPaired({ deviceId: 'missing-device-id', names: ['发现 成品.mpkg'], host }),
        /请先完成设备配对/
      );
      ns.stopSender('清理并发测试会话');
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


  return skipped;
};
