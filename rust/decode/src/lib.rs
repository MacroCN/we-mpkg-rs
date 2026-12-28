//! we-mpkg 下载解码 native addon。
//!
//! 把 VZip(LZMA) / VZstd(zstd) 分块解码从 wasm 换成 native：
//!   - 省掉 wasm 边界拷贝与胶水开销；
//!   - 根治 nodejs-mobile 无 ICU 环境下 lzma-wasm 的 TextDecoder 兼容坑。
//!
//! JS 侧加载失败会自动回退 wasm / 内置 JS 实现，本 addon 是「增强」而非「必需」。

mod tlsfetch;

use std::io::Read;

use aes::cipher::{block_padding::Pkcs7, BlockCipherDecrypt, BlockModeDecrypt, KeyInit, KeyIvInit};
use aes::Aes256;
use napi::bindgen_prelude::{Buffer, FnArgs, Function};
use napi::threadsafe_function::{ThreadsafeCallContext, ThreadsafeFunctionCallMode};
use napi::{Env, JsObject};
use napi_derive::napi;

/// 单块解压长度上限（与 src/vzip.js / src/vzstd.js 一致）
const MAX_CHUNK: usize = 64 * 1024 * 1024;
/// LZMA 解码内存上限：512 MiB，与 JS 侧 lzma-wasm 的 memLimit 对齐（单位 KiB）
const LZMA_MEM_LIMIT_KIB: u32 = 512 * 1024;

/// VZip 单块 LZMA 解码核心（纯 Rust，可单测）。
/// 输入是 .lzma("alone") 格式：5 字节属性 + 8 字节未压缩长度 + 压缩流。
fn lzma_decode_impl(data: &[u8], expected_size: usize) -> Result<Vec<u8>, String> {
    if data.len() < 13 {
        return Err("LZMA: 数据太短".to_string());
    }
    if !(expected_size > 0) || expected_size > MAX_CHUNK {
        return Err(format!("LZMA: 解压长度异常（{expected_size}）"));
    }
    let mut reader = lzma_rust2::LzmaReader::new_mem_limit(data, LZMA_MEM_LIMIT_KIB, None)
        .map_err(|e| format!("LZMA: 初始化失败: {e}"))?;
    // 最多读到 expected_size + 1：多出来的那一个字节专门用来发现「解压炸弹」（实际比声明长），
    // 不给恶意块把内存撑爆的机会。
    let mut out = Vec::with_capacity(expected_size);
    (&mut reader)
        .take(expected_size as u64 + 1)
        .read_to_end(&mut out)
        .map_err(|e| format!("LZMA: 解码失败: {e}"))?;
    if out.len() > expected_size {
        return Err(format!("LZMA: 解压长度超限（声明 {expected_size}）"));
    }
    if out.len() != expected_size {
        return Err(format!(
            "LZMA: 解压长度不符（期望 {expected_size}，实际 {}）",
            out.len()
        ));
    }
    Ok(out)
}

/// VZstd 单块 zstd 解码核心（纯 Rust，可单测）。
/// 输入是裸 zstd frame 的压缩数据。
fn zstd_decode_impl(data: &[u8], expected_size: usize) -> Result<Vec<u8>, String> {
    if data.is_empty() {
        return Err("Zstd: 数据为空".to_string());
    }
    if !(expected_size > 0) || expected_size > MAX_CHUNK {
        return Err(format!("Zstd: 解压长度异常（{expected_size}）"));
    }
    let mut decoder = ruzstd::decoding::StreamingDecoder::new(data)
        .map_err(|e| format!("Zstd: 初始化失败: {e}"))?;
    let mut out = Vec::with_capacity(expected_size);
    (&mut decoder)
        .take(expected_size as u64 + 1)
        .read_to_end(&mut out)
        .map_err(|e| format!("Zstd: 解码失败: {e}"))?;
    if out.len() > expected_size {
        return Err(format!("Zstd: 解压长度超限（声明 {expected_size}）"));
    }
    if out.len() != expected_size {
        return Err(format!(
            "Zstd: 解压长度不符（期望 {expected_size}，实际 {}）",
            out.len()
        ));
    }
    Ok(out)
}

/// VZip 单块 LZMA 解码（N-API 入口）。
#[napi(catch_unwind)]
pub fn lzma_decompress(alone: Buffer, expected_size: u32) -> napi::Result<Buffer> {
    let out = lzma_decode_impl(alone.as_ref(), expected_size as usize)
        .map_err(napi::Error::from_reason)?;
    Ok(Buffer::from(out))
}

/// VZstd 单块 zstd 解码（N-API 入口）。
#[napi(catch_unwind)]
pub fn zstd_decompress(compressed: Buffer, expected_size: u32) -> napi::Result<Buffer> {
    let out = zstd_decode_impl(compressed.as_ref(), expected_size as usize)
        .map_err(napi::Error::from_reason)?;
    Ok(Buffer::from(out))
}

/// Steam 分块解密核心（纯 Rust，可单测）。
///
/// 与 JS 侧 src/steamdecrypt.js 逐字节一致：
///   - 前 16 字节是 IV，用 AES-256-ECB（无填充）解出来；
///   - 主体是 AES-256-CBC + PKCS#7 填充，解完去填充。
fn decrypt_chunk_impl(input: &[u8], key: &[u8]) -> Result<Vec<u8>, String> {
    if input.is_empty() {
        return Err("密文为空".to_string());
    }
    if key.len() != 32 {
        return Err(format!("depot 密钥长度不对（{} 字节）", key.len()));
    }
    if input.len() < 32 || (input.len() - 16) % 16 != 0 {
        return Err(format!("密文长度不对（{} 字节）", input.len()));
    }
    let cipher = Aes256::new_from_slice(key).map_err(|e| format!("分块解密失败：{e}"))?;
    // 第一段：ECB 解出 IV（Steam 的老规矩，与 steam-crypto 一致）
    let mut iv = aes::Block::default();
    iv.copy_from_slice(&input[..16]);
    cipher.decrypt_block(&mut iv);
    // 主体：CBC + 自动去 PKCS#7 填充
    let mut out = input[16..].to_vec();
    let dec = cbc::Decryptor::<Aes256>::new_from_slices(key, &iv)
        .map_err(|e| format!("分块解密失败：{e}"))?;
    let n = dec
        .decrypt_padded::<Pkcs7>(&mut out)
        .map_err(|e| format!("分块解密失败：{e}"))?
        .len();
    out.truncate(n);
    Ok(out)
}

/// SHA-1 十六进制摘要（小写 40 字符）。
fn sha1_hex_impl(data: &[u8]) -> String {
    use sha1::{Digest, Sha1};
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let digest = Sha1::digest(data);
    let mut s = String::with_capacity(40);
    for b in digest {
        s.push(HEX[(b >> 4) as usize] as char);
        s.push(HEX[(b & 0x0f) as usize] as char);
    }
    s
}

/// Steam 分块解密（N-API 入口）。
#[napi(catch_unwind)]
pub fn decrypt_chunk(input: Buffer, key: Buffer) -> napi::Result<Buffer> {
    let out = decrypt_chunk_impl(input.as_ref(), key.as_ref())
        .map_err(napi::Error::from_reason)?;
    Ok(Buffer::from(out))
}

/// SHA-1 摘要（N-API 入口，返回小写 hex）。
#[napi(catch_unwind)]
pub fn sha1_hex(data: Buffer) -> String {
    sha1_hex_impl(data.as_ref())
}


/// ZIP 导出用的增量 CRC32：语义与 src/zip.js 的 crc32Update 完全一致
/// （crc 是未取反的寄存器值，初值 0xffffffff；返回新的寄存器值）。
/// crc32fast 的 state 是标准 CRC（已取反）形态，所以进出一律异或 0xffffffff。
fn crc32_update_impl(crc: u32, data: &[u8]) -> u32 {
    let mut h = crc32fast::Hasher::new_with_initial(crc ^ 0xffff_ffff);
    h.update(data);
    h.finalize() ^ 0xffff_ffff
}

#[napi(catch_unwind)]
pub fn crc32_update(crc: u32, data: Buffer) -> u32 {
    crc32_update_impl(crc, data.as_ref())
}

/// 与 zip.js 的 crc32(buf) 等价（整块标准 CRC32）。
#[napi(catch_unwind)]
pub fn crc32(data: Buffer) -> u32 {
    crc32_update_impl(0xffff_ffff, data.as_ref()) ^ 0xffff_ffff
}

fn fetch_out_to_js(env: &Env, out: tlsfetch::FetchOut) -> napi::Result<JsObject> {
    let mut o = env.create_object()?;
    o.set_named_property("buf", Buffer::from(out.buf))?;
    let mut sock = env.create_object()?;
    sock.set_named_property("remoteAddress", out.remote_address)?;
    sock.set_named_property("localAddress", out.local_address)?;
    sock.set_named_property("remotePort", out.remote_port as u32)?;
    sock.set_named_property("cipher", out.cipher)?;
    sock.set_named_property("protocol", out.protocol)?;
    o.set_named_property("socket", sock)?;
    o.set_named_property("firstMs", out.first_ms)?;
    o.set_named_property("evts", out.evts)?;
    o.set_named_property("copyMs", out.copy_ms)?;
    Ok(o)
}

fn port_to_u16(port: u32) -> napi::Result<u16> {
    if port == 0 || port > u16::MAX as u32 {
        return Err(napi::Error::from_reason(format!("端口非法: {}", port)));
    }
    Ok(port as u16)
}

/// 同步 HTTPS GET（直连）：给一次性收包基准线程用，量的是「当前线程」的 CPU。
#[napi(catch_unwind)]
pub fn fetch_https_sync(
    env: Env,
    hostname: String,
    port: u32,
    path: String,
    vhost: String,
    timeout_ms: u32,
    family: u32,
) -> napi::Result<JsObject> {
    let port = port_to_u16(port)?;
    let out = tlsfetch::fetch_https(
        &hostname,
        port,
        &path,
        &vhost,
        timeout_ms as u64,
        family,
    )
    .map_err(napi::Error::from_reason)?;
    fetch_out_to_js(&env, out)
}

enum FetchEvent {
    Done(tlsfetch::FetchOut),
    Err(String),
}

/// 异步 HTTPS GET（独立 Rust 线程 + TSFN 回调，由 JS 侧包成 Promise）。
///
/// 不走 N-API AsyncTask：那会占用 libuv 线程池（默认 4 条，全进程 worker 共用），
/// 并发收包一多连 fs.write 都要排在后面。这里每次收包起一条独立 OS 线程，
/// TLS 配置与连接池全局共享。
#[napi(catch_unwind)]
pub fn fetch_https_start(
    hostname: String,
    port: u32,
    path: String,
    vhost: String,
    timeout_ms: u32,
    family: u32,
    callback: Function<'static>,
) -> napi::Result<()> {
    let port = port_to_u16(port)?;
    let tsfn = callback
        .build_threadsafe_function::<FetchEvent>()
        .build_callback(|ctx: ThreadsafeCallContext<FetchEvent>| {
            let env = ctx.env;
            match ctx.value {
                FetchEvent::Done(out) => {
                    let mut obj = fetch_out_to_js(&env, out)?;
                    obj.set_named_property("ok", true)?;
                    Ok(FnArgs {
                        data: (obj.into_unknown(),),
                    })
                }
                FetchEvent::Err(msg) => {
                    let mut obj = env.create_object()?;
                    obj.set_named_property("ok", false)?;
                    obj.set_named_property("error", msg)?;
                    Ok(FnArgs {
                        data: (obj.into_unknown(),),
                    })
                }
            }
        })?;
    // 用 Builder 而不是 spawn：线程创建失败要返回 JS 错误，不能直接 panic 穿过 FFI
    let spawned = std::thread::Builder::new()
        .name("wempkg-tls".to_string())
        .spawn(move || {
            let ev = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                tlsfetch::fetch_https(
                    &hostname,
                    port,
                    &path,
                    &vhost,
                    timeout_ms as u64,
                    family,
                )
            })) {
                Ok(Ok(out)) => FetchEvent::Done(out),
                Ok(Err(e)) => FetchEvent::Err(e),
                Err(_) => FetchEvent::Err("native TLS 收包内部错误".to_string()),
            };
            let _ = tsfn.call(ev, ThreadsafeFunctionCallMode::NonBlocking);
        });
    if let Err(e) = spawned {
        return Err(napi::Error::from_reason(format!("启动 TLS 收包线程失败: {}", e)));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zstd_raw_block_ok() {
        // 手工拼一个 zstd 帧（原始块 + 最后一块），与 test/run-tests.js 的 VZstd 用例一致。
        let raw = b"vzstd raw-block payload 0123456789";
        let mut frame = Vec::new();
        frame.extend_from_slice(&[0x28, 0xb5, 0x2f, 0xfd]); // magic
        frame.push(0x00); // 无内容长度 / 无字典 / 无校验
        frame.push(0x00); // 窗口 1 KB
        let bh: u32 = ((raw.len() as u32) << 3) | 1;
        frame.extend_from_slice(&bh.to_le_bytes()[..3]);
        frame.extend_from_slice(raw);
        let out = zstd_decode_impl(&frame, raw.len()).unwrap();
        assert_eq!(out, raw);
        assert!(zstd_decode_impl(&frame, raw.len() - 1).is_err());
    }

    #[test]
    fn lzma_hello_world() {
        // lzma-rust2 文档示例：b"Hello, world!" 的 .lzma(alone) 压缩数据
        let compressed: Vec<u8> = vec![
            93, 0, 0, 128, 0, 255, 255, 255, 255, 255, 255, 255, 255, 0, 36, 25, 73, 152, 111,
            22, 2, 140, 232, 230, 91, 177, 71, 198, 206, 183, 99, 255, 255, 60, 172, 0, 0,
        ];
        let out = lzma_decode_impl(&compressed, 13).unwrap();
        assert_eq!(out, b"Hello, world!");
    }

    #[test]
    fn lzma_wrong_size_rejected() {
        let compressed: Vec<u8> = vec![
            93, 0, 0, 128, 0, 255, 255, 255, 255, 255, 255, 255, 255, 0, 36, 25, 73, 152, 111,
            22, 2, 140, 232, 230, 91, 177, 71, 198, 206, 183, 99, 255, 255, 60, 172, 0, 0,
        ];
        assert!(lzma_decode_impl(&compressed, 12).is_err());
    }

    #[test]
    fn lzma_short_input_rejected() {
        assert!(lzma_decode_impl(b"short", 13).is_err());
    }

    fn hex(s: &str) -> Vec<u8> {
        let b = s.as_bytes();
        let mut out = Vec::with_capacity(b.len() / 2);
        for i in (0..b.len()).step_by(2) {
            out.push(u8::from_str_radix(std::str::from_utf8(&b[i..i + 2]).unwrap(), 16).unwrap());
        }
        out
    }

    /// 向量由 Node 的 crypto（aes-256-ecb 解 IV + aes-256-cbc/PKCS#7）生成：
    /// iv = 1032547698badcfe0123456789abcdef
    #[test]
    fn decrypt_matches_node_crypto_vector() {
        let key = hex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
        let ct = hex("578361bdd0b4b66095f9e987fe5b5a45dcee4daeada3b8e051a51c96552cb9c91f2a6ee9e14e2d14b7c3bc6305170c544e7f1ef08e3a49d54a956aa8e0cdd705");
        let want = hex("48656c6c6f2c20737465616d206368756e6b204145532d3235362d4342432120e4bda0e5a5bdefbc8ce58886e59d97");
        let got = decrypt_chunk_impl(&ct, &key).unwrap();
        assert_eq!(got, want);
    }

    #[test]
    fn decrypt_bad_padding_rejected() {
        let key = hex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
        let mut ct = hex("578361bdd0b4b66095f9e987fe5b5a45dcee4daeada3b8e051a51c96552cb9c91f2a6ee9e14e2d14b7c3bc6305170c544e7f1ef08e3a49d54a956aa8e0cdd705");
        let n = ct.len();
        ct[n - 1] ^= 0xff; // 破坏最后一段密文 → PKCS#7 去填充必定失败
        assert!(decrypt_chunk_impl(&ct, &key).is_err());
    }

    #[test]
    fn decrypt_bad_shape_rejected() {
        let key = hex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
        assert!(decrypt_chunk_impl(&[], &key).is_err());
        assert!(decrypt_chunk_impl(&[0u8; 64], &key[..31]).is_err());
        assert!(decrypt_chunk_impl(&[0u8; 47], &key).is_err());
        assert!(decrypt_chunk_impl(&[0u8; 16], &key).is_err());
    }

    #[test]
    fn sha1_known_vectors() {
        assert_eq!(sha1_hex_impl(b""), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
        assert_eq!(sha1_hex_impl(b"abc"), "a9993e364706816aba3e25717850c26c9cd0d89d");
        let want = hex("48656c6c6f2c20737465616d206368756e6b204145532d3235362d4342432120e4bda0e5a5bdefbc8ce58886e59d97");
        assert_eq!(sha1_hex_impl(&want), "3e22b07d22920bd2efcd10dc571fdd14ebe84bbf");
    }

    #[test]
    fn crc32_matches_standard_vector() {
        // "123456789" 的标准 CRC32 = 0xCBF43926；增量喂入必须与整块一致
        let data = b"123456789";
        let raw = crc32_update_impl(0xffff_ffff, data);
        assert_eq!(raw ^ 0xffff_ffff, 0xcbf4_3926);
        let mut raw2 = 0xffff_ffff;
        raw2 = crc32_update_impl(raw2, &data[..4]);
        raw2 = crc32_update_impl(raw2, &data[4..]);
        assert_eq!(raw2, raw);
        assert_eq!(crc32_update_impl(0xffff_ffff, b"") ^ 0xffff_ffff, 0);
    }
}
