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
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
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

/** 本地界面偏好（主题模式），只影响这台设备 */
object UiPrefs {
    private const val NAME = "ui_prefs"
    const val KEY_THEME = "theme"
    const val KEY_STYLE = "ui_style"
    const val KEY_LANG = "lang"
    const val KEY_CHANNEL = "update_channel"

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
    fun create(activity: Activity, baseUrl: String, remote: Boolean): View {
        val view = ComposeView(activity)
        // 界面风格在首帧之前就定下来：写晚了会先按玻璃画一帧再跳成实底，切换看着像闪一下
        Glass.applyStyle(if (UiPrefs.style(activity) == "miuix") UiStyle.Miuix else UiStyle.Glass)
        // 玻璃配置在首帧前同步读本地 SP，避免先闪一帧默认配色
        GlassConfigStore.loadLocal(activity)
        view.setContent { GlassApp(baseUrl, remote) }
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

    @JvmStatic
    fun gotoSettings() {
        requestedTab = 3
    }

    @JvmStatic
    fun onBack(): Boolean {
        if (playingItem != null) {
            playingItem = null
            return true
        }
        if (detailItem != null || detailId != null) {
            detailItem = null
            detailId = null
            return true
        }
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
fun GlassApp(baseUrl: String, remoteMode: Boolean) {
    // 传进来的可能是 "http://ip:3092/?token=abc"：拆成「基址 + 路径前缀」与 token
    // 没写端口的地址按运行模式补：本地是手机自己的 3092，远程是电脑端的 3090
    var serverUrl by remember {
        mutableStateOf(Api.apiBaseOf(baseUrl, if (remoteMode) com.wempkg.app.AppPorts.REMOTE else com.wempkg.app.AppPorts.WEB))
    }
    var serverToken by remember { mutableStateOf(Api.tokenOf(baseUrl)) }
    var ready by remember { mutableStateOf(false) }
    var bootError by remember { mutableStateOf<String?>(null) }
    // 启动探测失败后的终态：不再无限转圈，交给用户重试或改地址
    var bootFailed by remember { mutableStateOf<String?>(null) }
    var bootAttempt by remember { mutableStateOf(0) }
    Api.base = serverUrl
    Api.token = serverToken
    // 界面里判断「要不要把连接失败当成 Node 还没就绪」只看这个，别再用地址猜
    Api.remote = remoteMode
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
        // 用「运行模式」判断，不能看地址：远程模式填 127.0.0.1 也是远程，
        // 那种情况下本机服务根本没起（远程模式不启动 Node），按本地等 90 秒纯属白等
        val remote = remoteMode
        // 远程是「连别人的机器」，15 秒连不上就是地址/端口/网络有问题，没必要一直等；
        // 本地首次启动要解包资源，给 90 秒（低端机 + 冷缓存确实会慢）
        // 但远程模式填的要是本机地址（127.0.0.1 / 0.0.0.0），那 15 秒纯属白等：
        // 这种模式压根不启动手机上的 Node，第一次探失败就该直说（诊断包里用户干等了 15 秒才看到提示）
        val selfAddr = remote && Api.isSelfAddress(serverUrl)
        val deadline = System.currentTimeMillis() + when {
            selfAddr -> 800L
            remote -> 15_000L
            else -> 90_000L
        }
        var tries = 0
        while (true) {
            if (Api.probe()) {
                ready = true
                BootTrace.mark("首个 /api/settings 成功，界面就绪")
                Logx.event("boot", "界面就绪，进程启动 " + BootTrace.elapsed() + "ms")
                break
            }
            if (System.currentTimeMillis() >= deadline) {
                // 0.0.0.0 也算本机地址：它不是能连的对端，提示和 127.0.0.1 同一条
                val loopbackInput = Api.isSelfAddress(serverUrl)
                bootFailed = if (remote && loopbackInput) {
                    t(
                        "远程模式填的是本机地址，但远程模式不会启动手机上的服务，所以连不上。要么改成电脑的局域网地址（如 192.168.1.10:${com.wempkg.app.AppPorts.REMOTE}），要么切回本地模式。",
                        "Remote mode cannot reach 127.0.0.1: remote mode does not start the on-device service. Use the PC's LAN address (e.g. 192.168.1.10:${com.wempkg.app.AppPorts.REMOTE}), or switch to local mode.",
                    )
                } else if (remote) {
                    t(
                        "连不上电脑端或访问码不正确。检查：地址与端口、电脑端服务是否已启动、访问码是否正确、是否在同一网络（公网需要端口转发或内网穿透）。",
                        "Cannot reach the PC, or the access code is wrong. Check the address and port, whether the service is running, the access code, and the network.",
                    )
                } else {
                    t(
                        "本地服务 90 秒内没有就绪，可能是资源解包失败或端口被占用。可以导出诊断包看 node.log。",
                        "Local service did not become ready within 90s. Resource unpacking may have failed or the port is taken.",
                    )
                }
                Logx.w("boot", "启动探测失败 url=" + serverUrl + " remote=" + remote + " tries=" + tries + " self=" + selfAddr)
                break
            }
            bootError = if (remote) t("正在连接电脑端…","Connecting to the PC…") else t("本地服务还没就绪…","Local service not ready yet…")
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

    GlassTheme {
        // 四个页面放进横向 Pager：左右滑动切换（对齐 IT 之家的 ViewPager2 行为）
        val pager = rememberPagerState(pageCount = { 4 })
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
            focusManager.clearFocus(force = true)
            keyboard?.hide()
        }
        // 用 snapshotFlow 收集跳页请求：值没变（比如连着两次都点「下载中心」）也能收到
        LaunchedEffect(pager) {
            snapshotFlow { GlassBridge.requestedTab }.collect { target ->
                if (target != null) {
                    GlassBridge.requestedTab = null
                    GlassBridge.navVisible = true
                    val to = target.coerceIn(0, 3)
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
                Box(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing)) {
                    HorizontalPager(
                        state = pager,
                        modifier = Modifier.fillMaxSize(),
                        // 详情浮层打开时锁住横滑，否则手指在详情上划一下会把下面的页面翻走
                        userScrollEnabled = GlassBridge.detailItem == null,
                    ) { page ->
                    key(serverUrl) {
                        when (page) {
                            0 -> BrowseScreen()
                            1 -> JobsScreen()
                            2 -> OutputsScreen()
                            else -> SettingsScreen(
                                currentUrl = serverUrl,
                                onServerChange = { serverUrl = it },
                                onToken = { serverToken = it },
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
                Box(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing)) {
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
                    if (pager.currentPage == 0 && GlassBridge.detailItem == null && GlassBridge.playingItem == null) {
                        WorkshopRefreshBadge(Modifier.align(Alignment.TopCenter))
                    }
                    AnimatedVisibility(
                        visible = splashAlpha < 0.02f && GlassBridge.navVisible,
                        modifier = Modifier.align(Alignment.BottomCenter),
                        enter = fadeIn() + slideInVertically { it / 2 },
                        exit = fadeOut() + slideOutVertically { it / 2 },
                    ) {
                        GlassNavBar(
                            onDoubleTap = { if (it == pager.currentPage) GlassBridge.scrollTopTick++ },
                            selected = pager.currentPage,
                            progress = pager.currentPage + pager.currentPageOffsetFraction,
                            onSelect = { target ->
                                GlassBridge.navVisible = true
                                pageScope.launch { pager.animateScrollToPage(target) }
                            },
                            backdrop = contentBackdrop,
                            items = listOf(
                                "◈" to t("工坊", "Workshop"),
                                "↓" to t("任务", "Jobs"),
                                "▤" to t("成品", "Library"),
                                "◍" to t("设置", "Settings"),
                            ),
                        )
                    }
                }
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
                    BoxWithConstraints(
                        Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing),
                        contentAlignment = Alignment.Center,
                    ) {
                        // 宽度：手机上左右各留 4%，平板封顶 660dp；高度不超过可视区九成
                        val cardW = minOf(maxWidth * 0.92f, 660.dp)
                        val cardH = minOf(maxHeight * 0.90f, 900.dp)
                        Box(
                            Modifier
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
            // 连不上就明说，别让用户对着启动动画干等
            val fail = bootFailed
            if (fail != null && minElapsed) {
                BootFailScreen(
                    target = serverUrl,
                    message = fail,
                    remoteMode = remoteMode,
                    onRetry = { bootAttempt++ },
                    // 强制放行到设置页改地址：那边的输入框不依赖网络，改完点「连接」会重新走这套流程。
                    // 必须同时清掉 bootFailed，否则失败页会一直盖在设置页上面
                    onSettings = { bootFailed = null; ready = true; GlassBridge.gotoSettings() },
                    onLocal = { bootFailed = null; Native.get()?.startLocal() },
                )
            }
        }
    }
}

/** 启动探测失败：明确报错，给重试 / 改地址 / 切本地三条路 */
@Composable
private fun BootFailScreen(
    target: String,
    message: String,
    remoteMode: Boolean,
    onRetry: () -> Unit,
    onSettings: () -> Unit,
    onLocal: () -> Unit,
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
            if (remoteMode) {
                Spacer(Modifier.height(8.dp))
                GlassButton(t("去设置改地址","Change address"), modifier = Modifier.fillMaxWidth()) { onSettings() }
                Spacer(Modifier.height(8.dp))
                GlassButton(t("切回本地模式","Use local mode"), modifier = Modifier.fillMaxWidth()) { onLocal() }
            }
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
