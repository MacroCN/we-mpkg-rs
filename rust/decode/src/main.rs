//! rust-decode：独立原生解码子进程。
//!
//! JS 侧通过 stdin/stdout 二进制帧协议调用；一次只处理一个请求（helper 模式），
//! 另有 fetch-helper 模式支持并发 HTTPS 收包与连接池复用。原生侧崩溃只终止本进程，
//! 不影响 Node 主服务。

use std::io::{self, BufReader, Read, Write};
use std::thread;

use wempkg_decode::tlsfetch;
use wempkg_decode::{crc32, crc32_update, decrypt_chunk, lzma_decode, sha1_hex, zstd_decode};

const OP_LZMA: u8 = 1;
const OP_ZSTD: u8 = 2;
const OP_DECRYPT: u8 = 3;
const OP_SHA1: u8 = 4;
const OP_CRC32_UPDATE: u8 = 5;
const OP_CRC32: u8 = 6;
const OP_FETCH: u8 = 7;
const OP_VERSION: u8 = 8;

/// 单帧负载上限：压缩块本身最多几十 MB，留足余量但拒绝失控长度。
const MAX_FRAME: usize = 300 * 1024 * 1024;
const VERSION_JSON: &str = r#"{"ok":true,"name":"rust-decode","version":1}"#;

struct Frame {
    id: u32,
    op: u8,
    payload: Vec<u8>,
}

fn read_frame<R: Read>(r: &mut R) -> io::Result<Option<Frame>> {
    let mut head = [0u8; 9];
    // 先读 1 字节区分「正常 EOF」与「帧头被截断」
    match r.read(&mut head[..1])? {
        0 => return Ok(None),
        1 => {}
        _ => unreachable!(),
    }
    r.read_exact(&mut head[1..])?;
    let op = head[0];
    let id = u32::from_be_bytes([head[1], head[2], head[3], head[4]]);
    let len = u32::from_be_bytes([head[5], head[6], head[7], head[8]]) as usize;
    if len > MAX_FRAME {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "frame too large"));
    }
    let mut payload = vec![0u8; len];
    r.read_exact(&mut payload)?;
    Ok(Some(Frame { id, op, payload }))
}

fn write_ok<W: Write>(out: &mut W, id: u32, data: &[u8]) -> io::Result<()> {
    let mut head = [0u8; 9];
    head[0] = 0;
    head[1..5].copy_from_slice(&id.to_be_bytes());
    head[5..9].copy_from_slice(&(data.len() as u32).to_be_bytes());
    out.write_all(&head)?;
    out.write_all(data)?;
    out.flush()
}

fn write_err<W: Write>(out: &mut W, id: u32, msg: &str) -> io::Result<()> {
    let b = msg.as_bytes();
    let mut head = [0u8; 9];
    head[0] = 1;
    head[1..5].copy_from_slice(&id.to_be_bytes());
    head[5..9].copy_from_slice(&(b.len() as u32).to_be_bytes());
    out.write_all(&head)?;
    out.write_all(b)?;
    out.flush()
}

fn take_u16(p: &[u8], off: &mut usize) -> Result<u16, String> {
    if *off + 2 > p.len() {
        return Err("fetch 请求格式错误：缺少 u16".to_string());
    }
    let v = u16::from_be_bytes([p[*off], p[*off + 1]]);
    *off += 2;
    Ok(v)
}

fn take_u32(p: &[u8], off: &mut usize) -> Result<u32, String> {
    if *off + 4 > p.len() {
        return Err("fetch 请求格式错误：缺少 u32".to_string());
    }
    let v = u32::from_be_bytes([p[*off], p[*off + 1], p[*off + 2], p[*off + 3]]);
    *off += 4;
    Ok(v)
}

fn take_str16(p: &[u8], off: &mut usize) -> Result<String, String> {
    let n = take_u16(p, off)? as usize;
    if *off + n > p.len() {
        return Err("fetch 请求格式错误：字符串越界".to_string());
    }
    let s = std::str::from_utf8(&p[*off..*off + n])
        .map_err(|_| "fetch 请求格式错误：字符串不是 UTF-8".to_string())?
        .to_string();
    *off += n;
    Ok(s)
}

fn parse_fetch(p: &[u8]) -> Result<(String, u16, String, String, u32, u32), String> {
    let mut off = 0usize;
    let hostname = take_str16(p, &mut off)?;
    let vhost = take_str16(p, &mut off)?;
    let path_len = take_u32(p, &mut off)? as usize;
    if off + path_len > p.len() {
        return Err("fetch 请求格式错误：path 越界".to_string());
    }
    let path = std::str::from_utf8(&p[off..off + path_len])
        .map_err(|_| "fetch 请求格式错误：path 不是 UTF-8".to_string())?
        .to_string();
    off += path_len;
    let port = take_u16(p, &mut off)?;
    let timeout_ms = take_u32(p, &mut off)?;
    if off >= p.len() {
        return Err("fetch 请求格式错误：缺少 family".to_string());
    }
    let family = p[off] as u32;
    off += 1;
    if off != p.len() {
        return Err("fetch 请求格式错误：多余字节".to_string());
    }
    if port == 0 {
        return Err("端口非法: 0".to_string());
    }
    if family != 0 && family != 4 {
        return Err(format!("family 非法: {family}"));
    }
    Ok((hostname, port, path, vhost, timeout_ms, family))
}

fn push_str16(out: &mut Vec<u8>, s: &str) {
    let b = s.as_bytes();
    let n = b.len().min(u16::MAX as usize);
    out.extend_from_slice(&(n as u16).to_be_bytes());
    out.extend_from_slice(&b[..n]);
}

#[cfg(unix)]
fn thread_cpu_ms() -> f64 {
    // libc crate 在 aarch64-linux-android 目标没有导出 RUSAGE_THREAD；
    // Linux/Android 内核与 glibc/bionic 里该 who 值都为 1（非 Linux 退回进程级统计）。
    #[cfg(any(target_os = "linux", target_os = "android"))]
    const RUSAGE_THREAD: libc::c_int = 1;
    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    const RUSAGE_THREAD: libc::c_int = libc::RUSAGE_SELF;
    let mut ru: libc::rusage = unsafe { std::mem::zeroed() };
    if unsafe { libc::getrusage(RUSAGE_THREAD, &mut ru) } != 0 {
        return 0.0;
    }
    (ru.ru_utime.tv_sec as f64 * 1000.0 + ru.ru_utime.tv_usec as f64 / 1000.0)
        + (ru.ru_stime.tv_sec as f64 * 1000.0 + ru.ru_stime.tv_usec as f64 / 1000.0)
}

#[cfg(not(unix))]
fn thread_cpu_ms() -> f64 {
    0.0
}

fn encode_fetch(out: tlsfetch::FetchOut, cpu_ms: f64) -> Vec<u8> {
    let mut meta = Vec::new();
    push_str16(&mut meta, &out.remote_address);
    push_str16(&mut meta, &out.local_address);
    meta.extend_from_slice(&out.remote_port.to_be_bytes());
    push_str16(&mut meta, &out.cipher);
    push_str16(&mut meta, &out.protocol);
    meta.extend_from_slice(&out.first_ms.to_bits().to_be_bytes());
    meta.extend_from_slice(&out.evts.to_be_bytes());
    meta.extend_from_slice(&out.copy_ms.to_bits().to_be_bytes());
    meta.extend_from_slice(&cpu_ms.to_bits().to_be_bytes());
    let mut payload = Vec::with_capacity(meta.len() + out.buf.len());
    payload.extend_from_slice(&meta);
    payload.extend_from_slice(&out.buf);
    payload
}

fn decode_fetch(p: &[u8]) -> Result<Vec<u8>, String> {
    let (host, port, path, vhost, timeout_ms, family) = parse_fetch(p)?;
    let cpu0 = thread_cpu_ms();
    let out = tlsfetch::fetch_https(
        &host,
        port,
        &path,
        &vhost,
        timeout_ms as u64,
        family,
    )?;
    let cpu_ms = (thread_cpu_ms() - cpu0).max(0.0);
    Ok(encode_fetch(out, cpu_ms))
}

fn handle_frame(op: u8, payload: &[u8]) -> Result<Vec<u8>, String> {
    match op {
        OP_VERSION => Ok(VERSION_JSON.as_bytes().to_vec()),
        OP_LZMA | OP_ZSTD => {
            if payload.len() < 4 {
                return Err("解压请求缺少长度字段".to_string());
            }
            let expected = u32::from_be_bytes([payload[0], payload[1], payload[2], payload[3]]) as usize;
            let data = &payload[4..];
            if op == OP_LZMA {
                lzma_decode(data, expected)
            } else {
                zstd_decode(data, expected)
            }
        }
        OP_DECRYPT => {
            if payload.len() < 32 {
                return Err("分块解密请求缺少密钥".to_string());
            }
            decrypt_chunk(&payload[32..], &payload[..32])
        }
        OP_SHA1 => Ok(sha1_hex(payload).into_bytes()),
        OP_CRC32_UPDATE => {
            if payload.len() < 4 {
                return Err("CRC32 请求缺少初值".to_string());
            }
            let crc = u32::from_be_bytes([payload[0], payload[1], payload[2], payload[3]]);
            Ok(crc32_update(crc, &payload[4..]).to_be_bytes().to_vec())
        }
        OP_CRC32 => Ok(crc32(payload).to_be_bytes().to_vec()),
        OP_FETCH => decode_fetch(payload),
        other => Err(format!("未知操作码: {other}")),
    }
}

fn run_helper() {
    let stdin = io::stdin();
    let mut reader = BufReader::new(stdin.lock());
    loop {
        let frame = match read_frame(&mut reader) {
            Ok(Some(f)) => f,
            Ok(None) => break,
            Err(_) => break,
        };
        let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            handle_frame(frame.op, &frame.payload)
        }))
        .unwrap_or_else(|_| Err("rust-decode 内部错误".to_string()));
        let stdout = io::stdout();
        let mut out = stdout.lock();
        let wr = match res {
            Ok(data) => write_ok(&mut out, frame.id, &data),
            Err(msg) => write_err(&mut out, frame.id, &msg),
        };
        if wr.is_err() {
            break;
        }
    }
}

/// 并发 HTTPS 收包模式：每个请求起一条线程，响应按 id 读回；连接池在进程内全局共享。
fn run_fetch_helper() {
    let stdin = io::stdin();
    let mut reader = BufReader::new(stdin.lock());
    loop {
        let frame = match read_frame(&mut reader) {
            Ok(Some(f)) => f,
            Ok(None) => break,
            Err(_) => break,
        };
        if frame.op == OP_VERSION {
            let stdout = io::stdout();
            let mut out = stdout.lock();
            let _ = write_ok(&mut out, frame.id, VERSION_JSON.as_bytes());
            continue;
        }
        if frame.op != OP_FETCH {
            let stdout = io::stdout();
            let mut out = stdout.lock();
            let _ = write_err(&mut out, frame.id, "fetch-helper 只接受 HTTPS 收包请求");
            continue;
        }
        let id = frame.id;
        let payload = frame.payload;
        let spawned = thread::Builder::new()
            .name("rust-decode-fetch".to_string())
            .spawn(move || {
                let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| decode_fetch(&payload)))
                    .unwrap_or_else(|_| Err("native TLS 收包内部错误".to_string()));
                let stdout = io::stdout();
                let mut out = stdout.lock();
                let wr = match res {
                    Ok(data) => write_ok(&mut out, id, &data),
                    Err(msg) => write_err(&mut out, id, &msg),
                };
                let _ = wr;
            });
        if let Err(e) = spawned {
            let stdout = io::stdout();
            let mut out = stdout.lock();
            let _ = write_err(&mut out, id, &format!("启动 TLS 收包线程失败: {e}"));
        }
    }
}

fn main() {
    let arg = std::env::args().nth(1).unwrap_or_default();
    match arg.as_str() {
        "version" | "--version" => println!("{VERSION_JSON}"),
        "fetch-helper" => run_fetch_helper(),
        "" | "helper" => run_helper(),
        _ => {
            eprintln!("usage: rust-decode [version|helper|fetch-helper]");
            std::process::exit(2);
        }
    }
}
