// SPDX-License-Identifier: MIT
// Copyright (c) 2026 MacroCN
//
// Wallpaper Engine 容器（.pkg / .mpkg）读写。
//
// 结构（桌面 PKGV0024 与手机 PKGM0020 完全一致，只有 magic 不同）：
//   [i32 长度][magic]
//   [i32 条目数]
//   N × ([i32 路径长度][路径][i32 offset][i32 length])   offset 相对数据区起点
//   [数据区]
//
// 关键点：按条目流式读写。一条几 GB 的参考包不能整个读进内存，
// 所以只把目录读进来，条目数据按需 seek 读、按需写。
// 与 JS 侧 src/pkgformat.js 的 readSizedString / buildPkg 逐字节对齐。

use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};

pub const MAGIC_MOBILE: &str = "PKGM0020";

/// 单条路径长度上限，与 JS 侧一致（超过就认为不是 PKG）
const MAX_STRING: i32 = 8192;
/// 条目数上限，与 JS 侧一致
const MAX_ENTRIES: i32 = 200_000;
/// 目录里所有路径的字节总和上限（防构造包用 20 万条 × 8KB 路径把内存撑到 GB 级）
const MAX_TOTAL_PATH_BYTES: u64 = 32 * 1024 * 1024;

pub struct Entry {
    pub path: String,
    pub offset: u64,
    pub length: u64,
}

pub struct Pkg {
    pub magic: String,
    pub data_start: u64,
    pub entries: Vec<Entry>,
}

pub fn valid_magic(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 8
        && b[0] == b'P'
        && b[1] == b'K'
        && b[2] == b'G'
        && (b[3] == b'V' || b[3] == b'M')
        && b[4..].iter().all(|c| c.is_ascii_digit())
}

/// 统一用正斜杠、去掉前导斜杠（与 JS normalizeEntryPath 一致）
pub fn normalize_path(p: &str) -> String {
    let p = p.replace('\\', "/");
    p.trim_start_matches('/').to_string()
}

/// 顺序读出「长度 + 字符串」，返回 (字符串, 读到哪里)
fn read_sized_string(f: &mut File, at: u64) -> Result<(String, u64), String> {
    let len_bytes = read_range(f, at, 4)?;
    let len = i32::from_le_bytes([len_bytes[0], len_bytes[1], len_bytes[2], len_bytes[3]]);
    if !(0..=MAX_STRING).contains(&len) {
        return Err(format!(
            "非法的字符串长度 {}（offset={}），可能不是 PKG/MPKG 文件",
            len, at
        ));
    }
    let start = at + 4;
    let bytes = read_range(f, start, len as u64)?;
    let s = String::from_utf8(bytes).map_err(|e| format!("路径不是合法 UTF-8（offset={}）: {}", start, e))?;
    Ok((s, start + len as u64))
}

fn checked_path_bytes(total: u64, add: usize) -> Result<u64, String> {
    let next = total
        .checked_add(add as u64)
        .ok_or_else(|| "容器目录路径总大小溢出".to_string())?;
    if next > MAX_TOTAL_PATH_BYTES {
        return Err(format!(
            "容器目录路径总大小超过上限（{} 字节）",
            MAX_TOTAL_PATH_BYTES
        ));
    }
    Ok(next)
}

fn read_range(f: &mut File, at: u64, len: u64) -> Result<Vec<u8>, String> {
    f.seek(SeekFrom::Start(at)).map_err(|e| format!("seek 失败: {}", e))?;
    let mut out = vec![0u8; len as usize];
    f.read_exact(&mut out).map_err(|e| format!("读取容器头部越界（offset={} 长度={}）: {}", at, len, e))?;
    Ok(out)
}

/// 只解析目录（不读条目数据），内存只跟目录大小有关
pub fn parse_header(f: &mut File) -> Result<Pkg, String> {
    let (magic, mut at) = read_sized_string(f, 0)?;
    if !valid_magic(&magic) {
        return Err(format!("不认识的容器 magic: \"{}\"", magic));
    }
    let count_bytes = read_range(f, at, 4)?;
    let count = i32::from_le_bytes([count_bytes[0], count_bytes[1], count_bytes[2], count_bytes[3]]);
    at += 4;
    if !(0..=MAX_ENTRIES).contains(&count) {
        return Err(format!("条目数异常: {}", count));
    }
    let mut entries = Vec::with_capacity(count as usize);
    let mut path_bytes = 0u64;
    for _ in 0..count {
        let (path, next) = read_sized_string(f, at)?;
        path_bytes = checked_path_bytes(path_bytes, path.len())?;
        at = next;
        let tail = read_range(f, at, 8)?;
        let off = i32::from_le_bytes([tail[0], tail[1], tail[2], tail[3]]);
        let len = i32::from_le_bytes([tail[4], tail[5], tail[6], tail[7]]);
        if off < 0 || len < 0 {
            return Err(format!("条目 {} 的 offset/length 非法", path));
        }
        entries.push(Entry { path, offset: off as u64, length: len as u64 });
        at += 8;
    }
    Ok(Pkg { magic, data_start: at, entries })
}

/// 读某个条目的完整数据（按需 seek，不整包读入）
pub fn read_entry(f: &mut File, pkg: &Pkg, idx: usize) -> Result<Vec<u8>, String> {
    let e = &pkg.entries[idx];
    let file_size = f.metadata().map_err(|e| format!("取文件大小失败: {}", e))?.len();
    let abs = pkg.data_start + e.offset;
    if abs + e.length > file_size {
        return Err(format!(
            "条目 {} 数据越界（需要 {} 字节，实际 {}）",
            e.path,
            abs + e.length,
            file_size
        ));
    }
    read_range(f, abs, e.length)
}

/// 流式写一个容器：目录先按 0 占位写出，数据逐条 append，
/// 最后把 offset/length 回填（seek 到字段位置改 8 字节）。
/// 这样内存只跟单条有关，几 GB 的包也不会整包进内存。
pub struct Writer {
    out: File,
    /// 每个条目的 (offset 字段位置, length 字段位置)
    fields: Vec<(u64, u64)>,
    data_len: u64,
}

impl Writer {
    /// 按路径表建输出文件并写出目录占位（offset/length 先写 0）
    pub fn create(path: &str, magic: &str, paths: &[String]) -> Result<Writer, String> {
        if !valid_magic(magic) {
            return Err(format!("非法 magic: {}", magic));
        }
        if paths.len() > MAX_ENTRIES as usize {
            return Err(format!("条目数异常: {}", paths.len()));
        }
        let mut out = File::create(path).map_err(|e| format!("创建输出失败 {}: {}", path, e))?;
        write_sized_string(&mut out, magic)?;
        write_i32(&mut out, paths.len() as i32)?;
        let mut fields = Vec::with_capacity(paths.len());
        for path in paths {
            write_sized_string(&mut out, &normalize_path(path))?;
            let pos = out.stream_position().map_err(|e| format!("取写入位置失败: {}", e))?;
            fields.push((pos, pos + 4));
            write_i32(&mut out, 0)?;
            write_i32(&mut out, 0)?;
        }
        Ok(Writer { out, fields, data_len: 0 })
    }

    /// 追加一条数据，返回它的相对 offset
    pub fn append(&mut self, bytes: &[u8]) -> Result<u64, String> {
        let off = self.data_len;
        // 头部 offset/length 是 i32：在累计阶段就拦住，别等 2GiB+ 数据全写完
        // 才发现回填不了（finish 里还有一道 try_from 兜底）。
        let next = off.saturating_add(bytes.len() as u64);
        if next > i32::MAX as u64 {
            return Err(format!(
                "容器超过 2GiB（已写 {} 字节，本条 {} 字节），当前 .pkg 头部用 32 位 offset，装不下更大的容器。\
                 请把画质档位调低，或换一条更短的视频后重试",
                off,
                bytes.len()
            ));
        }
        self.out.write_all(bytes).map_err(|e| format!("写输出失败: {}", e))?;
        self.data_len = next;
        Ok(off)
    }

    /// 回填第 idx 条的 offset/length 并收尾
    pub fn finish(mut self, lengths: &[u64]) -> Result<u64, String> {
        if lengths.len() != self.fields.len() {
            return Err(format!(
                "条目数不一致：目录 {} 条，实际写入 {} 条",
                self.fields.len(),
                lengths.len()
            ));
        }
        self.out.flush().map_err(|e| format!("flush 失败: {}", e))?;
        // 头部 offset/length 是 i32：超过 2GiB 时 `as i32` 会静默截断成负数，
        // 产出的包在读取端表现为「坏包」，但构建阶段一点报错都没有。
        // 这里显式失败，宁可打包失败也不要把坏包送到手机。
        let mut off = 0u64;
        for (i, len) in lengths.iter().enumerate() {
            let (off_pos, len_pos) = self.fields[i];
            let off_i = i32::try_from(off).map_err(|_| {
                format!("容器超过 2GiB（第 {} 条 offset={}），当前 .pkg 头部用 32 位 offset，装不下更大的容器", i, off)
            })?;
            let len_i = i32::try_from(*len).map_err(|_| {
                format!("单条目超过 2GiB（第 {} 条 length={}），请换更短的视频或降低画质档位后重试", i, len)
            })?;
            self.out.seek(SeekFrom::Start(off_pos)).map_err(|e| format!("seek 失败: {}", e))?;
            write_i32(&mut self.out, off_i)?;
            self.out.seek(SeekFrom::Start(len_pos)).map_err(|e| format!("seek 失败: {}", e))?;
            write_i32(&mut self.out, len_i)?;
            off += *len;
        }
        Ok(self.data_len)
    }
}

fn write_sized_string(out: &mut File, s: &str) -> Result<(), String> {
    let bytes = s.as_bytes();
    write_i32(out, bytes.len() as i32)?;
    out.write_all(bytes).map_err(|e| format!("写路径失败: {}", e))
}

fn write_i32(out: &mut File, v: i32) -> Result<(), String> {
    out.write_all(&v.to_le_bytes()).map_err(|e| format!("写头部失败: {}", e))
}

/// 递归收集目录下的文件（相对路径，正斜杠）
pub fn walk_dir(root: &std::path::Path) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    fn go(base: &std::path::Path, dir: &std::path::Path, out: &mut Vec<String>) -> Result<(), String> {
        let rd = std::fs::read_dir(dir).map_err(|e| format!("读目录失败 {}: {}", dir.display(), e))?;
        for ent in rd {
            let ent = ent.map_err(|e| format!("读目录项失败: {}", e))?;
            let path = ent.path();
            if path.is_dir() {
                go(base, &path, out)?;
            } else {
                let rel = path
                    .strip_prefix(base)
                    .map_err(|e| format!("取相对路径失败: {}", e))?
                    .to_string_lossy()
                    .replace('\\', "/");
                out.push(rel);
            }
        }
        Ok(())
    }
    go(root, root, &mut out)?;
    // 与 JS packDirToBuffer 一致：project.json 最前，其余按码位（字节）比较，
    // 不用 locale 相关排序，保证跨平台同样顺序
    out.sort_by(|a, b| {
        let ap = a == "project.json";
        let bp = b == "project.json";
        if ap != bp {
            return if ap { std::cmp::Ordering::Less } else { std::cmp::Ordering::Greater };
        }
        a.as_bytes().cmp(b.as_bytes())
    });
    Ok(out)
}

/// 取一条要解出来的相对路径的安全绝对路径（拒绝 .. 与绝对路径）
pub fn safe_join(base: &std::path::Path, rel: &str) -> Result<std::path::PathBuf, String> {
    let norm = normalize_path(rel);
    if norm.is_empty() {
        return Err("条目路径为空".into());
    }
    let mut out = base.to_path_buf();
    for seg in norm.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(format!("不安全的条目路径: {}", rel));
        }
        if seg.contains(':') {
            return Err(format!("不安全的条目路径（含冒号）: {}", rel));
        }
        out.push(seg);
    }
    Ok(out)
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_budget_blocks_crafted_header() {
        assert_eq!(checked_path_bytes(0, 10).unwrap(), 10);
        assert!(checked_path_bytes(MAX_TOTAL_PATH_BYTES, 1).is_err());
        assert!(checked_path_bytes(0, usize::MAX).is_err());
    }

    #[test]
    fn parse_header_roundtrip_without_scratch_accumulation() {
        let dir = std::env::temp_dir();
        let name = format!("wempkg-pkg-test-{}.pkg", std::process::id());
        let path = dir.join(name);
        let paths = vec!["scene.json".to_string(), "materials/a.json".to_string()];
        let mut w = Writer::create(path.to_str().unwrap(), MAGIC_MOBILE, &paths).unwrap();
        for p in &paths {
            w.append(p.as_bytes()).unwrap();
        }
        w.finish(&[paths[0].len() as u64, paths[1].len() as u64]).unwrap();
        let mut f = File::open(&path).unwrap();
        let pkg = parse_header(&mut f).unwrap();
        assert_eq!(pkg.magic, MAGIC_MOBILE);
        assert_eq!(pkg.entries.len(), 2);
        assert_eq!(pkg.entries[0].path, paths[0]);
        assert_eq!(pkg.entries[1].path, paths[1]);
        let _ = std::fs::remove_file(&path);
    }
}
