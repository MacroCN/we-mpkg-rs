//! 空占位库：rust-tex 不再提供 N-API addon，所有机能都在独立 CLI（src/main.rs）里。
//! 这个 cdylib 只用于兼容旧流水线对 librusttex.so 中间产物的复制步骤，
//! APK 合并 jniLibs 前会被 rust-tex 可执行文件替换，不会被 Node dlopen。
