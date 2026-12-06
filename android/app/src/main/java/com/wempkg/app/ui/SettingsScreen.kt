package com.wempkg.app.ui

import com.wempkg.app.Logx
import android.graphics.Bitmap
import android.widget.Toast
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.LifecycleOwner
import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject

/** 待装的更新包：版本、APK 直链、发布页、官方 sha256（空串 = 服务端没给，退化成只校验字节数） */
private data class Upd(
    val ver: String,
    val url: String,
    val page: String,
    val sha256: String,
    /** 加速地址优先、GitHub 直链兜底；旧服务端没有该字段时只留 url */
    val urls: List<String> = emptyList(),
)

/** 设置：连接与账号、存储、网络、外观、更新、诊断与维护 */
@Composable
fun SettingsScreen(
    currentUrl: String,
    onServerChange: (String) -> Unit,
    onToken: (String) -> Unit = {},
    themeMode: String = "auto",
    onThemeMode: (String) -> Unit = {},
    uiStyle: String = "glass",
    onUiStyle: (String) -> Unit = {},
    langEn: Boolean = false,
    onLang: (Boolean) -> Unit = {},
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    var settings by remember { mutableStateOf<JSONObject?>(null) }
    var login by remember { mutableStateOf<JSONObject?>(null) }
    var loadError by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    /**
     * 带 busy 开关的请求壳。
     *
     * 之前每个按钮都是 `busy = true; scope.launch { ...; busy = false }`——协程在请求途中被取消
     * （切页面、配置变更、宿主重启）时末尾那行赋值就永远执行不到，按钮一路灰着，只能杀进程。
     * 除非写进 finally，否则 busy 不保证复位。
     */
    fun runBusy(block: suspend () -> Unit) {
        busy = true
        scope.launch {
            try {
                block()
            } finally {
                busy = false
            }
        }
    }
    var mode by remember { mutableStateOf("qr") }
    var qrUrl by remember { mutableStateOf<String?>(null) }
    var account by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var guardCode by remember { mutableStateOf("") }
    var tokenText by remember { mutableStateOf("") }
    var hint by remember { mutableStateOf<String?>(null) }
    // 诊断：开关状态从原生侧读（以 files/.diag 是否存在为准），不另存一份
    var diagOn by remember { mutableStateOf(Native.get()?.diagMode() == true) }
    var diagMsg by remember { mutableStateOf<String?>(null) }
    var logSize by remember { mutableStateOf("—") }
    var confirmDiagExport by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) { logSize = Native.get()?.logStats() ?: "—" }
    // 各面板自己的提示：之前都塞进 hint，导致「输出目录已改」跑到 Steam 账号卡片里
    var dirMsg by remember { mutableStateOf<String?>(null) }
    var cacheMsg by remember { mutableStateOf<String?>(null) }
    var updateMsg by remember { mutableStateOf<String?>(null) }
    // 更新通道：稳定 / Beta（存本机偏好，默认稳定）
    var channel by remember { mutableStateOf(UiPrefs.channel(context)) }
    // 检查到的新版本包：{version, apkUrl, pageUrl}，拿到就显示「下载更新」
    var pending by remember { mutableStateOf<Upd?>(null) }
    // 应用内下载：自己下（不走系统下载器）。状态放在 UpdateDownloader 单例里，
    // 页面只是观察者——切到别的页面再回来，进度接着走，不会归零重下
    val dl = UpdateDownloader.state
    val dlBusy = dl.running
    val isLocal = currentUrl.contains("127.0.0.1")
    var showRemote by remember { mutableStateOf(!isLocal) }
    var remoteUrl by remember { mutableStateOf(if (isLocal) "" else currentUrl) }
    var remoteToken by remember { mutableStateOf("") }
    var proxyText by remember { mutableStateOf<String?>(null) }
    var proxyMsg by remember { mutableStateOf<String?>(null) }
    var mirrorText by remember { mutableStateOf<String?>(null) }
    var mirrorMsg by remember { mutableStateOf<String?>(null) }
    var mirrorsExpanded by remember { mutableStateOf(false) }
    var cdnMsg by remember { mutableStateOf<String?>(null) }
    var cdnServers by remember { mutableStateOf<List<Triple<String, String, Int>>>(emptyList()) }
    var cdnTesting by remember { mutableStateOf(false) }
    // 文件访问权限要在回到设置页时重查：去系统设置里授完权，返回后立刻要看到「已授权」
    var allFiles by remember { mutableStateOf(Native.get()?.allFilesAccess() == true) }

    suspend fun refresh() {
        settings = Api.get("/api/settings")
        // 已登录时把账号回填到输入框（网页版也是这么做的），退出后重新登录不用再手打
        if (account.isBlank()) account = settings?.str("accountName").orEmpty()
        login = Api.get("/api/login/status")
        loadError = null
        runCatching {
            val arr = Api.get("/api/cdn/nodes").arrOf("servers")
            cdnServers = if (arr == null) emptyList() else (0 until arr.length()).mapNotNull { i ->
                val o = arr.optJSONObject(i) ?: return@mapNotNull null
                Triple(
                    o.str("host"),
                    if (o.optBoolean("ok", false)) "${o.optInt("latencyMs", 0)} ms" else "✘",
                    if (o.optBoolean("ok", false)) 1 else 0,
                )
            }
        }
    }

    LaunchedEffect(Unit) {
        allFiles = Native.get()?.allFilesAccess() == true
        runCatching { refresh() }.onFailure { loadError = it.message }
    }

    // 从系统设置页（文件访问权限、亮度授权之类）切回来时刷新：权限状态和设置项都重新读一遍
    DisposableEffect(Unit) {
        val owner = context as? LifecycleOwner
        val obs = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                allFiles = Native.get()?.allFilesAccess() == true
                scope.launch { runCatching { refresh() } }
            }
        }
        owner?.lifecycle?.addObserver(obs)
        onDispose { owner?.lifecycle?.removeObserver(obs) }
    }

    // 登录进行中：轮询状态，完成后刷新设置
    val state = login?.str("state").orEmpty()
    LaunchedEffect(state) {
        if (state != "pending" && state != "needCode") return@LaunchedEffect
        while (true) {
            delay(1500)
            val r = runCatching { Api.get("/api/login/status") }.getOrNull() ?: continue
            login = r
            if (r.str("state") == "done") {
                runCatching { settings = Api.get("/api/settings") }
                hint = t("✔ 已登录：","✔ Signed in: ") + r.str("accountName").ifEmpty { t("未知账号","Unknown account") }
                break
            }
            if (r.str("state") == "failed") {
                hint = "✘ " + r.str("error").ifEmpty { t("登录失败","Sign-in failed") }
                break
            }
        }
    }

    // 系统目录选择器回来：写回服务并刷新
    DisposableEffect(Unit) {
        Native.onOutputDir = { path ->
            scope.launch {
                runCatching { Api.post("/api/settings", JSONObject().put("outputDir", path)) }
                    .onSuccess { dirMsg = t("✔ 输出目录已改为 $path","✔ Output folder set to $path"); refresh() }
                    .onFailure { dirMsg = t("✘ 写入失败：","✘ Write failed: ") + it.message }
            }
        }
        onDispose { Native.onOutputDir = null }
    }

    Column(Modifier.fillMaxSize()) {
        GlassHeader(t("设置","Settings"), com.wempkg.app.BuildConfig.VERSION_NAME + " · Compose") {}
        val d = settings
        if (d == null) {
            GlassHint(loadError ?: t("读取中…","Loading…"), Modifier.padding(16.dp)) {
                GlassButton(t("重试","Retry"), primary = true) {
                    scope.launch { runCatching { refresh() }.onFailure { loadError = it.message } }
                }
            }
            return@Column
        }
        Column(
            Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                // 底栏是 overlay，会盖住最后一张卡：留够它的高度，别让最后一行被吞掉
                .padding(
                    start = 16.dp,
                    end = 16.dp,
                    top = 4.dp,
                    bottom = if (GlassBridge.navVisible) 96.dp else 16.dp,
                ),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            // ---- 连接与账号 ----
            SettingsGroupTitle(t("连接与账号","Connection & account"), first = true)

            // ---- 运行模式（原启动页的职责收进来）----
            GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
                SectionTitle(t("运行模式","Mode"))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    GlassChoiceChip(t("本地","Local"), isLocal && !showRemote) {
                        showRemote = false
                        if (!isLocal) {
                            Native.get()?.startLocal()
                            onServerChange("http://127.0.0.1:3092")
                        }
                    }
                    GlassChoiceChip(t("远程","Remote"), showRemote) { showRemote = true }
                }
                Spacer(Modifier.height(10.dp))
                InfoRow(t("当前地址","Current URL"), currentUrl)
                if (showRemote) {
                    Spacer(Modifier.height(10.dp))
                    GlassInput(remoteUrl, { remoteUrl = it },
                        t("电脑端地址，如 http://192.168.1.5:${com.wempkg.app.AppPorts.REMOTE}",
                          "Remote address, e.g. http://192.168.1.5:${com.wempkg.app.AppPorts.REMOTE}"))
                    // 判据交给 NetUrl，和实际补端口的地方同一份实现（https 无端口不补、不提示）
                    val lacksPort = com.wempkg.app.NetUrl.lacksPort(remoteUrl)
                    if (lacksPort) {
                        Spacer(Modifier.height(6.dp))
                        Text(
                            t("没写端口，将按 ${com.wempkg.app.AppPorts.REMOTE} 连接（电脑端默认端口；写 ${com.wempkg.app.AppPorts.WEB} 是手机自己的服务）",
                              "No port given — connecting to ${com.wempkg.app.AppPorts.REMOTE} (the desktop default; ${com.wempkg.app.AppPorts.WEB} is the phone's own service)"),
                            color = Glass.InkFaint, fontSize = 11.sp,
                        )
                    }
                    Spacer(Modifier.height(8.dp))
                    GlassInput(remoteToken, { remoteToken = it }, t("远程访问 token（可留空）","Remote access token (optional)"), password = true)
                    Spacer(Modifier.height(10.dp))
                    GlassButton(t("连接远程","Connect"), primary = true, enabled = remoteUrl.isNotBlank()) {
                        val url = remoteUrl.trim()
                        // 地址里自带 ?token= 时优先用它，输入框留空也能连
                        val tok = remoteToken.trim().ifEmpty { Api.tokenOf(url) }
                        Native.get()?.startRemote(url, tok)
                        onToken(tok)
                        onServerChange(Api.apiBaseOf(url, com.wempkg.app.AppPorts.REMOTE))
                    }
                } else {
                    Spacer(Modifier.height(6.dp))
                    Text(t("本地模式：手机自己跑 Node + 打包引擎；要连电脑就在上面切「远程」。","Local: the phone runs Node and the packer itself. Switch to Remote to use a PC."), color = Glass.InkFaint, fontSize = 11.sp)
                }
            }

            // ---- 账号 ----
            GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
                SectionTitle(t("Steam 账号","Steam account"))
                val loggedIn = d.optBoolean("hasToken", false) || login?.optBoolean("hasToken", false) == true
                if (loggedIn) {
                    InfoRow(t("状态","Status"), t("已登录","Signed in"))
                    InfoRow(t("账号","Account"), d.str("accountName").ifEmpty { login?.str("accountName").orEmpty().ifEmpty { "—" } })
                    Spacer(Modifier.height(10.dp))
                    GlassButton(t("退出登录","Sign out")) {
                        scope.launch {
                            runCatching { Api.post("/api/logout") }
                                .onSuccess { hint = t("已退出登录","Signed out"); qrUrl = null; refresh() }
                                .onFailure { hint = "✘ " + it.message }
                        }
                    }
                } else {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        GlassChoiceChip(t("扫码登录","QR sign-in"), mode == "qr") { mode = "qr"; hint = null }
                        GlassChoiceChip(t("账号密码","Password sign-in"), mode == "password") { mode = "password"; hint = null }
                        // 远程模式下本地 Node 不启动，导入写的是本地文件、不参与远程鉴权 —— 不显示入口
                        if (isLocal) {
                            GlassChoiceChip(t("导入凭据","Import credential"), mode == "token") { mode = "token"; hint = null }
                        }
                    }
                    Spacer(Modifier.height(12.dp))

                    when (mode) {
                        "qr" -> {
                            val url = qrUrl
                            if (url == null) {
                                GlassButton(t("生成登录二维码","Generate QR"), primary = true, enabled = !busy) {
                                    runBusy {
                                        val r = runCatching { Api.post("/api/login/start") }.getOrNull()
                                        val u = r?.str("url").orEmpty()
                                        if (u.isNotEmpty()) {
                                            qrUrl = u
                                            login = JSONObject().put("state", "pending")
                                            hint = t("用 Steam App 扫码确认","Scan with the Steam app")
                                        } else {
                                            hint = "✘ " + (r?.str("error").orEmpty().ifEmpty { t("生成失败","Generation failed") })
                                        }
                                    }
                                }
                            } else {
                                QrImage(url, Modifier.align(Alignment.CenterHorizontally))
                                Spacer(Modifier.height(8.dp))
                                Text(
                                    stateText(login),
                                    color = Glass.InkDim,
                                    fontSize = 12.sp,
                                    modifier = Modifier.align(Alignment.CenterHorizontally),
                                )
                                Spacer(Modifier.height(8.dp))
                                GlassButton(t("重新生成","Regenerate")) { qrUrl = null; hint = null }
                            }
                        }

                        "password" -> {
                            GlassInput(account, { account = it }, t("Steam 账号","Steam account"))
                            Spacer(Modifier.height(8.dp))
                            GlassInput(password, { password = it }, t("密码","Password"), password = true)
                            if (state == "needCode") {
                                Spacer(Modifier.height(8.dp))
                                GlassInput(guardCode, { guardCode = it }, t("Steam Guard 验证码","Steam Guard code"))
                                Spacer(Modifier.height(8.dp))
                                GlassButton(t("提交验证码","Submit code"), primary = true, enabled = !busy) {
                                    runBusy {
                                        val r = runCatching {
                                            Api.post("/api/login/code", JSONObject().put("code", guardCode.trim()))
                                        }.getOrNull()
                                        hint = if (r?.optBoolean("ok", false) == true) t("验证码已提交","Code submitted") else "✘ " + (r?.str("error").orEmpty())
                                    }
                                }
                            } else {
                                Spacer(Modifier.height(10.dp))
                                GlassButton(t("登录","Sign in"), primary = true, enabled = !busy) {
                                    runBusy {
                                        val r = runCatching {
                                            Api.post(
                                                "/api/login/credentials",
                                                JSONObject().put("accountName", account.trim()).put("password", password),
                                            )
                                        }.getOrNull()
                                        if (r == null) {
                                            hint = t("✘ 请求失败","✘ Request failed")
                                        } else {
                                            login = JSONObject()
                                                .put("state", r.str("state").ifEmpty { if (r.optBoolean("ok", false)) "pending" else "failed" })
                                                .put("error", r.str("error"))
                                            hint = if (r.optBoolean("ok", false)) t("已提交，按提示确认","Submitted — confirm on your phone") else "✘ " + r.str("error")
                                        }
                                    }
                                }
                            }
                        }

                        else -> {
                            if (!isLocal) {
                                // 用户可能在本地模式切到 token 后又切到远程：这里兜一层，别让输入框误导
                                Text(
                                    t("远程模式请在服务端登录，本地导入不生效","Sign in on the server in remote mode"),
                                    color = Glass.InkDim, fontSize = 12.sp,
                                )
                            } else {
                                GlassInput(tokenText, { tokenText = it }, t("粘贴 token.json 的内容","Paste the contents of token.json"), singleLine = false, minHeight = 96.dp)
                                Spacer(Modifier.height(10.dp))
                                GlassButton(
                                    t("导入凭据","Import credential"),
                                    primary = true,
                                    enabled = tokenText.isNotBlank() && !busy,
                                ) {
                                    runBusy {
                                        // 走与扫码/密码登录同一条 HTTP 通道，服务端统一加密落盘（S1）
                                        val r = runCatching {
                                            Api.post("/api/login/import-token", JSONObject().put("blob", tokenText.trim()))
                                        }.getOrNull()
                                        val ok = r?.optBoolean("ok", false) == true
                                        hint = if (ok) {
                                            tokenText = ""
                                            "✔ 凭据已导入"
                                        } else {
                                            "✘ " + (r?.str("error").orEmpty().ifEmpty { t("请求失败","Request failed") })
                                        }
                                        if (ok) refresh()
                                    }
                                }
                            }
                        }
                    }
                }
                hint?.let {
                    Spacer(Modifier.height(10.dp))
                    Text(it, color = if (it.startsWith("✘")) Glass.Danger else Glass.InkDim, fontSize = 11.sp)
                }
            }

            // ---- 存储：输出目录 + 播放缓存 ----
            SettingsGroupTitle(t("存储","Storage"))
            GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
                SubSectionTitle(t("输出目录","Output folder"))
                InfoRow(t("当前","Current"), d.str("outputDir").ifEmpty { t("未设置","Not set") })
                InfoRow(t("默认","Default"), d.str("defaultOutputDir"))
                Spacer(Modifier.height(10.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    GlassButton(t("选择目录","Choose folder"), modifier = Modifier.weight(1f), primary = true) {
                        Native.get()?.pickFolder()
                    }
                    GlassButton(t("恢复默认","Reset"), modifier = Modifier.weight(1f), enabled = !busy) {
                        val def = d.str("defaultOutputDir")
                        if (def.isBlank()) {
                            dirMsg = t("当前环境没有默认目录","No default folder here")
                        } else {
                            busy = true
                            scope.launch {
                                try {
                                    runCatching { Api.post("/api/settings", JSONObject().put("outputDir", def)) }
                                        .onSuccess { dirMsg = t("✔ 已恢复默认目录","✔ Restored default folder"); refresh() }
                                        .onFailure { dirMsg = "✘ " + it.message }
                                } finally {
                                    busy = false
                                }
                            }
                        }
                    }
                }
                dirMsg?.let {
                    Spacer(Modifier.height(8.dp))
                    Text(it, color = if (it.startsWith("✘")) Glass.Danger else Glass.InkDim, fontSize = 11.sp)
                }

                SettingsDivider()
                SubSectionTitle(t("播放缓存","Play cache"))
                var cacheLoad by remember { mutableStateOf(true) }
                var cacheBytes by remember { mutableStateOf(0L) }
                var cacheCount by remember { mutableStateOf(0) }
                var cacheBusy by remember { mutableStateOf(false) }

                suspend fun loadCache() {
                    val r = runCatching { Api.get("/api/play/cache") }.getOrNull()
                    cacheLoad = false
                    if (r == null) return
                    cacheBytes = r.optLong("total", 0L)
                    cacheCount = r.optJSONArray("items")?.length() ?: 0
                }

                LaunchedEffect(d.str("outputDir")) { loadCache() }

                InfoRow(
                    t("已占用","Used"),
                    if (cacheLoad) t("读取中…","Loading…") else String.format("%.1f MB · %d 个视频", cacheBytes / 1048576.0, cacheCount),
                )
                Text(
                    t("在线播放过的视频会完整缓存在输出目录的 play 下，方便下次秒开；清掉不影响已打包的 mpkg。","Videos you streamed are cached under play/ in the output folder for instant replay. Clearing does not touch packed mpkg files."),
                    color = Glass.InkFaint,
                    fontSize = 11.sp,
                    modifier = Modifier.padding(top = 4.dp),
                )
                Spacer(Modifier.height(10.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    GlassButton(t("刷新","Refresh"), modifier = Modifier.weight(1f), enabled = !cacheBusy) {
                        cacheBusy = true
                        scope.launch {
                            try { loadCache() } finally { cacheBusy = false }
                        }
                    }
                    GlassButton(t("清理全部","Clear all"), modifier = Modifier.weight(1f), enabled = !cacheBusy && cacheCount > 0) {
                        cacheBusy = true
                        scope.launch {
                            try {
                                runCatching { Api.post("/api/play/cache", JSONObject().put("all", true)) }
                                    .onSuccess { cacheMsg = t("✔ 播放缓存已清空","✔ Play cache cleared") }
                                    .onFailure { cacheMsg = "✘ " + it.message }
                                loadCache()
                            } finally {
                                cacheBusy = false
                            }
                        }
                    }
                }
                cacheMsg?.let {
                    Spacer(Modifier.height(8.dp))
                    Text(it, color = if (it.startsWith("✘")) Glass.Danger else Glass.InkDim, fontSize = 11.sp)
                }
            }

            // ---- 网络：代理 + 下载节点 ----
            SettingsGroupTitle(t("网络","Network"))
            GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
                SubSectionTitle(t("网络代理","Proxy"))
                InfoRow(t("当前","Current"), d.str("proxy").ifEmpty { t("跟随系统","System") })
                InfoRow(t("系统代理","System proxy"), d.str("defaultProxy").ifEmpty { "—" })
                Spacer(Modifier.height(10.dp))
                GlassInput(
                    proxyText ?: d.str("proxy"),
                    { proxyText = it },
                    t("http://127.0.0.1:7890（留空 = 跟随系统）","http://127.0.0.1:7890 (empty = follow system)"),
                )
                Spacer(Modifier.height(10.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    GlassButton(t("保存","Save"), modifier = Modifier.weight(1f), primary = true, enabled = !busy) {
                        runBusy {
                            val value = proxyText ?: d.str("proxy")
                            runCatching { Api.post("/api/settings", JSONObject().put("proxy", value)) }
                                .onSuccess {
                                    proxyMsg = t("✔ 已保存","✔ Saved")
                                    proxyText = null
                                    refresh()
                                }
                                .onFailure { proxyMsg = "✘ " + it.message }
                        }
                    }
                    GlassButton(t("测试","Test"), modifier = Modifier.weight(1f), enabled = !busy) {
                        runBusy {
                            // 必须用输入框里的值测，不能测已保存的那份
                            val value = proxyText ?: d.str("proxy")
                            val r = runCatching {
                                Api.post("/api/proxy/test", JSONObject().put("proxy", value))
                            }.getOrNull()
                            proxyMsg = when {
                                r == null -> t("✘ 测试失败","✘ Test failed")
                                r.optBoolean("ok", false) ->
                                    t("✔ 可用：","✔ OK: ") + "HTTP " + r.intOf("status", 0) + " · " + r.intOf("ms", 0) + " ms"
                                else -> "✘ " + r.str("error").ifEmpty { r.str("message").ifEmpty { t("不可用","Unavailable") } }
                            }
                        }
                    }
                }
                Spacer(Modifier.height(8.dp))
                GlassButton(t("恢复默认","Reset"), modifier = Modifier.fillMaxWidth(), enabled = !busy) {
                    runBusy {
                        runCatching { Api.post("/api/settings", JSONObject().put("proxy", "")) }
                            .onSuccess {
                                proxyMsg = t("✔ 已恢复跟随系统","✔ Back to system proxy")
                                proxyText = null
                                refresh()
                            }
                            .onFailure { proxyMsg = "✘ " + it.message }
                    }
                }
                proxyMsg?.let { Spacer(Modifier.height(8.dp)); Text(it, color = if (it.startsWith("✘")) Glass.Danger else Glass.InkDim, fontSize = 11.sp) }

                SettingsDivider()
                SubSectionTitle(t("下载节点","Download nodes"))
                Text(
                    t("下载按这里的延迟顺序走，节点失败自动换下一台。","Downloads follow this latency order and fail over to the next node."),
                    color = Glass.InkFaint,
                    fontSize = 11.sp,
                )
                Spacer(Modifier.height(8.dp))
                var cdnExpanded by remember { mutableStateOf(false) }
                if (cdnServers.isEmpty()) {
                    Text(t("还没有测速结果，点「测速」开始。","No results yet — tap Speed test."), color = Glass.InkFaint, fontSize = 11.sp)
                } else {
                    val shown = if (cdnExpanded) cdnServers else cdnServers.take(4)
                    shown.forEach { (host, ms, ok) ->
                        Row(
                            Modifier.fillMaxWidth().padding(vertical = 3.dp),
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(host, color = Glass.InkDim, fontSize = 11.sp, maxLines = 1, modifier = Modifier.weight(1f))
                            Text(ms, color = if (ok == 1) Glass.Ok else Glass.Danger, fontSize = 11.sp, modifier = Modifier.padding(start = 12.dp))
                        }
                    }
                    if (cdnServers.size > 4) {
                        Spacer(Modifier.height(6.dp))
                        GlassButton(
                            if (cdnExpanded) t("收起","Collapse") else t("展开全部（${cdnServers.size}）","Show all (${cdnServers.size})"),
                            modifier = Modifier.fillMaxWidth(),
                        ) { cdnExpanded = !cdnExpanded }
                    }
                }
                Spacer(Modifier.height(10.dp))
                GlassButton(
                    if (cdnTesting) t("测速中…","Testing…") else t("测速","Speed test"),
                    modifier = Modifier.fillMaxWidth(),
                    primary = true,
                    enabled = !cdnTesting,
                ) {
                    cdnTesting = true
                    cdnMsg = t("正在测速，可能要点时间…","Testing — this can take a while…")
                    scope.launch {
                        val r = runCatching { Api.post("/api/cdn/test", JSONObject()) }.getOrNull()
                        cdnMsg = when {
                            r == null -> t("✘ 测速失败","✘ Speed test failed")
                            r.optBoolean("ok", false) -> t("✔ 测速完成","✔ Speed test done")
                            else -> "✘ " + r.str("error").ifEmpty { t("测速失败","Speed test failed") }
                        }
                        runCatching { refresh() }
                        cdnTesting = false
                    }
                }
                cdnMsg?.let {
                    Spacer(Modifier.height(8.dp))
                    Text(it, color = if (it.startsWith("✘")) Glass.Danger else Glass.InkDim, fontSize = 11.sp)
                }
            }

            // ---- 外观 ----
            SettingsGroupTitle(t("外观","Appearance"))
            GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
                SectionTitle(t("显示","Display"))
                Text(t("界面外观","Appearance"), color = Glass.InkFaint, fontSize = 11.sp)
                Spacer(Modifier.height(8.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf("auto" to t("跟随系统","System"), "light" to t("浅色","Light"), "dark" to t("深色","Dark")).forEach { (k, label) ->
                        GlassChoiceChip(label, themeMode == k) { onThemeMode(k) }
                    }
                }
                Spacer(Modifier.height(12.dp))
                Text(t("界面风格","UI style"), color = Glass.InkFaint, fontSize = 11.sp)
                Spacer(Modifier.height(8.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    GlassChoiceChip(t("玻璃","Glass"), uiStyle != "miuix") { onUiStyle("glass") }
                    GlassChoiceChip("Miuix", uiStyle == "miuix") { onUiStyle("miuix") }
                }
                Spacer(Modifier.height(6.dp))
                Text(
                    t("Miuix：取消玻璃模糊与透镜，回到 HyperOS 实底卡片（低端机更跟手）。",
                      "Miuix: no blur or lens — flat HyperOS cards, smoother on low-end devices."),
                    color = Glass.InkFaint, fontSize = 11.sp,
                )
                Spacer(Modifier.height(12.dp))
                Text(t("语言", "Language"), color = Glass.InkFaint, fontSize = 11.sp)
                Spacer(Modifier.height(8.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    GlassChoiceChip("中文", !langEn) { onLang(false) }
                    GlassChoiceChip("English", langEn) { onLang(true) }
                }
                Spacer(Modifier.height(8.dp))
                Text(t("只影响这台设备的界面颜色，不影响打包结果。","Affects this device's UI only — not packing results."), color = Glass.InkFaint, fontSize = 11.sp)
            }

            // ---- 版本与更新 ----
            SettingsGroupTitle(t("更新","Updates"))
            GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
                SectionTitle(t("版本与更新","Version & updates"))
                Text(
                    com.wempkg.app.BuildConfig.VERSION_NAME,
                    color = Glass.Ink,
                    fontSize = 20.sp,
                    fontWeight = FontWeight.Bold,
                    maxLines = 1,
                )
                Spacer(Modifier.height(3.dp))
                Text(
                    d.str("platform").ifEmpty { "Android" } + " · " + d.str("engine").ifEmpty { t("未就绪","Not ready") },
                    color = Glass.InkFaint,
                    fontSize = 11.sp,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                Spacer(Modifier.height(12.dp))
                // 更新通道：稳定版只收正式发布；Beta 直接拿最新的预发布包
                Text(t("更新通道","Update channel"), color = Glass.InkFaint, fontSize = 11.sp)
                Spacer(Modifier.height(6.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    GlassChoiceChip(t("稳定版","Stable"), channel == "stable", dense = true) {
                        channel = "stable"; UiPrefs.setChannel(context, "stable"); updateMsg = null; pending = null
                    }
                    GlassChoiceChip(t("Beta 版","Beta"), channel == "beta", dense = true) {
                        channel = "beta"; UiPrefs.setChannel(context, "beta"); updateMsg = null; pending = null
                    }
                }
                Spacer(Modifier.height(10.dp))
                GlassButton(
                    t("检查更新","Check update"),
                    modifier = Modifier.fillMaxWidth(),
                    primary = true,
                    enabled = !busy,
                ) {
                        runBusy {
                            val cur = com.wempkg.app.BuildConfig.VERSION_NAME
                            // 不能用 runCatching：它会把「离开页面导致协程被取消」抛的 CancellationException 一起吞掉，
                            // 于是用户切走页面被记成「本地服务不可达」（beta.8 诊断包 13:03 那条就是这么来的）
                            val res = try {
                                Result.success(Api.get("/api/update/check?force=1&channel=" + channel + "&current=" + cur))
                            } catch (c: kotlinx.coroutines.CancellationException) {
                                throw c
                            } catch (e: Exception) {
                                Result.failure(e)
                            }
                            val r = res.getOrNull()
                            val ex = res.exceptionOrNull()
                            // 服务端要现查 GitHub，弱网下会比客户端的读超时更慢：超时要单独说清，别混成「连不上」
                            val timedOut = ex != null && (
                                ex is java.net.SocketTimeoutException ||
                                    ex.cause is java.net.SocketTimeoutException ||
                                    ex.message?.contains("timed out", true) == true
                                )
                            if (r == null) {
                                Logx.e(
                                    "update",
                                    if (timedOut) "检查更新超时（服务端在查 GitHub）" else "检查更新失败（本地服务不可达）",
                                    ex,
                                )
                            }
                            val apk = r?.objOf("release")?.objOf("assets")?.objOf("apk")
                            // 服务端会把「加速地址 → GitHub 直链」按顺序放进 urls；旧服务端只有 url
                            val apkUrls = apk?.arrOf("urls")?.let { a ->
                                (0 until a.length()).mapNotNull { i -> runCatching { a.getString(i) }.getOrNull() }
                            }.orEmpty()
                            // 附件直链没探通时不把用户往一个可能 404 的链接上引，改走「下载页」
                            val unverified = r?.optBoolean("apkUnverified", false) == true
                            pending = if (r != null && r.optBoolean("hasUpdate", false) && apk != null && !unverified) {
                                // sha256 由服务端从 Release 附件透传（API 的 digest，或猜直链时的 .apk.sha256）
                                Upd(r.str("latest"), apk.str("url"), r.objOf("release")?.str("url") ?: "", apk.str("sha256"), apkUrls)
                            } else null
                            val err = r?.str("error") ?: ""
                            updateMsg = when {
                                r == null -> if (timedOut)
                                    t("✘ 检查超时：本地服务正在查 GitHub，稍后再试","✘ Check timed out: the local service is querying GitHub, try again later")
                                else
                                    t("✘ 检查失败：连不上本地服务","✘ Check failed: local service unreachable")
                                err.isNotEmpty() -> t("✘ 检查失败：","✘ Check failed: ") + err
                                r.optBoolean("hasUpdate", false) && apk == null ->
                                    t("发现 ","Update available: ") + r.str("latest") + t("，但该版本没有 APK 包"," but no APK asset")
                                r.optBoolean("hasUpdate", false) && unverified ->
                                    t("发现 ","Update available: ") + r.str("latest") +
                                        t("，附件直链没校验通，去「下载页」装"," — the APK link could not be verified, use Releases")
                                r.optBoolean("hasUpdate", false) ->
                                    t("发现新版本 ","Update available: ") + r.str("latest") + t("（当前 "," (current ") + r.str("current") + t("）",")")
                                // 稳定通道里躺着 beta：不说清楚会以为仓库没发布
                                channel == "stable" && cur.contains("-") && r.str("betaLatest").isNotEmpty() ->
                                    t(
                                        "稳定通道最新 ${r.str("stableLatest")}；Beta 通道有 ${r.str("betaLatest")}，切到 Beta 再检查",
                                        "Stable latest is ${r.str("stableLatest")}; Beta has ${r.str("betaLatest")} — switch to Beta to get it",
                                    )
                                else -> {
                                    val chName = if (channel == "stable") t("稳定通道","stable") else t("Beta 通道","beta")
                                    t("已是最新：","Up to date: ") + r.str("latest").ifEmpty { cur } +
                                        t("（当前 ","(current ") + cur + " / " + chName + "）"
                                }
                            }
                            if (r != null) {
                                if (r.optBoolean("hasUpdate", false)) {
                                    Logx.event("update", "检查更新：当前 $cur → 最新 " + r.str("latest") + " channel=$channel")
                                } else {
                                    Logx.event("update", "检查更新：已最新 $cur channel=$channel")
                                }
                            }
                        }
                    }
                Spacer(Modifier.height(8.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    GlassButton(t("下载页","Releases"), modifier = Modifier.weight(1f)) {
                        openUrl(context, pending?.page ?: "https://github.com/MacroCN/we-mpkg-rs/releases")
                    }
                    GlassButton(t("问题反馈","Issues"), modifier = Modifier.weight(1f)) {
                        openUrl(context, "https://github.com/MacroCN/we-mpkg-rs/issues")
                    }
                }
                updateMsg?.let { Spacer(Modifier.height(8.dp)); Text(it, color = Glass.InkDim, fontSize = 11.sp) }
                // 直接下更新包：下载跑在 UpdateDownloader 里，切页面不会中断
                pending?.let { (ver, apkUrl, _, apkSha, apkUrls) ->
                    Spacer(Modifier.height(10.dp))
                    // 附件名带 ABI（Release 里就是 arm64/armv7 两份），本地落盘也照这个命名，
                    // 免得下载目录里分不清下的是哪一份
                    val abi = if (android.os.Build.SUPPORTED_ABIS.any { it.contains("arm64") }) "arm64" else "armv7"
                    val name = "we-mpkg-rs-android-$abi-$ver.apk"
                    // apkSha 为空（老版本服务端 / 猜直链且没旁路文件）时退化成只校验字节数；
                    // 有值就一定是官方摘要，下载完/复用前都会核一遍
                    val done = if (dl.version == ver) dl.file
                    else UpdateDownloader.existing(context, name, apkSha)
                        ?: UpdateDownloader.adoptLegacy(context, "we-mpkg-rs-android-$ver.apk", name, apkSha)
                    GlassButton(
                        when {
                            dlBusy && dl.version == ver ->
                                t("下载中 ","Downloading ") + (if (dl.percent >= 0) "${dl.percent}%" else dl.mbText)
                            done != null -> t("安装 ${ver}","Install ${ver}")
                            else -> t("下载 ${ver} 安装包","Download ${ver} APK")
                        },
                        primary = true,
                        enabled = !dlBusy,
                    ) {
                        if (done != null) {
                            val ok = UpdateInstaller.install(context, done)
                            updateMsg = if (ok) t("已打开安装器","Opening installer")
                            else t("请在系统里允许「安装未知应用」后重试","Allow installing unknown apps, then retry")
                        } else {
                            val urls = if (apkUrls.isNotEmpty()) apkUrls else listOf(apkUrl)
                            UpdateDownloader.start(context, urls, name, ver, apkSha)
                        }
                    }
                    if (dlBusy && dl.version == ver) {
                        Spacer(Modifier.height(8.dp))
                        Box(
                            Modifier
                                .fillMaxWidth()
                                .height(4.dp)
                                .clip(RoundedCornerShape(2.dp))
                                .background(Color(0x22FFFFFF)),
                        ) {
                            Box(
                                Modifier
                                    .fillMaxWidth((dl.percent.coerceIn(0, 100) / 100f))
                                    .height(4.dp)
                                    .clip(RoundedCornerShape(2.dp))
                                    .background(Glass.Blue),
                            )
                        }
                        Spacer(Modifier.height(4.dp))
                        Text(
                            dl.mbText + if (dl.resumedFrom > 0) t(" · 已从断点续传"," · resumed") else "",
                            color = Glass.InkFaint, fontSize = 10.sp,
                        )
                    } else if (!dlBusy && dl.version == ver && dl.error != null) {
                        Spacer(Modifier.height(6.dp))
                        Text(
                            t("✘ ","✘ ") + dl.error + if (dl.resumedFrom > 0) t("（进度已保留，可继续下载）"," (progress kept, download to resume)") else "",
                            color = Glass.InkDim, fontSize = 10.sp,
                        )
                    }
                }

                SettingsDivider()
                val savedMirrors = d.arrOf("githubMirrors")?.let { a ->
                    (0 until a.length()).mapNotNull { i -> runCatching { a.getString(i) }.getOrNull() }
                }.orEmpty()
                val defaultMirrors = d.arrOf("defaultGithubMirrors")?.let { a ->
                    (0 until a.length()).mapNotNull { i -> runCatching { a.getString(i) }.getOrNull() }
                }.orEmpty()
                val mirrorSummary = if (savedMirrors.isEmpty()) {
                    if (defaultMirrors.isEmpty()) t("内置默认","Built-in default")
                    else t("内置默认 · ${defaultMirrors.size} 个节点","Built-in · ${defaultMirrors.size} nodes")
                } else {
                    t("自定义 · ${savedMirrors.size} 个节点","Custom · ${savedMirrors.size} nodes")
                }
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(Modifier.weight(1f)) {
                        Text(
                            t("更新加速","Update mirrors"),
                            color = Glass.Ink,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                        Spacer(Modifier.height(3.dp))
                        Text(
                            mirrorSummary,
                            color = Glass.InkFaint,
                            fontSize = 11.sp,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    Box(Modifier.padding(start = 12.dp)) {
                        GlassButton(if (mirrorsExpanded) t("收起","Collapse") else t("配置","Configure")) {
                            mirrorsExpanded = !mirrorsExpanded
                        }
                    }
                }
                if (mirrorsExpanded) {
                    Spacer(Modifier.height(10.dp))
                    GlassInput(
                        mirrorText ?: savedMirrors.joinToString(", "),
                        { mirrorText = it },
                        t("留空 = 内置默认；多个用逗号分隔", "Empty = built-in; separate with commas"),
                    )
                    Spacer(Modifier.height(6.dp))
                    // 默认地址比较长，用可换行的 Text，不要塞进 InfoRow 的单行 value 里
                    Text(
                        t("内置默认：","Built-in: ") + defaultMirrors.joinToString(" / "),
                        color = Glass.InkFaint,
                        fontSize = 11.sp,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Spacer(Modifier.height(10.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        GlassButton(t("保存","Save"), modifier = Modifier.weight(1f), primary = true, enabled = !busy) {
                            runBusy {
                                val value = (mirrorText ?: savedMirrors.joinToString(", ")).trim()
                                runCatching { Api.post("/api/settings", JSONObject().put("githubMirrors", value)) }
                                    .onSuccess {
                                        mirrorMsg = t("✔ 已保存，下次检查更新生效","✔ Saved; used on next update check")
                                        mirrorText = null
                                        refresh()
                                    }
                                    .onFailure { mirrorMsg = "✘ " + it.message }
                            }
                        }
                        GlassButton(t("恢复默认","Reset"), modifier = Modifier.weight(1f), enabled = !busy) {
                            runBusy {
                                runCatching { Api.post("/api/settings", JSONObject().put("githubMirrors", "")) }
                                    .onSuccess {
                                        mirrorMsg = t("✔ 已恢复内置默认","✔ Back to built-in default")
                                        mirrorText = null
                                        refresh()
                                    }
                                    .onFailure { mirrorMsg = "✘ " + it.message }
                            }
                        }
                    }
                    mirrorMsg?.let { Spacer(Modifier.height(8.dp)); Text(it, color = if (it.startsWith("✘")) Glass.Danger else Glass.InkDim, fontSize = 11.sp) }
                    Spacer(Modifier.height(8.dp))
                    Text(
                        t(
                            "按前缀填写（如 https://ghfast.top），下载时自动拼成“前缀 + 原始 GitHub 链接”；多个用逗号分隔。下载走全部候选，更新检查会自动跳过不支持网页的纯文件代理。",
                            "Enter a prefix (e.g. https://ghfast.top); the original GitHub URL is appended. Separate multiple with commas. Downloads try all; update checks skip file-only proxies.",
                        ),
                        color = Glass.InkFaint,
                        fontSize = 11.sp,
                    )
                }
            }

            // ---- 维护 ----
            SettingsGroupTitle(t("维护","Maintenance"))
            GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
                SectionTitle(t("诊断","Diagnostics"))
                Text(
                    t(
                        "开启后记录网络耗时、启动时间线和性能采样，用于排查卡顿、耗电与下载失败；会增加耗电和日志体积，只在排查问题时开。",
                        "Records network timings, startup trace and perf samples for diagnosing jank, battery drain and download failures. Costs extra battery and log space — enable only while diagnosing.",
                    ),
                    color = Glass.InkFaint, fontSize = 11.sp,
                )
                Spacer(Modifier.height(10.dp))
                InfoRow(t("诊断模式","Diagnostic mode"), if (diagOn) t("开启","On") else t("关闭","Off"))
                Spacer(Modifier.height(4.dp))
                InfoRow(t("日志占用","Log size"), logSize)
                Spacer(Modifier.height(4.dp))
                InfoRow(t("项目","Project"), "MacroCN/we-mpkg-rs")
                Spacer(Modifier.height(6.dp))
                GlassButton(if (diagOn) t("关闭诊断模式","Turn off") else t("开启诊断模式","Turn on")) {
                    val host = Native.get()
                    if (host == null) {
                        diagMsg = t("当前环境不支持","Not supported here")
                    } else {
                        diagMsg = host.setDiagMode(!diagOn)
                        diagOn = host.diagMode()
                    }
                }
                Spacer(Modifier.height(8.dp))
                GlassButton(t("导出诊断包","Export diagnostics")) {
                    confirmDiagExport = true
                }
                Spacer(Modifier.height(8.dp))
                GlassButton(t("清空日志","Clear logs")) {
                    val host = Native.get()
                    diagMsg = host?.clearLogs() ?: t("当前环境不支持","Not supported here")
                    logSize = host?.logStats() ?: logSize
                }
                diagMsg?.let {
                    Spacer(Modifier.height(8.dp))
                    Text(it, color = Glass.InkDim, fontSize = 11.sp)
                }
            }

            if (confirmDiagExport) {
                AlertDialog(
                    onDismissRequest = { confirmDiagExport = false },
                    containerColor = Glass.cardHigh,
                    title = { Text(t("导出诊断包？","Export diagnostics?"), color = Glass.Ink) },
                    text = {
                        Text(
                            t(
                                "将打包：设备型号与系统版本、应用设置（代理账号密码已脱敏）、最近日志与崩溃记录。\n不含账号凭据、Cookie、下载的壁纸文件。\n导出后请自行确认分享对象。",
                                "Includes device model, OS version, app settings (proxy credentials redacted), recent logs and crash records.\nNo account credentials, cookies or downloaded wallpapers.\nPlease check who you share it with.",
                            ),
                            color = Glass.InkDim, fontSize = 12.sp,
                        )
                    },
                    confirmButton = {
                        TextButton(onClick = {
                            confirmDiagExport = false
                            val host = Native.get()
                            diagMsg = host?.exportDiagnostics() ?: t("当前环境不支持","Not supported here")
                            logSize = host?.logStats() ?: logSize
                        }) { Text(t("导出","Export"), color = Glass.Blue) }
                    },
                    dismissButton = {
                        TextButton(onClick = { confirmDiagExport = false }) {
                            Text(t("取消","Cancel"), color = Glass.InkDim)
                        }
                    },
                )
            }

            GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
                SectionTitle(t("应用","App"))
                InfoRow(
                    t("文件访问权限","File access"),
                    if (allFiles) t("已授权","Granted") else t("未授权（只能存应用私有目录）","Not granted (app-private only)"),
                )
                Spacer(Modifier.height(8.dp))
                GlassButton(t("去授权","Grant"), modifier = Modifier.fillMaxWidth()) {
                    Native.get()?.requestAllFiles()
                    // 有的 ROM 授权后不会立刻走 onResume，稍后再查一次
                    scope.launch {
                        delay(1200)
                        allFiles = Native.get()?.allFilesAccess() == true
                    }
                }
                SettingsDivider()
                Text(
                    t("退出后会关闭本地 Node 服务，下载与打包会中断。","Exiting closes the local Node service; downloads and packing will stop."),
                    color = Glass.InkFaint,
                    fontSize = 11.sp,
                )
                Spacer(Modifier.height(10.dp))
                GlassButton(t("退出应用","Exit app"), modifier = Modifier.fillMaxWidth()) {
                    Native.get()?.quitApp() ?: run { hint = t("当前环境不支持退出","Not supported here") }
                }
            }
            Spacer(Modifier.height(if (GlassBridge.navVisible) 84.dp else 12.dp))
        }
    }
}

private fun openUrl(context: android.content.Context, url: String) {
    runCatching {
        context.startActivity(
            android.content.Intent(android.content.Intent.ACTION_VIEW, android.net.Uri.parse(url))
                .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK),
        )
    }
}

@Composable
private fun QrImage(content: String, modifier: Modifier = Modifier) {
    val bitmap = remember(content) { runCatching { qrBitmap(content, 512) }.getOrNull() }
    if (bitmap == null) {
        Text(t("二维码生成失败，请重试","QR generation failed, try again"), color = Glass.Danger, fontSize = 12.sp)
        return
    }
    Box(Modifier.clip(RoundedCornerShape(18.dp)).background(Color.White).padding(10.dp)) {
        Image(bitmap.asImageBitmap(), contentDescription = t("登录二维码","Sign-in QR code"), modifier = modifier.size(200.dp))
    }
}

private fun qrBitmap(content: String, size: Int): Bitmap {
    val matrix = QRCodeWriter().encode(content, BarcodeFormat.QR_CODE, size, size)
    val pixels = IntArray(size * size)
    for (y in 0 until size) {
        for (x in 0 until size) {
            pixels[y * size + x] = if (matrix.get(x, y)) 0xFF05070C.toInt() else 0xFFFFFFFF.toInt()
        }
    }
    return Bitmap.createBitmap(pixels, size, size, Bitmap.Config.ARGB_8888)
}

private fun stateText(login: JSONObject?): String = when (login?.str("state")) {
    "pending" -> t("等待手机确认…","Waiting for phone approval…")
    "needCode" -> t("需要在下方填 Steam Guard 验证码","Enter the Steam Guard code below")
    "failed" -> "✘ " + (login?.str("error").orEmpty())
    else -> ""
}

@Composable
private fun SettingsGroupTitle(text: String, first: Boolean = false) {
    Text(
        text,
        color = Glass.InkFaint,
        fontSize = 11.sp,
        fontWeight = FontWeight.SemiBold,
        modifier = Modifier.padding(start = 4.dp, top = if (first) 0.dp else 14.dp),
    )
}

@Composable
private fun SubSectionTitle(text: String) {
    Text(text, color = Glass.InkDim, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
    Spacer(Modifier.height(6.dp))
}

@Composable
private fun SettingsDivider() {
    Spacer(Modifier.height(14.dp))
    Box(
        Modifier
            .fillMaxWidth()
            .height(1.dp)
            .background(Glass.edge),
    )
    Spacer(Modifier.height(14.dp))
}

@Composable
private fun SectionTitle(text: String) {
    Text(text, color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
    Spacer(Modifier.height(8.dp))
}

@Composable
private fun InfoRow(label: String, value: String) {
    Row(Modifier.fillMaxWidth().padding(vertical = 3.dp)) {
        Text(
            label,
            color = Glass.InkFaint,
            fontSize = 12.sp,
            modifier = Modifier.weight(0.4f),
        )
        Text(
            value,
            color = Glass.InkDim,
            fontSize = 12.sp,
            textAlign = TextAlign.End,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(0.6f).padding(start = 12.dp),
        )
    }
}
