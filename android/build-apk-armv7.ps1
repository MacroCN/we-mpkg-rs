# 一键构建 armv7（armeabi-v7a）APK —— 为 we-mpkg-rs 增加 32 位 ARM 兜底
#
# 用法（在 android 目录下）：
#   powershell -ExecutionPolicy Bypass -File build-apk-armv7.ps1
#   powershell -ExecutionPolicy Bypass -File build-apk-armv7.ps1 -Variant release
#
# 前提：
#   - D:\SteamCMD\armv7-check\assets 里已放好 armv7 原生库（可用 -VendorDir 改）：
#       libnode.so / libc++_shared.so / librusttex.so / libffmpeg.so
#     （libwempkg-node.so 由本脚本当场从 src/main/jni/shim.cpp 编译，保证与源码一致）
#   - 工具链目录内有 android-sdk（含 ndk 与 platforms;android-36）、jdk、gradle、nm-cordova
#
# 与 build-apk.ps1（arm64）的差别：
#   1. ABI 只有 armeabi-v7a，产物放 jniLibs\armeabi-v7a
#   2. shim 用 --target=armv7a-linux-androideabi24 编译
#   3. 不做 16 KB 页对齐（32 位 ARM 设备用 4 KB 页，无需 zipalign -P 16）
param(
    [string]$Toolchain = '',
    [string]$VendorDir = '',
    [string]$NodeExe = '',
    [ValidateSet('debug', 'release')]
    [string]$Variant = 'debug'
)

$ErrorActionPreference = 'Stop'
$Abi = 'armeabi-v7a'

# --- 0. 定位工具链与素材 ---------------------------------------------------
if (-not $Toolchain) { $Toolchain = $env:WE_MPKG_TOOLCHAIN }
if (-not $Toolchain -and $env:ANDROID_SDK_ROOT) { $Toolchain = Split-Path -Parent $env:ANDROID_SDK_ROOT }
if (-not $Toolchain -or -not (Test-Path $Toolchain)) {
    throw "找不到工具链目录。用 -Toolchain <目录> 指定，或设置环境变量 WE_MPKG_TOOLCHAIN"
}
if (-not $VendorDir) { $VendorDir = Join-Path (Split-Path -Parent $Toolchain) 'armv7-check\assets' }
if (-not (Test-Path $VendorDir)) { throw "找不到 armv7 原生库目录: $VendorDir" }

$projRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$appDir = Join-Path $PSScriptRoot 'app'
$jniDir = Join-Path $appDir "src\main\jniLibs\$Abi"
$assetsDir = Join-Path $appDir 'src\main\assets\nodejs-project'
$nodeInclude = Join-Path $Toolchain 'nm-cordova\package\libs\android\libnode\include\node'
$ndkRoot = Get-ChildItem (Join-Path $Toolchain 'android-sdk\ndk') -Directory -ErrorAction SilentlyContinue |
    Sort-Object Name -Descending | Select-Object -First 1
if (-not $ndkRoot) { throw "没找到 NDK（$Toolchain\android-sdk\ndk）" }
$llvmBin = Join-Path $ndkRoot.FullName 'toolchains\llvm\prebuilt\windows-x86_64\bin'
$clang = Join-Path $llvmBin 'clang++.exe'
if (-not (Test-Path $clang)) { throw "找不到 clang++: $clang" }

# --- 1. 原生库落地 ---------------------------------------------------------
Write-Host "[1/6] 放置 armv7 原生库"
New-Item -ItemType Directory -Path $jniDir -Force | Out-Null
foreach ($name in @('libnode.so', 'libc++_shared.so', 'librusttex.so', 'libffmpeg.so')) {
    $src = Join-Path $VendorDir $name
    if (-not (Test-Path $src)) { throw "缺少 $src" }
    Copy-Item $src (Join-Path $jniDir $name) -Force
    Write-Host ("    {0} {1:N1} MB" -f $name, ((Get-Item $src).Length / 1MB))
}

# --- 2. 编译 JNI 桥（源码在仓库里，每个 ABI 各编一份） --------------------
Write-Host "[2/6] 编译 JNI 桥（armv7a）"
$sysroot = Join-Path $ndkRoot.FullName 'toolchains\llvm\prebuilt\windows-x86_64\sysroot'
$shimSo = Join-Path $jniDir 'libwempkg-node.so'
& $clang '--target=armv7a-linux-androideabi24' '-D__ANDROID_API__=24' "--sysroot=$sysroot" `
    '-shared' '-fPIC' '-O2' '-std=c++17' "-I$nodeInclude" `
    (Join-Path $appDir 'src\main\jni\shim.cpp') '-o' $shimSo `
    "-L$jniDir" '-lnode' '-llog' '-landroid'
if (-not (Test-Path $shimSo)) { throw "JNI 桥编译失败" }
Write-Host ("    libwempkg-node.so {0:N1} KB" -f ((Get-Item $shimSo).Length / 1KB))

# 32 位 ELF + 正确 ABI 的快速自检（避免把错架构的库打进 APK）
$readelf = Join-Path $llvmBin 'llvm-readelf.exe'
foreach ($so in Get-ChildItem $jniDir -Filter '*.so') {
    $hdr = & $readelf -h $so.FullName | Select-String 'Class:|Machine:'
    $txt = ($hdr | ForEach-Object { $_.Line.Trim() }) -join ' | '
    if ($txt -notmatch 'ELF32' -or $txt -notmatch 'ARM') { throw "$($so.Name) 不是 32 位 ARM ELF: $txt" }
    Write-Host ("    校验 {0}: {1}" -f $so.Name, $txt)
}

# --- 3. 同步 JS 工程到 assets（与 arm64 脚本一致） ------------------------
Write-Host "[3/6] 同步 JS 工程到 assets"
if (Test-Path $assetsDir) { Remove-Item $assetsDir -Recurse -Force }
New-Item -ItemType Directory -Path $assetsDir -Force | Out-Null
foreach ($item in @('bin', 'src', 'package.json')) {
    $src = Join-Path $projRoot $item
    if (Test-Path $src) { Copy-Item -LiteralPath $src -Destination $assetsDir -Recurse -Force }
}

$nmSrc = Join-Path $projRoot 'node_modules'
if (Test-Path $nmSrc) {
    $nmDst = Join-Path $assetsDir 'node_modules'
    $robocopy = Join-Path $env:SystemRoot 'System32\robocopy.exe'
    if (-not (Test-Path $robocopy)) { throw "找不到 robocopy: $robocopy" }
    & $robocopy $nmSrc $nmDst /E /NFL /NDL /NJH /NJS /XD '.bin' /XF '*.gz' '*.zip' > $null
    if ($LASTEXITCODE -ge 8) { throw "复制 node_modules 失败 (robocopy=$LASTEXITCODE)" }
    node (Join-Path $projRoot 'tools\prune-node-modules.js') $nmDst
}
node (Join-Path $projRoot 'tools\make-assets-bundle.js') $assetsDir
Get-ChildItem (Join-Path $appDir 'src\main\assets') -File | Where-Object { $_.Name -like 'nodejs-*' } |
    ForEach-Object { Write-Host ("    {0} {1:N1} MB" -f $_.Name, ($_.Length / 1MB)) }

# --- 4. local.properties --------------------------------------------------
Write-Host "[4/6] 写 local.properties"
$sdkDir = (Join-Path $Toolchain 'android-sdk').Replace('\', '\\')
Set-Content -Path (Join-Path $PSScriptRoot 'local.properties') -Value "sdk.dir=$sdkDir" -Encoding ASCII

# --- 5. Gradle 构建（只打 armeabi-v7a） -----------------------------------
Write-Host "[5/6] Gradle 构建 ($Variant, abi=$Abi)"
$env:JAVA_HOME = Join-Path $Toolchain 'jdk'
$env:ANDROID_HOME = Join-Path $Toolchain 'android-sdk'
$env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
$gradle = Join-Path $Toolchain 'gradle\bin\gradle.bat'
$task = if ($Variant -eq 'release') { 'assembleRelease' } else { 'assembleDebug' }
& $gradle '-p' $PSScriptRoot 'clean' $task "-Pabis=$Abi" '--no-daemon' '--console=plain'
if ($LASTEXITCODE -ne 0) { throw "Gradle 构建失败 (exit=$LASTEXITCODE)" }

# --- 6. 收产物 + 校验 APK 内 ABI ----------------------------------------
Write-Host "[6/6] 收集 APK"
$apk = Get-ChildItem (Join-Path $PSScriptRoot "app\build\outputs\apk\$Variant") -Filter '*.apk' -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $apk) { throw "没生成 APK" }
$outDir = Join-Path $projRoot 'output'
New-Item -ItemType Directory -Path $outDir -Force | Out-Null
$dest = Join-Path $outDir "we-mpkg-$Abi-$Variant.apk"
Copy-Item $apk.FullName $dest -Force

# 用 zip 清单确认：只含 armeabi-v7a，且五个原生库都在
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [IO.Compression.ZipFile]::OpenRead($dest)
try {
    $libs = $zip.Entries | Where-Object { $_.FullName -like 'lib/*' } |
        ForEach-Object { $_.FullName } | Sort-Object
    Write-Host "    APK 内原生库:"
    $libs | ForEach-Object { Write-Host "      $_" }
    $bad = $libs | Where-Object { $_ -notlike "lib/$Abi/*" }
    if ($bad) { throw "APK 里出现了非 $Abi 的库: $($bad -join ', ')" }
    foreach ($name in @('libnode.so', 'libc++_shared.so', 'librusttex.so', 'libffmpeg.so', 'libwempkg-node.so')) {
        if (-not ($libs -contains "lib/$Abi/$name")) { throw "APK 缺少 lib/$Abi/$name" }
    }
} finally { $zip.Dispose() }

Write-Host ("✔ APK: {0}  ({1:N1} MB)" -f $dest, ((Get-Item $dest).Length / 1MB))
Write-Host "  安装: adb install -r `"$dest`""

