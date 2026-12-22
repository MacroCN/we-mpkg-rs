//! we-mpkg 下载解码 native addon。
//!
//! 把 VZip(LZMA) / VZstd(zstd) 分块解码从 wasm 换成 native：
//!   - 省掉 wasm 边界拷贝与胶水开销；
//!   - 根治 nodejs-mobile 无 ICU 环境下 lzma-wasm 的 TextDecoder 兼容坑。
//!
//! JS 侧加载失败会自动回退 wasm / 内置 JS 实现，本 addon 是「增强」而非「必需」。

use std::io::Read;

use napi::bindgen_prelude::Buffer;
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
    let mut decoder = ruzstd::streaming_decoder::StreamingDecoder::new(data)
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
#[napi]
pub fn lzma_decompress(alone: Buffer, expected_size: u32) -> napi::Result<Buffer> {
    let out = lzma_decode_impl(alone.as_ref(), expected_size as usize)
        .map_err(napi::Error::from_reason)?;
    Ok(Buffer::from(out))
}

/// VZstd 单块 zstd 解码（N-API 入口）。
#[napi]
pub fn zstd_decompress(compressed: Buffer, expected_size: u32) -> napi::Result<Buffer> {
    let out = zstd_decode_impl(compressed.as_ref(), expected_size as usize)
        .map_err(napi::Error::from_reason)?;
    Ok(Buffer::from(out))
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
