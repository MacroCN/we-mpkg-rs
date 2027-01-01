//! we-mpkg 下载解码原生核心。
//!
//! 进程隔离后只作为独立可执行文件 `rust-decode` 的库使用：不再编译 N-API addon，
//! 也不再被 Node 主进程 dlopen。所有调用经 stdin/stdout 二进制帧协议与子进程通信，
//! 原生侧 panic / 越界 / 分配失败只终止子进程，由 JS 侧回退 wasm/JS。
//!
//! 把 VZip(LZMA) / VZstd(zstd) 分块解码从 wasm 换成 native：
//!   - 省掉 wasm 边界拷贝与胶水开销；
//!   - 根治 nodejs-mobile 无 ICU 环境下 lzma-wasm 的 TextDecoder 兼容坑。

pub mod tlsfetch;

use std::io::Read;

use aes::cipher::{block_padding::Pkcs7, BlockCipherDecrypt, BlockModeDecrypt, KeyInit, KeyIvInit};
use aes::Aes256;

/// 单块解压长度上限（与 src/vzip.js / src/vzstd.js 一致）
const MAX_CHUNK: usize = 64 * 1024 * 1024;
/// LZMA 解码内存上限：512 MiB，与 JS 侧 lzma-wasm 的 memLimit 对齐（单位 KiB）
const LZMA_MEM_LIMIT_KIB: u32 = 512 * 1024;

/// VZip 单块 LZMA 解码核心（纯 Rust，可单测）。
/// 输入是 .lzma("alone") 格式：5 字节属性 + 8 字节未压缩长度 + 压缩流。
pub fn lzma_decode(data: &[u8], expected_size: usize) -> Result<Vec<u8>, String> {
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
pub fn zstd_decode(data: &[u8], expected_size: usize) -> Result<Vec<u8>, String> {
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

/// Steam 分块解密核心（纯 Rust，可单测）。
///
/// 与 JS 侧 src/steamdecrypt.js 逐字节一致：
///   - 前 16 字节是 IV，用 AES-256-ECB（无填充）解出来；
///   - 主体是 AES-256-CBC + PKCS#7 填充，解完去填充。
pub fn decrypt_chunk(input: &[u8], key: &[u8]) -> Result<Vec<u8>, String> {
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
pub fn sha1_hex(data: &[u8]) -> String {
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

/// ZIP 导出用的增量 CRC32：语义与 src/zip.js 的 crc32Update 完全一致
/// （crc 是未取反的寄存器值，初值 0xffffffff；返回新的寄存器值）。
/// crc32fast 的 state 是标准 CRC（已取反）形态，所以进出一律异或 0xffffffff。
pub fn crc32_update(crc: u32, data: &[u8]) -> u32 {
    let mut h = crc32fast::Hasher::new_with_initial(crc ^ 0xffff_ffff);
    h.update(data);
    h.finalize() ^ 0xffff_ffff
}

/// 与 zip.js 的 crc32(buf) 等价（整块标准 CRC32）。
pub fn crc32(data: &[u8]) -> u32 {
    crc32_update(0xffff_ffff, data) ^ 0xffff_ffff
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
        let out = zstd_decode(&frame, raw.len()).unwrap();
        assert_eq!(out, raw);
        assert!(zstd_decode(&frame, raw.len() - 1).is_err());
    }

    #[test]
    fn lzma_hello_world() {
        // lzma-rust2 文档示例：b"Hello, world!" 的 .lzma(alone) 压缩数据
        let compressed: Vec<u8> = vec![
            93, 0, 0, 128, 0, 255, 255, 255, 255, 255, 255, 255, 255, 0, 36, 25, 73, 152, 111,
            22, 2, 140, 232, 230, 91, 177, 71, 198, 206, 183, 99, 255, 255, 60, 172, 0, 0,
        ];
        let out = lzma_decode(&compressed, 13).unwrap();
        assert_eq!(out, b"Hello, world!");
    }

    #[test]
    fn lzma_wrong_size_rejected() {
        let compressed: Vec<u8> = vec![
            93, 0, 0, 128, 0, 255, 255, 255, 255, 255, 255, 255, 255, 0, 36, 25, 73, 152, 111,
            22, 2, 140, 232, 230, 91, 177, 71, 198, 206, 183, 99, 255, 255, 60, 172, 0, 0,
        ];
        assert!(lzma_decode(&compressed, 12).is_err());
    }

    #[test]
    fn lzma_short_input_rejected() {
        assert!(lzma_decode(b"short", 13).is_err());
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
        let got = decrypt_chunk(&ct, &key).unwrap();
        assert_eq!(got, want);
    }

    #[test]
    fn decrypt_bad_padding_rejected() {
        let key = hex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
        let mut ct = hex("578361bdd0b4b66095f9e987fe5b5a45dcee4daeada3b8e051a51c96552cb9c91f2a6ee9e14e2d14b7c3bc6305170c544e7f1ef08e3a49d54a956aa8e0cdd705");
        let n = ct.len();
        ct[n - 1] ^= 0xff; // 破坏最后一段密文 → PKCS#7 去填充必定失败
        assert!(decrypt_chunk(&ct, &key).is_err());
    }

    #[test]
    fn decrypt_bad_shape_rejected() {
        let key = hex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
        assert!(decrypt_chunk(&[], &key).is_err());
        assert!(decrypt_chunk(&[0u8; 64], &key[..31]).is_err());
        assert!(decrypt_chunk(&[0u8; 47], &key).is_err());
        assert!(decrypt_chunk(&[0u8; 16], &key).is_err());
    }

    #[test]
    fn sha1_known_vectors() {
        assert_eq!(sha1_hex(b""), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
        assert_eq!(sha1_hex(b"abc"), "a9993e364706816aba3e25717850c26c9cd0d89d");
        let want = hex("48656c6c6f2c20737465616d206368756e6b204145532d3235362d4342432120e4bda0e5a5bdefbc8ce58886e59d97");
        assert_eq!(sha1_hex(&want), "3e22b07d22920bd2efcd10dc571fdd14ebe84bbf");
    }

    #[test]
    fn crc32_matches_standard_vector() {
        // "123456789" 的标准 CRC32 = 0xCBF43926；增量喂入必须与整块一致
        let data = b"123456789";
        let raw = crc32_update(0xffff_ffff, data);
        assert_eq!(raw ^ 0xffff_ffff, 0xcbf4_3926);
        let mut raw2 = 0xffff_ffff;
        raw2 = crc32_update(raw2, &data[..4]);
        raw2 = crc32_update(raw2, &data[4..]);
        assert_eq!(raw2, raw);
        assert_eq!(crc32_update(0xffff_ffff, b"") ^ 0xffff_ffff, 0);
    }
}
