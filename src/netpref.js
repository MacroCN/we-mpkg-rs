// @ts-check
/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 MacroCN
 */
'use strict';
/**
 * 出网地址族偏好（IPv4 / 双栈）。
 *
 * 安卓上挂加速器或 VPN（TUN 模式）时有一个很常见的坑：**只接管 IPv4，IPv6 直接黑洞**。
 * Node 走 getaddrinfo 拿到 AAAA 会先试 IPv6，TCP 看着能建立，但 TLS ClientHello 一出去
 * 就被丢掉，最终报：
 *   Client network socket disconnected before secure TLS connection was established
 * 这句看起来像「Steam 挂了」，其实同一个域名换 IPv4 立刻就好 —— 而且这类错误会同时
 * 砸在 CDN 分块、工坊详情、测速上，越看越像服务端问题。
 *
 * 所以默认只走 IPv4；确需 IPv6（纯 v6 内网/自建反代）时设 WE_MPKG_IPV6=1 恢复双栈。
 * 注意：`family` 只对主机名生效，传 IP 字面量时 Node 会忽略它。
 */

const net = require('net');

/** 传给 socket/请求选项的 family：4（只走 IPv4）或 0（交给系统，默认双栈） */
function family() {
  return String(process.env.WE_MPKG_IPV6 || '') === '1' ? 0 : 4;
}

/**
 * 给请求选项补地址族；主机是 IP 字面量时不动（显式 IP 就该按它来，别再改）。
 * @param {Record<string, any>} opts node 的 http/https 请求选项
 */
function withFamily(opts) {
  if (!opts || typeof opts.hostname !== 'string') return opts;
  if (net.isIP(opts.hostname)) return opts;
  if (opts.family !== undefined) return opts;
  return Object.assign({}, opts, { family: family() });
}

/** TLS 握手阶段被断开（典型就是上面那个 IPv6 黑洞 / MTU 过大 / 加速器没接管） */
const TLS_DROP_RE = /secure TLS connection was established|EPROTO|wrong version number|packet length too long/i;
/**
 * 证书类错误长得像 TLS 问题，但和「握手被断开」是两回事：
 * 证书过期/域名不匹配/自签要提示换证书，不能被我们解释成「加速器没接管」。
 */
const CERT_RE = /certificate|CERT_|self[- ]signed|unable to verify|altnames|handshake failure/i;

function isTlsHandshakeDrop(e) {
  const msg = String((e && e.message) || e || '');
  if (CERT_RE.test(msg)) return false;
  return TLS_DROP_RE.test(msg);
}

module.exports = { family, withFamily, isTlsHandshakeDrop, TLS_DROP_RE, CERT_RE };
