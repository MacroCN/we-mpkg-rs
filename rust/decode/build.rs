//! Android 构建：让 librustdecode.so 以 DT_NEEDED 的方式依赖 libnode.so。
//!
//! 为什么不能像宿主那样用 napi 的 dyn-symbols：bionic 的 dlopen(NULL) 只搜
//! default namespace 且跳过 RTLD_LOCAL 库，而 libnode.so 是 System.loadLibrary
//! 加载在 classloader namespace 里的 —— dlsym 一个符号都找不到，napi-sys 会在
//! napi_register_module_v1 里 panic → 进程 abort（3.2.39-beta.1 实测闪退）。
//!
//! 链接器（bionic）在同一个 namespace 里按 SONAME 复用已经加载的 libnode.so，
//! 所以 libnode.so 在编 addon 时必须已经在 jniLibs/<abi>/ 下（CI 的预编译步骤保证），
//! 只用来给链接器提供 SONAME 与符号，不参与打包。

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
                other => panic!("wempkg-decode: 不支持的 Android 架构 {other:?}"),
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
            "wempkg-decode: 找不到 {}（Android 构建需要 libnode.so 才能链 napi_* 符号；\
             先跑 CI 的预编译步骤，或用 WEMP_LIBNODE_DIR 指过去）",
            lib.display()
        );
    }

    println!("cargo:rerun-if-changed={}", lib.display());
    println!("cargo:rustc-link-search=native={}", dir.display());
    println!("cargo:rustc-link-lib=dylib=node");
}