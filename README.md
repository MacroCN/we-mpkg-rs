# we-mpkg-rs

把 Wallpaper Engine 创意工坊中**你有权使用**的壁纸，转换成 Android 端可导入的 `.mpkg` 壁纸包。

本项目只提供 Android 客户端，不提供桌面版或独立转换服务。

> **非官方项目**：与 Valve、Wallpaper Engine 及其各自关联方没有隶属、授权或背书关系。「Wallpaper Engine」「Steam」等名称和商标归各自权利人所有。

当前稳定版：**[3.2.19](https://github.com/MacroCN/we-mpkg-rs/releases/tag/v3.2.19)** · [全部版本](https://github.com/MacroCN/we-mpkg-rs/releases)

---

## 功能

| 模块 | 说明 |
|---|---|
| 工坊浏览 | 热门、最新、更新、订阅最多四种排序；支持 7 天、30 天、90 天和全部时间范围；可按类型、题材、分辨率、分类等条件筛选 |
| 搜索 | 支持名称、作者、壁纸 ID 和 Steam 工坊链接；保留最近搜索与最近浏览，可一键清空 |
| 批量下载 | 卡片多选后统一入队，可选流畅、均衡、高画质三档；单张壁纸也可直接下载 |
| 下载任务 | 最多 3 条任务同时运行，其余自动排队；支持暂停、继续、取消、重试，显示进度、速度、剩余时间和分阶段状态 |
| 任务详情 | 点击进度条展开日志；点击壁纸标题回到详情；任务卡上的工坊 ID 可直接复制 |
| 转换与导入 | 生成手机端 `.mpkg`，完成后可直接拉起 Wallpaper Engine 安卓客户端导入 |
| 网页类壁纸 | 导出为离线网页包，供手机浏览器打开；这类壁纸不能生成 `.mpkg` |
| 成品库 | 集中查看输出目录中的成品，支持导入、打开、多选删除 |
| 外观与语言 | 跟随系统、浅色、深色主题；玻璃 / Miuix 两种界面风格；中文 / English |
| 账号与网络 | 支持扫码、账号密码 + Steam Guard、导入已有凭据；可配置代理、输出目录、播放缓存和下载节点 |
| 运行模式 | 默认在手机上完成下载与转换；也可连接电脑端服务，适合手机性能有限或需要固定输出目录的场景 |
| 隐私 | 「保存搜索与浏览历史」可随时关闭；关闭后立即清空本机记录，后续不再记录 |
| 更新 | 稳定版 / Beta 通道，应用内检查、下载并校验安装包；支持 GitHub 加速地址，失败自动回退 |
| 诊断 | 可开启诊断模式、查看日志占用、导出诊断包；诊断包会脱敏账号凭据、Cookie 和请求正文 |

---

## 下载

| 安装包 | 适用设备 | 说明 |
|---|---|---|
| `we-mpkg-rs-android-arm64-<版本>.apk` | 绝大多数 Android 设备 | 64 位 ARM（arm64-v8a）；稳定版和 Beta 都提供 |
| `we-mpkg-rs-android-armv7-<版本>.apk` | 32 位 ARM 老设备 | armeabi-v7a 兜底包；仅稳定版提供 |

发布页：<https://github.com/MacroCN/we-mpkg-rs/releases>

稳定版会同时提供 64 位和 32 位安装包；Beta 只提供 64 位包，用于快速验证。覆盖安装会保留现有登录凭据和设置。

---

## 快速开始

1. 从 [Releases](https://github.com/MacroCN/we-mpkg-rs/releases) 下载对应架构的 APK 并安装；系统提示时需要允许「安装未知应用」。
2. 打开 App，按引导授予网络和文件访问权限。
3. 需要访问账号可见内容时，在「设置 → 账号与连接 → Steam 账号」登录；只浏览公开内容可以不登录。
4. 在工坊搜索或筛选壁纸，选择画质后加入下载。
5. 任务完成后，在下载任务或成品库点击「导入壁纸引擎」。

> 使用前请确认你拥有 Wallpaper Engine，并且只处理自己已订阅或已获授权使用的壁纸。

---

## 登录与隐私

- 支持 Steam App 扫码、账号密码 + Steam Guard，以及导入已有登录凭据。
- 登录凭据只保存在本机，不会上传到项目服务器。
- 搜索历史和浏览历史只保存在本机；可在「设置 → 隐私」关闭并清空。
- 导出诊断包时会脱敏账号凭据、Cookie、请求与响应正文；仍建议只在反馈问题时私下提供给维护者。
- 不提供任何壁纸内容、账号共享、账号代登录或付费绕过功能。

---

## 支持的壁纸类型

| 类型 | 手机端结果 |
|---|---|
| 视频 | 可直接转换并导入；按所选画质处理 |
| 场景 | 可转换为手机端壁纸包；常见效果可用，复杂场景可能需要额外适配 |
| 网页 | 不能生成 `.mpkg`；导出为离线网页包，用浏览器打开 |
| 应用类 | 面向桌面端，手机端不支持 |

「导出原始资源」用于个人备份和兼容性排查；导出内容仍受原作品许可限制。

---

## 已知限制

1. **需要有效的 Wallpaper Engine 账号**：未登录只能浏览公开内容，不能下载需要账号权限的条目。
2. **网页类壁纸不能生成 `.mpkg`**：手机端不支持网页类壁纸包，只能导出离线网页包。
3. **应用类壁纸不支持**：这类壁纸面向桌面端，手机端无法还原。
4. **复杂场景效果可能存在差异**：个别自定义效果、交互或分辨率组合需要单独适配。
5. **远程模式下成品保存在电脑端**：手机端只负责提交任务和查看进度，导入前需要在电脑上取回成品。
6. **下载与转换受网络和设备性能影响**：大体积壁纸、弱网或低内存设备可能需要更长时间，个别任务可能失败后需要重试。

---

## 使用边界

- 本项目只提供格式转换和导入辅助，不托管、不分发壁纸内容。
- 请只下载和处理你本人已购买、已订阅或已获得作者授权的内容。
- 请勿将本工具用于批量镜像、二次分发、商业售卖或其他侵犯创作者权益的用途。
- 请自行确认使用方式符合 Steam 订阅协议、Wallpaper Engine 使用条款以及所在地法律。
- 因使用本工具产生的账号、版权或平台合规风险，由使用者自行承担。

---

## 开源协议

本项目代码以 **MIT License** 授权，完整条款见 [LICENSE](LICENSE)。

MIT 仅覆盖本项目代码，不覆盖 Wallpaper Engine、Steam 或创意工坊中的任何壁纸、图片、视频、音频及其他创作者内容。相关内容版权归原作者所有。

第三方组件和参考项目的版权与许可信息集中在 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)，再分发时请一并保留。

---

## 致谢

感谢以下开源项目与社区工作：

| 项目 | 致谢原因 |
|---|---|
| [RePKG / repkg-Re](https://github.com/ReZe20/repkg-Re) | 壁纸包格式兼容性研究 |
| [pkg2mpkg](https://github.com/nxdyy/pkg2mpkg) | 壁纸容器兼容性参考 |
| [node-steam-user](https://github.com/DoctorMcKay/node-steam-user) · [node-steam-session](https://github.com/DoctorMcKay/node-steam-session) | Steam 登录与会话支持 |
| [nodejs-mobile](https://github.com/nodejs-mobile/nodejs-mobile) | Android 端运行时 |
| [FFmpeg](https://github.com/FFmpeg/FFmpeg) | 视频与音频处理 |
| AndroidX / Jetpack Compose · [Coil](https://github.com/coil-kt/coil) · [Media3](https://github.com/androidx/media) · [Haze](https://github.com/chrisbanes/haze) · [ZXing](https://github.com/zxing/zxing) | Android 界面、图片、播放与二维码能力 |

也感谢所有提交问题、参与测试和反馈的用户，以及每一位在创意工坊创作和分享壁纸的作者。

完整版权与许可声明见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

---

## 更新记录

各版本的改动、已知问题和安装包见 [GitHub Releases](https://github.com/MacroCN/we-mpkg-rs/releases)。Release 正文只描述对应版本的功能和注意事项。
