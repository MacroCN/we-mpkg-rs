//! rust-tex 的 N-API addon（librusttex.so）。
//!
//! 与 CLI（src/main.rs）共用同一套模块；JS 侧优先 dlopen 本 addon 直接传内存缓冲，
//! 不再每次调用 spawn 子进程 + 临时文件中转。CLI 保留给桌面调试/旧环境兜底。

mod dxt;
mod inflate;
mod jpeg;
mod lz4;
mod pkg;
mod png;
mod tex;

use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

use napi::bindgen_prelude::{AsyncTask, Buffer};
use napi::{Env, JsObject, Task};
use napi_derive::napi;

fn err<T>(msg: impl Into<String>) -> napi::Result<T> {
    Err(napi::Error::from_reason(msg.into()))
}

#[napi(catch_unwind)]
pub fn addon_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[napi(catch_unwind)]
pub fn dxt_decode(data: Buffer, fmt_name: String, width: u32, height: u32) -> napi::Result<Buffer> {
    let fmt = match dxt::Format::parse(&fmt_name) {
        Some(f) => f,
        None => return err(format!("不支持的 DXT 格式: {}", fmt_name)),
    };
    match dxt::decode(data.as_ref(), fmt, width as usize, height as usize) {
        Ok(v) => Ok(Buffer::from(v)),
        Err(e) => err(e),
    }
}

#[napi(catch_unwind)]
pub fn lz4_compress(data: Buffer) -> Buffer {
    Buffer::from(lz4::compress(data.as_ref()))
}

#[napi(catch_unwind)]
pub fn lz4_decompress(data: Buffer, expected_size: u32) -> napi::Result<Buffer> {
    match lz4::decompress(data.as_ref(), expected_size as usize) {
        Ok(v) => Ok(Buffer::from(v)),
        Err(e) => err(e),
    }
}

#[napi(catch_unwind)]
pub fn png_decode(data: Buffer, width: u32, height: u32) -> napi::Result<Buffer> {
    let need = (width as usize).saturating_mul(height as usize).saturating_mul(4);
    if need == 0 || need > 512 * 1024 * 1024 {
        return err("PNG 解码尺寸异常");
    }
    match png::decode(data.as_ref(), 512 * 1024 * 1024) {
        Ok(p) => {
            if p.width.saturating_mul(p.height).saturating_mul(4) != need || p.data.len() != need {
                return err(format!(
                    "png-decode 输出长度 {} != 期望 {}",
                    p.data.len(),
                    need
                ));
            }
            Ok(Buffer::from(p.data))
        }
        Err(e) => err(e),
    }
}

#[napi(catch_unwind)]
pub fn jpeg_decode(env: Env, data: Buffer) -> napi::Result<JsObject> {
    let p = jpeg::decode(data.as_ref()).map_err(napi::Error::from_reason)?;
    let mut o = env.create_object()?;
    o.set_named_property("width", p.width as u32)?;
    o.set_named_property("height", p.height as u32)?;
    o.set_named_property("data", Buffer::from(p.data))?;
    Ok(o)
}

#[napi(catch_unwind)]
pub fn tex_convert(env: Env, data: Buffer, scale: f64, frames_tail: bool) -> napi::Result<JsObject> {
    if !(scale > 0.0) {
        return err(format!("--scale 非法: {}", scale));
    }
    let res = tex::convert(
        data.as_ref(),
        &tex::ConvertOpts {
            scale,
            frames_tail,
        },
    )
    .map_err(napi::Error::from_reason)?;
    let mut o = env.create_object()?;
    o.set_named_property("bytes", Buffer::from(res.bytes))?;
    o.set_named_property("width", res.width as u32)?;
    o.set_named_property("height", res.height as u32)?;
    o.set_named_property("downsampled", res.downsampled)?;
    o.set_named_property("verified", res.verified)?;
    Ok(o)
}

enum BatchOutcome {
    Ok {
        verified: bool,
        width: usize,
        height: usize,
        downsampled: bool,
        in_bytes: usize,
        out_bytes: usize,
    },
    Err(String),
}

/// 批量纹理转换（与 CLI 的 tex-batch 同一实现；输入/输出走路径，不再需要 job 文件与子进程）
#[napi(catch_unwind)]
#[allow(clippy::too_many_arguments)]
pub fn tex_convert_batch(
    env: Env,
    scales: Vec<f64>,
    frames_tail: Vec<bool>,
    in_paths: Vec<String>,
    out_paths: Vec<String>,
    threads: Option<u32>,
) -> napi::Result<JsObject> {
    let n = in_paths.len();
    if scales.len() != n || frames_tail.len() != n || out_paths.len() != n {
        return err("tex-batch 参数长度不一致");
    }
    let explicit_threads = threads.map(|t| t as usize).filter(|t| *t > 0);
    let mut nthreads = explicit_threads
        .unwrap_or_else(|| std::thread::available_parallelism().map(|x| x.get()).unwrap_or(1))
        .min(16);
    if explicit_threads.is_none() && n > 0 {
        let est_max: usize = in_paths
            .iter()
            .map(|p| fs::metadata(p).map(|m| m.len() as usize).unwrap_or(0))
            .max()
            .unwrap_or(0)
            .saturating_mul(4)
            .saturating_add(8 << 20);
        let budget_mb: usize = std::env::var("WE_TEX_MEM_BUDGET_MB")
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
            .filter(|v| *v > 0)
            .unwrap_or(256);
        let budget = budget_mb << 20;
        if est_max > 0 {
            nthreads = nthreads.min((budget / est_max).max(1));
        }
    }
    let outcomes: Mutex<Vec<Option<BatchOutcome>>> = Mutex::new((0..n).map(|_| None).collect());
    let counter = AtomicUsize::new(0);
    let outcomes_ref = &outcomes;
    let counter_ref = &counter;
    let scales_ref = &scales;
    let frames_ref = &frames_tail;
    let in_ref = &in_paths;
    let out_ref = &out_paths;
    std::thread::scope(|scope| {
        for _ in 0..nthreads.min(n.max(1)) {
            scope.spawn(move || loop {
                let i = counter_ref.fetch_add(1, Ordering::Relaxed);
                if i >= n {
                    break;
                }
                let outcome = match fs::read(&in_ref[i]) {
                    Err(e) => BatchOutcome::Err(format!("读文件失败: {}", e)),
                    Ok(data) => {
                        match tex::convert(
                            &data,
                            &tex::ConvertOpts {
                                scale: scales_ref[i],
                                frames_tail: frames_ref[i],
                            },
                        ) {
                            Ok(res) => match fs::write(&out_ref[i], &res.bytes) {
                                Err(e) => BatchOutcome::Err(format!("写文件失败: {}", e)),
                                Ok(_) => BatchOutcome::Ok {
                                    verified: res.verified,
                                    width: res.width,
                                    height: res.height,
                                    downsampled: res.downsampled,
                                    in_bytes: data.len(),
                                    out_bytes: res.bytes.len(),
                                },
                            },
                            Err(e) => BatchOutcome::Err(e),
                        }
                    }
                };
                outcomes_ref.lock().unwrap()[i] = Some(outcome);
            });
        }
    });
    let items = outcomes.into_inner().unwrap();
    let mut arr = env.create_array_with_length(n)?;
    for (i, item) in items.into_iter().enumerate() {
        let mut o = env.create_object()?;
        match item.unwrap_or(BatchOutcome::Err("未处理".to_string())) {
            BatchOutcome::Ok {
                verified,
                width,
                height,
                downsampled,
                in_bytes,
                out_bytes,
            } => {
                o.set_named_property("ok", true)?;
                o.set_named_property("verified", verified)?;
                o.set_named_property("width", width as u32)?;
                o.set_named_property("height", height as u32)?;
                o.set_named_property("downsampled", downsampled)?;
                o.set_named_property("inBytes", in_bytes as f64)?;
                o.set_named_property("outBytes", out_bytes as f64)?;
            }
            BatchOutcome::Err(e) => {
                o.set_named_property("ok", false)?;
                o.set_named_property("error", e)?;
            }
        }
        arr.set_element(i as u32, o)?;
    }
    Ok(arr)
}

#[napi(catch_unwind)]
pub fn pkg_list(env: Env, file: String) -> napi::Result<JsObject> {
    let mut f = fs::File::open(&file).map_err(|e| napi::Error::from_reason(format!("读文件失败 {}: {}", file, e)))?;
    let parsed = pkg::parse_header(&mut f).map_err(napi::Error::from_reason)?;
    let mut entries = env.create_array_with_length(parsed.entries.len())?;
    for (i, e) in parsed.entries.iter().enumerate() {
        let mut o = env.create_object()?;
        o.set_named_property("path", e.path.clone())?;
        o.set_named_property("offset", e.offset as f64)?;
        o.set_named_property("length", e.length as f64)?;
        entries.set_element(i as u32, o)?;
    }
    let mut out = env.create_object()?;
    out.set_named_property("magic", parsed.magic.clone())?;
    out.set_named_property("entryCount", parsed.entries.len() as u32)?;
    out.set_named_property("dataStart", parsed.data_start as f64)?;
    out.set_named_property("entries", entries)?;
    Ok(out)
}

#[napi(catch_unwind)]
pub fn pkg_pack(env: Env, dir: String, output: String, magic: String) -> napi::Result<JsObject> {
    let root = Path::new(&dir);
    let paths = pkg::walk_dir(root).map_err(napi::Error::from_reason)?;
    let mut writer = pkg::Writer::create(&output, &magic, &paths).map_err(napi::Error::from_reason)?;
    let mut lengths: Vec<u64> = Vec::with_capacity(paths.len());
    let mut in_bytes = 0u64;
    for rel in &paths {
        let abs = pkg::safe_join(root, rel).map_err(napi::Error::from_reason)?;
        let data = fs::read(&abs).map_err(|e| napi::Error::from_reason(format!("读文件失败 {}: {}", abs.display(), e)))?;
        in_bytes += data.len() as u64;
        writer.append(&data).map_err(napi::Error::from_reason)?;
        lengths.push(data.len() as u64);
    }
    let data_bytes = writer.finish(&lengths).map_err(napi::Error::from_reason)?;
    let mut list = env.create_array_with_length(paths.len())?;
    for (i, (p, l)) in paths.iter().zip(lengths.iter()).enumerate() {
        let mut o = env.create_object()?;
        o.set_named_property("path", p.clone())?;
        o.set_named_property("size", *l as f64)?;
        list.set_element(i as u32, o)?;
    }
    let mut out = env.create_object()?;
    out.set_named_property("magic", magic)?;
    out.set_named_property("entries", paths.len() as u32)?;
    out.set_named_property("inBytes", in_bytes as f64)?;
    out.set_named_property("dataBytes", data_bytes as f64)?;
    out.set_named_property("list", list)?;
    Ok(out)
}

#[napi(catch_unwind)]
pub fn pkg_extract(env: Env, file: String, out_dir: String) -> napi::Result<JsObject> {
    let mut input = fs::File::open(&file).map_err(|e| napi::Error::from_reason(format!("读文件失败 {}: {}", file, e)))?;
    let parsed = pkg::parse_header(&mut input).map_err(napi::Error::from_reason)?;
    let out_root = Path::new(&out_dir);
    fs::create_dir_all(out_root).map_err(|e| napi::Error::from_reason(format!("创建目录失败 {}: {}", out_dir, e)))?;
    let mut written = 0usize;
    let mut bytes = 0u64;
    for (idx, entry) in parsed.entries.iter().enumerate() {
        let dest = pkg::safe_join(out_root, &entry.path).map_err(napi::Error::from_reason)?;
        let data = pkg::read_entry(&mut input, &parsed, idx).map_err(napi::Error::from_reason)?;
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|e| napi::Error::from_reason(format!("创建目录失败 {}: {}", parent.display(), e)))?;
        }
        fs::write(&dest, &data).map_err(|e| napi::Error::from_reason(format!("写文件失败 {}: {}", dest.display(), e)))?;
        written += 1;
        bytes += data.len() as u64;
    }
    let mut out = env.create_object()?;
    out.set_named_property("magic", parsed.magic)?;
    out.set_named_property("entries", written as u32)?;
    out.set_named_property("bytes", bytes as f64)?;
    Ok(out)
}

fn pkg_read_impl(file: &str, index: u32) -> napi::Result<Buffer> {
    let mut input = fs::File::open(file).map_err(|e| napi::Error::from_reason(format!("读文件失败 {}: {}", file, e)))?;
    let parsed = pkg::parse_header(&mut input).map_err(napi::Error::from_reason)?;
    let idx = index as usize;
    if idx >= parsed.entries.len() {
        return err(format!("--index 非法或越界: {}", index));
    }
    let data = pkg::read_entry(&mut input, &parsed, idx).map_err(napi::Error::from_reason)?;
    Ok(Buffer::from(data))
}


fn pkg_extract_impl(file: &str, out_dir: &str) -> Result<(pkg::Pkg, u64), String> {
    let mut input = fs::File::open(file).map_err(|e| format!("读文件失败 {}: {}", file, e))?;
    let parsed = pkg::parse_header(&mut input)?;
    let out_root = Path::new(out_dir);
    fs::create_dir_all(out_root).map_err(|e| format!("创建目录失败 {}: {}", out_dir, e))?;
    let mut bytes = 0u64;
    for (idx, entry) in parsed.entries.iter().enumerate() {
        let dest = pkg::safe_join(out_root, &entry.path)?;
        let data = pkg::read_entry(&mut input, &parsed, idx)?;
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建目录失败 {}: {}", parent.display(), e))?;
        }
        fs::write(&dest, &data).map_err(|e| format!("写文件失败 {}: {}", dest.display(), e))?;
        bytes += data.len() as u64;
    }
    Ok((parsed, bytes))
}

pub struct ExtractOut {
    magic: String,
    entries: Vec<(String, u64)>,
    bytes: u64,
    out_dir: String,
}

pub struct PkgExtractTask {
    file: String,
    out_dir: String,
}

impl Task for PkgExtractTask {
    type Output = ExtractOut;
    type JsValue = JsObject;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        // AsyncTask 的 compute 跑在 libuv 线程池的 C 回调里：panic 必须在这里转成 JS 错误，
        // 不能让 unwind 穿过 FFI 变成进程 abort
        let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            pkg_extract_impl(&self.file, &self.out_dir)
        }));
        match res {
            Ok(Ok((parsed, bytes))) => Ok(ExtractOut {
                magic: parsed.magic,
                entries: parsed.entries.iter().map(|e| (e.path.clone(), e.length)).collect(),
                bytes,
                out_dir: self.out_dir.clone(),
            }),
            Ok(Err(e)) => Err(napi::Error::from_reason(e)),
            Err(_) => Err(napi::Error::from_reason("容器解包内部错误")),
        }
    }

    fn resolve(&mut self, env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        let mut entries = env.create_array_with_length(output.entries.len())?;
        for (i, (p, l)) in output.entries.iter().enumerate() {
            let mut o = env.create_object()?;
            o.set_named_property("path", p.clone())?;
            o.set_named_property("length", *l as f64)?;
            entries.set_element(i as u32, o)?;
        }
        let mut out = env.create_object()?;
        out.set_named_property("magic", output.magic)?;
        out.set_named_property("entryCount", output.entries.len() as u32)?;
        out.set_named_property("bytes", output.bytes as f64)?;
        out.set_named_property("outDir", output.out_dir)?;
        out.set_named_property("entries", entries)?;
        Ok(out)
    }
}

/// 异步容器解包（libuv 线程池）：供主线程 raw 导出用，避免阻塞事件循环
#[napi(catch_unwind)]
pub fn pkg_extract_async(file: String, out_dir: String) -> AsyncTask<PkgExtractTask> {
    AsyncTask::new(PkgExtractTask { file, out_dir })
}

#[napi(catch_unwind)]
pub fn pkg_read_index(file: String, index: u32) -> napi::Result<Buffer> {
    pkg_read_impl(&file, index)
}

#[napi(catch_unwind)]
pub fn pkg_read_path(file: String, rel_path: String) -> napi::Result<Buffer> {
    let mut input = fs::File::open(&file).map_err(|e| napi::Error::from_reason(format!("读文件失败 {}: {}", file, e)))?;
    let parsed = pkg::parse_header(&mut input).map_err(napi::Error::from_reason)?;
    let want = pkg::normalize_path(&rel_path);
    let idx = parsed
        .entries
        .iter()
        .position(|e| pkg::normalize_path(&e.path) == want)
        .ok_or_else(|| napi::Error::from_reason(format!("容器里没有条目: {}", rel_path)))?;
    let data = pkg::read_entry(&mut input, &parsed, idx).map_err(napi::Error::from_reason)?;
    Ok(Buffer::from(data))
}

#[napi(catch_unwind)]
pub fn pkg_convert(
    env: Env,
    in_file: String,
    out_file: String,
    magic: String,
    scale: f64,
    frames_tail: bool,
    keep_on_error: bool,
) -> napi::Result<JsObject> {
    if !(0.05..=1.0).contains(&scale) {
        return err(format!("--scale 超出范围（0.05~1.0）: {}", scale));
    }
    let mut input = fs::File::open(&in_file).map_err(|e| napi::Error::from_reason(format!("读文件失败 {}: {}", in_file, e)))?;
    let parsed = pkg::parse_header(&mut input).map_err(napi::Error::from_reason)?;
    let paths: Vec<String> = parsed.entries.iter().map(|e| e.path.clone()).collect();
    let mut writer = pkg::Writer::create(&out_file, &magic, &paths).map_err(napi::Error::from_reason)?;
    let mut lengths: Vec<u64> = Vec::with_capacity(paths.len());
    let mut tex_total = 0usize;
    let mut tex_ok = 0usize;
    let mut tex_failed: Vec<(String, String)> = Vec::new();
    let mut in_bytes = 0u64;
    for (idx, entry) in parsed.entries.iter().enumerate() {
        let data = pkg::read_entry(&mut input, &parsed, idx).map_err(napi::Error::from_reason)?;
        in_bytes += data.len() as u64;
        let is_tex = entry.path.to_ascii_lowercase().ends_with(".tex");
        let out_bytes: Vec<u8> = if is_tex {
            tex_total += 1;
            match tex::convert(&data, &tex::ConvertOpts { scale, frames_tail }) {
                Ok(c) => {
                    tex_ok += 1;
                    c.bytes
                }
                Err(e) => {
                    if keep_on_error {
                        tex_failed.push((entry.path.clone(), e));
                        data
                    } else {
                        return err(format!("纹理转换失败 {}: {}", entry.path, e));
                    }
                }
            }
        } else {
            data
        };
        writer.append(&out_bytes).map_err(napi::Error::from_reason)?;
        lengths.push(out_bytes.len() as u64);
    }
    let out_bytes = writer.finish(&lengths).map_err(napi::Error::from_reason)?;
    let mut failed = env.create_array_with_length(tex_failed.len())?;
    for (i, (p, e)) in tex_failed.iter().enumerate() {
        let mut o = env.create_object()?;
        o.set_named_property("path", p.clone())?;
        o.set_named_property("error", e.clone())?;
        failed.set_element(i as u32, o)?;
    }
    let mut out = env.create_object()?;
    out.set_named_property("magic", magic)?;
    out.set_named_property("entries", lengths.len() as u32)?;
    out.set_named_property("texTotal", tex_total as u32)?;
    out.set_named_property("texConverted", tex_ok as u32)?;
    out.set_named_property("texFailed", tex_failed.len() as u32)?;
    out.set_named_property("inBytes", in_bytes as f64)?;
    out.set_named_property("dataBytes", out_bytes as f64)?;
    out.set_named_property("failed", failed)?;
    Ok(out)
}
