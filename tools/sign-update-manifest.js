#!/usr/bin/env node
'use strict';
/**
 * 生成并签名更新清单（P2-01）。
 *
 * 用法（发布流水线在 APK 签名后调用）：
 *   ANDROID_KEYSTORE_PATH=output/release.keystore \
 *   ANDROID_KEYSTORE_PASSWORD=... ANDROID_KEY_PASSWORD=... ANDROID_KEY_ALIAS=... \
 *   node tools/sign-update-manifest.js \
 *     --version 3.4.6-beta.3 --abi arm64 \
 *     --apk dist/we-mpkg-rs-android-arm64-3.4.6-beta.3.apk \
 *     --out dist/we-mpkg-rs-update-manifest-arm64-3.4.6-beta.3.json
 *
 * 签名私钥只来自环境变量指向的发布 keystore；脚本随后会用内置公钥自验，
 * 公钥与发布密钥对不上时直接失败，避免发出一条客户端永远验不过的清单。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const um = require('../src/update-manifest');

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : '';
}

const version = arg('--version').replace(/^v/, '');
const abi = arg('--abi').trim().toLowerCase();
const apkPath = arg('--apk');
const outPath = arg('--out');
if (!version || !abi || !apkPath || !outPath) {
  console.error('用法: node tools/sign-update-manifest.js --version <ver> --abi <arm64|armv7> --apk <file> --out <manifest.json>');
  process.exit(2);
}
if (!fs.existsSync(apkPath)) {
  console.error(`APK 不存在: ${apkPath}`);
  process.exit(1);
}
const apkBuf = fs.readFileSync(apkPath);
const apkName = path.basename(apkPath);
const sha256 = crypto.createHash('sha256').update(apkBuf).digest('hex');
const payload = um.payloadString({ version, abi, apk: apkName, sha256, size: apkBuf.length });

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wempkg-sign-'));
const payloadFile = path.join(tmpDir, 'payload.json');
const sigFile = path.join(tmpDir, 'payload.sig');
try {
  fs.writeFileSync(payloadFile, payload, 'utf8');
  const root = path.join(__dirname, '..');
  const child = spawnSync('java', [path.join(root, 'tools', 'UpdateManifestSigner.java'), payloadFile, sigFile], {
    cwd: root,
    env: {
      ...process.env,
      ANDROID_KEYSTORE_PATH: process.env.ANDROID_KEYSTORE_PATH || path.join(root, 'output', 'release.keystore'),
    },
    encoding: 'utf8',
  });
  if (child.status !== 0) {
    console.error(child.stderr || child.stdout || '签名器执行失败');
    process.exit(1);
  }
  const signature = fs.readFileSync(sigFile, 'utf8').trim();
  const wrapped = um.wrapManifest(payload, signature);
  const pubPath = process.env.UPDATE_MANIFEST_PUBLIC_KEY_PATH;
  const pubKey = pubPath ? fs.readFileSync(pubPath, 'utf8') : um.UPDATE_MANIFEST_PUBLIC_KEY;
  const verified = um.verifyManifest(wrapped, { version, abi, apk: apkName }, pubKey);
  if (!verified) {
    console.error('生成的更新清单未能通过公钥自验：keystore 密钥与客户端内置公钥不匹配');
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, wrapped);
  console.log(`更新清单已生成: ${outPath} (${abi} ${version}, ${apkBuf.length} bytes, sha256 ${sha256.slice(0, 16)}…)`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
