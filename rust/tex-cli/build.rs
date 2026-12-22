//! Android 构建：让 librusttex.so 以 DT_NEEDED 方式依赖 libnode.so（与 rust/decode 同一套做法）。
//! 原因见 rust/decode/build.rs：bionic 的 dlopen(NULL) 找不到 RTLD_LOCAL 加载的 libnode 符号。

use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-env-changed=WEMP_LIBNODE_DIR");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("android") {
        return;
    }
    let dir = match std::env::var("WEMP_LIBNODE_DIR") {
        Ok(d) if !d.is_empty() => PathBuf::from(d),
        _ => {
            let abi = match std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
                Ok("aarch64") => "arm64-v8a",
                Ok("arm") => "armeabi-v7a",
                other => panic!("rusttex addon: 不支持的 Android 架构 {other:?}"),
            };
            let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
            root.join("..")
                .join("..")
                .join("android/app/src/main/jniLibs")
                .join(abi)
        }
    };
    let lib = dir.join("libnode.so");
    if !lib.is_file() {
        panic!(
            "rusttex addon: 找不到 {}（Android 构建需要 libnode.so 才能链 napi_* 符号）",
            lib.display()
        );
    }
    println!("cargo:rerun-if-changed={}", lib.display());
    println!("cargo:rustc-link-search=native={}", dir.display());
    println!("cargo:rustc-link-lib=dylib=node");
}
