# 复核修补计划清单

- 状态：**已完成并归档（2026-12-28 复核）**，本文件只作历史记录保留，不再随开发更新。
- 基线：`main` `86cf0bb` + assets 清理 `30dbf8f`（PR #99）
- 工作分支：`fix/review-findings`
- 原则：先 P0（完整性/数据丢失/可卡死），再 P1（功能/发布门禁），最后 P2（健壮性/文档）。
- 每项必须：改代码、补对应测试、跑 `node test/run-tests.js`；改 `src/`/`bin/` 后重打 assets。
- 主线受保护：本分支只走 PR，不直推 `main`。
- 当时验证：205 通过 / 0 失败 / 1 跳过；assets 已重打（1270 文件 / 3.34MB，buildId d739019f10e6aeeb0d96bdbd2ee4a65457b5ac48）；Android/Rust 编译与真机链路当时未在本机验证。

## P0：必须先修

- [x] **P0-01 `src/mp4check.js` 样本数上限**
  - fixed `stsz.sample_size > 0` 时 count 不受 `PER_SAMPLE_LIMIT` 限制；`stsc.samplesPerChunk` 也无上限。
  - 修：`parseStsz` / `parseStsc` 统一拒绝超限 count、超大 `samplesPerChunk`，限制 `stsc` 总样本数；补 fixed-size 恶意样本测试。
  - 验收：构造 `N > PER_SAMPLE_LIMIT` 的 fixed-size MP4 必须返回 `ok:false`，不能进入大循环。

- [x] **P0-02 `src/steamjs.js` 断点续传完整性与块写入**
  - `.part.json` 标记 done 后可绕过最终 SHA；`writeChunk` 不校验响应块长度/实际写入量。
  - 修：所有成功返回前统一校验 SHA（有 sha 时）；校验 `res.data.length === c.size`，`fs.write` 循环写满并检查 `bytesWritten`。
  - 验收：伪造 `.part.json` + 错误内容必须失败；短块/部分写不得标记 done。

- [x] **P0-03 `src/pack.js` / `rust/tex-cli/src/pkg.rs` 成品原子写**
  - `.mpkg` 直接写最终路径，失败/超时留半截并可能覆盖旧成品。
  - 修：先写临时文件，成功后原子 rename；失败/取消删除临时文件并保留旧成品。
  - 验收：模拟打包失败不产生/不破坏最终文件。

- [x] **P0-04 `src/videoplay.js` faststart 副本一致性**
  - `bgVerify`/`repairContainer` 发现坏块后未作废旧 faststart；`copyUsable` 信任旧 `copyChecked`。
  - 修：chunk 变为 dirty/重下时统一 `invalidateFaststart`，清 `copyChecked/serveMode/faststartChecked`。
  - 验收：坏块修复后不得继续下发旧的 `video-play.mp4`。

- [x] **P0-05 `src/rawexport.js` 并发与清理**
  - `workRoot` 固定为 `.../rawexport`，并发任务互相删除；失败不清理；`outFile` 先删后写。
  - 修：workRoot 带 itemId/随机后缀，`finally` 清理；输出临时文件 + 原子 rename。
  - 验收：两个原始导出并发不冲突；失败后旧成品仍在。

- [x] **P0-06 `src/zip.js` / `rawexport` / `webexport` 大包内存与原子写**
  - `zipDirToBuffer` 整包进内存，几 GB 原始资源会 OOM；`zipDirToFile` 直接写最终文件。
  - 修：至少加体积预检和临时文件 + 原子 rename；后续改流式 ZIP。
  - 验收：超限时明确报错，不产生半截 zip。

- [x] **P0-07 `src/video.js` 原地转码覆盖源文件**
  - `fs.copyFileSync(tmp, src)` 复制失败会损坏唯一源视频；`project.json` 非原子。
  - 修：同目录临时文件 + 原子 rename；工程清单用原子写。
  - 验收：模拟 copy 失败源文件保持原样。

## P1：功能与发布门禁

- [x] **P1-01 `src/videoplay.js` prepare 超时/代际**
  - `prepare` 超时后继续跑，泄漏新 fd，可能作废新会话副本；旧 faststart/音频任务无 generation。
  - 修：prepare 接收取消/代际令牌；所有后台任务完成时校验当前 generation；超时关闭新 fd。
  - 验收：超时/重复打开不泄漏 fd，不覆盖新会话。

- [x] **P1-02 系统代理**
  - `steamjs`/`webcookie`/`netagent` 只读 `config.PROXY`，Android“跟随系统”对 Steam 登录/CDN 无效。
  - 修：统一走 `config.effectiveProxy()`；注意运行中设置变更。
  - 验收：只设置 `.cache/net.json` 时，代理选项也生效。

- [x] **P1-03 `src/rusttex.js` 大工程输出上限**
  - `maxBuffer: 1 << 20` 对 `pkg-list` / `pkg-pack --entries` 太小。
  - 修：提高上限并按条目数限制，或改为文件/流式输出。
  - 验收：万级条目工程可打包/列举，不因 JSON 超 1MB 失败。

- [x] **P1-04 Android 16KB 对齐与 release 门禁**
  - `.so` 被 `useLegacyPackaging=true` 压缩；release 未调用 `align16k.js`/`check-16k.js`；`librusttex.so` 无 16KB linker 参数。
  - 修：统一 Gradle 注释/打包策略；release 构建后对齐并检查；补 linker 参数。
  - 验收：release 产物所有 `.so` 通过 16KB 检查。

- [x] **P1-05 release 测试门禁**
  - `release.yml` 没有 `npm test` / `cargo test` / 16KB 检查；tag push 不跑 CI。
  - 修：release 增加测试与检查，或复用 CI `workflow_call`。
  - 验收：测试失败时 release 不能发版。

- [x] **P1-06 许可证合规**
  - `prune-node-modules.js` 会删 `NOTICE`/`LICENSE.md`；`THIRD-PARTY-NOTICES.md` 缺 FFmpeg LGPL 全文、libc++/NDK、V8/ICU/OpenSSL 声明。
  - 修：保留 NOTICE 和任一 LICENSE/COPYING；补全第三方许可与源码链接。
  - 验收：打包后依赖许可文件不丢，清单可审计。

- [x] **P1-07 `UpdateDownloader.kt` 206 区间校验**
  - 206 未校验 `Content-Range` 起点，错误区间会追加写坏 APK；无 sha 时只校验长度。
  - 修：206 必须带 `Content-Range`，起点必须等于 `startAt`；长度未知不得当成功。
  - 验收：错误区间/缺失头时下载失败。

## P2：健壮性与资料

- [x] **P2-01 更新镜像信任边界**
  - 状态：已完成。发布端用 RSA-4096 签发更新清单（`tools/sign-update-manifest.js` + `tools/UpdateManifestSigner.java`），客户端 `src/update-manifest.js` 验签并校验版本、ABI、文件名、sha256 与体积，`UpdateDownloader.kt` 复核下载字节的 SHA-256 与 206 `Content-Range`；缺少可信摘要时关闭自动下载。
  - 原问题：直链不可达时 `.sha256` 与 APK 可来自同一镜像；releases 元数据也可能来自镜像。
  - 修：优先 GitHub API digest；发布端提供签名清单/证书指纹校验。

- [x] **P2-02 `src/config.js` 启动输出目录复用校验**
  - 启动读 `saved.outputDir` 只检查可写，绕过 `assertOutputDirAllowed`。
  - 修：启动路径也校验，失败回退默认。

- [x] **P2-03 `NodeRunner.java` manifest 单点依赖**
  - `nodejs-build.json` 缺失时回退 `nodejs-project`，但 release APK 只剩 zip。
  - 修：manifest 缺失/损坏时回退解 zip；CI 校验 buildId 非空且匹配。

- [x] **P2-04 assets 新鲜度测试双向校验**
  - 状态：（已补磁盘→zip 反向检查，并从 zip 重算 buildId/bytes/files/zipBytes）
  - 原问题：只检查 zip 内文件在磁盘存在，不检查磁盘新增源码是否进 zip，不重算 buildId。
  - 修：`git ls-files bin src package.json` ↔ zip 双向 diff，重算 buildId/files/bytes。

- [x] **P2-05 `downloadItem` 旧版本残留**
  - 只 `mkdirSync(root)`，失败/中断后旧文件仍在，打包会混入旧资源。
  - 修：按 manifest 清理或记录版本清单，只复制清单内文件。

- [x] **P2-06 `VideoPlay.kt` 客户端重试并发**
  - 多个 `onPlayerError` 可同时进入 faststart 重试；`stopAllPlayback` 不取消重试/音频协程。
  - 修：互斥 + generation；生命周期停止时取消相关 Job。

- [x] **P2-07 `SettingsScreen.kt` 主线程哈希**
  - 组合期对整份 APK 做 SHA-256，可能 ANR。
  - 修：移到 `LaunchedEffect + Dispatchers.IO` 并缓存。

- [x] **P2-08 `MainActivity.java` 本地端口身份**
  - 状态：`/api/ping?nonce=` 返回 HMAC proof，Android 用 ui-token 校验；端口被占会显式报错。
  - 原问题：`portOpen()` 只验证 TCP，可被同设备恶意 App 冒充，窃取 UI token/登录信息。
  - 修：nonce + HMAC 确认 Node 身份；端口被占直接报错。

- [x] **P2-09 启动预热与下载中心并发登录**
  - `prewarmWebLogin` 与下载任务各建 CM 会话，可能触发 `LogonSessionReplaced`/403。
  - 修：下载中心 `getSharedClient` 复用 `webcookie` 的跨进程登录锁，锁覆盖 connect/logOn 阶段。

- [x] **P2-10 文档与发版资料**
  - 已修 README 链接、RELEASING 的 public/beta 行为、package-lock 版本；补 3.2.16/17/23 发版说明；新增 `.gitattributes` 统一 LF，并标记二进制资源。

- [x] **P2-11 mp4check 大样本 coarse 放行**
  - `stsz/stz2` 超过 200 万样本不再分配逐样本表，改走 coarse；硬上限 1 亿，超过才拒绝。
  - 补固定样本大表正常放行、超过硬上限拒绝两条测试。

- [x] **P2-12 流式 ZIP 改异步**
  - `zipDirToFile` 改为 async；大文件按 1MB 分块异步读写，支持 `onProgress`/`isCancelled`。
  - `rawexport`/`webexport`/`packjob` 全链路 await，导出时不再占满 Node 线程。

- [x] **P2-13 下载校验避免整文件二次扫盘**
  - 下载时即时校验 40 位分块 sha，记录已验证 offset；最终按块校验时跳过本次已验证块。
  - 只有缺少逐块 sha 时才退回整文件 sha 全量读盘。

## 执行记录

- 2026-12-09：建立清单，分支 `fix/review-findings`，基线测试 198/0/1。
- 2026-12-09：完成 P0-01..P0-07、P1-02..P1-07、P2-02/03/05/06/07/08/09；补测后 205/0/1，assets 重打为 1270 文件 / 3.34MB；P1-01 的 prepare/faststart/音频任务终止标记与 fd 清理已完成。
- 2026-12-09：完成 P2-04/P2-08/P2-09/P2-10，并补 P2-11/12/13；全量测试 216 通过 / 0 失败 / 1 跳过，assets 重打为 1268 文件 / buildId f9b29eef3168c604c57d518e0e602648a1f4ee19。
- 2026-12-09：提交分支 `fix/p2-hardening` 并开 PR #100（base `beta`）；GitHub 离线自检通过。
- 2026-12-28：复核归档。确认 P2-01 的签名清单与下载校验已上线，标记完成；清理不再被调用的历史脚本与一次性探针（Windows 引擎交叉编译、桌面时期自检、工坊/网络/着色器调研探针、armv7 本地构建脚本）。清单全部关闭，本文件不再更新。
