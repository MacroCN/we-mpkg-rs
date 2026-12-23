//! 原生 HTTPS 收包（直接路径）—— rustls + ring。
//!
//! 为什么：预编译 libnode 自带的 OpenSSL 没编进 ARMv8 加密汇编，AES-GCM 记录层
//! 解密要走软实现；aarch64 上换成 rustls + ring（硬件 AES-GCM / PMULL），
//! 并把 HTTP 解析、拷贝收进一次阻塞调用里，省掉 Node stream 的逐包回调。
//!
//! 只做「直连 GET 整块」这一件事：代理回退仍由主线程那条路负责（解码线程收包
//! 本来就只走直连）。连接按 host:port 放进全局池复用（LIFO、15 s 空闲上限），
//! 复用连接失败时自动新建一条重试一次（对端已关掉的陈旧 keep-alive 连接）。

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use rustls::pki_types::ServerName;
use rustls::{ClientConfig, ClientConnection, StreamOwned};

const POOL_IDLE_MS: u64 = 15_000;
const POOL_MAX_PER_HOST: usize = 4;
const POOL_MAX_TOTAL: usize = 16;
const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_BODY_BYTES: usize = 256 * 1024 * 1024;
const MAX_CHUNK_LINE: usize = 1024;
/// Content-Length 响应的首轮预分配上限：避免恶意/异常的超大 Content-Length 直接锁死几百 MB
const MAX_PREALLOC: usize = 1024 * 1024;

/// 校验回环到 HTTP 请求行/Host 头的输入：禁止 CR/LF/NUL 等控制字符，防请求头注入。
fn valid_host_token(s: &str) -> bool {
    !s.is_empty() && !s.bytes().any(|b| b <= 0x20 || b == 0x7f)
}

fn valid_request_path(s: &str) -> bool {
    s.starts_with('/') && !s.bytes().any(|b| b <= 0x20 || b == 0x7f)
}

fn parse_chunk_size(line: &[u8]) -> Result<usize, String> {
    let size_txt = String::from_utf8_lossy(line);
    let size_hex = size_txt.split(';').next().unwrap_or("").trim();
    usize::from_str_radix(size_hex, 16)
        .map_err(|_| format!("chunked 长度非法: {}", size_hex))
}

/// 计算一个 chunk 的数据结束位置，同时做溢出与总长度上限检查。
/// 返回 `pos + size + 2`（含结尾 CRLF）。
fn checked_chunk_end(decoded_len: usize, size: usize, pos: usize) -> Result<usize, String> {
    if size > MAX_BODY_BYTES {
        return Err("响应体过大".to_string());
    }
    if decoded_len
        .checked_add(size)
        .map_or(true, |v| v > MAX_BODY_BYTES)
    {
        return Err("响应体过大".to_string());
    }
    pos.checked_add(size)
        .and_then(|v| v.checked_add(2))
        .ok_or_else(|| "chunked 长度溢出".to_string())
}

pub struct FetchOut {
    pub buf: Vec<u8>,
    pub remote_address: String,
    pub remote_port: u16,
    pub local_address: String,
    pub cipher: String,
    pub protocol: String,
    pub first_ms: f64,
    pub evts: u32,
    pub copy_ms: f64,
}

struct Pooled {
    stream: StreamOwned<ClientConnection, TcpStream>,
    at: Instant,
}

type PoolKey = (String, u16, String);
type Pool = Mutex<HashMap<PoolKey, Vec<Pooled>>>;

fn pool() -> &'static Pool {
    static POOL: OnceLock<Pool> = OnceLock::new();
    POOL.get_or_init(|| Mutex::new(HashMap::new()))
}

#[allow(deprecated)]
fn tls_config() -> Result<Arc<ClientConfig>, String> {
    static CFG: OnceLock<Result<Arc<ClientConfig>, String>> = OnceLock::new();
    CFG.get_or_init(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let mut roots = rustls::RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        // 可选：跟随 SSL_CERT_FILE / NODE_EXTRA_CA_CERTS（桌面调试/企业 MITM 代理场景；
        // 安卓真机不设这两个变量，直接用内置 Mozilla 根证书集合）
        for var in ["SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS"] {
            if let Ok(p) = std::env::var(var) {
                if let Ok(bytes) = std::fs::read(&p) {
                    let mut rd = std::io::Cursor::new(bytes);
                    for cert in rustls_pemfile::certs(&mut rd).flatten() {
                        let _ = roots.add(cert);
                    }
                }
            }
        }
        let cfg = ClientConfig::builder()
            .with_root_certificates(roots)
            .with_no_client_auth();
        Ok(Arc::new(cfg))
    })
    .clone()
}

fn timeout_err(e: &std::io::Error, timeout_ms: u64) -> String {
    match e.kind() {
        std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock => {
            format!("Request timed out（{} ms）", timeout_ms)
        }
        // 与 Node/steam-user 文案对齐：上层按 'socket hang up' / ECONNRESET 判定连接失效
        std::io::ErrorKind::UnexpectedEof
        | std::io::ErrorKind::ConnectionReset
        | std::io::ErrorKind::ConnectionAborted
        | std::io::ErrorKind::BrokenPipe
        | std::io::ErrorKind::NotConnected => "socket hang up".to_string(),
        std::io::ErrorKind::ConnectionRefused => "connect ECONNREFUSED".to_string(),
        _ => format!("{}", e),
    }
}

fn resolve_addrs(host: &str, port: u16, family: u32) -> Result<Vec<SocketAddr>, String> {
    let all: Vec<SocketAddr> = (host, port)
        .to_socket_addrs()
        .map_err(|e| format!("DNS 解析失败 {}: {}", host, e))?
        .collect();
    if all.is_empty() {
        return Err(format!("DNS 解析失败 {}: 没有地址", host));
    }
    // 与 netpref.withFamily 对齐：默认只走 IPv4（安卓 VPN/加速器常见 IPv6 黑洞），
    // 传 family=0 才双栈。没有 A 记录时退回全部地址（纯 v6 环境仍能工作）。
    if family == 4 {
        let v4: Vec<SocketAddr> = all.iter().copied().filter(|a| a.is_ipv4()).collect();
        if !v4.is_empty() {
            return Ok(v4);
        }
    }
    Ok(all)
}

fn connect_tcp(
    host: &str,
    port: u16,
    family: u32,
    timeout: Duration,
) -> Result<TcpStream, String> {
    let addrs = resolve_addrs(host, port, family)?;
    let mut last_err = String::new();
    // 整个连接阶段共用同一个超时预算（与「连接 Steam（超时 15 s）」一致），
    // 不能每个候选 IP 各给一份，否则 12 个候选最坏会拖到 3 分钟。
    let deadline = Instant::now() + timeout;
    for addr in addrs {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            last_err = timeout_err(&std::io::Error::from(std::io::ErrorKind::TimedOut), timeout.as_millis() as u64);
            break;
        }
        match TcpStream::connect_timeout(&addr, left) {
            Ok(s) => {
                let _ = s.set_nodelay(true);
                let _ = s.set_read_timeout(Some(timeout));
                let _ = s.set_write_timeout(Some(timeout));
                return Ok(s);
            }
            Err(e) => last_err = timeout_err(&e, timeout.as_millis() as u64),
        }
    }
    Err(if last_err.is_empty() {
        "连接失败".to_string()
    } else {
        last_err
    })
}

fn cipher_name(conn: &ClientConnection) -> String {
    match conn.negotiated_cipher_suite() {
        Some(s) => {
            let d = format!("{:?}", s.suite());
            d.replace("TLS13_", "TLS_")
        }
        None => String::new(),
    }
}

fn protocol_name(conn: &ClientConnection) -> String {
    match conn.protocol_version() {
        Some(rustls::ProtocolVersion::TLSv1_3) => "TLSv1.3".to_string(),
        Some(rustls::ProtocolVersion::TLSv1_2) => "TLSv1.2".to_string(),
        Some(v) => format!("{:?}", v),
        None => String::new(),
    }
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

/// 从一个已 checkout 的连接发一次 GET 并读完响应。
/// 返回 (结果, 连接是否可复用)；可复用时连接以 Pooled 返回。
fn exchange(
    stream: &mut StreamOwned<ClientConnection, TcpStream>,
    host: &str,
    port: u16,
    path: &str,
    vhost: &str,
    timeout: Duration,
    started: Instant,
) -> Result<(FetchOut, bool), (String, bool)> {
    let timeout_txt = |e: &std::io::Error| (timeout_err(e, timeout.as_millis() as u64), true);
    let req = format!(
        "GET {} HTTP/1.1\r\nHost: {}\r\nAccept: text/html,*/*;q=0.9\r\nAccept-Encoding: identity\r\nAccept-Charset: ISO-8859-1,utf-8,*;q=0.7\r\nUser-Agent: Valve/Steam HTTP Client 1.0\r\nConnection: keep-alive\r\n\r\n",
        path, vhost
    );
    stream.write_all(req.as_bytes()).map_err(|e| timeout_txt(&e))?;
    stream.flush().map_err(|e| timeout_txt(&e))?;

    let mut head: Vec<u8> = Vec::with_capacity(4096);
    let mut tmp = [0u8; 16 * 1024];
    let head_end;
    loop {
        if let Some(p) = find_header_end(&head) {
            if p > MAX_HEADER_BYTES {
                return Err(("HTTP 响应头过长".to_string(), false));
            }
            head_end = p;
            break;
        }
        if head.len() >= MAX_HEADER_BYTES {
            return Err(("HTTP 响应头过长".to_string(), false));
        }
        let n = stream.read(&mut tmp).map_err(|e| timeout_txt(&e))?;
        if n == 0 {
            return Err(("socket hang up".to_string(), true));
        }
        head.extend_from_slice(&tmp[..n]);
    }
    let first_ms = started.elapsed().as_secs_f64() * 1000.0;
    let head_text = String::from_utf8_lossy(&head[..head_end]);
    let mut lines = head_text.split("\r\n");
    let status_line = lines.next().unwrap_or("");
    let mut sp = status_line.split_whitespace();
    let _ver = sp.next().unwrap_or("");
    let code: u32 = sp
        .next()
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| ("HTTP 响应状态行无法解析".to_string(), false))?;
    if code != 200 {
        return Err((format!("HTTP {}", code), false));
    }
    let mut content_length: Option<usize> = None;
    let mut chunked = false;
    let mut conn_close = false;
    let mut proto_10 = status_line.starts_with("HTTP/1.0");
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let Some((k, v)) = line.split_once(':') else {
            continue;
        };
        let key = k.trim().to_ascii_lowercase();
        let val = v.trim().to_ascii_lowercase();
        match key.as_str() {
            "content-length" => content_length = val.parse::<usize>().ok(),
            "transfer-encoding" if val.contains("chunked") => chunked = true,
            "connection" => {
                if val.contains("close") {
                    conn_close = true;
                } else if val.contains("keep-alive") {
                    proto_10 = false;
                }
            }
            _ => {}
        }
    }
    let body_prefix = &head[head_end + 4..];
    // content-length 响应里，第一包读到的字节不能超出响应体（超了连接已经错位，不能复用）
    let mut prefix_clean = true;
    let mut evts: u32 = 1;
    let mut buf: Vec<u8>;
    if chunked {
        let mut raw: Vec<u8> = body_prefix.to_vec();
        let mut decoded: Vec<u8> = Vec::new();
        let mut pos = 0usize;
        loop {
            // 读够一行 chunk size：单行长度也要设上限，否则无 CRLF 的响应能把内存撑爆
            let line_end = loop {
                if let Some(p) = raw[pos..].windows(2).position(|w| w == b"\r\n") {
                    break pos + p;
                }
                if raw.len().saturating_sub(pos) > MAX_CHUNK_LINE {
                    return Err(("chunked 长度行过长".to_string(), false));
                }
                let n = stream.read(&mut tmp).map_err(|e| timeout_txt(&e))?;
                if n == 0 {
                    return Err(("socket hang up".to_string(), true));
                }
                evts += 1;
                raw.extend_from_slice(&tmp[..n]);
            };
            if line_end - pos > MAX_CHUNK_LINE {
                return Err(("chunked 长度行过长".to_string(), false));
            }
            let size = parse_chunk_size(&raw[pos..line_end])
                .map_err(|e| (e, false))?;
            pos = line_end + 2;
            if size == 0 {
                break;
            }
            // 溢出 / 超过总长度上限都在这里拦下（大数相加在 release 会回绕）
            let need = checked_chunk_end(decoded.len(), size, pos)
                .map_err(|e| (e, false))?;
            while raw.len() < need {
                let n = stream.read(&mut tmp).map_err(|e| timeout_txt(&e))?;
                if n == 0 {
                    return Err(("socket hang up".to_string(), true));
                }
                evts += 1;
                raw.extend_from_slice(&tmp[..n]);
            }
            if &raw[pos + size..need] != b"\r\n" {
                return Err(("chunked 数据块结尾不是 CRLF".to_string(), false));
            }
            decoded.extend_from_slice(&raw[pos..pos + size]);
            // 已消费字节立即丢弃，raw 只保留最多一个未消费的块尾巴；否则整份响应
            // 会在 raw 和 decoded 里各存一份（最坏 2×256MB）。
            if need >= raw.len() {
                raw.clear();
                pos = 0;
            } else {
                raw.drain(..need);
                pos = 0;
            }
        }
        buf = decoded;
    } else if let Some(len) = content_length {
        if len > MAX_BODY_BYTES {
            return Err((format!("响应体过大（{} 字节）", len), false));
        }
        if body_prefix.len() > len {
            prefix_clean = false;
        }
        // 按实际收到的量渐进扩容：合法的 200 MB Content-Length 不该在首包前就预分配 200 MB
        buf = Vec::with_capacity(len.min(MAX_PREALLOC));
        buf.extend_from_slice(&body_prefix[..body_prefix.len().min(len)]);
        while buf.len() < len {
            let want = (len - buf.len()).min(tmp.len());
            let n = stream.read(&mut tmp[..want]).map_err(|e| timeout_txt(&e))?;
            if n == 0 {
                return Err(("socket hang up".to_string(), true));
            }
            evts += 1;
            buf.extend_from_slice(&tmp[..n]);
        }
        buf.truncate(len);
    } else {
        buf = body_prefix.to_vec();
        loop {
            let n = stream.read(&mut tmp).map_err(|e| timeout_txt(&e))?;
            if n == 0 {
                break;
            }
            evts += 1;
            if buf.len().checked_add(n).map_or(true, |v| v > MAX_BODY_BYTES) {
                return Err(("响应体过大".to_string(), false));
            }
            buf.extend_from_slice(&tmp[..n]);
        }
        conn_close = true;
    }
    let (remote_address, local_address, remote_port) = match stream.sock.peer_addr() {
        Ok(p) => (
            p.ip().to_string(),
            stream
                .sock
                .local_addr()
                .map(|a| a.ip().to_string())
                .unwrap_or_default(),
            p.port(),
        ),
        Err(_) => (String::new(), String::new(), 0),
    };
    // chunked 的收尾 CRLF/trailer 没有解析，直接丢弃连接，避免残留字节污染下一次复用。
    let reusable = !chunked && prefix_clean && !conn_close && !proto_10
        && content_length.map(|l| l == buf.len()).unwrap_or(true);
    let out = FetchOut {
        buf,
        remote_address,
        remote_port,
        local_address,
        cipher: cipher_name(&stream.conn),
        protocol: protocol_name(&stream.conn),
        first_ms,
        evts,
        copy_ms: 0.0,
    };
    let _ = (host, port);
    Ok((out, reusable))
}

fn put_pool(key: PoolKey, item: Pooled) {
    let Ok(mut map) = pool().lock() else { return };
    let now = Instant::now();
    // 清掉过期连接，顺便把全局总量压到上限
    let mut total = 0usize;
    let mut expired_keys = Vec::new();
    for (k, v) in map.iter_mut() {
        v.retain(|p| now.duration_since(p.at) < Duration::from_millis(POOL_IDLE_MS));
        if v.is_empty() {
            expired_keys.push(k.clone());
        }
        total += v.len();
    }
    for k in expired_keys {
        map.remove(&k);
    }
    if total >= POOL_MAX_TOTAL {
        // 丢掉最久未用的一条（从各 host 的队首找最老）
        let mut oldest: Option<(PoolKey, Instant)> = None;
        for (k, v) in map.iter() {
            if let Some(first) = v.first() {
                let older = match &oldest {
                    Some((_, t)) => first.at < *t,
                    None => true,
                };
                if older {
                    oldest = Some((k.clone(), first.at));
                }
            }
        }
        if let Some((k, _)) = oldest {
            if let Some(v) = map.get_mut(&k) {
                if !v.is_empty() {
                    v.remove(0);
                }
            }
        }
    }
    let e = map.entry(key).or_default();
    if e.len() >= POOL_MAX_PER_HOST {
        e.remove(0);
    }
    e.push(item);
}

fn take_pooled(key: &PoolKey) -> Option<Pooled> {
    let mut map = pool().lock().ok()?;
    let now = Instant::now();
    let mut found = None;
    let mut empty = false;
    if let Some(v) = map.get_mut(key) {
        while let Some(p) = v.pop() {
            if now.duration_since(p.at) < Duration::from_millis(POOL_IDLE_MS) {
                found = Some(p);
                break;
            }
        }
        empty = v.is_empty();
    }
    if empty {
        map.remove(key);
    }
    found
}

pub fn fetch_https(
    hostname: &str,
    port: u16,
    path: &str,
    vhost: &str,
    timeout_ms: u64,
    family: u32,
) -> Result<FetchOut, String> {
    if !valid_host_token(hostname) {
        return Err(format!("TLS 主机名非法: {}", hostname));
    }
    if !valid_host_token(vhost) {
        return Err(format!("Host 头非法: {}", vhost));
    }
    if !valid_request_path(path) {
        return Err(format!("HTTP 请求路径非法: {}", path));
    }
    let timeout_ms = timeout_ms.max(1000);
    let timeout = Duration::from_millis(timeout_ms);
    let cfg = tls_config()?;
    // 池 key 要带 vhost：同一 IP:port 上不同 Host 头的虚拟主机不能串连接
    let key: PoolKey = (hostname.to_string(), port, vhost.to_string());
    let started = Instant::now();

    // 第一轮：优先复用池里的连接；只有传输层失败（对端已关闭/半开）才新建一条重试。
    // HTTP 4xx/5xx 或协议解析失败是确定性结果，重试只会白白多发一次请求。
    let mut pooled = take_pooled(&key);
    let mut retried = false;
    loop {
        let using_pool = pooled.is_some();
        let mut stream = match pooled.take() {
            Some(p) => p.stream,
            None => {
                let tcp = connect_tcp(hostname, port, family, timeout)?;
                let server_name = ServerName::try_from(hostname.to_string())
                    .map_err(|e| format!("TLS 主机名非法 {}: {}", hostname, e))?;
                let conn = ClientConnection::new(cfg.clone(), server_name)
                    .map_err(|e| format!("TLS 初始化失败: {}", e))?;
                StreamOwned::new(conn, tcp)
            }
        };
        match exchange(&mut stream, hostname, port, path, vhost, timeout, started) {
            Ok((out, reusable)) => {
                if reusable {
                    put_pool(key, Pooled { stream, at: Instant::now() });
                }
                return Ok(out);
            }
            Err((msg, retryable)) => {
                if using_pool && retryable && !retried {
                    retried = true;
                    continue;
                }
                return Err(msg);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_request_tokens_against_injection() {
        assert!(valid_request_path("/depot/123/chunk/abc"));
        assert!(!valid_request_path("/depot/123\r\nX: y"));
        assert!(!valid_request_path("/depot/123\n"));
        assert!(!valid_request_path("no-slash"));
        assert!(!valid_request_path("/has space"));
        assert!(valid_host_token("cdn.steamcontent.com"));
        assert!(valid_host_token("127.0.0.1:443"));
        assert!(!valid_host_token(""));
        assert!(!valid_host_token("cdn.steamcontent.com\r\nX: y"));
    }

    #[test]
    fn chunk_size_and_overflow_are_rejected() {
        assert_eq!(parse_chunk_size(b"1a;ext=1").unwrap(), 0x1a);
        assert!(parse_chunk_size(b"xyz").is_err());
        assert_eq!(checked_chunk_end(0, 5, 10).unwrap(), 17);
        assert!(checked_chunk_end(MAX_BODY_BYTES, 1, 0).is_err());
        assert!(checked_chunk_end(0, usize::MAX, 0).is_err());
        assert!(checked_chunk_end(0, 4, usize::MAX - 1).is_err());
    }

    fn fetch_err(hostname: &str, path: &str, vhost: &str) -> String {
        match fetch_https(hostname, 443, path, vhost, 1000, 4) {
            Err(e) => e,
            Ok(_) => panic!("非法输入不应发起网络请求"),
        }
    }

    #[test]
    fn fetch_rejects_injected_inputs_before_network() {
        let err = fetch_err("127.0.0.1", "/x\r\nHost: evil", "cdn.example.com");
        assert!(err.contains("路径非法"), "{err}");
        let err = fetch_err("127.0.0.1", "/x", "cdn.example.com\r\nX: y");
        assert!(err.contains("Host 头非法"), "{err}");
        let err = fetch_err("bad host", "/x", "cdn.example.com");
        assert!(err.contains("主机名非法"), "{err}");
    }
}
