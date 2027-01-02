# 发版清单

打 tag 之前按顺序过一遍，前四步任一失败就先修，别急着发。

## 1. 升版本（版本口径一致）

- 打 tag 前先用 `node tools/stamp-version.js v<版本>` 把版本号回写到 `package.json` 与 `package-lock.json` 并提交；Release 流水线用 `--strict-version` 校验仓库版本必须与 tag 一致，构建时也会再按 tag 回写一次并注入 Gradle
- `android/app/build.gradle` 的 `versionName` 由 tag 注入；`versionCode` 由版本号自动推导，不再手改
- `public/` 已在 3.2 移除，不再有静态资源 `?v=` 需要改

## 2. 写发版说明

`release-notes/RELEASE-NOTES-<版本>.txt`，UTF-8 纯文本，第一行 `we-mpkg-rs <版本>`，下面按 `##` 分块。
文件名不带 `v`，要和 tag 去掉 `v` 后一致；CI 会把它原样当 Release 正文。

## 3. 跑测试

```
npm ci
node test/run-tests.js     # 全绿，0 失败
```

其中一条是 **assets 新鲜度守卫**：它会解包 `android/app/src/main/assets/nodejs-project.zip`，
与仓库里的 `bin/`、`src/` 逐文件比对，并重算 `nodejs-build.json` 的 `buildId` / `bytes` /
`files` / `zipBytes`，不一致直接失败。

## 4. 重打 assets 并提交（容易忘的一步）

`nodejs-project.zip` 是**提交进仓库**的，Gradle / Android Studio 直接构建时打包的就是它；
忘了重打，别人用 IDE 构建出来的 APK 里还是旧 JS（CI 会自己 sync，所以发布产物是好的）。

```
cd android
.\build-apk.ps1 -Variant debug -Toolchain D:\SteamCMD\toolchain
cd ..
git status            # 应看到 nodejs-build.json 与 nodejs-project.zip 有改动
git add -A
git commit -m "chore(assets): 重打 nodejs-project.zip (<版本>)"
```

只想重打 zip、不想整包编译时，可以手动走 build-apk.ps1 里 `[3/5]` 那套：
把 `bin`/`src`/`package.json` 复制到 `android/app/src/main/assets/nodejs-project/`，
复制并 `node tools/prune-node-modules.js` 瘦身 `node_modules`，最后 `node tools/make-assets-bundle.js`。

## 5. 打 tag 发布

```
git tag v<版本> && git push origin v<版本>
```

`Release` 工作流只产出移动端资产：安卓 APK、它的 `.apk.sha256`、发版说明正文，以及本版本的 CycloneDX SBOM（`we-mpkg-rs-sbom-<版本>.cdx.json`）。
tag 里带 `beta` 时一样会发 **预发布 Release**（`prerelease=true`），因为应用内 Beta 通道靠
`/releases` 列表和 asset 直链升级；正式版与 beta 只差 `prerelease` / `make_latest` 两个字段。

### 5.1 发布环境审批（可选）

`Release` 与 `Android armv7` 两条工作流的构建 job 都只有 `contents: read` 且不接触签名密钥，只上传未签名 APK；
签名和上传 Release 都由各自独立的 `publish` job 完成，它绑定名为 `release` 的环境并持有 `contents: write` 与签名密钥。
未配置保护规则时 GitHub 会自动创建该环境（无审批，行为不变）；如需发版人工确认，可在仓库
`Settings → Environments → release` 中设置 `Required reviewers`，并限制只允许受保护的 tag/分支部署。
建议把 `ANDROID_KEYSTORE_BASE64` / `ANDROID_KEYSTORE_PASSWORD` / `ANDROID_KEY_PASSWORD` / `ANDROID_KEY_ALIAS`
迁到 `release` 环境的 Environment secrets 并删除仓库级同名密钥，让未审批的构建 job 彻底拿不到私钥。
启用审批后 tag 推送会先完成构建，再在 `publish` 阶段等待审批；beta 渠道需要自动升级时请先确认是否需要启用审批。

## 6. 发完自查

- Release 工作流是否全绿（当前构建栈为 AGP 9.5.3 / Gradle 9.9.4 / Kotlin 2.4.21 / compileSdk 37.2）。
- 下载 `we-mpkg-rs-android-arm64-<版本>.apk`、对应的 `.apk.sha256` 和 `we-mpkg-rs-sbom-<版本>.cdx.json`，确认附件齐全；
  拆 `assets/nodejs-project.zip` 看关键改动是否在里面
  （`python -c "import zipfile..."`，或直接看 zip 里对应文件的修改）。
- 本机仓库 `git status -sb` 应为 `main...origin/main`，不带 ahead/behind。

## 两个已知的坑

- **同步本机时别先 `git reset --hard`**：如果因为网络问题改用快照/bundle 覆盖，`reset --hard` 会把刚覆盖的文件还原回旧版；先 `git add -A` 提交，再核对。
- PowerShell 脚本必须带 UTF-8 BOM，JS 文件必须不带 BOM，测试有守卫。
