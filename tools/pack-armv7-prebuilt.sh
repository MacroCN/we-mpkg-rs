#!/usr/bin/env bash
# 打包 armv7 预编译原生库（CI 用），生成 android-armv7-prebuilt-v1.tar.gz 并打印 sha256。
#
# 用法：
#   bash tools/pack-armv7-prebuilt.sh <原生库目录> <node 头文件目录> [输出目录]
#
#   原生库目录里需要：libnode.so  libc++_shared.so  libffmpeg.so
#   node 头文件目录：nodejs-mobile 包里的 include/node（含 node.h / v8.h 等）
#
# 产物结构（CI 解压后按这个路径取）：
#   armeabi-v7a/libnode.so
#   armeabi-v7a/libc++_shared.so
#   armeabi-v7a/libffmpeg.so
#   include/node/*.h
#
# 上传（打包后执行，tag 与服务名要和 android-armv7.yml 里的 env 对上）：
#   gh release create android-armv7-prebuilt-v1 \
#     --title "android-armv7-prebuilt-v1" \
#     --notes "armv7 预编译原生库：nodejs-mobile 18.20.4 的 libnode、NDK r26d 的 libc++_shared、静态单体 ffmpeg" \
#     android-armv7-prebuilt-v1.tar.gz
set -euo pipefail

LIBS_DIR="${1:?缺少原生库目录}"
NODE_INCLUDE="${2:?缺少 node 头文件目录}"
OUT_DIR="${3:-.}"
BUNDLE="android-armv7-prebuilt-v1.tar.gz"

for f in libnode.so libc++_shared.so libffmpeg.so; do
  [ -f "$LIBS_DIR/$f" ] || { echo "缺少 $LIBS_DIR/$f" >&2; exit 1; }
done
[ -f "$NODE_INCLUDE/node.h" ] || { echo "缺少 $NODE_INCLUDE/node.h" >&2; exit 1; }

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/armeabi-v7a" "$STAGE/include"
cp "$LIBS_DIR/libnode.so" "$LIBS_DIR/libc++_shared.so" "$LIBS_DIR/libffmpeg.so" "$STAGE/armeabi-v7a/"
cp -R "$NODE_INCLUDE" "$STAGE/include/node"

# 32 位 ARM 自检：架构错了后面只会白跑一轮 CI
for f in "$STAGE"/armeabi-v7a/*.so; do
  head -c 20 "$f" | od -An -tu1 > /dev/null
  printf '%-28s %s\n' "$(basename "$f")" "$(file -b "$f" | cut -d, -f1-3)"
done

tar -czf "$OUT_DIR/$BUNDLE" -C "$STAGE" .
echo
echo "产物: $OUT_DIR/$BUNDLE"
sha256sum "$OUT_DIR/$BUNDLE"
echo
echo "把上面这串 sha256 填进 .github/workflows/android-armv7.yml 的 PREBUILT_SHA256"
