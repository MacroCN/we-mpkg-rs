// @ts-check
'use strict';
/**
 * 本地服务的入站校验工具。
 *
 * 1) Host 白名单：防 DNS rebinding。Origin==Host 的检查在 rebinding 下是失效的——
 *    攻击者把页面挂在 r.evil.com:3091，让这个域名解到 127.0.0.1，请求的 Host 和 Origin
 *    就完全一致了。但 rebinding 的 Host 永远是攻击者域名，所以只放行
 *    localhost / IP 字面量（127.0.0.1、[::1]、局域网 IP）就能直接杀掉这条路。
 * 2) 条目 id / 任务 id 数字校验：这些值会被拼进下载目录名（js-<id>），
 *    不校验就能用 "../evil" 把下载内容写到下载目录之外。
 * 3) 写请求 Content-Type 校验：text/plain 属于「简单请求」，浏览器不会预检，
 *    配上上面的 Host 检查才算完整。
 */
const net = require('net');
const crypto = require('crypto');

/** 从 Host 头里取出主机名（去掉端口和 IPv6 方括号） */
function hostNameOf(hostHeader) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    if (end <= 1) return '';
    // 方括号后只能是空或 :port；[::1]evil 这种拼接不能当合法 Host
    const rest = raw.slice(end + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) return '';
    return raw.slice(1, end);
  }
  // 只有「恰好一个冒号」时才是 host:port；裸 IPv6（a:b:c）本身就不是合法 Host
  const first = raw.indexOf(':');
  if (first > 0 && first === raw.lastIndexOf(':')) return raw.slice(0, first);
  return raw;
}

/** 额外的允许主机名（反代/自定义域名的逃生口）：WE_MPKG_ALLOW_HOST=a.example.com,b.example.com */
function extraAllowedHosts() {
  return String(process.env.WE_MPKG_ALLOW_HOST || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Host 头是否可信：只接受 localhost、IPv4/IPv6 字面量，以及显式配置的域名。
 * @returns {{ok:boolean, host:string, reason:string}}
 */
function checkHost(hostHeader) {
  const host = hostNameOf(hostHeader);
  if (!host) return { ok: false, host, reason: '缺少 Host' };
  if (host === 'localhost') return { ok: true, host, reason: '' };
  if (net.isIP(host)) return { ok: true, host, reason: '' };
  if (extraAllowedHosts().includes(host)) return { ok: true, host, reason: '' };
  return { ok: false, host, reason: `不接受的主机名 ${host}（本机服务只允许 localhost / IP 字面量）` };
}

/**
 * 是否是回环地址。用 net.BlockList 做归一化，覆盖 ::1 的展开写法
 * 和 IPv4 映射的两种写法：::ffff:127.0.0.1 与 ::ffff:7f00:1。
 * 原来用正则只认点分写法，十六进制映射会被误判成非回环。
 */
const LOOPBACK_BLOCKS = new net.BlockList();
LOOPBACK_BLOCKS.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK_BLOCKS.addAddress('::1', 'ipv6');
LOOPBACK_BLOCKS.addSubnet('::ffff:127.0.0.0', 104, 'ipv6');

function isLoopbackAddress(addr) {
  const s = String(addr || '').trim();
  const fam = net.isIP(s);
  if (fam !== 4 && fam !== 6) return false;
  return LOOPBACK_BLOCKS.check(s, fam === 4 ? 'ipv4' : 'ipv6');
}

/**
 * URL hostname / 监听地址是否为本机回环。
 *
 * 和 isLoopbackAddress 分开：前者可能是 "localhost" 或带端口的 Host，
 * 后者只接受 socket 的裸 IP。用 contains 判断会把
 * 127.0.0.1.evil.com / localhost.evil.com 误认成本机。
 */
function isLoopbackHost(host) {
  const h = hostNameOf(host);
  if (!h) return false;
  if (h === 'localhost') return true;
  return isLoopbackAddress(h);
}

/** 监听占位地址（0.0.0.0 / ::）：不是回环，但表示「本机所有网卡」 */
function isUnspecifiedHost(host) {
  const h = hostNameOf(host);
  return h === '0.0.0.0' || h === '::';
}

/** 定长、非空的恒定时间比较；空串一律不相等，避免把「未配置 token」当成匹配 */
function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}

const ITEM_ID_RE = /^\d{1,20}$/;
const JOB_ID_RE = /^d\d{1,12}$/;
// 下载中心支持的任务动作，主服务与 hub 共用同一张表（不白名单就把任意路径段转发给 hub）
const JOB_ACTIONS = ['cancel', 'retry', 'pause', 'resume', 'forget'];

function isValidJobAction(action) {
  return JOB_ACTIONS.includes(String(action == null ? '' : action).trim());
}

function isValidItemId(id) {
  return ITEM_ID_RE.test(String(id == null ? '' : id).trim());
}

/** 校验不通过就抛 400 级错误（server 层会把它变成 { error }） */
function assertItemId(id) {
  const v = String(id == null ? '' : id).trim();
  if (!isValidItemId(v)) {
    const err = new Error('条目 id 必须是纯数字');
    err.statusCode = 400;
    err.code = 'BAD_ITEM_ID';
    throw err;
  }
  return v;
}

function isValidJobId(id) {
  return JOB_ID_RE.test(String(id == null ? '' : id).trim());
}

function assertJobId(id) {
  const v = String(id == null ? '' : id).trim();
  if (!isValidJobId(v)) {
    const err = new Error('任务 id 不合法');
    err.statusCode = 400;
    err.code = 'BAD_JOB_ID';
    throw err;
  }
  return v;
}

/**
 * 写请求必须声明 application/json（空 body 的 POST 例外，比如 pause/resume）。
 * text/plain 这种「简单请求」不带预检，必须在服务端拦掉。
 */
function jsonBodyOk(req) {
  const m = String(req.method || '').toUpperCase();
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return true;
  const len = Number(req.headers['content-length'] || 0);
  if (!len && req.headers['transfer-encoding'] !== 'chunked') return true;
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  return ct.includes('application/json');
}

module.exports = {
  hostNameOf, checkHost, isLoopbackAddress, isLoopbackHost, isUnspecifiedHost, safeEqual,
  isValidItemId, assertItemId, isValidJobId, assertJobId, isValidJobAction, jsonBodyOk,
};
