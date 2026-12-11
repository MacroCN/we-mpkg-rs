#!/usr/bin/env bash
# 在 Linux/macOS 上交叉编译 Windows 版 rust-tex.exe（给本机 Windows 仓库用）
#
# 用法：
#   tools/build-win-engine.sh                      # 只编译，打印产物路径
#   tools/build-win-engine.sh --copy D:/SteamCMD/we-mpkg/bin   # 编译后拷到该目录
#   tools/build-win-engine.sh --copy <dir> --strip # 拷贝前 strip 一下（体积更小）
#
# 依赖（Debian/Ubuntu）：
#   sudo apt-get install -y mingw-w64
#   rustup target add x86_64-pc-windows-gnu   # 脚本会自动补
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET="x86_64-pc-windows-gnu"
ARTIFACT="$ROOT/rust/tex-cli/target/$TARGET/release/rust-tex.exe"

COPY_DIR=""
STRIP=0
while [ $# -gt 0 ]; do
  case "$1" in
    --copy) COPY_DIR="${2:-}"; [ -n "$COPY_DIR" ] || { echo "错误：--copy 需要目录参数" >&2; exit 2; }; shift 2 ;;
    --strip) STRIP=1; shift ;;
    -h|--help) sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# *//'; exit 0 ;;
    *) echo "错误：未知参数 $1" >&2; exit 2 ;;
  esac
done

export PATH="$HOME/.cargo/bin:$PATH"

command -v cargo >/dev/null 2>&1 || {
  echo "错误：没找到 cargo。先装 Rust：curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh" >&2
  exit 1
}

if ! command -v x86_64-w64-mingw32-gcc >/dev/null 2>&1; then
  echo "错误：缺少 mingw 链接器 x86_64-w64-mingw32-gcc。" >&2
  echo "  Debian/Ubuntu: sudo apt-get install -y mingw-w64" >&2
  echo "  macOS:         brew install mingw-w64" >&2
  exit 1
fi

if ! rustup target list --installed 2>/dev/null | grep -qx "$TARGET"; then
  echo "==> 补装 Rust target $TARGET"
  rustup target add "$TARGET"
fi

echo "==> 编译 Windows 引擎（$TARGET）"
cd "$ROOT/rust/tex-cli"
cargo build --release --target "$TARGET"

[ -f "$ARTIFACT" ] || { echo "错误：没有产出 $ARTIFACT" >&2; exit 1; }

if [ "$STRIP" = 1 ]; then
  if command -v x86_64-w64-mingw32-strip >/dev/null 2>&1; then
    x86_64-w64-mingw32-strip "$ARTIFACT"
  else
    echo "提示：没有 x86_64-w64-mingw32-strip，跳过 strip" >&2
  fi
fi

SIZE=$(wc -c <"$ARTIFACT" | tr -d ' ')
SHA=$(sha256sum "$ARTIFACT" | cut -d' ' -f1)
echo "==> 产物：$ARTIFACT"
echo "    大小：$SIZE 字节"
echo "    sha256：$SHA"

if [ -n "$COPY_DIR" ]; then
  mkdir -p "$COPY_DIR"
  cp "$ARTIFACT" "$COPY_DIR/rust-tex.exe"
  echo "==> 已拷贝到 $COPY_DIR/rust-tex.exe"
  echo "    本机验证：& .\\bin\\rust-tex.exe version"
fi
