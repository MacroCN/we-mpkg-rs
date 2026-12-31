package com.wempkg.app.ui

import android.app.Activity
import android.view.View
import android.view.ViewGroup
import android.widget.LinearLayout
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.TextButton
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import com.wempkg.app.BootTrace
import com.wempkg.app.Logx
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.input.pointer.pointerInput

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.graphicsLayer
import com.kyant.backdrop.Backdrop
import com.kyant.backdrop.backdrops.layerBackdrop
import com.kyant.backdrop.backdrops.rememberLayerBackdrop
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject
import kotlinx.coroutines.Dispatchers

/** 本地界面偏好（主题模式），只影响这台设备 */
object UiPrefs {
    private const val NAME = "ui_prefs"
    const val KEY_THEME = "theme"
    const val KEY_STYLE = "ui_style"
    const val KEY_LANG = "lang"
    const val KEY_CHANNEL = "update_channel"
    const val KEY_SUB_IMPORT_ASKED = "subscription_import_asked"
    const val KEY_POWER_MODE = "power_mode"
    const val KEY_DATA_SAVER = "data_saver"

    fun mode(context: android.content.Context): String =
        context.getSharedPreferences(NAME, android.content.Context.MODE_PRIVATE)
            .getString(KEY_THEME, "auto") ?: "auto"

    fun setMode(context: android.content.Context, mode: String) {
        context.getSharedPreferences(NAME, android.content.Context.MODE_PRIVATE)
            .edit().putString(KEY_THEME, mode).apply()
    }

    /** 界面风格：glass（液态玻璃，默认）/ miuix（取消玻璃，纯实底） */
    fun style(context: android.content.Context): String =
        context.getSharedPreferences(NAME, android.content.Context.MODE_PRIVATE)
            .getString(KEY_STYLE, "glass") ?: "glass"

    fun setStyle(context: android.content.Context, style: String) {
        context.getSharedPreferences(NAME, android.content.Context.MODE_PRIVATE)
            .edit().putString(KEY_STYLE, style).apply()
    }

    fun lang(context: android.content.Context): String =
        context.getSharedPreferences(NAME, android.content.Context.MODE_PRIVATE)
            .getString(KEY_LANG, "zh") ?: "zh"

    fun setLang(context: android.content.Context, lang: String) {
        context.getSharedPreferences(NAME, android.content.Context.MODE_PRIVATE)
            .edit().putString(KEY_LANG, lang).apply()
    }

    /** 更新通道：stable / beta */
    fun channel(context: android.content.Context): String =
        context.getSharedPreferences(NAME, android.content.Context.MODE_PRIVATE)
            // 装着 beta 包的人默认就在 beta 通道：否则稳定通道里永远只有正式版，
            // 检查更新只会回一句「已是最新」，看着像仓库没发布
            .getString(
                KEY_CHANNEL,
                if (com.wempkg.app.BuildConfig.VERSION_NAME.contains("-")) "beta" else "stable",
            ) ?: "stable"

    fun setChannel(context: android.content.Context, channel: String) {
        context.getSharedPreferences(NAME, android.content.Context.MODE_PRIVATE)
            .edit().putString(KEY_CHANNEL, channel).apply()
    }

    /** 首次登录后是否已经询问过「导入账号已订阅」 */
    fun subscriptionImportAsked(context: android.content.Context): Boolean =
        context.getSharedPreferences(NAME, android.content.Context.MODE_PRIVATE)
            .getBoolean(KEY_SUB_IMPORT_ASKED, false)

    fun setSubscriptionImportAsked(context: android.content.Context) {
        context.getSharedPreferences(NAME, android.content.Context.MODE_PRIVATE)
            .edit().putBoolean(KEY_SUB_IMPORT_ASKED, true).apply()
    }

    /** 性能档位：performance（默认）/ balanced / saver */
    fun hasPowerMode(context: android.content.Context): Boolean =
        context.getSharedPreferences(NAME, android.content.Context.MODE_PRIVATE).contains(KEY_POWER_MODE)

    fun powerMode(context: android.content.Context): String =
        context.getSharedPreferences(NAME, android.content.Context.MODE_PRIVATE)
            .getString(KEY_POWER_MODE, "performance") ?: "performance"

    fun setPowerMode(context: android.content.Context, mode: String) {
        context.getSharedPreferences(NAME, android.content.Context.MODE_PRIVATE)
            .edit().putString(KEY_POWER_MODE, mode).apply()
    }

    /** 省流模式：默认关闭，独立于性能档位 */
    fun dataSaver(context: android.content.Context): Boolean =
        context.getSharedPreferences(NAME, android.content.Context.MODE_PRIVATE)
            .getBoolean(KEY_DATA_SAVER, false)

    fun setDataSaver(context: android.content.Context, on: Boolean) {
        context.getSharedPreferences(NAME, android.content.Context.MODE_PRIVATE)
            .edit().putBoolean(KEY_DATA_SAVER, on).apply()
    }

    fun isDark(context: android.content.Context, mode: String): Boolean = when (mode) {
        "light" -> false
        "dark" -> true
        else -> (context.resources.configuration.uiMode and
            android.content.res.Configuration.UI_MODE_NIGHT_MASK) ==
            android.content.res.Configuration.UI_MODE_NIGHT_YES
    }
}

/**
 * Compose 宿主：MainActivity 在服务起来后调用 create() 拿到这个 View，
 * 用它替换 WebView 作为唯一界面（3.1.0 起网页版下线）。
 */
object GlassHost {
    @JvmStatic
    fun create(activity: Activity, baseUrl: String): View {
        val view = ComposeView(activity)
        // 界面风格在首帧之前就定下来：写晚了会先按玻璃画一帧再跳成实底，切换看着像闪一下
        Glass.applyStyle(if (UiPrefs.style(activity) == "miuix") UiStyle.Miuix else UiStyle.Glass)
        // 玻璃配置在首帧前同步读本地 SP，避免先闪一帧默认配色
        GlassConfigStore.loadLocal(activity)
        GlassBridge.appStartElapsed = android.os.SystemClock.elapsedRealtime()
        GlassBridge.dataSaverConfig = DataSaverStore.load(activity)
        // 首次升级到统一性能档位：沿用旧的玻璃预设，避免模式与玻璃效果错位
        val initialMode = if (UiPrefs.hasPowerMode(activity)) {
            PowerMode.fromKey(UiPrefs.powerMode(activity))
        } else {
            when (GlassConfigStore.currentPreset(activity)) {
                GlassPreset.BALANCED -> PowerMode.BALANCED
                GlassPreset.SAVER -> PowerMode.SAVER
                else -> PowerMode.PERFORMANCE
            }.also { UiPrefs.setPowerMode(activity, it.key) }
        }
        GlassBridge.powerMode = initialMode.key
        view.setContent { GlassApp(baseUrl) }
        // 宿主是 activity_main.xml 里的 FrameLayout（R.id.root）：必须撑满，
        // 不能用 LinearLayout 的 weight 写法（height=0 + weight 在 FrameLayout 里会量成 0 高，界面全黑）
        view.layoutParams = android.widget.FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT,
        )
        view.visibility = View.GONE
        return view
    }
}

/** 给 Java 的返回键用：详情浮层打开时先关浮层 */
object GlassBridge {
    var detailId by mutableStateOf<String?>(null)
    var detailItem by mutableStateOf<ShopItem?>(null)
    var requestedTab by mutableStateOf<Int?>(null)
    /** 工坊上滑时隐藏底栏 */
    var navVisible by mutableStateOf(true)
    /** 工坊上滑时隐藏顶部的搜索/筛选悬浮层，下拉恢复 */
    var topBarVisible by mutableStateOf(true)
    /** 工坊下拉刷新的进度（0~1，跟手指走）与是否正在刷：指示器改在 overlay 里画，得从这里取 */
    var refreshPull by mutableStateOf(0f)
    var refreshActive by mutableStateOf(false)
    /** 整块页面内容录成的 Backdrop：底栏和工坊悬浮搜索栏都拿它做透镜折射/背景模糊 */
    var contentBackdrop by mutableStateOf<Backdrop?>(null)
    /** 正在预览壁纸的条目：放最外层渲染，避开 safeDrawing padding 留下的白边 */
    var playingItem by mutableStateOf<ShopItem?>(null)
    /** 双击底栏 tab：每加一次就代表「当前页回到顶部」的一次请求（用计数而不是布尔，避免复位时打断滚动动画） */
    var scrollTopTick by mutableStateOf(0)
    /** 附近分享浮层：null=关闭，"send"=发送给已配对设备，"pair"=附近设备/配对页 */
    var nearMode by mutableStateOf<String?>(null)
    /** 发送页要分享的成品文件名（位于输出目录） */
    var nearSendNames by mutableStateOf<List<String>>(emptyList())
    /** 订阅数据变更（首次登录导入/账号同步）后通知订阅页刷新 */
    var subsRefreshTick by mutableStateOf(0)
    /** 下载库变更后通知下载库页刷新 */
    var libraryRefreshTick by mutableStateOf(0)
    /** 详情页内部子页面（如作者主页再打开作品详情）的返回拦截，返回 true 表示已消费 */
    var localDetailBack: (() -> Boolean)? = null
    /** 当前页的批量操作条；由各列表页通过 BindBatchBar 挂载，在顶层 overlay 画成液态玻璃 */
    var batchBar by mutableStateOf<BatchBarState?>(null)
    /** 批量模式下系统返回的拦截状态，绑定到对应 tab 页 */
    var batchBack by mutableStateOf<BatchBackState?>(null)
    /** 当前 HorizontalPager 页，供全局返回逻辑判断 */
    var currentTab by mutableStateOf(0)
    /** 统一性能档位：performance / balanced / saver */
    var powerMode by mutableStateOf(PowerMode.PERFORMANCE.key)
    /** 省流细项配置（独立于性能档位，各项可单独开关） */
    var dataSaverConfig by mutableStateOf(DataSaverConfig())
    /** 兼容汇总：任意省流项开启即视为处于省流状态 */
    val dataSaver: Boolean get() = dataSaverConfig.anyEnabled
    /** App 启动时刻（elapsedRealtime），附近配对前 10 秒保持快速轮询 */
    var appStartElapsed = 0L
    /** 登录状态变化后递增，驱动订阅导入提示检查（替代原先常驻 4 秒轮询） */
    var loginEpoch by mutableStateOf(0)

    fun setBatchBar(owner: Any, page: Int, count: Int, actions: @Composable RowScope.() -> Unit) {
        batchBar = BatchBarState(owner, page, count, actions)
    }

    fun clearBatchBar(owner: Any) {
        if (batchBar?.owner === owner) batchBar = null
    }

    @JvmStatic
    fun openNearSend(names: List<String>) {
        if (names.isEmpty()) return
        nearSendNames = names
        nearMode = "send"
    }

    @JvmStatic
    fun openNearPair() {
        nearMode = "pair"
    }

    @JvmStatic
    fun closeNear() {
        nearMode = null
    }

    @JvmStatic
    fun gotoSettings() {
        requestedTab = 4
    }

    @JvmStatic
    fun onBack(): Boolean {
        if (nearMode != null) {
            nearMode = null
            return true
        }
        if (playingItem != null) {
            playingItem = null
            return true
        }
        val localBack = localDetailBack
        if (localBack != null && localBack()) return true
        if (detailItem != null || detailId != null) {
            detailItem = null
            detailId = null
            return true
        }
        val bb = batchBack
        if (bb != null && bb.page == currentTab && bb.handler()) return true
        // 工坊长按多选时，返回先退出多选而不是退出应用
        if (BrowseStore.pickedItems.isNotEmpty()) {
            BrowseStore.pickedItems.clear()
            return true
        }
        // API 33+ 的返回键走 MainActivity 自己注册的 OnBackInvokedCallback，不会经过 Compose BackHandler
        if (BrowseStore.historyOpen) {
            BrowseStore.historyOpen = false
            return true
        }
        return false
    }
}

@Composable
fun GlassTheme(content: @Composable () -> Unit) {
    val scheme = if (Glass.dark) {
        darkColorScheme(
            background = Glass.Bg0,
            surface = Glass.Bg1,
            primary = Glass.Blue,
            onPrimary = Color.White,
            secondary = Glass.Violet,
            onBackground = Glass.Ink,
            onSurface = Glass.Ink,
            error = Glass.Danger,
        )
    } else {
        lightColorScheme(
            background = Glass.Bg0,
            surface = Glass.Bg1,
            primary = Glass.Blue,
            onPrimary = Color.White,
            secondary = Glass.Violet,
            onBackground = Glass.Ink,
            onSurface = Glass.Ink,
            error = Glass.Danger,
        )
    }
    MaterialTheme(colorScheme = scheme, content = content)
}

@OptIn(androidx.compose.ui.ExperimentalComposeUiApi::class)
@Composable
fun GlassApp(baseUrl: String) {
    // 远程电脑模式已移除：界面固定连接本机 Node（127.0.0.1:3092）
    val serverUrl = remember { baseUrl.trimEnd('/').substringBefore('?') }
    var ready by remember { mutableStateOf(false) }
    var bootError by remember { mutableStateOf<String?>(null) }
    var subImportPrompt by remember { mutableStateOf(false) }
    var subImportBusy by remember { mutableStateOf(false) }
    // 启动探测失败后的终态：不再无限转圈，交给用户重试或导出诊断包
    var bootFailed by remember { mutableStateOf<String?>(null) }
    var bootAttempt by remember { mutableStateOf(0) }
    Api.base = serverUrl
    // 本机共享口令：Node 启动时会写 .cache/ui-token，界面带上它才允许改输出目录
    val appCtx = androidx.compose.ui.platform.LocalContext.current.applicationContext
    remember {
        Api.uiToken = com.wempkg.app.NodeRunner.uiToken(appCtx)
        // 403 时允许 Api 重读一次：token 文件刚重建/首次组合读早了都能自愈
        Api.uiTokenProvider = { com.wempkg.app.NodeRunner.uiToken(appCtx) }
        // 任务接口触发按需保活服务（只在下载/打包/检测期间持有唤醒锁）
        Api.appContext = appCtx
        true
    }

    // 首次组合：remember 的初始化块只在第一次组合时跑一次
    remember { BootTrace.mark("Compose 首次组合（GlassApp）"); true }
    LaunchedEffect(Unit) { BootTrace.mark("Compose 首次组合已完成，等首帧") }

    // 取消独立启动页后，界面先挂在服务上；Node 冷启动要几秒，这里轮询到能用为止
    LaunchedEffect(serverUrl, bootAttempt) {
        ready = false
        bootError = null
        bootFailed = null
        // 本地首次启动要解包资源，给 90 秒（低端机 + 冷缓存确实会慢）
        val deadline = System.currentTimeMillis() + 90_000L
        var tries = 0
        while (true) {
            if (Api.probe()) {
                ready = true
                BootTrace.mark("首个 /api/settings 成功，界面就绪")
                Logx.event("boot", "界面就绪，进程启动 " + BootTrace.elapsed() + "ms")
                break
            }
            if (System.currentTimeMillis() >= deadline) {
                bootFailed = t(
                    "本地服务 90 秒内没有就绪，可能是资源解包失败或端口被占用。可以导出诊断包看 node.log。",
                    "Local service did not become ready within 90s. Resource unpacking may have failed or the port is taken.",
                )
                Logx.w("boot", "启动探测失败 url=" + serverUrl + " tries=" + tries)
                break
            }
            bootError = t("本地服务还没就绪…","Local service not ready yet…")
            // 冷启动时第一次探必然失败（Node 还没 listen），前 2 秒密集探，别在这里空等 800ms
            delay(if (tries++ < 10) 200 else 800)
        }
    }

    val ctx = LocalContext.current
    var themeMode by remember { mutableStateOf(UiPrefs.mode(ctx)) }
    // 界面风格：glass 液态玻璃 / miuix 取消玻璃。首帧由 GlassHost 预置，这里只管切换后同步
    var uiStyle by remember { mutableStateOf(UiPrefs.style(ctx)) }
    LaunchedEffect(uiStyle) {
        Glass.applyStyle(if (uiStyle == "miuix") UiStyle.Miuix else UiStyle.Glass)
    }
    var langEn by remember { mutableStateOf(UiPrefs.lang(ctx) == "en") }
    LaunchedEffect(langEn) { Lang.apply(langEn) }
    val systemDark = isSystemInDarkTheme()
    val dark = when (themeMode) {
        "light" -> false
        "dark" -> true
        else -> systemDark
    }
    LaunchedEffect(dark) { Glass.applyDark(dark) }

    // 首次登录账号后只询问一次：是否把账号已订阅的工坊条目导入到本机订阅列表。
    // 启动就绪时查一次；设置页登录成功会递增 loginEpoch 再触发检查，不再常驻轮询。
    LaunchedEffect(ready, GlassBridge.loginEpoch) {
        if (!ready || UiPrefs.subscriptionImportAsked(ctx)) return@LaunchedEffect
        val d = runCatchingCancellable { Api.get("/api/settings") }.getOrNull() ?: return@LaunchedEffect
        val logged = d.str("accountName").isNotBlank() && d.optBoolean("hasToken", false)
        if (logged) subImportPrompt = true
    }

    // 性能档位同步到本机 Node 服务（启动后与每次切换时发送，服务端持久化）
    LaunchedEffect(ready, GlassBridge.powerMode) {
        if (!ready) return@LaunchedEffect
        runCatchingCancellable {
            Api.post("/api/settings", JSONObject().put("powerMode", GlassBridge.powerMode))
        }
    }

    // 系统栏图标跟着主题走（浅色主题要深色图标，否则看不见）
    val rootView = LocalView.current
    LaunchedEffect(dark) {
        if (android.os.Build.VERSION.SDK_INT >= 30) {
            val act = rootView.context as? android.app.Activity ?: return@LaunchedEffect
            val c = act.window.insetsController ?: return@LaunchedEffect
            val mask = android.view.WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or
                android.view.WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
            c.setSystemBarsAppearance(if (dark) 0 else mask, mask)
        }
    }

    // 启动动画：至少停留一小段，服务就绪后淡出，整个加载过程都在动画下面完成
    var minElapsed by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        delay(500)
        minElapsed = true
    }
    // 探测失败也要收起启动画面，否则用户只能强杀
    val splashOn = !((ready || bootFailed != null) && minElapsed)
    val splashAlpha by animateFloatAsState(if (splashOn) 1f else 0f, tween(420), label = "splash")
    val foldInfo = rememberFoldInfo()
    val windowWidthDp = androidx.compose.ui.platform.LocalConfiguration.current.screenWidthDp.toFloat()
    val windowHeightDp = androidx.compose.ui.platform.LocalConfiguration.current.screenHeightDp.toFloat()
    val useSideNav = UiLayoutPolicy.useSideRail(windowWidthDp, windowHeightDp)

    GlassTheme {
        CompositionLocalProvider(LocalFoldInfo provides foldInfo) {
        // 四个页面放进横向 Pager：左右滑动切换（对齐 IT 之家的 ViewPager2 行为）
        val pager = rememberPagerState(pageCount = { 5 })
        val navItems = listOf(
            "◈" to t("工坊", "Workshop"),
            "★" to t("订阅", "Subs"),
            "▤" to t("任务", "Jobs"),
            "▦" to t("成品", "Outputs"),
            "◍" to t("设置", "Settings"),
        )
        // 底栏 / 悬浮搜索栏是否需要背景 Backdrop：两者都关闭模糊/折射（省电模板）或 Miuix 档时，
        // 整屏录屏没有任何消费方，直接画内容，省掉每帧一次全屏离屏录制。
        val contentBackdropNeeded = !Glass.solid &&
            (Glass.config.navBar.samplesBackdrop() ||
                Glass.config.floatBar.samplesBackdrop() ||
                Glass.config.pill.samplesBackdrop())
        // 底栏折射用的内容 Backdrop：整块内容先录进这一层，底栏再模糊/折射取用
        val contentBackdrop = rememberLayerBackdrop()
        // 工坊的悬浮搜索/筛选层也要折射背景：把同一个 Backdrop 交给它用
        LaunchedEffect(contentBackdrop) { GlassBridge.contentBackdrop = contentBackdrop }
        val pageScope = rememberCoroutineScope()
        // 翻页时底栏一定回到可见（工坊上滑隐藏过的话，切页后得能看到导航）
        LaunchedEffect(pager.settledPage) {
            GlassBridge.navVisible = true
            GlassBridge.topBarVisible = true
            BrowseStore.historyOpen = false
        }
        // 切页必须收起输入法：之前搜索框拿着焦点不放，滑到别的页键盘还杵在下面
        val focusManager = LocalFocusManager.current
        val keyboard = LocalSoftwareKeyboardController.current
        LaunchedEffect(pager.currentPage) {
            GlassBridge.currentTab = pager.currentPage
            GlassBridge.refreshPull = 0f
            GlassBridge.refreshActive = false
            focusManager.clearFocus(force = true)
            keyboard?.hide()
        }
        // 用 snapshotFlow 收集跳页请求：值没变（比如连着两次都点「下载中心」）也能收到
        LaunchedEffect(pager) {
            snapshotFlow { GlassBridge.requestedTab }.collect { target ->
                if (target != null) {
                    GlassBridge.requestedTab = null
                    GlassBridge.navVisible = true
                    val to = target.coerceIn(0, 4)
                    if (pager.currentPage != to) pager.animateScrollToPage(to)
                }
            }
        }
        Box(Modifier.fillMaxSize()) {
            // 内容挂到 Backdrop：底栏靠它做透镜折射（模糊 + 折射 + 裁进胶囊）。
            // 必须包含页面自己的底色（GlassBackdrop 和页面背景），否则透明处没像素可折射。
            Box(
                Modifier
                    .fillMaxSize()
                    .then(if (contentBackdropNeeded) Modifier.layerBackdrop(contentBackdrop) else Modifier),
            ) {
                GlassBackdrop()
                // 底栏用 overlay，不参与布局：显示/隐藏不再改变内容区高度，
                // 否则「弹出→内容变矮→滚动位置突变→误判方向→再弹」会自己抖起来
                Box(
                    Modifier
                        .fillMaxSize()
                        .windowInsetsPadding(WindowInsets.safeDrawing)
                        .padding(start = if (useSideNav) UiLayoutPolicy.SIDE_RAIL_CONTENT_INSET_DP.dp else 0.dp),
                ) {
                    HorizontalPager(
                        state = pager,
                        modifier = Modifier.fillMaxSize(),
                        // 详情/附近分享浮层打开时锁住横滑，否则手指在浮层上划一下会把下面的页面翻走
                        userScrollEnabled = GlassBridge.detailItem == null && GlassBridge.nearMode == null,
                    ) { page ->
                    key(serverUrl) {
                        when (page) {
                            0 -> BrowseScreen()
                            1 -> SubscriptionsScreen()
                            2 -> JobsScreen()
                            3 -> OutputsScreen()
                            else -> SettingsScreen(
                                themeMode = themeMode,
                                onThemeMode = {
                                    UiPrefs.setMode(ctx, it)
                                    themeMode = it
                                },
                                langEn = langEn,
                                onLang = {
                                    UiPrefs.setLang(ctx, if (it) "en" else "zh")
                                    langEn = it
                                },
                                uiStyle = uiStyle,
                                onUiStyle = {
                                    UiPrefs.setStyle(ctx, it)
                                    // 切回玻璃时若没有本地自定义，让玻璃预设跟随当前性能档位；
                                    // Miuix 下改档位不会改写隐藏的玻璃配置，避免恢复后档位与效果不一致
                                    if (SettingsLinkage.syncGlassPresetOnStyleChange(it, GlassConfigStore.hasLocal(ctx))) {
                                        GlassConfigStore.applyPreset(
                                            ctx,
                                            PowerMode.fromKey(GlassBridge.powerMode).glassPreset,
                                        )
                                    }
                                    uiStyle = it
                                },
                            )
                        }
                    }
                    }
                }
            }
            if (ready) {
                // 底栏 / 详情浮层都画在玻璃源之上，否则玻璃会把自己的影子又模糊一遍
                Box(
                    Modifier
                        .fillMaxSize()
                        .windowInsetsPadding(WindowInsets.safeDrawing)
                        .padding(start = if (useSideNav) UiLayoutPolicy.SIDE_RAIL_CONTENT_INSET_DP.dp else 0.dp),
                ) {
                    // 工坊的搜索 / 筛选：独立一层悬浮在页面之上（画在玻璃源之上，折射的是整页内容而不是自己）
                    AnimatedVisibility(
                        visible = pager.currentPage == 0 && GlassBridge.topBarVisible &&
                            GlassBridge.detailItem == null && GlassBridge.playingItem == null,
                        modifier = Modifier.align(Alignment.TopCenter),
                        enter = fadeIn(tween(180)) + slideInVertically(tween(220)) { -it },
                        exit = fadeOut(tween(140)) + slideOutVertically(tween(200)) { -it },
                    ) {
                        WorkshopFloatBar()
                    }
                    // 下拉刷新指示器画在悬浮栏之后：下拉时要在最前面，不能被搜索栏压住
                    // 工坊 / 订阅 / 任务 / 成品库共用同一套指示器
                    if (pager.currentPage in 0..3 && GlassBridge.detailItem == null &&
                        GlassBridge.playingItem == null && GlassBridge.nearMode == null
                    ) {
                        AppRefreshBadge(Modifier.align(Alignment.TopCenter))
                    }
                    val batchBar = GlassBridge.batchBar
                    if (batchBar != null && batchBar.page == pager.currentPage &&
                        GlassBridge.detailItem == null && GlassBridge.playingItem == null && GlassBridge.nearMode == null
                    ) {
                        Box(
                            Modifier
                                .fillMaxSize()
                                .padding(
                                    start = 16.dp,
                                    end = 16.dp,
                                    bottom = if (!useSideNav && GlassBridge.navVisible) 92.dp else 14.dp,
                                ),
                            contentAlignment = Alignment.BottomCenter,
                        ) {
                            BatchActionBar(batchBar.count) { batchBar.actions(this) }
                        }
                    }
                    if (!useSideNav) {
                        AnimatedVisibility(
                            visible = splashAlpha < 0.02f && GlassBridge.navVisible,
                            modifier = Modifier.align(Alignment.BottomCenter),
                            enter = fadeIn() + slideInVertically { it / 2 },
                            exit = fadeOut() + slideOutVertically { it / 2 },
                        ) {
                            GlassNavBar(
                                modifier = Modifier.widthIn(max = UiLayoutPolicy.NAV_MAX_WIDTH_DP.dp),
                                onDoubleTap = { if (it == pager.currentPage) GlassBridge.scrollTopTick++ },
                                selected = pager.currentPage,
                                progress = pager.currentPage + pager.currentPageOffsetFraction,
                                centerGap = UiLayoutPolicy.navCenterGapDp(
                                    windowWidthDp,
                                    foldInfo.hasVerticalHinge,
                                    foldInfo.hingeWidthDp,
                                ).dp,
                                onSelect = { target ->
                                    GlassBridge.navVisible = true
                                    pageScope.launch { pager.animateScrollToPage(target) }
                                },
                                backdrop = contentBackdrop,
                                items = navItems,
                            )
                        }
                    }
                }
            }
            // 宽屏横屏：左侧竖向导航替代底部悬浮栏，内容区自动让出左侧栏宽度
            if (ready && useSideNav) {
                GlassSideNav(
                    modifier = Modifier
                        .align(Alignment.CenterStart)
                        .windowInsetsPadding(WindowInsets.safeDrawing)
                        .padding(start = 8.dp)
                        .width(UiLayoutPolicy.SIDE_RAIL_WIDTH_DP.dp),
                    selected = pager.currentPage,
                    onSelect = { target ->
                        GlassBridge.navVisible = true
                        if (target == pager.currentPage) {
                            GlassBridge.scrollTopTick++
                        } else {
                            pageScope.launch { pager.animateScrollToPage(target) }
                        }
                    },
                    items = navItems,
                    backdrop = contentBackdrop,
                )
            }
            // 详情页：浮动弹层。以前整屏铺开，平板上像是一整块空白面板；
            // 现在收成居中的卡片（手机上留边、平板封顶宽度），点遮罩或「关闭」退出。
            // 放在最外层而不是 safeDrawing 容器里：遮罩要盖住状态栏/导航栏那一圈，不能留亮边。
            GlassBridge.detailItem?.let { item ->
                val appear = remember(item.id) { Animatable(0f) }
                LaunchedEffect(item.id) { appear.animateTo(1f, tween(220)) }
                val shape = RoundedCornerShape(26.dp)
                Box(Modifier.fillMaxSize()) {
                    // 遮罩和卡片是平级兄弟节点：点卡片里的内容不会被遮罩抢走，只有点空白处才关
                    Box(
                        Modifier
                            .fillMaxSize()
                            .graphicsLayer { alpha = appear.value }
                            .background(if (Glass.dark) Color(0x99000000) else Color(0x66000000))
                            .pointerInput(item.id) { detectTapGestures { GlassBridge.detailItem = null } },
                    )
                    val foldPane = foldInfo.hasVerticalHinge &&
                        windowWidthDp >= UiLayoutPolicy.NAV_FOLD_GUTTER_MIN_WIDTH_DP
                    BoxWithConstraints(
                        Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing),
                        contentAlignment = if (foldPane) Alignment.CenterStart else Alignment.Center,
                    ) {
                        // 宽度：手机上左右各留 4%，平板封顶 660dp；宽屏竖向折痕时收进左侧单屏；
                        // 高度不超过可视区九成
                        val cardW = UiLayoutPolicy.overlayCardWidthDp(
                            maxWidth.value,
                            660f,
                            0.92f,
                            foldInfo.hasVerticalHinge,
                            foldInfo.hingeWidthDp,
                        ).dp
                        val cardH = minOf(maxHeight * 0.90f, 900.dp)
                        Box(
                            Modifier
                                .padding(start = if (foldPane) 16.dp else 0.dp)
                                .width(cardW)
                                .height(cardH)
                                .graphicsLayer {
                                    val a = appear.value
                                    alpha = a
                                    val s = 0.94f + 0.06f * a
                                    scaleX = s
                                    scaleY = s
                                }
                                .shadow(24.dp, shape)
                                .clip(shape)
                                .background(Glass.Bg0)
                                .border(
                                    1.dp,
                                    if (Glass.dark) Color(0x33FFFFFF) else Color(0x14000000),
                                    shape,
                                ),
                        ) {
                            ShopDetail(item) { GlassBridge.detailItem = null }
                        }
                    }
                }
            }
            // 预览壁纸：画在最外层（不吃 safeDrawing padding），整屏铺满、不挡系统栏
            GlassBridge.playingItem?.let { item ->
                VideoPlayScreen(item) { GlassBridge.playingItem = null }
            }
            if (splashAlpha > 0f) {
                Box(Modifier.fillMaxSize().graphicsLayer { alpha = splashAlpha }) {
                    SplashScreenView(bootError)
                }
            }
            // 附近分享：居中悬浮弹窗，盖住底栏与详情；关闭弹窗不影响后台配对/发送
            GlassBridge.nearMode?.let { mode ->
                NearSharePopup(
                    mode = mode,
                    sendNames = GlassBridge.nearSendNames,
                    onClose = { GlassBridge.closeNear() },
                )
            }
            if (subImportPrompt) {
                AlertDialog(
                    onDismissRequest = {
                        if (!subImportBusy) {
                            subImportPrompt = false
                            UiPrefs.setSubscriptionImportAsked(ctx)
                        }
                    },
                    containerColor = Glass.cardHigh,
                    title = { Text(t("导入账号已订阅？", "Import account subscriptions?"), color = Glass.Ink) },
                    text = {
                        Text(
                            t("检测到已登录 Steam 账号。是否把账号里已订阅的工坊条目导入到本机「订阅」页？订阅只保存在本机，不会上传账号，也不会修改账号里的订阅。",
                              "Signed in to Steam. Copy the Workshop items your account subscribes to into the local Subscriptions tab? They stay on this device and are never uploaded or used to change your account."),
                            color = Glass.InkDim,
                        )
                    },
                    confirmButton = {
                        TextButton(enabled = !subImportBusy, onClick = {
                            subImportBusy = true
                            subImportPrompt = false
                            UiPrefs.setSubscriptionImportAsked(ctx)
                            // 关闭弹窗后用户仍可在订阅页手动再次导入/同步
                            pageScope.launch {
                                val r = runCatching { Api.postOk("/api/subscriptions/sync", JSONObject().put("mode", "merge")) }
                                subImportBusy = false
                                r.onSuccess {
                                    GlassBridge.subsRefreshTick++
                                    android.widget.Toast.makeText(
                                        ctx,
                                        t("已导入账号订阅：新增 ${it.optInt("added", 0)} 条", "Imported ${it.optInt("added", 0)} new subscription(s)"),
                                        android.widget.Toast.LENGTH_SHORT,
                                    ).show()
                                }.onFailure { e ->
                                    android.widget.Toast.makeText(
                                        ctx,
                                        e.message ?: t("导入账号订阅失败，可在订阅页重试", "Import failed — retry in Subscriptions"),
                                        android.widget.Toast.LENGTH_SHORT,
                                    ).show()
                                }
                            }
                        }) { Text(t("导入", "Import"), color = Glass.Blue) }
                    },
                    dismissButton = {
                        TextButton(enabled = !subImportBusy, onClick = {
                            subImportPrompt = false
                            UiPrefs.setSubscriptionImportAsked(ctx)
                        }) { Text(t("暂不导入", "Not now"), color = Glass.InkDim) }
                    },
                )
            }
            // 连不上就明说，别让用户对着启动动画干等
            val fail = bootFailed
            if (fail != null && minElapsed) {
                BootFailScreen(
                    target = serverUrl,
                    message = fail,
                    onRetry = { bootAttempt++ },
                )
            }
        }
        }
    }
}

/** 启动探测失败：明确报错，给重试 / 导出诊断包两条路 */
@Composable
private fun BootFailScreen(
    target: String,
    message: String,
    onRetry: () -> Unit,
) {
    val ctx = LocalContext.current
    Box(Modifier.fillMaxSize().background(Glass.Bg0), contentAlignment = Alignment.Center) {
        GlassPanel(Modifier.fillMaxWidth().padding(horizontal = 24.dp), padding = PaddingValues(20.dp)) {
            Text(
                t("连不上服务","Cannot reach server"),
                color = Glass.Ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold,
            )
            Spacer(Modifier.height(8.dp))
            Text(target, color = Glass.InkFaint, fontSize = 11.sp, maxLines = 2)
            Spacer(Modifier.height(10.dp))
            Text(message, color = Glass.InkDim, fontSize = 12.sp)
            Spacer(Modifier.height(16.dp))
            GlassButton(t("重试","Retry"), modifier = Modifier.fillMaxWidth(), primary = true) { onRetry() }
            // 本地起不来时，导出诊断包是拿到 node.log 的唯一途径（不用连电脑、不用 adb）
            Spacer(Modifier.height(8.dp))
            GlassButton(t("导出诊断包","Export diagnostics"), modifier = Modifier.fillMaxWidth()) {
                val msg = Native.get()?.exportDiagnostics() ?: t("当前环境不支持","Not supported here")
                android.widget.Toast.makeText(ctx, msg, android.widget.Toast.LENGTH_LONG).show()
            }
        }
    }
}

/** 启动动画：品牌标 + 呼吸光晕 + 三点进度，盖住 Node 冷启动 */
@Composable
private fun SplashScreenView(error: String?) {
    val intro = remember { Animatable(0f) }
    LaunchedEffect(Unit) {
        intro.animateTo(1f, spring(dampingRatio = 0.72f, stiffness = Spring.StiffnessLow))
    }
    val pulseT = rememberInfiniteTransition(label = "splash")
    val pulse by pulseT.animateFloat(
        initialValue = 0.55f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(tween(900), RepeatMode.Reverse),
        label = "pulse",
    )

    Box(Modifier.fillMaxSize().background(Glass.Bg0), contentAlignment = Alignment.Center) {
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            Box(contentAlignment = Alignment.Center) {
                Box(
                    Modifier
                        .height(132.dp)
                        .width(132.dp)
                        .graphicsLayer { alpha = 0.30f * pulse }
                        .clip(RoundedCornerShape(50))
                        .background(Brush.radialGradient(listOf(Glass.Blue, Color.Transparent))),
                )
                Box(
                    Modifier
                        .graphicsLayer {
                            alpha = intro.value
                            scaleX = 0.82f + 0.18f * intro.value
                            scaleY = 0.82f + 0.18f * intro.value
                        }
                        .clip(RoundedCornerShape(28.dp))
                        .background(Brush.verticalGradient(listOf(Color(0xFF4A90FF), Glass.BlueDeep)))
                        .padding(horizontal = 26.dp, vertical = 22.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text("W", color = Color.White, fontSize = 40.sp, fontWeight = FontWeight.Black)
                }
            }
            Spacer(Modifier.height(22.dp))
            Text(
                "we-mpkg-rs",
                color = Glass.Ink,
                fontSize = 18.sp,
                fontWeight = FontWeight.SemiBold,
                modifier = Modifier.graphicsLayer { alpha = intro.value },
            )
            Spacer(Modifier.height(6.dp))
            Text(
                if (error != null) t("本地服务启动中…", "Starting local service…")
                else t("正在准备本地引擎", "Preparing local engine"),
                color = Glass.InkFaint,
                fontSize = 12.sp,
                modifier = Modifier.graphicsLayer { alpha = intro.value * pulse },
            )
        }
    }
}
