package com.wempkg.app.ui

import com.wempkg.app.KeepAliveService
import com.wempkg.app.Logx
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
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
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.LifecycleOwner
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File

/** 测速结果的一行：直连和代理分开显示；代理列只作为资源下载的失败兜底 */
private data class CdnNodeRow(
    val host: String,
    val direct: String,
    val directOk: Boolean,
    val proxy: String,
    val proxyOk: Boolean,
    val proxyConfigured: Boolean,
    val anyOk: Boolean,
)

/** 设置：5 张分组卡；纯选项用行内下拉，只有复杂表单才进 Material3 底部面板 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SettingsScreen(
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
    // 用户主动选择走验证码备用通道时才展开验证码输入框（Steam 同时给确认方式时验证码不是必须的）
    var useCode by remember { mutableStateOf(false) }
    var tokenText by remember { mutableStateOf("") }
    var hint by remember { mutableStateOf<String?>(null) }
    // 切换登录方式时取消服务端进行中的会话，避免二维码/验证码状态在后台继续推进
    fun switchLoginMode(next: String) {
        if (mode == next) return
        mode = next
        qrUrl = null
        guardCode = ""
        useCode = false
        hint = null
        login = JSONObject().put("state", "idle")
        scope.launch { runCatching { Api.post("/api/login/cancel") } }
    }
    // 诊断：开关状态从原生侧读（以 files/.diag 是否存在为准），不另存一份
    var diagOn by remember { mutableStateOf(Native.get()?.diagMode() == true) }
    var diagMsg by remember { mutableStateOf<String?>(null) }
    var logMsg by remember { mutableStateOf<String?>(null) }
    // 日志采集总开关：状态以原生侧偏好为准（默认开）
    var logCapOn by remember { mutableStateOf(Native.get()?.logCapture() != false) }
    var logCapMsg by remember { mutableStateOf<String?>(null) }
    var logSize by remember { mutableStateOf("—") }
    var runtimeText by remember { mutableStateOf("—") }
    var saveHistory by remember { mutableStateOf(BrowseHistory.enabled(context)) }
    var confirmDiagExport by remember { mutableStateOf(false) }
    var confirmExit by remember { mutableStateOf(false) }
    // 液态玻璃配置：只读写本地 SP，不走网络下发
    var glassFloatOpen by remember { mutableStateOf(false) }
    var glassOpen by remember { mutableStateOf(false) }
    var glassText by remember { mutableStateOf("") }
    var glassMsg by remember { mutableStateOf<String?>(null) }
    var glassCustom by remember { mutableStateOf(GlassConfigStore.hasLocal(context)) }
    val isMiuix = uiStyle == "miuix"
    LaunchedEffect(isMiuix) {
        if (isMiuix) {
            glassFloatOpen = false
            glassOpen = false
        }
    }
    LaunchedEffect(Unit) {
        logSize = Native.get()?.logStats() ?: "—"
        // 本机运行时版本：Node / Rust 引擎 / assets buildId；拿不到就保持占位符，不影响其它设置
        runtimeText = try {
            val v = Api.get("/api/version")
            val rt = v.optJSONObject("rust")
            val parts = mutableListOf<String>()
            v.optString("node").takeIf { it.isNotBlank() }?.let { parts.add("Node $it") }
            rt?.optString("version")?.takeIf { it.isNotBlank() }?.let { parts.add("Rust $it") }
            v.optString("buildId").takeIf { it.isNotBlank() }?.let { parts.add("build ${it.take(8)}") }
            if (parts.isEmpty()) "—" else parts.joinToString(" · ")
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (_: Throwable) {
            "—"
        }
    }
    // 各面板自己的提示：之前都塞进 hint，导致「输出目录已改」跑到 Steam 账号卡片里
    var dirMsg by remember { mutableStateOf<String?>(null) }
    var cacheMsg by remember { mutableStateOf<String?>(null) }
    var updateMsg by remember { mutableStateOf<String?>(null) }
    // 更新通道：稳定 / Beta（存本机偏好，默认稳定）
    var channel by remember { mutableStateOf(UiPrefs.channel(context)) }
    // 检查到的新版本包放在 UpdateDownloader.pending 单例里：切到别的页签再回来，更新卡与下载进度不丢
    // 已下载/可复用的更新包。SHA-256 是几十 MB 的整文件读，不能在 Composable 里同步算，
    // 统一放到 LaunchedEffect + Dispatchers.IO，避免设置页组合时 ANR。
    var pendingDone by remember { mutableStateOf<File?>(null) }
    // 应用内下载：自己下（不走系统下载器）。状态放在 UpdateDownloader 单例里，
    // 页面只是观察者——切到别的页面再回来，进度接着走，不会归零重下
    val dl = UpdateDownloader.state
    val dlBusy = dl.running
    // 更新包的复用检查（可能要对几十 MB 的 APK 做 SHA-256）放到 IO 线程，
    // 组合阶段只读 pendingDone，别在 UI 线程扫整份文件。
    LaunchedEffect(UpdateDownloader.pending, dl.version, dl.file) {
        val p = UpdateDownloader.pending
        if (p == null) {
            pendingDone = null
            return@LaunchedEffect
        }
        val abi = if (android.os.Build.SUPPORTED_ABIS.any { it.contains("arm64") }) "arm64" else "armv7"
        val name = UpdateDownloader.apkFileName(abi, p.ver)
        pendingDone = withContext(Dispatchers.IO) {
            if (dl.version == p.ver) dl.file
            else UpdateDownloader.existing(context, name, p.sha256)
                ?: UpdateDownloader.adoptLegacy(context, UpdateDownloader.legacyApkFileName(p.ver), name, p.sha256)
        }
    }
    var proxyText by remember { mutableStateOf<String?>(null) }
    var proxyMsg by remember { mutableStateOf<String?>(null) }
    var mirrorText by remember { mutableStateOf<String?>(null) }
    var mirrorMsg by remember { mutableStateOf<String?>(null) }
    var cdnMsg by remember { mutableStateOf<String?>(null) }
    var cdnServers by remember { mutableStateOf<List<CdnNodeRow>>(emptyList()) }
    var cdnTesting by remember { mutableStateOf(false) }
    var cdnExpanded by remember { mutableStateOf(false) }
    // 文件访问权限要在回到设置页时重查：去系统设置里授完权，返回后立刻要看到「已授权」
    var allFiles by remember { mutableStateOf(Native.get()?.allFilesAccess() == true) }
    var activeSheet by remember { mutableStateOf<String?>(null) }
    // 播放缓存状态提升到页面顶层：面板打开/关闭不丢，主页面也能直接显示摘要
    var cacheLoad by remember { mutableStateOf(true) }
    var cacheBytes by remember { mutableStateOf(0L) }
    var cacheCount by remember { mutableStateOf(0) }
    var cacheBusy by remember { mutableStateOf(false) }
    // 存储清理（缓存/旧成品/重复成品）与播放缓存统一到「清理缓存」入口
    var storageData by remember { mutableStateOf<JSONObject?>(null) }
    var storageLoading by remember { mutableStateOf(false) }
    var storageErr by remember { mutableStateOf<String?>(null) }
    var storageBusy by remember { mutableStateOf(false) }
    var storageMsg by remember { mutableStateOf<String?>(null) }
    var storageMsgErr by remember { mutableStateOf(false) }
    var confirmCleanTarget by remember { mutableStateOf<String?>(null) }
    val pageScroll = rememberScrollState()
    TopBarScrollHider(pageScroll)
    LaunchedEffect(GlassBridge.scrollTopTick) { runCatching { pageScroll.animateScrollTo(0) } }

    suspend fun loadStorageData() {
        storageLoading = true
        storageErr = null
        try {
            val r = runCatching { Api.get("/api/storage") }.getOrNull() ?: return
            val err = r.str("error")
            if (err.isNotEmpty()) storageErr = err else storageData = r
        } finally {
            storageLoading = false
        }
    }

    suspend fun loadCache() {
        cacheLoad = true
        try {
            val r = runCatching { Api.get("/api/play/cache") }.getOrNull() ?: return
            cacheBytes = r.optLong("total", 0L)
            cacheCount = r.optJSONArray("items")?.length() ?: 0
        } finally {
            cacheLoad = false
        }
    }

    suspend fun loadCdnNodes(from: JSONObject? = null): JSONObject? {
        val r = from ?: runCatching { Api.get("/api/cdn/nodes") }.getOrNull() ?: return null
        val arr = r.arrOf("servers")
        cdnServers = if (arr == null) emptyList() else (0 until arr.length()).mapNotNull { i ->
            val o = arr.optJSONObject(i) ?: return@mapNotNull null
            val directObj = o.optJSONObject("direct")
            val proxyObj = o.optJSONObject("proxy")
            val directOk = directObj?.optBoolean("ok", false) ?: o.optBoolean("ok", false)
            val proxyConfigured = proxyObj?.optBoolean("configured", true) ?: false
            val proxyOk = proxyObj?.optBoolean("ok", false) == true
            val directMs = directObj?.optInt("latencyMs", 0) ?: o.optInt("latencyMs", 0)
            val proxyMs = proxyObj?.optInt("latencyMs", 0) ?: 0
            CdnNodeRow(
                o.str("host"),
                if (directOk) "$directMs ms" else "✘",
                directOk,
                when {
                    !proxyConfigured -> t("未配置","Not set")
                    proxyOk -> "$proxyMs ms"
                    else -> "✘"
                },
                proxyOk,
                proxyConfigured,
                directOk || proxyOk,
            )
        }
        return r
    }

    suspend fun refresh() {
        settings = Api.get("/api/settings")
        // 已登录时把账号回填到输入框（网页版也是这么做的），退出后重新登录不用再手打
        if (account.isBlank()) account = settings?.str("accountName").orEmpty()
        // 通知全局检查首次登录订阅导入提示（替代原先 4 秒常驻轮询）
        if (settings?.optBoolean("hasToken", false) == true) GlassBridge.loginEpoch++
        login = Api.get("/api/login/status")
        loadError = null
        runCatching { loadCdnNodes() }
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
                if (settings?.optBoolean("hasToken", false) == true) GlassBridge.loginEpoch++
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
                runCatching { Api.postOk("/api/settings", JSONObject().put("outputDir", path)) }
                    .onSuccess { dirMsg = t("✔ 输出目录已改为 $path","✔ Output folder set to $path"); refresh() }
                    .onFailure { dirMsg = t("✘ 写入失败：","✘ Write failed: ") + it.message }
            }
        }
        onDispose { Native.onOutputDir = null }
    }

    LaunchedEffect(settings?.str("outputDir")) {
        if (settings != null) {
            loadCache()
            loadStorageData()
        }
    }

    val d = settings
    val loggedIn = d?.optBoolean("hasToken", false) == true || login?.optBoolean("hasToken", false) == true
    val accountName = d?.str("accountName").orEmpty()
        .ifEmpty { login?.str("accountName").orEmpty() }
        .ifEmpty { t("未知账号","Unknown account") }
    val savedMirrors = d?.arrOf("githubMirrors")?.let { a ->
        (0 until a.length()).mapNotNull { i -> runCatching { a.getString(i) }.getOrNull() }
    }.orEmpty()
    val defaultMirrors = d?.arrOf("defaultGithubMirrors")?.let { a ->
        (0 until a.length()).mapNotNull { i -> runCatching { a.getString(i) }.getOrNull() }
    }.orEmpty()
    val mirrorSummary = if (savedMirrors.isEmpty()) {
        if (defaultMirrors.isEmpty()) t("内置默认","Built-in default")
        else t("内置默认 · ${defaultMirrors.size} 个节点","Built-in · ${defaultMirrors.size} nodes")
    } else {
        t("自定义 · ${savedMirrors.size} 个节点","Custom · ${savedMirrors.size} nodes")
    }
    val cacheSummary = if (cacheLoad) {
        t("读取中…","Loading…")
    } else {
        String.format("%.1f MB · %d 个视频", cacheBytes / 1048576.0, cacheCount)
    }
    val cleanupSummary = if (cacheLoad || storageLoading) {
        t("读取中…","Loading…")
    } else {
        val other = storageData?.optLong("cacheBytes", 0L) ?: 0L
        t("播放缓存 ${formatBytes(cacheBytes)} · 其他缓存 ${formatBytes(other)}", "Play ${formatBytes(cacheBytes)} · Other ${formatBytes(other)}")
    }
    val cdnOk = cdnServers.count { it.anyOk }
    val cdnSummary = if (cdnServers.isEmpty()) t("未测速","Not tested") else t("$cdnOk 个可用","$cdnOk available")
    val themeSummary = when (themeMode) {
        "light" -> t("浅色","Light")
        "dark" -> t("深色","Dark")
        else -> t("跟随系统","System")
    }
    val styleSummary = if (uiStyle == "miuix") "Miuix" else t("玻璃","Glass")
    val langSummary = if (langEn) "English" else "中文"
    val channelSummary = if (channel == "beta") t("Beta 版","Beta") else t("稳定版","Stable")

    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    Column(Modifier.fillMaxSize()) {
        CollapsingTopBar(GlassBridge.topBarVisible) {
            GlassHeader(t("设置","Settings")) {}
        }
        if (d == null) {
            GlassHint(loadError ?: t("读取中…","Loading…"), Modifier.padding(16.dp)) {
                GlassButton(t("重试","Retry"), primary = true) {
                    scope.launch { runCatching { refresh() }.onFailure { loadError = it.message } }
                }
            }
            return@Column
        }
        BoxWithConstraints(Modifier.fillMaxSize()) {
            val twoCol = maxWidth >= 600.dp
            // 双栏用两列独立堆叠（瀑布流），避免按行对齐时短卡片下方留下大片空白
            SettingsCardGrid(
                twoCol = twoCol,
                modifier = Modifier
                    .fillMaxSize()
                    .verticalScroll(pageScroll)
                    // 底栏是 overlay，会盖住最后一张卡：留够它的高度，别让最后一行被吞掉
                    .padding(
                        start = 16.dp,
                        end = 16.dp,
                        top = 4.dp,
                        bottom = if (GlassBridge.navVisible) 180.dp else 28.dp,
                    ),
            ) {
            SettingsCard(t("账号与连接","Account & connection")) {
                SettingRow(
                    t("Steam 账号","Steam account"),
                    if (loggedIn) accountName else t("未登录","Signed out"),
                ) { activeSheet = "account" }
            }

            SettingsCard(t("存储与网络","Storage & network")) {
                SettingRow(
                    t("输出目录","Output folder"),
                    d.str("outputDir").ifEmpty { t("未设置","Not set") },
                ) { activeSheet = "output" }
                SettingsRowDivider()
                SettingRow(t("清理缓存","Clear cache"), cleanupSummary) {
                    activeSheet = "cleanup"
                    scope.launch {
                        loadCache()
                        loadStorageData()
                    }
                }
                SettingsRowDivider()
                SettingRow(
                    t("网络代理","Proxy"),
                    d.str("proxy").ifEmpty { t("跟随系统","System") },
                ) { activeSheet = "proxy" }
                SettingsRowDivider()
                SettingRow(t("下载节点","Download nodes"), cdnSummary) { activeSheet = "cdn" }
                SettingsRowDivider()
                SettingRow(
                    t("省流模式","Data saver"),
                    dataSaverSummary(GlassBridge.dataSaverConfig),
                ) { activeSheet = "datasaver" }
            }

            SettingsCard(t("外观","Appearance")) {
                SettingSelectRow(
                    label = t("主题","Theme"),
                    value = themeSummary,
                    selected = themeMode,
                    options = listOf(
                        "auto" to t("跟随系统","System"),
                        "light" to t("浅色","Light"),
                        "dark" to t("深色","Dark"),
                    ),
                    onSelect = onThemeMode,
                )
                SettingsRowDivider()
                SettingSelectRow(
                    label = t("界面风格","UI style"),
                    value = styleSummary,
                    selected = if (uiStyle == "miuix") "miuix" else "glass",
                    options = listOf(
                        "glass" to t("玻璃","Glass"),
                        "miuix" to "Miuix",
                    ),
                    onSelect = onUiStyle,
                )
                SettingsRowDivider()
                SettingSelectRow(
                    label = t("语言","Language"),
                    value = langSummary,
                    selected = if (langEn) "en" else "zh",
                    options = listOf(
                        "zh" to "中文",
                        "en" to "English",
                    ),
                    onSelect = { onLang(it == "en") },
                )
                SettingsRowDivider()
                // 统一性能档位：联动玻璃效果、纹理批次、列表图片与省电行为，Miuix 主题下同样可用
                SettingSelectRow(
                    label = t("性能模式","Power mode"),
                    value = powerModeLabel(GlassBridge.powerMode),
                    selected = GlassBridge.powerMode,
                    options = listOf(
                        PowerMode.PERFORMANCE.key to powerModeLabel(PowerMode.PERFORMANCE.key),
                        PowerMode.BALANCED.key to powerModeLabel(PowerMode.BALANCED.key),
                        PowerMode.SAVER.key to powerModeLabel(PowerMode.SAVER.key),
                    ),
                    optionDescriptions = mapOf(
                        PowerMode.PERFORMANCE.key to powerModeSummary(PowerMode.PERFORMANCE.key, glassEnabled = !isMiuix),
                        PowerMode.BALANCED.key to powerModeSummary(PowerMode.BALANCED.key, glassEnabled = !isMiuix),
                        PowerMode.SAVER.key to powerModeSummary(PowerMode.SAVER.key, glassEnabled = !isMiuix),
                    ),
                    onSelect = { key ->
                        applyPowerMode(context, PowerMode.fromKey(key), applyGlassPreset = !isMiuix)
                        glassCustom = GlassConfigStore.hasLocal(context)
                        glassText = GlassConfigStore.current().toJson().toString(2)
                        glassMsg = null
                    },
                )
                Text(
                    powerModeSummary(GlassBridge.powerMode, glassEnabled = !isMiuix),
                    color = Glass.InkFaint,
                    fontSize = 11.sp,
                    lineHeight = 15.sp,
                    modifier = Modifier.padding(bottom = 8.dp),
                )
                if (!isMiuix) {
                    SettingsRowDivider()
                    SettingRow(
                        t("玻璃配置","Glass config"),
                        if (glassCustom) t("本地自定义","Local custom") else t("使用模板","Using preset"),
                    ) {
                        glassFloatOpen = true
                    }
                }
            }

            SettingsCard(t("隐私","Privacy")) {
                SettingRow(
                    t("保存搜索与浏览历史","Save search & view history"),
                    if (saveHistory) t("开启","On") else t("关闭","Off"),
                ) { activeSheet = "history" }
            }

            SettingsCard(t("更新","Updates")) {
                SettingRow(
                    t("当前版本","Current version"),
                    com.wempkg.app.BuildConfig.VERSION_NAME,
                    chevron = false,
                )
                SettingsRowDivider()
                SettingRow(
                    t("本地运行时","Local runtime"),
                    runtimeText,
                    chevron = false,
                )
                SettingsRowDivider()
                SettingSelectRow(
                    label = t("更新通道","Update channel"),
                    value = channelSummary,
                    selected = channel,
                    options = listOf(
                        "stable" to t("稳定版","Stable"),
                        "beta" to t("Beta 版","Beta"),
                    ),
                    onSelect = {
                        channel = it
                        UiPrefs.setChannel(context, it)
                        updateMsg = null
                        UpdateDownloader.pending = null
                    },
                )
                Spacer(Modifier.height(8.dp))
                GlassButton(
                    t("检查更新","Check update"),
                    modifier = Modifier.fillMaxWidth(),
                    primary = UpdateDownloader.pending == null,
                    enabled = !busy,
                ) {
                    runBusy {
                        val cur = com.wempkg.app.BuildConfig.VERSION_NAME
                        // 不能用 runCatching：它会把「离开页面导致协程被取消」抛的 CancellationException 一起吞掉，
                        // 于是用户切走页面被记成「本地服务不可达」（beta.8 诊断包 13:03 那条就是这么来的）
                        val res = try {
                            // 服务端要联网查 GitHub，弱网下可能耗时几十秒：这段持续检测期间保活
                            val lease = KeepAliveService.hold(context.applicationContext, "update-check")
                            try {
                                Result.success(Api.get("/api/update/check?force=1&channel=" + channel + "&current=" + cur))
                            } finally {
                                KeepAliveService.release(lease)
                            }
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
                        // 签名更新清单没验过、附件直链没探通或没有可信 sha256 时不自动下载，改走「下载页」
                        val unverified = r?.optBoolean("apkUnverified", false) == true
                        UpdateDownloader.pending = if (r != null && r.optBoolean("hasUpdate", false) && apk != null && !unverified) {
                            // sha256/大小由服务端校验签名更新清单后下发（P2-01）；API digest 与 .sha256 旁路不再作为信任来源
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
                                    t("，签名更新清单校验失败或缺失，去「诊断与维护 → 发布页」装"," — the signed update manifest could not be verified, use Releases under Diagnostics & maintenance")
                            r.optBoolean("hasUpdate", false) ->
                                t("发现新版本 ","Update available: ") + r.str("latest") + t("（当前 "," (current ") + r.str("current") + t("）",")")
                            channel == "stable" && cur.contains("-") && r.str("betaLatest").isNotEmpty() ->
                                t(
                                    "稳定通道最新 ${r.str("stableLatest")}；Beta 通道有 ${r.str("betaLatest")}，切到 Beta 再检查",
                                    "Stable latest is ${r.str("stableLatest")}; Beta has ${r.str("betaLatest")} — switch to Beta to get it",
                                )
                            else -> {
                                val chName = if (channel == "stable") t("稳定通道","stable") else t("Beta 通道","beta")
                                t("已是最新：","Up to date: ") + r.str("latest").ifEmpty { cur } +
                                    t("（当前 "," (current ") + cur + " / " + chName + t("）", ")")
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
                updateMsg?.let {
                    Spacer(Modifier.height(8.dp))
                    Text(it, color = Glass.InkDim, fontSize = 11.sp)
                }
                UpdateDownloader.pending?.let { (ver, apkUrl, _, apkSha, apkUrls) ->
                    Spacer(Modifier.height(10.dp))
                    // 附件名带 ABI（Release 里就是 arm64/armv7 两份），本地落盘也照这个命名，
                    // 免得下载目录里分不清下的是哪一份
                    val abi = if (android.os.Build.SUPPORTED_ABIS.any { it.contains("arm64") }) "arm64" else "armv7"
                    val name = UpdateDownloader.apkFileName(abi, ver)
                    // pendingDone 已由 IO 线程算好；这里不再同步对 APK 做 SHA-256
                    val done = if (UpdateDownloader.pending?.ver == ver) pendingDone else null
                    GlassButton(
                        when {
                            dlBusy && dl.version == ver ->
                                t("下载中 ","Downloading ") + (if (dl.percent >= 0) "${dl.percent}%" else dl.mbText)
                            done != null -> t("安装 ${ver}","Install ${ver}")
                            else -> t("下载 ${ver} 安装包","Download ${ver} APK")
                        },
                        modifier = Modifier.fillMaxWidth(),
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
                            t("✘ ","✘ ") + dl.error + if (dl.resumedFrom > 0) t("（进度已保留，可继续下载）"," (progress kept; download can resume)") else "",
                            color = Glass.InkDim, fontSize = 10.sp,
                        )
                    }
                }
                Spacer(Modifier.height(10.dp))
                SettingsRowDivider()
                SettingRow(t("更新加速","Update mirrors"), mirrorSummary) { activeSheet = "mirrors" }
                SettingsRowDivider()
                SettingRow(t("发布页","Releases"), "GitHub Releases") {
                    openUrl(context, "https://github.com/MacroCN/we-mpkg-rs/releases")
                }
            }

            SettingsCard(t("诊断与维护","Diagnostics & maintenance")) {
                // 总开关放一级：不用点进去就知道「现在到底在不在记」，细节全收进二级。
                // 「深度诊断」下沉到二级的日志面板，避免一级并列两个像日志开关的东西。
                SettingToggleRow(
                    label = t("日志采集","Log capture"),
                    summary = if (logCapOn) {
                        t("记录运行日志，出问题时能查","Logs on — needed to diagnose problems")
                    } else {
                        t("已关闭，只保留错误与崩溃","Off — only errors and crashes are kept")
                    },
                    checked = logCapOn,
                ) { want ->
                    val host = Native.get()
                    if (host != null) {
                        logCapMsg = host.setLogCapture(want)
                        logCapOn = host.logCapture()
                        logSize = host.logStats() ?: logSize
                        // 采集一关，深度诊断就失效了；本地状态跟着刷新，别让二级里还显示「开着」
                        diagOn = host.diagMode()
                        logCapMsg?.let { Toast.makeText(context, it, Toast.LENGTH_SHORT).show() }
                    }
                }
                SettingsRowDivider()
                SettingRow(t("日志与诊断","Logs & diagnostics"), logSize) { activeSheet = "logs" }
                SettingsRowDivider()
                SettingRow(
                    t("文件访问权限","File access"),
                    if (allFiles) t("已授权","Granted") else t("未授权","Not granted"),
                ) {
                    Native.get()?.requestAllFiles()
                    // 有的 ROM 授权后不会立刻走 onResume，稍后再查一次
                    scope.launch {
                        delay(1200)
                        allFiles = Native.get()?.allFilesAccess() == true
                    }
                }
                SettingsRowDivider()
                SettingRow(
                    t("退出应用","Exit app"),
                    t("关闭本地 Node 服务","Stops local Node"),
                    danger = true,
                ) { confirmExit = true }
            }

            }
        }
    }

    confirmCleanTarget?.let { target ->
        val label = when (target) {
            "cache" -> t("清理其他缓存", "Clear other cache")
            "old" -> t("清理旧成品", "Delete old outputs")
            else -> t("删除重复成品", "Delete duplicate outputs")
        }
        AlertDialog(
            onDismissRequest = { if (!storageBusy) confirmCleanTarget = null },
            containerColor = Glass.cardHigh,
            title = { Text(t("$label？", "$label?"), color = Glass.Ink) },
            text = {
                Text(
                    when (target) {
                        "cache" -> t("将清理打包临时文件、续转计划、清单等缓存，不影响下载库与成品。","Clears packing temp files, resume plans, manifests and similar caches. Library and outputs are kept.")
                        "old" -> t("将删除超过设定天数的旧成品文件，无法恢复。","Deletes old output files older than the configured days.")
                        else -> t("每组重复成品仅保留最新文件，其余将被永久删除。","Keeps the newest file in each duplicate group and deletes the rest.")
                    },
                    color = Glass.InkDim,
                )
            },
            confirmButton = {
                TextButton(
                    enabled = !storageBusy,
                    onClick = {
                        confirmCleanTarget = null
                        if (storageBusy) return@TextButton
                        storageBusy = true
                        storageMsg = null
                        storageMsgErr = false
                        scope.launch {
                            try {
                                val body = JSONObject().put("targets", org.json.JSONArray().put(target))
                                storageData?.let { if (target == "old") body.put("olderThanDays", it.optInt("olderThanDays", 30)) }
                                val r = Api.post("/api/storage/clean", body).requireOk()
                                val freed = r.optLong("bytesFreed", 0L)
                                val head = when (target) {
                                    "cache" -> t("已清理缓存", "Cache cleared")
                                    "old" -> t("已删除 ${r.objOf("old")?.arrOf("deleted")?.length() ?: 0} 个旧成品", "Deleted ${r.objOf("old")?.arrOf("deleted")?.length() ?: 0} old file(s)")
                                    else -> {
                                        val n = r.objOf("duplicates")?.arrOf("deleted")?.length() ?: 0
                                        t("已删除 $n 个重复成品", "Removed $n duplicate output(s)")
                                    }
                                }
                                storageMsg = head + if (freed > 0) t("，释放 ${formatBytes(freed)}", " · freed ${formatBytes(freed)}") else ""
                                storageMsgErr = false
                                GlassBridge.libraryRefreshTick++
                            } catch (c: kotlinx.coroutines.CancellationException) {
                                throw c
                            } catch (e: Exception) {
                                storageMsg = "✘ " + (e.message ?: t("清理失败", "Cleanup failed"))
                                storageMsgErr = true
                            } finally {
                                storageBusy = false
                            }
                            loadStorageData()
                        }
                    },
                ) { Text(if (storageBusy) t("清理中…", "Cleaning…") else t("确认", "Confirm"), color = Glass.Danger) }
            },
            dismissButton = {
                TextButton(onClick = { confirmCleanTarget = null }) { Text(t("取消", "Cancel"), color = Glass.InkDim) }
            },
        )
    }

    activeSheet?.let { sheet ->
        ModalBottomSheet(
            onDismissRequest = { activeSheet = null },
            sheetState = sheetState,
            containerColor = Glass.cardHigh,
            contentColor = Glass.Ink,
        ) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .imePadding()
                    .padding(start = 20.dp, end = 20.dp, top = 4.dp, bottom = 28.dp),
            ) {
                when (sheet) {
                    "datasaver" -> {
                        SheetTitle(t("省流模式","Data saver"))
                        Text(
                            t("按需选择省流项目，可单独开启或关闭；只影响自动请求，不影响主动打开详情、下载或手动刷新。",
                              "Pick each saving option independently; only automatic requests are affected, not manual detail opening, downloads or refreshes."),
                            color = Glass.InkFaint,
                            fontSize = 11.sp,
                            lineHeight = 16.sp,
                        )
                        Spacer(Modifier.height(8.dp))
                        val ds = GlassBridge.dataSaverConfig
                        SettingToggleRow(
                            label = t("列表预览仅用缓存","List previews from cache only"),
                            summary = t("不自动下载未缓存的缩略图，未命中时显示占位提示","Do not download uncached thumbnails; show a placeholder instead"),
                            checked = ds.cachedOnlyPreviews,
                            onCheckedChange = {
                                applyDataSaverConfig(context, GlassBridge.dataSaverConfig.copy(cachedOnlyPreviews = it))
                            },
                        )
                        SettingsRowDivider()
                        SettingToggleRow(
                            label = t("停止翻页预取","Disable next-page prefetch"),
                            summary = t("工坊列表不再提前加载下一页，改为滑到底后手动触发","Stop prefetching the next page; load manually at the bottom"),
                            checked = ds.disablePrefetch,
                            onCheckedChange = {
                                applyDataSaverConfig(context, GlassBridge.dataSaverConfig.copy(disablePrefetch = it))
                            },
                        )
                        SettingsRowDivider()
                        SettingToggleRow(
                            label = t("详情主图仅用缓存","Detail image from cache only"),
                            summary = t("打开壁纸详情时只显示已缓存封面，不自动下载大图","Show cached detail covers only; do not download large previews automatically"),
                            checked = ds.cachedOnlyDetail,
                            onCheckedChange = {
                                applyDataSaverConfig(context, GlassBridge.dataSaverConfig.copy(cachedOnlyDetail = it))
                            },
                        )
                        SettingsRowDivider()
                        SettingToggleRow(
                            label = t("启动不自动刷新工坊","Skip startup workshop refresh"),
                            summary = t("已有本地缓存时跳过启动自动刷新列表与筛选分组；下拉刷新或改筛选仍会联网","When cached data exists, skip startup list/filter refresh; pull-to-refresh or filter changes still fetch"),
                            checked = ds.skipBrowseRefresh,
                            onCheckedChange = {
                                applyDataSaverConfig(context, GlassBridge.dataSaverConfig.copy(skipBrowseRefresh = it))
                            },
                        )
                        SheetFooter { activeSheet = null }
                    }

                    "account" -> {
                        SheetTitle(t("Steam 账号","Steam account"))
                        if (loggedIn) {
                            InfoRow(t("状态","Status"), t("已登录","Signed in"))
                            InfoRow(t("账号","Account"), accountName)
                            Spacer(Modifier.height(12.dp))
                            GlassButton(t("退出登录","Sign out"), modifier = Modifier.fillMaxWidth()) {
                                scope.launch {
                                    runCatching { Api.postOk("/api/logout") }
                                        .onSuccess { hint = t("已退出登录","Signed out"); qrUrl = null; guardCode = ""; useCode = false; login = JSONObject().put("state", "idle"); refresh() }
                                        .onFailure { hint = "✘ " + it.message }
                                }
                            }
                        } else {
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                GlassChoiceChip(t("扫码登录","QR"), mode == "qr", dense = true) { switchLoginMode("qr") }
                                GlassChoiceChip(t("账号密码","Password"), mode == "password", dense = true) { switchLoginMode("password") }
                                GlassChoiceChip(t("导入凭据","Import"), mode == "token", dense = true) { switchLoginMode("token") }
                            }
                            Spacer(Modifier.height(12.dp))

                            when (mode) {
                                "qr" -> {
                                    val url = qrUrl
                                    if (url == null) {
                                        GlassButton(t("生成登录二维码","Generate QR"), modifier = Modifier.fillMaxWidth(), primary = true, enabled = !busy) {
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
                                        GlassButton(t("重新生成","Regenerate"), modifier = Modifier.fillMaxWidth()) {
                                            runBusy {
                                                runCatching { Api.post("/api/login/cancel") }
                                                qrUrl = null
                                                login = JSONObject().put("state", "idle")
                                                hint = null
                                            }
                                        }
                                    }
                                }

                                "password" -> {
                                    val confirmType = login?.str("confirmType").orEmpty()
                                    val codeType = login?.str("codeType").orEmpty()
                                    val codeDetail = login?.str("codeDetail").orEmpty()
                                    // 验证码是否可用：Steam 只给验证码（needCode）或给了确认方式但附带验证码作为备用
                                    val codeAvailable = state == "needCode" ||
                                        (state == "pending" && login?.optBoolean("codeAvailable", false) == true)
                                    val showCodeInput = state == "needCode" || (useCode && codeAvailable)
                                    GlassInput(account, { account = it }, t("Steam 账号","Steam account"))
                                    Spacer(Modifier.height(8.dp))
                                    GlassInput(password, { password = it }, t("密码","Password"), password = true)
                                    if (showCodeInput) {
                                        Spacer(Modifier.height(8.dp))
                                        val codeHint = when (codeType) {
                                            "email" -> if (codeDetail.isNotEmpty())
                                                t("验证码已发送至邮箱 $codeDetail","Code sent to $codeDetail")
                                            else t("验证码已发送至注册邮箱","Code sent to your email")
                                            "device" -> t("请输入 Steam 手机令牌验证码","Enter the code from the Steam mobile authenticator")
                                            else -> t("请输入 Steam Guard 验证码","Enter your Steam Guard code")
                                        }
                                        Text(codeHint, color = Glass.InkDim, fontSize = 11.sp)
                                        Spacer(Modifier.height(6.dp))
                                        GlassInput(guardCode, { guardCode = it }, t("Steam Guard 验证码","Steam Guard code"))
                                        Spacer(Modifier.height(8.dp))
                                        GlassButton(t("提交验证码","Submit code"), modifier = Modifier.fillMaxWidth(), primary = true, enabled = !busy && guardCode.isNotBlank()) {
                                            runBusy {
                                                val r = runCatching {
                                                    Api.post("/api/login/code", JSONObject().put("code", guardCode.trim()))
                                                }.getOrNull()
                                                val ok = r?.optBoolean("ok", false) == true
                                                if (ok) {
                                                    guardCode = ""
                                                    useCode = false
                                                    val nextConfirm = r.str("confirmType")
                                                    login = JSONObject()
                                                        .put("state", "pending")
                                                        .put("needsConfirm", r.optBoolean("needsConfirm", false) && nextConfirm.isNotEmpty())
                                                        .put("confirmType", nextConfirm)
                                                        .put("codeAvailable", false)
                                                        .put("codeType", "")
                                                        .put("codeDetail", "")
                                                    hint = if (nextConfirm == "device") {
                                                        t("验证码已提交，请在 Steam 手机应用中确认登录", "Code submitted — approve the sign-in in the Steam app")
                                                    } else if (nextConfirm == "email") {
                                                        t("验证码已提交，请到注册邮箱点击 Steam 确认链接", "Code submitted — open the Steam confirmation email")
                                                    } else t("验证码已提交","Code submitted")
                                                } else hint = "✘ " + (r?.str("error").orEmpty())
                                            }
                                        }
                                    } else {
                                        Spacer(Modifier.height(10.dp))
                                        GlassButton(t("登录","Sign in"), modifier = Modifier.fillMaxWidth(), primary = true, enabled = !busy) {
                                            runBusy {
                                                guardCode = ""
                                                useCode = false
                                                val r = runCatching {
                                                    Api.post(
                                                        "/api/login/credentials",
                                                        JSONObject().put("accountName", account.trim()).put("password", password),
                                                    )
                                                }.getOrNull()
                                                if (r == null) {
                                                    hint = t("✘ 请求失败","✘ Request failed")
                                                } else {
                                                    val ok = r.optBoolean("ok", false)
                                                    val confirmType = r.str("confirmType")
                                                    val needsConfirm = ok && r.optBoolean("needsConfirm", false) && confirmType.isNotEmpty()
                                                    val needCaptcha = !ok && (r.optBoolean("needCaptcha", false) || r.str("state") == "needCaptcha")
                                                    login = JSONObject()
                                                        .put("state", if (needCaptcha) "needCaptcha" else r.str("state").ifEmpty { if (ok) "pending" else "failed" })
                                                        .put("error", r.str("error"))
                                                        .put("needsConfirm", needsConfirm)
                                                        .put("confirmType", confirmType)
                                                        .put("codeType", r.str("codeType"))
                                                        .put("codeDetail", r.str("codeDetail"))
                                                        .put("codeAvailable", r.optBoolean("codeAvailable", false))
                                                        .put("needCaptcha", needCaptcha)
                                                    hint = if (ok) {
                                                        when {
                                                            r.str("state") == "needCode" -> t("需要 Steam Guard 验证码", "Steam Guard code required")
                                                            confirmType == "device" -> t("已提交，请在 Steam 手机应用中确认登录", "Submitted — approve the sign-in in the Steam app")
                                                            confirmType == "email" -> t("已提交，请到注册邮箱点击 Steam 确认链接", "Submitted — open the Steam confirmation email")
                                                            else -> t("已提交，正在完成登录…", "Submitted — finishing sign-in…")
                                                        }
                                                    } else if (needCaptcha) {
                                                        t("Steam 要求完成人机验证","Steam requires human verification")
                                                    } else "✘ " + r.str("error")
                                                }
                                            }
                                        }
                                        // Steam 同时给了确认方式和验证码时，验证码是可选的备用入口，不默认挤占主流程
                                        if (state == "pending" && confirmType.isNotEmpty() && codeAvailable) {
                                            Spacer(Modifier.height(4.dp))
                                            TextButton(onClick = { useCode = true; guardCode = "" }, modifier = Modifier.align(Alignment.CenterHorizontally)) {
                                                Text(
                                                    if (codeType == "email") t("收不到确认？改用邮箱验证码","Can't confirm? Use an email code")
                                                    else t("确认不了？改用 Steam Guard 验证码","Can't confirm? Use a Steam Guard code"),
                                                    color = Glass.Blue, fontSize = 12.sp,
                                                )
                                            }
                                        }
                                    }
                                }

                                else -> {
                                    run {
                                        GlassInput(tokenText, { tokenText = it }, t("粘贴 token.json 的内容","Paste the contents of token.json"), singleLine = false, minHeight = 96.dp)
                                        Spacer(Modifier.height(10.dp))
                                        GlassButton(
                                            t("导入凭据","Import credential"),
                                            modifier = Modifier.fillMaxWidth(),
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
                                                    t("✔ 凭据已导入", "✔ Credential imported")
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
                        // 密码登录需要二次确认时，给一个手动入口：直接拉起 Steam 手机应用（或邮箱）
                        if (!loggedIn && state == "pending" && login?.optBoolean("needsConfirm", false) == true) {
                            Spacer(Modifier.height(8.dp))
                            if (login?.str("confirmType") == "email") {
                                GlassButton(
                                    t("打开邮箱","Open email"),
                                    modifier = Modifier.fillMaxWidth(),
                                    primary = true,
                                ) { openEmailApp(context) }
                            } else {
                                GlassButton(
                                    t("打开 Steam 确认","Open Steam to confirm"),
                                    modifier = Modifier.fillMaxWidth(),
                                    primary = true,
                                ) { openSteamConfirm(context) }
                            }
                        }
                        SheetFooter { activeSheet = null }
                    }

                    "output" -> {
                        SheetTitle(t("输出目录","Output folder"))
                        InfoRow(t("当前","Current"), d?.str("outputDir").orEmpty().ifEmpty { t("未设置","Not set") })
                        InfoRow(t("默认","Default"), d?.str("defaultOutputDir").orEmpty())
                        Spacer(Modifier.height(12.dp))
                        GlassButton(t("选择目录","Choose folder"), modifier = Modifier.fillMaxWidth(), primary = true) {
                            Native.get()?.pickFolder()
                        }
                        Spacer(Modifier.height(8.dp))
                        GlassButton(t("恢复默认","Reset"), modifier = Modifier.fillMaxWidth(), enabled = !busy) {
                            val def = d?.str("defaultOutputDir").orEmpty()
                            if (def.isBlank()) {
                                dirMsg = t("当前环境没有默认目录","No default folder here")
                            } else {
                                busy = true
                                scope.launch {
                                    try {
                                        runCatching { Api.postOk("/api/settings", JSONObject().put("outputDir", def)) }
                                            .onSuccess { dirMsg = t("✔ 已恢复默认目录","✔ Restored default folder"); refresh() }
                                            .onFailure { dirMsg = "✘ " + it.message }
                                    } finally {
                                        busy = false
                                    }
                                }
                            }
                        }
                        dirMsg?.let {
                            Spacer(Modifier.height(8.dp))
                            Text(it, color = if (it.startsWith("✘")) Glass.Danger else Glass.InkDim, fontSize = 11.sp)
                        }
                        SheetFooter { activeSheet = null }
                    }

                    "cleanup" -> {
                        SheetTitle(t("清理缓存","Clear cache"))
                        Text(
                            t("分项清理播放缓存、打包/导入等缓存、旧成品与重复成品；播放缓存清掉不影响已打包的 mpkg。","Clear play cache, packing/import caches, old outputs and duplicate outputs separately. Clearing play cache does not touch packed mpkg files."),
                            color = Glass.InkFaint,
                            fontSize = 11.sp,
                            modifier = Modifier.padding(bottom = 8.dp),
                        )
                        // 1) 播放缓存
                        Text(t("播放缓存","Play cache"), color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                        InfoRow(t("已占用","Used"), cacheSummary)
                        Spacer(Modifier.height(6.dp))
                        GlassButton(
                            t("清理播放缓存","Clear play cache"),
                            modifier = Modifier.fillMaxWidth(),
                            primary = true,
                            enabled = !cacheBusy && !storageBusy && cacheCount > 0,
                        ) {
                            cacheBusy = true
                            cacheMsg = null
                            scope.launch {
                                try {
                                    runCatching { Api.postOk("/api/play/cache", JSONObject().put("all", true)) }
                                        .onSuccess { cacheMsg = t("✔ 播放缓存已清空","✔ Play cache cleared") }
                                        .onFailure { cacheMsg = "✘ " + it.message }
                                    loadCache()
                                    loadStorageData()
                                } finally {
                                    cacheBusy = false
                                }
                            }
                        }
                        cacheMsg?.let {
                            Spacer(Modifier.height(6.dp))
                            Text(it, color = if (it.startsWith("✘")) Glass.Danger else Glass.InkDim, fontSize = 11.sp)
                        }

                        Spacer(Modifier.height(14.dp))
                        // 2) 其它缓存（打包临时文件、续转计划、清单等）
                        Text(t("其他缓存","Other cache"), color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                        val sd = storageData
                        if (storageLoading && sd == null) {
                            Text(t("正在统计缓存与成品…","Counting cache and outputs…"), color = Glass.InkDim, fontSize = 12.sp)
                        }
                        storageErr?.let {
                            Text("✘ $it", color = Glass.Danger, fontSize = 12.sp)
                        }
                        if (sd != null) {
                            val cacheBytesAll = sd.optLong("cacheBytes", 0L)
                            val cacheItems = parseJsonObjects(sd.arrOf("cacheItems"))
                            InfoRow(t("合计","Total"), formatBytes(cacheBytesAll))
                            cacheItems.forEach { item ->
                                val n = item.optInt("count", 0)
                                InfoRow(
                                    cleanupGroupLabel(item.str("key"), item.str("label")),
                                    formatBytes(item.optLong("bytes", 0L)) + if (n > 1) t(" · $n 项", " · $n") else "",
                                )
                            }
                            if (cacheItems.isEmpty()) {
                                Text(t("没有可清理的缓存","No cache to clear"), color = Glass.InkFaint, fontSize = 11.sp, modifier = Modifier.padding(vertical = 4.dp))
                            }
                            Spacer(Modifier.height(6.dp))
                            GlassButton(
                                t("清理其他缓存","Clear other cache") + if (cacheBytesAll > 0) t("（${formatBytes(cacheBytesAll)}）"," (${formatBytes(cacheBytesAll)})") else "",
                                modifier = Modifier.fillMaxWidth(),
                                enabled = !cacheBusy && !storageBusy && cacheBytesAll > 0,
                            ) { confirmCleanTarget = "cache" }

                            Spacer(Modifier.height(14.dp))
                            // 3) 旧成品
                            val oldDays = sd.optInt("olderThanDays", 30)
                            val oldFiles = sd.arrOf("oldFiles")
                            val oldCount = oldFiles?.length() ?: 0
                            val oldBytes = sd.optLong("oldBytes", 0L)
                            Text(t("旧成品","Old outputs"), color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                            InfoRow(t("${oldDays} 天前","Older than $oldDays days"), t("$oldCount 个 · ${formatBytes(oldBytes)}", "$oldCount files · ${formatBytes(oldBytes)}"))
                            Spacer(Modifier.height(6.dp))
                            GlassButton(
                                t("清理旧成品","Delete old outputs"),
                                modifier = Modifier.fillMaxWidth(),
                                enabled = !cacheBusy && !storageBusy && oldCount > 0,
                            ) { confirmCleanTarget = "old" }

                            Spacer(Modifier.height(14.dp))
                            // 4) 重复成品
                            val dupGroups = sd.arrOf("duplicateGroups")
                            val dupCount = dupGroups?.length() ?: 0
                            val dupWasted = sd.optLong("duplicateWastedBytes", 0L)
                            Text(t("重复成品","Duplicate outputs"), color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                            InfoRow(t("重复组","Duplicate groups"), t("$dupCount 组 · 可释放 ${formatBytes(dupWasted)}", "$dupCount groups · ${formatBytes(dupWasted)} reclaimable"))
                            if (sd.optBoolean("duplicateScanIncomplete", false)) {
                                Text(t("部分大文件或过多分组未参与哈希比对，结果可能不完整","Some large files or groups were skipped while hashing; results may be incomplete"), color = Glass.InkFaint, fontSize = 10.5.sp)
                            }
                            parseJsonObjects(dupGroups).take(5).forEach { g ->
                                Column(Modifier.fillMaxWidth().padding(top = 6.dp)) {
                                    Text(t("保留 ", "Keep ") + g.str("keep"), color = Glass.InkDim, fontSize = 10.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    parseJsonObjects(g.arrOf("duplicates")).forEach { dup ->
                                        Text(t("删除 ", "Delete ") + dup.str("name"), color = Glass.InkFaint, fontSize = 10.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    }
                                }
                            }
                            if (dupCount > 5) {
                                Text(t("仅显示前 5 组","Showing first 5 groups"), color = Glass.InkFaint, fontSize = 10.sp, modifier = Modifier.padding(top = 2.dp))
                            }
                            Spacer(Modifier.height(6.dp))
                            GlassButton(
                                t("删除重复成品（每组保留最新）","Delete duplicates (keep newest)"),
                                modifier = Modifier.fillMaxWidth(),
                                enabled = !cacheBusy && !storageBusy && dupCount > 0,
                            ) { confirmCleanTarget = "duplicates" }
                        }

                        if (cacheBusy || storageBusy) {
                            Spacer(Modifier.height(10.dp))
                            Text(t("正在清理，请稍候…", "Cleaning, please wait…"), color = Glass.Blue, fontSize = 11.5.sp)
                        }
                        storageMsg?.let {
                            Spacer(Modifier.height(10.dp))
                            Text(it, color = if (storageMsgErr) Glass.Danger else Glass.Ok, fontSize = 11.5.sp)
                        }
                        Spacer(Modifier.height(14.dp))
                        GlassButton(t("刷新", "Refresh"), modifier = Modifier.fillMaxWidth(), enabled = !cacheBusy && !storageBusy && !storageLoading) {
                            scope.launch {
                                loadCache()
                                loadStorageData()
                            }
                        }
                        Spacer(Modifier.height(8.dp))
                        SheetFooter { activeSheet = null }
                    }

                    "proxy" -> {
                        SheetTitle(t("网络代理","Proxy"))
                        InfoRow(t("当前","Current"), d?.str("proxy").orEmpty().ifEmpty { t("跟随系统","System") })
                        InfoRow(t("系统代理","System proxy"), d?.str("defaultProxy").orEmpty().ifEmpty { "—" })
                        Spacer(Modifier.height(10.dp))
                        GlassInput(
                            proxyText ?: d?.str("proxy").orEmpty(),
                            { proxyText = it },
                            t("http://127.0.0.1:7890（留空 = 跟随系统）","http://127.0.0.1:7890 (empty = follow system)"),
                        )
                        if (d?.optBoolean("proxyHasAuth", false) == true) {
                            Spacer(Modifier.height(6.dp))
                            Text(
                                t("已保存的代理包含账号密码（出于安全不回显）：不修改直接保存会保留原认证；修改或清空后保存会覆盖原代理。","The saved proxy includes a username and password (hidden for safety). Saving without edits keeps them; editing or clearing replaces the saved proxy."),
                                color = Glass.InkFaint,
                                fontSize = 11.sp,
                            )
                        }
                        Spacer(Modifier.height(10.dp))
                        GlassButton(t("保存","Save"), modifier = Modifier.fillMaxWidth(), primary = true, enabled = !busy) {
                            runBusy {
                                // 未编辑时不带 proxy 字段：服务端保留已保存的代理（含不回显的认证信息）
                                val body = if (proxyText == null) JSONObject() else JSONObject().put("proxy", proxyText.orEmpty())
                                runCatching { Api.postOk("/api/settings", body) }
                                    .onSuccess {
                                        proxyMsg = t("✔ 已保存","✔ Saved")
                                        proxyText = null
                                        refresh()
                                    }
                                    .onFailure { proxyMsg = "✘ " + it.message }
                            }
                        }
                        Spacer(Modifier.height(8.dp))
                        GlassButton(t("测试","Test"), modifier = Modifier.fillMaxWidth(), enabled = !busy) {
                            runBusy {
                                // 未编辑时测已保存的代理（服务端用完整凭据）；编辑后测输入框里的值
                                val body = if (proxyText == null) JSONObject() else JSONObject().put("proxy", proxyText.orEmpty())
                                val r = try {
                                    Api.postOk("/api/proxy/test", body)
                                } catch (e: Exception) {
                                    proxyMsg = "✘ " + (e.message ?: t("测试失败","Test failed"))
                                    null
                                }
                                if (r != null) {
                                    proxyMsg = when {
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
                                runCatching { Api.postOk("/api/settings", JSONObject().put("proxy", "")) }
                                    .onSuccess {
                                        proxyMsg = t("✔ 已恢复跟随系统","✔ Back to system proxy")
                                        proxyText = null
                                        refresh()
                                    }
                                    .onFailure { proxyMsg = "✘ " + it.message }
                            }
                        }
                        proxyMsg?.let {
                            Spacer(Modifier.height(8.dp))
                            Text(it, color = if (it.startsWith("✘")) Glass.Danger else Glass.InkDim, fontSize = 11.sp)
                        }
                        SheetFooter { activeSheet = null }
                    }

                    "cdn" -> {
                        SheetTitle(t("下载节点","Download nodes"))
                        Text(
                            t("两列是直连和当前代理的测速延迟；资源下载默认直连，直连失败才用代理兜底，元信息请求优先走代理。","The columns show direct and current-proxy latency. Asset downloads prefer direct and fall back to the proxy; metadata requests prefer the proxy."),
                            color = Glass.InkFaint,
                            fontSize = 11.sp,
                        )
                        Spacer(Modifier.height(10.dp))
                        if (cdnServers.isEmpty()) {
                            Text(t("还没有测速结果，点「测速」开始。","No results yet — tap Speed test."), color = Glass.InkFaint, fontSize = 11.sp)
                        } else {
                            val shown = if (cdnExpanded) cdnServers else cdnServers.take(4)
                            Row(
                                Modifier.fillMaxWidth().padding(vertical = 4.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Text(t("节点","Node"), color = Glass.InkFaint, fontSize = 10.sp, modifier = Modifier.weight(1f))
                                Text(t("直连","Direct"), color = Glass.InkFaint, fontSize = 10.sp, textAlign = TextAlign.End, modifier = Modifier.width(62.dp))
                                Text(t("代理兜底","Proxy fallback"), color = Glass.InkFaint, fontSize = 10.sp, textAlign = TextAlign.End, modifier = Modifier.width(70.dp))
                            }
                            shown.forEach { row ->
                                Row(
                                    Modifier.fillMaxWidth().padding(vertical = 4.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text(row.host, color = Glass.InkDim, fontSize = 12.sp, maxLines = 1, modifier = Modifier.weight(1f))
                                    Text(
                                        row.direct,
                                        color = if (row.directOk) Glass.Ok else Glass.Danger,
                                        fontSize = 12.sp,
                                        textAlign = TextAlign.End,
                                        modifier = Modifier.width(62.dp).padding(start = 6.dp),
                                    )
                                    Text(
                                        row.proxy,
                                        color = when {
                                            row.proxyOk -> Glass.Ok
                                            row.proxyConfigured -> Glass.Danger
                                            else -> Glass.InkFaint
                                        },
                                        fontSize = 12.sp,
                                        textAlign = TextAlign.End,
                                        modifier = Modifier.width(70.dp),
                                    )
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
                        Spacer(Modifier.height(12.dp))
                        GlassButton(
                            if (cdnTesting) t("测速中…","Testing…") else t("测速","Speed test"),
                            modifier = Modifier.fillMaxWidth(),
                            primary = true,
                            enabled = !cdnTesting,
                        ) {
                            cdnTesting = true
                            cdnMsg = t("正在测速，可能要点时间…","Testing — this can take a while…")
                            scope.launch {
                                // 测速可能要轮询 90 秒（含等待上一次测速结束）：全程保活，离开页面取消时也会 finally 释放
                                val lease = KeepAliveService.hold(context.applicationContext, "cdn-test")
                                try {
                                    val r = runCatching { Api.post("/api/cdn/test", JSONObject()) }.getOrNull()
                                    if (r == null) {
                                        cdnMsg = t("✘ 测速失败","✘ Speed test failed")
                                    } else if (r.optBoolean("running", false)) {
                                        // 启动预热或上一次手动测速还在跑时，接口会立刻返回 running。
                                        // 以前这里直接当成“完成”，于是消息显示完成、列表却还是空的。
                                        cdnMsg = t("测速已在进行中，完成后会自动刷新…","Speed test already running; refreshing when done…")
                                        var settled = false
                                        for (i in 0 until 90) {
                                            delay(1000)
                                            val st = loadCdnNodes() ?: continue
                                            val state = st.str("state")
                                            if (state == "done" || state == "error") {
                                                settled = true
                                                cdnMsg = when {
                                                    state == "error" -> "✘ " + st.str("error").ifEmpty { t("测速失败","Speed test failed") }
                                                    cdnServers.isEmpty() -> t("测速完成，但当前网络没有可用节点","Done, but no usable node on this network")
                                                    else -> t("✔ 测速完成","✔ Speed test done")
                                                }
                                                break
                                            }
                                        }
                                        if (!settled) cdnMsg = t("测速仍在进行，请稍后再打开","Still testing; reopen this panel later")
                                    } else if (r.optBoolean("ok", false)) {
                                        loadCdnNodes(r)
                                        cdnMsg = if (cdnServers.isEmpty()) {
                                            t("测速完成，但当前网络没有可用节点","Done, but no usable node on this network")
                                        } else {
                                            t("✔ 测速完成","✔ Speed test done")
                                        }
                                    } else {
                                        cdnMsg = "✘ " + r.str("error").ifEmpty { t("测速失败","Speed test failed") }
                                    }
                                } finally {
                                    cdnTesting = false
                                    KeepAliveService.release(lease)
                                }
                            }
                        }
                        cdnMsg?.let {
                            Spacer(Modifier.height(8.dp))
                            Text(it, color = if (it.startsWith("✘")) Glass.Danger else Glass.InkDim, fontSize = 11.sp)
                        }
                        SheetFooter { activeSheet = null }
                    }

                    "mirrors" -> {
                        SheetTitle(t("更新加速","Update mirrors"))
                        Text(
                            t("按前缀填写（如 https://ghfast.top），下载时自动拼成“前缀 + 原始 GitHub 链接”；多个用逗号分隔。下载走全部候选，过慢会自动换下一个节点；更新检查会自动跳过不支持网页的纯文件代理。",
                              "Enter a prefix (e.g. https://ghfast.top); the original GitHub URL is appended. Separate multiple with commas. Downloads try all and switch away from slow nodes; update checks skip file-only proxies."),
                            color = Glass.InkFaint,
                            fontSize = 11.sp,
                        )
                        Spacer(Modifier.height(12.dp))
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
                        Spacer(Modifier.height(12.dp))
                        GlassButton(t("保存","Save"), modifier = Modifier.fillMaxWidth(), primary = true, enabled = !busy) {
                            runBusy {
                                val value = (mirrorText ?: savedMirrors.joinToString(", ")).trim()
                                runCatching { Api.postOk("/api/settings", JSONObject().put("githubMirrors", value)) }
                                    .onSuccess {
                                        mirrorMsg = t("✔ 已保存，下次检查更新生效","✔ Saved; used on next update check")
                                        mirrorText = null
                                        refresh()
                                    }
                                    .onFailure { mirrorMsg = "✘ " + it.message }
                            }
                        }
                        Spacer(Modifier.height(8.dp))
                        GlassButton(t("恢复默认","Reset"), modifier = Modifier.fillMaxWidth(), enabled = !busy) {
                            runBusy {
                                runCatching { Api.postOk("/api/settings", JSONObject().put("githubMirrors", "")) }
                                    .onSuccess {
                                        mirrorMsg = t("✔ 已恢复内置默认","✔ Back to built-in default")
                                        mirrorText = null
                                        refresh()
                                    }
                                    .onFailure { mirrorMsg = "✘ " + it.message }
                            }
                        }
                        mirrorMsg?.let {
                            Spacer(Modifier.height(8.dp))
                            Text(it, color = if (it.startsWith("✘")) Glass.Danger else Glass.InkDim, fontSize = 11.sp)
                        }
                        SheetFooter { activeSheet = null }
                    }

                    "history" -> {
                        SheetTitle(t("搜索与浏览历史","Search & view history"))
                        Text(
                            t(
                                "开启后会在这台手机上记录最近搜索和看过的壁纸，方便下次快速打开；关闭会立即清空已有记录。",
                                "When on, recent searches and viewed wallpapers are stored on this device. Turning it off clears them immediately.",
                            ),
                            color = Glass.InkFaint, fontSize = 11.sp,
                        )
                        Spacer(Modifier.height(12.dp))
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            GlassChoiceChip(t("开启","On"), saveHistory) {
                                saveHistory = true
                                BrowseHistory.setEnabled(context, true)
                            }
                            GlassChoiceChip(t("关闭","Off"), !saveHistory) {
                                saveHistory = false
                                BrowseHistory.setEnabled(context, false)
                                BrowseStore.historyOpen = false
                            }
                        }
                        Spacer(Modifier.height(10.dp))
                        Text(
                            t("历史只保存在本机，不会上传到服务端。","History stays on this device and is never uploaded."),
                            color = Glass.InkFaint, fontSize = 10.sp,
                        )
                        SheetFooter { activeSheet = null }
                    }

                    "logs" -> {
                        SheetTitle(t("日志与诊断","Logs & diagnostics"))
                        InfoRow(t("日志占用","Log size"), logSize)
                        InfoRow(t("日志采集","Log capture"), if (logCapOn) t("开启","On") else t("关闭","Off"))
                        Spacer(Modifier.height(6.dp))
                        Text(
                            t("日志只用于排查问题；导出诊断包会打包设备信息、设置和最近日志，不包含账号凭据。",
                              "Logs are for diagnostics only. Exporting bundles device info, settings and recent logs — no account credentials."),
                            color = Glass.InkFaint, fontSize = 11.sp,
                        )
                        Spacer(Modifier.height(14.dp))

                        // 「深度诊断」紧跟在总开关下面，措辞统一成「额外记录…」，
                        // 读起来就是「闸门 + 闸门后面的细水龙头」，不再是两个打架的开关
                        Text(
                            t("深度诊断","Deep diagnostics"),
                            color = Glass.Ink, fontSize = 14.sp, fontWeight = FontWeight.Medium,
                        )
                        Spacer(Modifier.height(4.dp))
                        Text(
                            t("在日志采集开启的前提下，额外记录网络耗时、启动时间线与性能采样（24 小时后自动关闭）。会增加耗电和日志体积，只在排查卡顿、耗电、下载失败时开。",
                              "In addition to log capture, deep diagnostics also records network timings, the startup timeline and perf samples (auto-off after 24 hours). It costs battery and log space — use it only while diagnosing jank, battery drain or download failures."),
                            color = Glass.InkFaint, fontSize = 11.sp,
                        )
                        Spacer(Modifier.height(8.dp))
                        GlassButton(
                            when {
                                !logCapOn -> t("需要先开启日志采集","Enable log capture first")
                                diagOn -> t("关闭深度诊断","Turn off")
                                else -> t("开启深度诊断","Turn on")
                            },
                            modifier = Modifier.fillMaxWidth(),
                            enabled = logCapOn,
                        ) {
                            val host = Native.get()
                            if (host == null) {
                                diagMsg = t("当前环境不支持","Not supported here")
                            } else {
                                diagMsg = host.setDiagMode(!diagOn)
                                diagOn = host.diagMode()
                                logSize = host.logStats() ?: logSize
                            }
                        }
                        diagMsg?.let {
                            Spacer(Modifier.height(8.dp))
                            Text(it, color = Glass.InkDim, fontSize = 11.sp)
                        }
                        if (!logCapOn) {
                            Spacer(Modifier.height(6.dp))
                            Text(
                                t("日志采集关着时深度诊断不生效（总开关优先）。要排查问题就回到上一级把日志采集打开。",
                                  "Deep diagnostics is inactive while log capture is off (the master switch wins). Go back one level and turn log capture on to diagnose."),
                                color = Glass.InkFaint, fontSize = 11.sp,
                            )
                        }
                        Spacer(Modifier.height(14.dp))
                        Text(
                            t("采集关闭后的行为：普通运行日志直接丢弃（Node 侧不再输出）、深度诊断与性能采样停止，只保留错误与崩溃记录。",
                              "When capture is off: routine logs are dropped (Node stops printing), deep diagnostics and perf sampling stop, and only errors and crashes are kept."),
                            color = Glass.InkFaint, fontSize = 11.sp,
                        )
                        Spacer(Modifier.height(12.dp))
                        GlassButton(t("导出诊断包","Export diagnostics"), modifier = Modifier.fillMaxWidth()) {
                            activeSheet = null
                            confirmDiagExport = true
                        }
                        Spacer(Modifier.height(12.dp))
                        GlassButton(t("问题反馈","Issues"), modifier = Modifier.fillMaxWidth()) {
                            openUrl(context, "https://github.com/MacroCN/we-mpkg-rs/issues")
                        }
                        // 清空日志放在反馈下面，并且做成实心红胶囊：这个操作不可撤销，
                        // 之前和「导出诊断包」混在一起、样子又一样，找起来费劲
                        Spacer(Modifier.height(8.dp))
                        GlassButton(
                            t("清空日志","Clear logs"),
                            modifier = Modifier.fillMaxWidth(),
                            danger = true,
                            solidFill = true,
                        ) {
                            val host = Native.get()
                            logMsg = host?.clearLogs() ?: t("当前环境不支持","Not supported here")
                            logSize = host?.logStats() ?: logSize
                        }
                        logMsg?.let {
                            Spacer(Modifier.height(8.dp))
                            Text(it, color = Glass.InkDim, fontSize = 11.sp)
                        }
                        SheetFooter { activeSheet = null }
                    }
                }
            }
        }
    }

    // Steam 要求人机验证（EResult 101）：账号密码登录被风控拦截时弹窗说明，并引导改用不受密码风控影响的扫码登录
    if (!loggedIn && state == "needCaptcha") {
        AlertDialog(
            onDismissRequest = { login = JSONObject().put("state", "idle"); useCode = false },
            containerColor = Glass.cardHigh,
            title = { Text(t("Steam 要求人机验证","Steam requires human verification"), color = Glass.Ink) },
            text = {
                Text(
                    t(
                        "账号密码登录被 Steam 的人机验证拦截，需要先在官方页面完成验证。建议改用扫码登录（不经过账号密码风控），或稍后重试。",
                        "Password sign-in was blocked by Steam's human verification. Use QR sign-in instead (not subject to password risk checks) or try again later.",
                    ),
                    color = Glass.InkDim, fontSize = 12.sp,
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    login = JSONObject().put("state", "idle")
                    useCode = false
                    switchLoginMode("qr")
                }) { Text(t("改用扫码登录","Use QR sign-in"), color = Glass.Blue) }
            },
            dismissButton = {
                TextButton(onClick = { login = JSONObject().put("state", "idle"); useCode = false }) {
                    Text(t("知道了","Got it"), color = Glass.InkDim)
                }
            },
        )
    }

    if (!isMiuix && glassFloatOpen) {
        GlassConfigFloat(
            onDismiss = {
                glassFloatOpen = false
                glassCustom = GlassConfigStore.hasLocal(context)
                glassText = GlassConfigStore.current().toJson().toString(2)
                glassMsg = null
            },
            onOpenJson = {
                glassFloatOpen = false
                glassCustom = GlassConfigStore.hasLocal(context)
                glassText = GlassConfigStore.current().toJson().toString(2)
                glassMsg = null
                glassOpen = true
            },
        )
    }

    if (!isMiuix && glassOpen) {
        AlertDialog(
            onDismissRequest = { glassOpen = false },
            containerColor = Glass.cardHigh,
            title = { Text(t("玻璃配置","Glass config"), color = Glass.Ink) },
            text = {
                Column {
                    Text(
                        t(
                            "编辑 JSON 后保存为本地自定义并立即生效（会覆盖上方模板）；只写需要覆盖的字段即可（参考仓库 glass-config.example.json）。",
                            "Saving JSON applies a local custom config immediately and overrides the preset above; only overridden fields are required (see glass-config.example.json in the repository).",
                        ),
                        color = Glass.InkDim, fontSize = 12.sp,
                    )
                    Spacer(Modifier.height(8.dp))
                    GlassInput(
                        value = glassText,
                        onValueChange = { glassText = it },
                        placeholder = "{}",
                        singleLine = false,
                        minHeight = 180.dp,
                        modifier = Modifier.fillMaxWidth().heightIn(max = 280.dp),
                    )
                    glassMsg?.let {
                        Spacer(Modifier.height(6.dp))
                        Text(it, color = Glass.Danger, fontSize = 11.sp)
                    }
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    if (GlassConfigStore.applyLocalJson(context, glassText)) {
                        glassCustom = true
                        glassMsg = null
                        glassOpen = false
                        Toast.makeText(context, t("玻璃配置已保存","Glass config saved"), Toast.LENGTH_SHORT).show()
                    } else {
                        glassMsg = t("JSON 格式无效，检查括号/引号/逗号","Invalid JSON — check brackets, quotes and commas")
                    }
                }) { Text(t("保存","Save"), color = Glass.Blue) }
            },
            dismissButton = {
                Row {
                    TextButton(onClick = {
                        GlassConfigStore.resetLocal(context)
                        glassCustom = false
                        glassText = GlassConfigStore.current().toJson().toString(2)
                        glassMsg = t("已恢复默认，可继续编辑或关闭","Reset to defaults")
                    }) { Text(t("恢复默认","Reset"), color = Glass.InkDim) }
                    TextButton(onClick = { glassOpen = false }) {
                        Text(t("取消","Cancel"), color = Glass.InkDim)
                    }
                }
            },
        )
    }

    if (confirmExit) {
        AlertDialog(
            onDismissRequest = { confirmExit = false },
            containerColor = Glass.cardHigh,
            title = { Text(t("退出应用？","Exit app?"), color = Glass.Ink) },
            text = {
                Text(
                    t("退出后会关闭本地 Node 服务，下载与打包会中断。","Exiting closes the local Node service; downloads and packing will stop."),
                    color = Glass.InkDim, fontSize = 12.sp,
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    confirmExit = false
                    val host = Native.get()
                    if (host == null) {
                        Toast.makeText(context, t("当前环境不支持退出","Not supported here"), Toast.LENGTH_SHORT).show()
                    } else {
                        host.quitApp()
                    }
                }) { Text(t("退出","Exit"), color = Glass.Danger) }
            },
            dismissButton = {
                TextButton(onClick = { confirmExit = false }) { Text(t("取消","Cancel"), color = Glass.InkDim) }
            },
        )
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
                    logMsg = host?.exportDiagnostics() ?: t("当前环境不支持","Not supported here")
                    logSize = host?.logStats() ?: logSize
                    activeSheet = "logs"
                }) { Text(t("导出","Export"), color = Glass.Blue) }
            },
            dismissButton = {
                TextButton(onClick = { confirmDiagExport = false }) { Text(t("取消","Cancel"), color = Glass.InkDim) }
            },
        )
    }
}

/** 双栏时按左右两列各自累计高度，把下一张卡片放到较矮的一列，消除按行对齐产生的空白 */
@Composable
private fun SettingsCardGrid(
    twoCol: Boolean,
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit,
) {
    Layout(content = content, modifier = modifier) { measurables, constraints ->
        val gap = 12.dp.roundToPx()
        val fullW = constraints.maxWidth
        val cardW = if (twoCol) ((fullW - gap).coerceAtLeast(0)) / 2 else fullW
        val childConstraints = Constraints(minWidth = cardW, maxWidth = cardW)
        val placeables = measurables.map { it.measure(childConstraints) }
        if (!twoCol) {
            var y = 0
            val positions = placeables.map { p ->
                val top = y
                y += p.height + gap
                top
            }
            layout(fullW, (y - gap).coerceAtLeast(0)) {
                placeables.forEachIndexed { i, p -> p.placeRelative(0, positions[i]) }
            }
        } else {
            var yLeft = 0
            var yRight = 0
            val positions = ArrayList<Pair<Int, Int>>(placeables.size)
            for (p in placeables) {
                if (yLeft <= yRight) {
                    positions.add(0 to yLeft)
                    yLeft += p.height + gap
                } else {
                    positions.add(cardW + gap to yRight)
                    yRight += p.height + gap
                }
            }
            layout(fullW, (maxOf(yLeft, yRight) - gap).coerceAtLeast(0)) {
                placeables.forEachIndexed { i, p ->
                    p.placeRelative(positions[i].first, positions[i].second)
                }
            }
        }
    }
}

@Composable
private fun SettingsCard(title: String, modifier: Modifier = Modifier.fillMaxWidth(), content: @Composable () -> Unit) {
    GlassPanel(modifier, padding = PaddingValues(horizontal = 16.dp, vertical = 12.dp)) {
        Text(title, color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
        Spacer(Modifier.height(4.dp))
        content()
    }
}

/**
 * 一级页上的开关行：左边标题 + 一行说明，右边是自绘的胶囊开关。
 * 为什么不用 Material3 的 Switch：这里的底色/滑轨都走 Glass 调色板，默认 M3 开关
 * 在深色玻璃底上会亮成一块白，跟整页风格对不上。
 */
@Composable
fun SettingToggleRow(
    label: String,
    summary: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
) {
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 52.dp)
            .clickable { onCheckedChange(!checked) }
            .padding(vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(label, color = Glass.Ink, fontSize = 13.sp)
            Spacer(Modifier.height(2.dp))
            Text(summary, color = Glass.InkFaint, fontSize = 12.sp, lineHeight = 17.sp)
        }
        Spacer(Modifier.width(12.dp))
        SwitchPill(checked) { onCheckedChange(it) }
    }
}

/** 胶囊开关本体：轨道 46x28，滑块 22，开着时滑块靠右并铺强调色 */
@Composable
fun SwitchPill(checked: Boolean, onCheckedChange: (Boolean) -> Unit) {
    val trackW = 46.dp
    val trackH = 28.dp
    val pad = 3.dp
    val knob = trackH - pad * 2
    Row(
        Modifier
            .size(trackW, trackH)
            .clip(RoundedCornerShape(50))
            .background(if (checked) Glass.Blue else Glass.chipSolid)
            .clickable { onCheckedChange(!checked) }
            .padding(pad),
        horizontalArrangement = if (checked) Arrangement.End else Arrangement.Start,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.size(knob).clip(RoundedCornerShape(50)).background(Color.White))
    }
}

@Composable
private fun SettingRow(
    label: String,
    summary: String,
    chevron: Boolean = true,
    danger: Boolean = false,
    onClick: (() -> Unit)? = null,
) {
    val clickModifier = if (onClick != null) Modifier.clickable { onClick.invoke() } else Modifier
    Row(
        Modifier
            .fillMaxWidth()
            .then(clickModifier)
            .heightIn(min = 48.dp)
            .padding(vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            label,
            color = if (danger) Glass.Danger else Glass.Ink,
            fontSize = 13.sp,
            modifier = Modifier.weight(0.9f),
        )
        Text(
            summary,
            color = Glass.InkFaint,
            fontSize = 12.sp,
            textAlign = TextAlign.End,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1.1f).padding(start = 12.dp),
        )
        if (chevron) {
            Text(
                "›",
                color = if (danger) Glass.Danger else Glass.InkFaint,
                fontSize = 18.sp,
                modifier = Modifier.padding(start = 8.dp),
            )
        }
    }
}

private fun powerModeLabel(key: String): String = when (key) {
    PowerMode.BALANCED.key -> t("平衡","Balanced")
    PowerMode.SAVER.key -> t("省电","Saver")
    else -> t("性能","Performance")
}

private fun powerModeSummary(key: String, glassEnabled: Boolean = true): String = when (key) {
    PowerMode.BALANCED.key -> if (glassEnabled) t(
        "玻璃降低模糊与折射；纹理批量 16 张；列表图按原尺寸解码",
        "Lighter glass; 16 textures per batch; full-size list previews",
    ) else t(
        "纹理批量 16 张；列表图按原尺寸解码",
        "16 textures per batch; full-size list previews",
    )
    PowerMode.SAVER.key -> if (glassEnabled) t(
        "玻璃关闭模糊/折射；纹理 8 张/批；列表图下采样、静态帧并收紧解码预算",
        "Blur/refraction off; 8 textures per batch; downsampled static previews with tighter decode budget",
    ) else t(
        "纹理 8 张/批；列表图下采样、静态帧并收紧解码预算",
        "8 textures per batch; downsampled static previews with tighter decode budget",
    )
    else -> if (glassEnabled) t(
        "玻璃完整效果；纹理批量 32 张；列表图按原尺寸解码",
        "Full glass effect; 32 textures per batch; full-size list previews",
    ) else t(
        "纹理批量 32 张；列表图按原尺寸解码",
        "32 textures per batch; full-size list previews",
    )
}

private fun dataSaverSummary(cfg: DataSaverConfig): String =
    if (cfg.anyEnabled) t("已开启 ${cfg.enabledCount} 项", "${cfg.enabledCount} on") else t("未开启", "Off")

@Composable
private fun SettingSelectRow(
    label: String,
    value: String,
    selected: String,
    options: List<Pair<String, String>>,
    optionDescriptions: Map<String, String> = emptyMap(),
    onSelect: (String) -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val menuWidth = minOf(maxWidth, 280.dp)
        Row(
            Modifier
                .fillMaxWidth()
                .clickable { expanded = true }
                .heightIn(min = 48.dp)
                .padding(vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                label,
                color = Glass.Ink,
                fontSize = 13.sp,
                modifier = Modifier.weight(0.9f),
            )
            Row(
                Modifier.weight(1.1f).padding(start = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    value,
                    color = Glass.InkFaint,
                    fontSize = 12.sp,
                    textAlign = TextAlign.End,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Text(
                    "▾",
                    color = Glass.InkFaint,
                    fontSize = 14.sp,
                    modifier = Modifier.padding(start = 6.dp),
                )
            }
        }
        DropdownMenu(
            expanded = expanded,
            onDismissRequest = { expanded = false },
            modifier = Modifier.width(menuWidth),
            offset = DpOffset(maxWidth - menuWidth, 2.dp),
            shape = RoundedCornerShape(14.dp),
            containerColor = Glass.cardHigh,
            tonalElevation = 0.dp,
            shadowElevation = 12.dp,
        ) {
            options.forEach { (key, text) ->
                val desc = optionDescriptions[key]
                DropdownMenuItem(
                    text = {
                        Column {
                            Text(text, color = Glass.Ink, fontSize = 13.sp)
                            if (!desc.isNullOrBlank()) {
                                Text(desc, color = Glass.InkFaint, fontSize = 10.5.sp, lineHeight = 14.sp)
                            }
                        }
                    },
                    trailingIcon = {
                        if (key == selected) Text("✓", color = Glass.Blue, fontSize = 13.sp)
                    },
                    onClick = {
                        expanded = false
                        onSelect(key)
                    },
                )
            }
        }
    }
}

@Composable
private fun SettingsRowDivider() {
    Box(Modifier.fillMaxWidth().height(1.dp).background(Glass.line))
}

@Composable
private fun cleanupGroupLabel(key: String, fallback: String): String = when (key) {
    "temp" -> t("打包临时文件", "Packing temp")
    "local" -> t("本机导入任务缓存", "Local import tasks")
    "plans" -> t("续转计划", "Resume plans")
    "shader" -> t("着色器缓存", "Shader cache")
    "preview" -> t("播放/预览缓存", "Play/preview cache")
    "manifests" -> t("清单缓存", "Manifest cache")
    "residue" -> t("成品目录临时残留", "Output temp residue")
    "toolbox" -> t("工具箱提取/解包", "Toolbox extract/unpack")
    "logs" -> t("日志", "Logs")
    "other" -> t("其他缓存", "Other cache")
    else -> fallback.ifBlank { t("其他缓存", "Other cache") }
}

@Composable
private fun SheetTitle(text: String) {
    Text(text, color = Glass.Ink, fontSize = 18.sp, fontWeight = FontWeight.Bold)
    Spacer(Modifier.height(12.dp))
}

@Composable
private fun SheetFooter(onDone: () -> Unit) {
    Spacer(Modifier.height(20.dp))
    GlassButton(t("完成","Done"), modifier = Modifier.fillMaxWidth(), onClick = onDone)
}

@Composable
private fun InfoRow(label: String, value: String) {
    Row(Modifier.fillMaxWidth().padding(vertical = 4.dp)) {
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

private fun openUrl(context: android.content.Context, url: String) {
    runCatching {
        context.startActivity(
            android.content.Intent(android.content.Intent.ACTION_VIEW, android.net.Uri.parse(url))
                .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK),
        )
    }
}

private const val STEAM_ANDROID_PACKAGE = "com.valvesoftware.android.steam.community"

/**
 * 密码登录需要二次确认时手动跳转到 Steam 手机应用：Steam 登录确认只在其
 * 手机应用内完成，没有可用的公开网页确认地址，所以直接拉起 Steam App。
 */
private fun openSteamConfirm(context: android.content.Context) {
    val launch = context.packageManager.getLaunchIntentForPackage(STEAM_ANDROID_PACKAGE)
    if (launch != null) {
        launch.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
        if (runCatching { context.startActivity(launch) }.isSuccess) return
    }
    Toast.makeText(
        context,
        t("未安装 Steam 手机应用，请先安装并登录", "Steam app is not installed — install and sign in first"),
        Toast.LENGTH_LONG,
    ).show()
}

/** 邮箱确认时打开系统邮件应用 */
private fun openEmailApp(context: android.content.Context) {
    val mail = android.content.Intent.makeMainSelectorActivity(
        android.content.Intent.ACTION_MAIN,
        android.content.Intent.CATEGORY_APP_EMAIL,
    ).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
    if (runCatching { context.startActivity(mail) }.isSuccess) return
    val mailto = android.content.Intent(
        android.content.Intent.ACTION_VIEW,
        android.net.Uri.parse("mailto:"),
    ).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
    if (runCatching { context.startActivity(mailto) }.isSuccess) return
    Toast.makeText(context, t("没有可用的邮件应用","No email app available"), Toast.LENGTH_LONG).show()
}

private fun stateText(login: JSONObject?): String = when (login?.str("state")) {
    "pending" -> when (login?.str("confirmType")) {
        "device" -> t("等待在 Steam 手机应用确认登录…","Waiting for approval in the Steam app…")
        "email" -> t("等待在注册邮箱确认登录…","Waiting for approval via email…")
        else -> t("等待手机确认…","Waiting for phone approval…")
    }
    "needCode" -> t("需要在下方填 Steam Guard 验证码","Enter the Steam Guard code below")
    "needCaptcha" -> t("需要完成人机验证","Human verification required")
    "failed" -> "✘ " + (login?.str("error").orEmpty())
    else -> ""
}
