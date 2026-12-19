package com.wempkg.app.ui

import android.app.Activity
import android.database.ContentObserver
import android.media.AudioManager
import android.app.PictureInPictureParams
import android.app.PendingIntent
import android.app.RemoteAction
import android.content.BroadcastReceiver
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.graphics.drawable.Icon
import android.net.Uri
import android.provider.Settings
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Rational
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import androidx.core.content.ContextCompat
import androidx.compose.foundation.background
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.view.WindowCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.LifecycleOwner
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.analytics.AnalyticsListener
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.ui.PlayerView
import com.wempkg.app.Logx
import com.wempkg.app.PerfSampler
import com.wempkg.app.R
import kotlin.math.cos
import kotlin.math.sin
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.net.URLEncoder
import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.roundToInt

/** 网页端 player.js 的倍速档位，循环切换 */
private val SPEEDS = listOf(1.0f, 1.5f, 2.0f, 3.0f)

/**
 * 小窗菜单（RemoteAction）只收 PendingIntent，收不到直接回调，所以统一发本应用广播，
 * 由播放页里动态注册的 receiver（NOT_EXPORTED）接住。cmd 顺手当 PendingIntent 的 requestCode 用。
 */
private const val PIP_ACTION = "com.wempkg.app.PIP_CONTROL"
private const val PIP_CMD_REWIND = 1
private const val PIP_CMD_TOGGLE = 2
private const val PIP_CMD_FORWARD = 3

private tailrec fun Context.findActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findActivity()
    else -> null
}

/**
 * 视频壁纸预览（对齐 we-mpkg 的视频播放模块）。
 *
 * 后端 /api/play/video 是「边下边播」：按 Range 只从 Steam CDN 拉播放器真正要的 chunk，
 * 不用等整个 mpkg 下完、打包完。这里直接用 ExoPlayer 播这个 URL，拖动进度条也只补新位置的块。
 * 视频音轨解不了时自动走 /api/play/audio 兜底（后端用 ffmpeg 抽只含音轨的 AAC）。
 *
 * 控制条和手势按网页端 player.html 的手感自绘，不用 ExoPlayer 原生那套：
 *   - 单击画面切控件、双击左/右半边 ∓/+10 秒并闪提示；
 *   - 上下滑：左半屏调亮度、右半屏调系统媒体音量（和网页端一致），带 HUD 百分比；
 *   - 倍速按 1.0/1.5/2.0/3.0 循环、音量滑块直接联动系统媒体音量；
 *   - 进页面即沉浸全屏，可切出全屏、可切横竖屏；
 *   - 播放中 3 秒不动自动收起控件。
 */
/** 播放器异常里可能带完整 URL（含 token），显示/落日志前先打码 */
private fun redactToken(s: String): String =
    s.replace(Regex("([?&]token=)[^&\\s]+")) { m -> m.groupValues[1] + "***" }

@androidx.annotation.OptIn(UnstableApi::class)
@Composable
fun VideoPlayScreen(item: ShopItem, onClose: () -> Unit) {
    val context = LocalContext.current
    val view = LocalView.current
    val scope = rememberCoroutineScope()
    val activity = remember(view) { (view.context as Context).findActivity() }
    val prefs = remember { context.getSharedPreferences("ui_prefs", Context.MODE_PRIVATE) }
    var error by remember { mutableStateOf<String?>(null) }
    var buffering by remember { mutableStateOf(true) }
    var cachedPct by remember { mutableStateOf(-1) }
    // 后端最近一次拉流失败的原因（节点/网络问题会写在这里，比播放器泛型报错有用）
    var backendHint by remember { mutableStateOf("") }
    // 后端最近几条拉流日志：看是哪一步失败（节点重连/换节点/校验失败/超时）
    var backendLog by remember { mutableStateOf(listOf<String>()) }
    // 诊断结论单独留一块（不会被滚动日志冲掉），方便一眼看出卡在哪
    var backendDiag by remember { mutableStateOf(listOf<String>()) }
    var totalMb by remember { mutableStateOf("") }

    // ---- 自绘控件的状态 ----
    var controlsVisible by remember { mutableStateOf(true) }
    var playing by remember { mutableStateOf(true) }
    var positionMs by remember { mutableStateOf(0L) }
    var durationMs by remember { mutableStateOf(0L) }
    var dragging by remember { mutableStateOf(false) }
    var dragMs by remember { mutableStateOf(0L) }
    // 正在按住侧边亮度/音量按钮或横向拖动进度时，先不自动收起控件
    var controlsHold by remember { mutableStateOf(false) }
    // 根布局高度：侧边按钮按屏幕高度比例换算亮度/音量滑动的量程
    var rootHeightPx by remember { mutableStateOf(1f) }
    var sideVolumeStart by remember { mutableStateOf(0f) }
    var sideBrightStart by remember { mutableStateOf(0f) }
    var speed by remember { mutableStateOf(prefs.getFloat("player_speed", 1.0f)) }
    // 音量直接联动系统媒体音量（STREAM_MUSIC），不再维护独立的播放器音量；
    // ExoPlayer 自身保持 1.0，实际响度由系统音量流决定，小窗和硬件音量键也能一致。
    val audioManager = remember(context) { context.getSystemService(Context.AUDIO_SERVICE) as AudioManager }
    val mediaVolMin = remember(audioManager) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            runCatching { audioManager.getStreamMinVolume(AudioManager.STREAM_MUSIC) }.getOrDefault(0)
        } else 0
    }
    val mediaVolMax = remember(audioManager) {
        runCatching { audioManager.getStreamMaxVolume(AudioManager.STREAM_MUSIC) }.getOrDefault(1).coerceAtLeast(mediaVolMin + 1)
    }
    fun currentSystemVolumeFraction(): Float {
        val cur = runCatching { audioManager.getStreamVolume(AudioManager.STREAM_MUSIC) }.getOrDefault(mediaVolMin)
        return ((cur - mediaVolMin).toFloat() / (mediaVolMax - mediaVolMin)).coerceIn(0f, 1f)
    }
    var volume by remember { mutableStateOf(currentSystemVolumeFraction()) }
    // 画面亮度：直接改本窗口的 screenBrightness（真降背光，不是盖一层黑），1 = 系统亮度
    var brightness by remember { mutableStateOf(prefs.getFloat("player_bright", 1.0f)) }
    // 双击快进 / 调音量亮度的临时提示（"+10s"、"音量 60%"），闪一下就没
    var hud by remember { mutableStateOf("") }
    var hudSeq by remember { mutableStateOf(0) }
    // 全屏：进播放页先按「全屏」来，按钮可以切回带系统栏
    var immersive by remember { mutableStateOf(true) }
    // 小窗（画中画）里不该再画控件和状态文字
    var pipMode by remember { mutableStateOf(false) }
    // 改整机亮度要 WRITE_SETTINGS（属于特殊权限，只能跳设置页让用户自己开）
    var askedWriteSettings by remember { mutableStateOf(false) }
    // 双击判定：两次抬起间隔 < 300ms 才算
    var lastTapAt by remember { mutableStateOf(0L) }
    var singleTapJob by remember { mutableStateOf<Job?>(null) }

    fun playUrl(seg: String, forceRaw: Boolean = false): String {
        val b = Api.base.trimEnd('/')
        // 播放器不能加自定义头：本机带 ui-token，远程带 WE_MPKG_TOKEN
        val t = if (Api.isLoopbackBase(b)) Api.uiToken else Api.token
        val tok = if (t.isNotEmpty()) "&token=" + URLEncoder.encode(t, "UTF-8") else ""
        val raw = if (forceRaw) "&raw=1" else ""
        return "$b/api/play/$seg?id=" + URLEncoder.encode(item.id, "UTF-8") + raw + tok
    }

    // 视频播放器：先只播画面；音轨不行再补一个纯音频播放器。
    // 打开 decoder fallback：部分机型首选 HEVC 硬解初始化失败时，让 ExoPlayer 换备用解码器，
    // 而不是直接把整条视频判死（随后静音切纯音频，用户只看到黑屏有声）。
    // 起播计时原点：播放器创建那一刻。之后「首帧」「缓冲」都按这个基准报毫秒，
    // 免得日志里只有一串重复的「画面格式」，看不出到底是等了 200ms 还是 2s。
    val playT0 = remember { android.os.SystemClock.elapsedRealtime() }
    val video = remember {
        val renderers = DefaultRenderersFactory(context).setEnableDecoderFallback(true)
        ExoPlayer.Builder(context, renderers).build().apply {
            // 首次播放强制原始 mp4 分块流：即使本地已有 faststart 副本也不先用。
            // 原始流失败后才由 onPlayerError 触发重排/换源，避免所有视频都先等重排。
            val mi = MediaItem.Builder().setUri(playUrl("video", forceRaw = true)).build()
            setMediaItem(mi)
            prepare()
            playWhenReady = true
        }
    }
    var audioPlayer by remember { mutableStateOf<ExoPlayer?>(null) }
    var audioRetries by remember { mutableStateOf(0) }
    var audioRetryJob by remember { mutableStateOf<Job?>(null) }

    // 画面起不来时先问后端能不能重排一份「索引在文件头」的副本，重试一次；
    // 修不上（文件太大 / moov 本来就在头）才退回纯音频兜底。
    var recoveryTries by remember { mutableStateOf(0) }
    var faststartJob by remember { mutableStateOf<Job?>(null) }
    // 原始流已经重试过一次没有：首次播放失败先重试原始流，仍失败才考虑重排。
    var rawRetries by remember { mutableStateOf(0) }
    // 已经通知过后端停补块：同一会话不重复发，重新开播时复位
    var playClosed by remember { mutableStateOf(false) }


    /**
     * 通知后端别再给这个条目补块。后端是「页面开着才值得下」，关页面 / 退后台 / 关小窗
     * 都不该继续把整个视频下完；这条原来是 onDispose 里单独发的，现在两处共用。
     */
    fun notifyPlayClose() {
        // 退后台与关页面会连着各发一次，同一会话只发一次就够（后端是幂等的，但没必要重复）
        if (playClosed) return
        playClosed = true
        CoroutineScope(Dispatchers.IO + SupervisorJob()).launch {
            runCatching { Api.post("/api/play/close", org.json.JSONObject().put("id", item.id)) }
        }
    }

    /** 彻底停播（退到后台 / 关掉小窗时用）：停 ExoPlayer，音频兜底也停，并让后端停补块 */
    fun stopAllPlayback() {
        faststartJob?.cancel()
        faststartJob = null
        audioRetryJob?.cancel()
        audioRetryJob = null
        runCatching { if (video.isPlaying) video.pause() }
        runCatching { video.stop() }
        runCatching { audioPlayer?.pause() }
        runCatching { audioPlayer?.stop() }
        playing = false
        buffering = false
        // 播放器已经停了，再通知后端收手：否则 700ms 判定之后它还在后台按 chunk 补完整个文件
        notifyPlayClose()
    }

    fun bump(text: String) {
        hud = text
        hudSeq += 1
    }

    fun seekBy(deltaMs: Long) {
        val d = video.duration
        if (d <= 0) return
        val target = (video.currentPosition + deltaMs).coerceIn(0L, (d - 150).coerceAtLeast(0L))
        video.seekTo(target)
        positionMs = target
        bump((if (deltaMs > 0) "+" else "−") + (abs(deltaMs) / 1000) + "s")
    }

    fun applySpeed(s: Float) {
        speed = s
        // ExoPlayer 没有 playbackRate，倍速走 PlaybackParameters（音画一起变）
        video.setPlaybackParameters(PlaybackParameters(s))
        audioPlayer?.setPlaybackParameters(PlaybackParameters(s))
        prefs.edit().putFloat("player_speed", s).apply()
    }

    /** 拖动/滑块实时改系统媒体音量：ExoPlayer 自身保持 1.0，跟随系统媒体音量流 */
    fun setVolumeLive(v: Float) {
        val span = (mediaVolMax - mediaVolMin).coerceAtLeast(1)
        val idx = (mediaVolMin + (v.coerceIn(0f, 1f) * span).roundToInt()).coerceIn(mediaVolMin, mediaVolMax)
        runCatching { audioManager.setStreamVolume(AudioManager.STREAM_MUSIC, idx, 0) }
        val actual = ((idx - mediaVolMin).toFloat() / span).coerceIn(0f, 1f)
        volume = actual
        hud = t("音量", "Volume") + " ${(actual * 100).roundToInt()}%"
    }

    // 硬件音量键、控制中心或其他应用改了系统音量时，同步刷新播放器滑块
    DisposableEffect(audioManager) {
        val observer = object : ContentObserver(Handler(Looper.getMainLooper())) {
            override fun onChange(selfChange: Boolean) {
                val cur = currentSystemVolumeFraction()
                if (abs(cur - volume) > 0.0001f) volume = cur
            }
        }
        runCatching { context.contentResolver.registerContentObserver(Settings.System.CONTENT_URI, true, observer) }
        onDispose { runCatching { context.contentResolver.unregisterContentObserver(observer) } }
    }

    fun setBrightnessLive(v: Float) {
        brightness = v.coerceIn(0.05f, 1f)
        val act = activity
        if (act == null) return
        if (Settings.System.canWrite(context)) {
            // 有权限：直接改整机亮度（先把模式切成手动，否则屏幕会自动跳回自动亮度）
            runCatching {
                Settings.System.putInt(
                    context.contentResolver,
                    Settings.System.SCREEN_BRIGHTNESS_MODE,
                    Settings.System.SCREEN_BRIGHTNESS_MODE_MANUAL,
                )
                Settings.System.putInt(
                    context.contentResolver,
                    Settings.System.SCREEN_BRIGHTNESS,
                    (brightness * 255f).toInt().coerceIn(1, 255),
                )
            }.onFailure {
                hud = t("改亮度失败：", "Brightness failed: ") + (it.message ?: "")
                return
            }
        } else {
            // 没授权：先用窗口亮度顶上（这次滑动依然看得见效果），并跳一次设置页
            val lp = act.window.attributes
            lp.screenBrightness = brightness
            act.window.attributes = lp
            if (!askedWriteSettings) {
                askedWriteSettings = true
                runCatching {
                    context.startActivity(
                        Intent(
                            Settings.ACTION_MANAGE_WRITE_SETTINGS,
                            Uri.parse("package:${context.packageName}"),
                        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    )
                }
                hud = t("改整机亮度需要「修改系统设置」权限，去设置里允许后即可", "Allow “Modify system settings” to change system brightness")
                hudSeq += 1
                return
            }
        }
        hud = t("亮度", "Brightness") + " ${(brightness * 100).toInt()}%"
    }

    fun fmt(ms: Long): String {
        val total = (ms / 1000).coerceAtLeast(0)
        return "%d:%02d".format(total / 60, total % 60)
    }

    // 全屏 / 系统栏：进页面隐藏状态栏和导航栏，退出时还原
    // 用 WindowCompat/WindowInsetsControllerCompat（Android 15 起强制 edge-to-edge，旧的 SYSTEM_UI_FLAG 已弃用）
    fun applyImmersive(on: Boolean) {
        val act = activity ?: return
        val w = act.window
        WindowCompat.setDecorFitsSystemWindows(w, false)
        val c = WindowCompat.getInsetsController(w, w.decorView)
        // 播放器是深色画面，系统栏图标必须保持浅色；部分 ROM 在 show() 后会把
        // 图标恢复成主题默认的深色，导致黑图标融进深色画面里看不见，所以每次显式指定。
        c.isAppearanceLightStatusBars = false
        c.isAppearanceLightNavigationBars = false
        if (on) {
            // FLAG_FULLSCREEN 兜底：有些 ROM 上单靠 hide() 会被后续的布局/焦点刷新顶回来
            w.addFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN)
            c.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            c.hide(WindowInsetsCompat.Type.systemBars())
        } else {
            w.clearFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN)
            c.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_DEFAULT
            c.show(WindowInsetsCompat.Type.systemBars())
        }
    }

    DisposableEffect(Unit) {
        val originalOrientation = activity?.requestedOrientation ?: ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        val barWindow = activity?.window
        val barController = barWindow?.let { WindowCompat.getInsetsController(it, it.decorView) }
        val originalLightStatusBars = barController?.isAppearanceLightStatusBars
        val originalLightNavBars = barController?.isAppearanceLightNavigationBars
        applyImmersive(true)
        // 进播放页先接管亮度：能改系统就用系统亮度，不能就先用窗口亮度顶着
        val canWrite = Settings.System.canWrite(context)
        val originalSysBrightness = runCatching {
            Settings.System.getInt(context.contentResolver, Settings.System.SCREEN_BRIGHTNESS)
        }.getOrDefault(-1)
        activity?.let { act ->
            if (canWrite) {
                setBrightnessLive(brightness)
            } else {
                val lp = act.window.attributes
                lp.screenBrightness = brightness.coerceIn(0.01f, 1f)
                act.window.attributes = lp
            }
        }
        // 系统栏可能被权限弹窗/切后台顶回来，重新拿到焦点时补一次
        val focus = View.OnFocusChangeListener { _, hasFocus -> if (hasFocus && immersive) applyImmersive(true) }
        view.onFocusChangeListener = focus
        onDispose {
            view.onFocusChangeListener = null
            applyImmersive(false)
            // 还原进播放页前的系统栏图标明暗设置，避免影响主界面的浅色背景
            originalLightStatusBars?.let { barController?.isAppearanceLightStatusBars = it }
            originalLightNavBars?.let { barController?.isAppearanceLightNavigationBars = it }
            // 退出播放必须转回原来的方向，否则列表页会横着
            activity?.requestedOrientation = originalOrientation
            // 亮度还原：系统亮度写回进页面时的值，窗口亮度交回系统（-1）
            if (canWrite && originalSysBrightness > 0) {
                runCatching {
                    Settings.System.putInt(
                        context.contentResolver,
                        Settings.System.SCREEN_BRIGHTNESS,
                        originalSysBrightness,
                    )
                }
            }
            activity?.let { act ->
                val lp = act.window.attributes
                lp.screenBrightness = WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
                act.window.attributes = lp
            }
            singleTapJob?.cancel()
        }
    }

    fun toggleOrientation() {
        val act = activity ?: return
        val landscape = act.resources.configuration.orientation == Configuration.ORIENTATION_LANDSCAPE
        act.requestedOrientation = if (landscape) {
            ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
        } else {
            ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        }
        bump(t("切换为", "Switch to ") + if (landscape) t("竖屏", "portrait") else t("横屏", "landscape"))
    }

    /** 小窗比例：系统只接受 [0.42, 2.39]，竖屏视频要夹一下，否则 enterPictureInPictureMode 直接抛异常 */
    fun pipRatio(): Rational {
        val vs = video.videoSize
        if (vs.width <= 0 || vs.height <= 0) return Rational(16, 9)
        val r = (vs.width.toFloat() / vs.height.toFloat()).coerceIn(0.42f, 2.39f)
        return Rational((r * 1000).toInt(), 1000)
    }

    /** 一个菜单按钮：图标 + 中英文标题 + 发广播的 PendingIntent */
    fun pipAction(cmd: Int, iconRes: Int, label: String): RemoteAction {
        // 带上包名，广播只在本应用内可见；FLAG_IMMUTABLE 是 12+ 的硬要求，minSdk 24 起就都支持
        val i = Intent(PIP_ACTION).setPackage(context.packageName).putExtra("cmd", cmd)
        val pi = PendingIntent.getBroadcast(
            context,
            cmd,
            i,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return RemoteAction(Icon.createWithResource(context, iconRes), label, label, pi)
    }

    /**
     * 小窗参数：之前的比例 + 这排菜单按钮（后退 10s / 播放暂停 / 前进 10s）。
     * 播放暂停那颗的图标和标题跟着当前状态换，所以每次状态变化都要重新设一遍。
     */
    fun pipParams(): PictureInPictureParams {
        val builder = PictureInPictureParams.Builder()
            .setAspectRatio(pipRatio())
            .setActions(
                listOf(
                    pipAction(PIP_CMD_REWIND, R.drawable.ic_pip_rewind, t("后退 10 秒", "Back 10s")),
                    pipAction(
                        PIP_CMD_TOGGLE,
                        if (playing) R.drawable.ic_pip_pause else R.drawable.ic_pip_play,
                        if (playing) t("暂停", "Pause") else t("播放", "Play"),
                    ),
                    pipAction(PIP_CMD_FORWARD, R.drawable.ic_pip_forward, t("前进 10 秒", "Forward 10s")),
                ),
            )
        // 31+ 才有：拖边缘缩放时画面跟着等比缩，不出黑边（系统侧才允许拉边改大小，app 只能开这个开关）
        if (Build.VERSION.SDK_INT >= 31) builder.setSeamlessResizeEnabled(true)
        return builder.build()
    }

    /** 进小窗：把当前这一帧连控件一起交给系统画中画窗口，画中画里自动收起控件 */
    fun enterPip() {
        val act = activity ?: return
        if (Build.VERSION.SDK_INT < 26) {
            bump(t("系统版本不支持小窗", "PiP not supported"))
            return
        }
        controlsVisible = false
        runCatching { act.enterPictureInPictureMode(pipParams()) }
            .onFailure { bump(t("小窗不可用：", "PiP unavailable: ") + (it.message ?: "")) }
    }

    // 小窗菜单按钮的落点：系统只负责把点击转成 PendingIntent，真正的播放控制在这里做
    DisposableEffect(Unit) {
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(c: Context?, intent: Intent?) {
                when (intent?.getIntExtra("cmd", 0)) {
                    PIP_CMD_TOGGLE -> {
                        if (video.isPlaying) video.pause() else video.play()
                        playing = video.isPlaying
                    }
                    PIP_CMD_REWIND -> seekBy(-10_000L)
                    PIP_CMD_FORWARD -> seekBy(10_000L)
                }
            }
        }
        ContextCompat.registerReceiver(
            context,
            receiver,
            IntentFilter(PIP_ACTION),
            ContextCompat.RECEIVER_NOT_EXPORTED,
        )
        onDispose { runCatching { context.unregisterReceiver(receiver) } }
    }

    // 退到后台立刻停播；进小窗不算（进小窗要接着放），关小窗才停
    DisposableEffect(Unit) {
        val owner = context as? LifecycleOwner
        val obs = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_STOP) {
                // 进小窗、退后台、关小窗都会走到这里，而且进小窗那一瞬 isInPictureInPictureMode
                // 可能还没置位，所以延后 700ms 再判一次：确实不在小窗、也不在前台才停
                CoroutineScope(Dispatchers.Main + SupervisorJob()).launch {
                    delay(700)
                    val inPip = activity?.isInPictureInPictureMode == true
                    val resumed = (context as? LifecycleOwner)?.lifecycle
                        ?.currentState?.isAtLeast(Lifecycle.State.RESUMED) == true
                    if (!inPip && !resumed) stopAllPlayback()
                }
            }
        }
        owner?.lifecycle?.addObserver(obs)
        onDispose { owner?.lifecycle?.removeObserver(obs) }
    }

    // 小窗进出：进去就藏控件，出来再让单击手势正常接管
    LaunchedEffect(Unit) {
        while (true) {
            val p = activity?.isInPictureInPictureMode == true
            if (p != pipMode) {
                // 从小窗退出且页面不在前台（用户关掉小窗）：停播，别在后台放声音
                val leavingPip = pipMode && !p
                pipMode = p
                if (p) controlsVisible = false
                if (leavingPip) {
                    val lifecycle = (context as? LifecycleOwner)?.lifecycle
                    if (lifecycle == null || !lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
                        stopAllPlayback()
                    }
                }
            }
            delay(600)
        }
    }

    // 小窗里那颗按钮要跟着播放状态换图标/标题：状态一变就把参数重设一次，系统会就地刷新那排菜单
    LaunchedEffect(playing, pipMode) {
        val act = activity ?: return@LaunchedEffect
        if (pipMode && Build.VERSION.SDK_INT >= 26) {
            runCatching { act.setPictureInPictureParams(pipParams()) }
        }
    }

    fun toggleImmersive() {
        immersive = !immersive
        applyImmersive(immersive)
        controlsVisible = true
        bump(if (immersive) t("全屏", "Fullscreen") else t("显示系统栏", "Show system bars"))
    }

    /**
     * 后端抽音轨是异步的，第一次 /audio 请求很可能拿到 202 + JSON。
     * ExoPlayer 会把它当媒体解析失败；这里监听错误，释放后延迟重试，
     * 避免「第一次退纯音频必静音、之后再也不重试」。
     */
    fun startAudioAttempt(reason: String, text: String, showError: Boolean) {
        runCatching {
            Logx.w("player", "切换到纯音频兜底：$reason（第 ${audioRetries + 1} 次）")
            video.volume = 0f
            val a = ExoPlayer.Builder(context).build()
            a.addListener(object : Player.Listener {
                override fun onPlaybackStateChanged(state: Int) {
                    if (state == Player.STATE_READY && audioPlayer === a) error = null
                }

                override fun onPlayerError(e: PlaybackException) {
                    if (audioPlayer !== a) return
                    Logx.w("player", "纯音频兜底失败：${e.errorCodeName}")
                    runCatching { a.release() }
                    audioPlayer = null
                    if (audioRetries >= 2) {
                        error = text
                        return
                    }
                    audioRetries += 1
                    audioRetryJob?.cancel()
                    audioRetryJob = scope.launch {
                        delay(1500)
                        if (audioPlayer == null) startAudioAttempt(reason, text, showError)
                    }
                }
            })
            a.setMediaItem(MediaItem.Builder().setUri(playUrl("audio")).build())
            a.prepare()
            a.playWhenReady = true
            a.volume = 1f
            audioPlayer = a
            if (showError) error = text
        }.onFailure { error = text }
    }

    /**
     * 纯音频兜底：画面彻底修不了时至少保住声音。
     * showError=true 时同时把原因显示出来 —— 否则就是「黑屏、有声、没提示」，用户只能猜。
     */
    fun startAudioFallback(reason: String, showError: Boolean = false) {
        val text = t("播放失败：", "Playback failed: ") + reason
        if (audioPlayer != null) {
            error = text
            return
        }
        audioRetries = 0
        audioRetryJob?.cancel()
        audioRetryJob = null
        startAudioAttempt(reason, text, showError)
    }

    /** 异常链里是否出现过 OutOfMemoryError：Loader 会把任意 Error 包进 UnexpectedLoaderException */
    fun causedByOom(t: Throwable?): Boolean {
        var cur = t
        var depth = 0
        while (cur != null && depth < 8) {
            if (cur is OutOfMemoryError) return true
            cur = cur.cause
            depth += 1
        }
        return false
    }

    /**
     * 画面加载失败后的补救：让后端把 moov 挪到文件头（faststart 副本），换源重试一次。
     *
     * 边下边播时，moov 在文件尾的 mp4 必须先去读文件最后那几十 KB 的索引才算得清时长/关键帧；
     * 那一段只要拿到的字节不对，Media3 解析出的 sampleCount 就是天文数字（真机日志里是
     * 2147483672 字节的分配），直接 OutOfMemoryError —— 界面上就是「有声音、没画面」。
     * 重排一份索引在头的本地副本后，播放器只读开头几块就能正常解析，这条坑就绕开了。
     */
    fun tryFaststartRetry(force: Boolean = false, onGiveUp: (String?) -> Unit) {
        // 多个 onPlayerError 可能在同一轮里连续到达（尤其 OOM 后），不能并发起多次
        // faststart 轮询/换源；否则后一次会把前一次刚设好的 source 又改掉。
        if (faststartJob?.isActive == true) {
            Logx.w("player", "已有 faststart 重试在跑，忽略重复错误回调")
            return
        }
        val job = scope.launch {
            val res = withContext(Dispatchers.IO) {
                // 强制重排要等整份缓存补齐（大视频几十秒），给 120 秒；平时 30 秒够
                val deadline = System.currentTimeMillis() + (if (force) 120_000 else 30_000)
                val url = "/api/play/faststart?id=" + URLEncoder.encode(item.id, "UTF-8") +
                    (if (force) "&force=1" else "")
                while (System.currentTimeMillis() < deadline) {
                    val r = runCatching {
                        Api.get(url)
                    }.getOrNull()
                    if (r != null) {
                        // 后端容器自检判定「样本表与文件长度不自洽」：重排没有意义，直接给原因
                        if (r.optBoolean("containerBad", false)) {
                            val why = r.str("reason")
                            Logx.w("player", "后端容器自检未通过：$why")
                            return@withContext Pair(false, if (why.isEmpty()) null else why)
                        }
                        // 后端已判定重排做不成（ffmpeg 缺失 / 文件超过 160MB / remux 失败）：
                        // 这是终态，别再把 30s/120s 的轮询时间浪费掉
                        if (r.optBoolean("failed", false)) {
                            val why = r.str("reason")
                            Logx.w("player", "后端判定无法重排：$why")
                            return@withContext Pair(false, if (why.isEmpty()) null else why)
                        }
                        val serve = r.str("serve")
                        if (serve == "faststart") {
                            Logx.w("player", "后端已重排 faststart 副本，换源重试")
                            return@withContext Pair(true, null)
                        }
                        if (!force && r.optBoolean("noFaststart", false)) {
                            Logx.w("player", "moov 已在文件头，重排帮不上这个失败")
                            return@withContext Pair(false, null)
                        }
                        if (!r.optBoolean("preparing", true) && serve == "raw") {
                            Logx.w("player", "后端未能重排 faststart（preparing=false, serve=raw）")
                            return@withContext Pair(false, null)
                        }
                    }
                    delay(2000)
                }
                Logx.w("player", "等 faststart 重排超时")
                Pair(false, null)
            }
            if (!res.first) {
                onGiveUp(res.second)
                return@launch
            }
            recoveryTries += 1
            buffering = true
            error = null
            val applied = runCatching {
                video.setMediaItem(MediaItem.Builder().setUri(playUrl("video") + "&retry=" + recoveryTries).build())
                video.prepare()
                video.playWhenReady = true
            }.isSuccess
            if (applied) {
                bump(t("已重排索引，重新加载画面", "Index rebuilt, reloading"))
            } else {
                onGiveUp(null)
            }
        }
        faststartJob = job
        job.invokeOnCompletion { if (faststartJob === job) faststartJob = null }
    }

    DisposableEffect(Unit) {
        // 起播与缓冲取证：FPS 只能反推得晕，这里直接记「到首帧多久」「卡了几次、每次多久」。
        var bufCount = 0
        var bufStart = 0L
        var bufTotal = 0L
        var bufMax = 0L
        var formatLogged = ""
        var firstFrameAt = -1L
        val listener = object : Player.Listener {
            override fun onRenderedFirstFrame() {
                if (firstFrameAt >= 0) return
                firstFrameAt = android.os.SystemClock.elapsedRealtime() - playT0
                Logx.i("player", "首帧渲染：打开播放页后 ${firstFrameAt}ms")
            }
            override fun onPlaybackStateChanged(state: Int) {
                buffering = state == Player.STATE_BUFFERING
                if (buffering && bufStart == 0L) bufStart = android.os.SystemClock.elapsedRealtime()
                if (!buffering && bufStart != 0L) {
                    val d = android.os.SystemClock.elapsedRealtime() - bufStart
                    bufStart = 0L
                    bufCount += 1
                    bufTotal += d
                    if (d > bufMax) bufMax = d
                    // 只有起播那几秒的缓冲值得一模一样地记；一直卡就每 5 次汇总一行
                    if (bufCount <= 6 || bufCount % 5 == 0) {
                        Logx.i(
                            "player",
                            "缓冲 #$bufCount：${d}ms（播放器创建后 ${android.os.SystemClock.elapsedRealtime() - playT0}ms；"
                                + "累计 ${bufTotal}ms，最长 ${bufMax}ms）",
                        )
                    }
                }
                if (state == Player.STATE_READY) {
                    if (video.duration > 0) durationMs = video.duration
                    playing = video.isPlaying
                    // 码率和分辨率决定这台机器要不要吃软解：4K60 / HEVC 10bit / VP9 常没有硬解档位
                    val f = video.videoFormat
                    if (f != null) {
                        // 每次 READY 都打在日志里等于噪声：只在格式变了时才记（真换了解码器/码流才有意义）
                        val sig = "${f.sampleMimeType} ${f.width}x${f.height} ${f.frameRate}fps ${f.bitrate}bps"
                        if (sig != formatLogged) {
                            formatLogged = sig
                            Logx.i("player", "画面格式：$sig")
                        }
                    }
                }
            }

            override fun onIsPlayingChanged(isPlaying: Boolean) {
                playing = isPlaying
                // 又开始放了，说明会话重新打开：下次退后台要再通知一次
                if (isPlaying) playClosed = false
            }

            override fun onPlayerError(e: PlaybackException) {
                val cause = e.cause
                val msg = redactToken(cause?.message ?: e.message ?: "")
                // 解析期 OOM：Loader 会把 OutOfMemoryError 包进 UnexpectedLoaderException，
                // 只看 errorCode 会被报成 ERROR_CODE_IO_UNSPECIFIED，必须翻 cause 链。
                val oom = causedByOom(cause ?: e)
                if (oom) {
                    // 解析期 OOM 只有这一个分配点（stsz 样本数 × 8 字节），调用栈能直接指出是哪一层读错了
                    val st = runCatching { android.util.Log.getStackTraceString(cause ?: e) }
                        .getOrDefault("")
                        .lineSequence().take(14).joinToString(" | ")
                    Logx.w("player", "OOM 调用栈：$st")
                }
                Logx.w(
                    "player",
                    "视频播放失败 code=${e.errorCode}/${e.errorCodeName}" +
                        " oom=$oom cause=${cause?.javaClass?.simpleName}: $msg",
                )
                val oomText = t(
                    "画面无法加载：解析器内存不足（容器索引异常）",
                    "Video failed: parser out of memory (bad container index)",
                )
                // 非 OOM 的首次失败先重试原始流：网络抖动、首块慢、CDN 临时错误都可能自愈，
                // 不应该一报错就进重排队列干等。OOM 是容器索引问题，重放原始流没意义。
                if (!oom && rawRetries == 0) {
                    rawRetries += 1
                    buffering = true
                    error = null
                    val applied = runCatching {
                        video.setMediaItem(
                            MediaItem.Builder()
                                .setUri(playUrl("video", forceRaw = true) + "&rawretry=" + rawRetries)
                                .build(),
                        )
                        video.prepare()
                        video.playWhenReady = true
                    }.isSuccess
                    if (applied) {
                        bump(t("重新加载原始视频…", "Reloading original stream…"))
                        return
                    }
                }
                // 解析期 OOM 的根因是喂给播放器的索引字节不对，后端重排一份索引在头的副本
                // 正好绕开这条路径（后端要是判定源文件本身就坏，会立刻回 containerBad，
                // 不会白等），所以仍然先重排一次；重排不出来再把 OOM 的具体原因显示出来。
                if (recoveryTries == 0) {
                    // 结构自检说「moov 在文件头」不代表索引语义没问题：真机上这类 OOM 的样本数
                    // 明显是错的。让后端用 ffmpeg 强制重写一份索引（force），别被 noFaststart 挡回来。
                    tryFaststartRetry(force = oom) { why ->
                        startAudioFallback(why ?: if (oom) oomText else msg, showError = oom || why != null)
                    }
                } else {
                    startAudioFallback(if (oom) oomText else msg, showError = oom)
                }
            }
        }
        video.addListener(listener)
        // 真正选中的解码器只有 AnalyticsListener 拿得到（Player.Listener 里没有）。
        // Android 自带的 c2.android.* / OMX.google.* 是软件解码器，CPU 高、GPU 基本不动；
        // 厂商解码器（c2.qti / c2.mtk / c2.exynos / OMX.<厂商>）走的是专用解码块，GPU 也基本不动。
        val codecListener = object : AnalyticsListener {
            override fun onVideoDecoderInitialized(
                eventTime: AnalyticsListener.EventTime,
                decoderName: String,
                initializationDurationMs: Long,
            ) {
                val n = decoderName.lowercase()
                val soft = n.startsWith("c2.android.") || n.startsWith("omx.google.") ||
                    n.startsWith("c2.google.") || n.contains(".sw.")
                Logx.i("player", "视频解码器：$decoderName（${if (soft) "软解" else "硬解"}，初始化 ${initializationDurationMs}ms）")
            }
        }
        video.addAnalyticsListener(codecListener)
        onDispose {
            video.removeListener(listener)
            runCatching { video.removeAnalyticsListener(codecListener) }
            video.release()
            faststartJob?.cancel()
            faststartJob = null
            audioRetryJob?.cancel()
            audioRetryJob = null
            audioPlayer?.release()
            audioPlayer = null
            // 关掉播放页就通知后端停掉后台补块，不然会一直下完整个文件白耗流量
            notifyPlayClose()
        }
    }

    // 初始倍速；音量由系统媒体音量决定，ExoPlayer 固定 1.0 交给系统流控制
    LaunchedEffect(Unit) {
        // 诊断模式下补一段 30 秒采样：启动那 10 秒里播放器还没起，抖帧全在窗口外
        if (Logx.verbose) PerfSampler.start(context, PerfSampler.PLAY_SAMPLE_MS)
        video.volume = 1f
        volume = currentSystemVolumeFraction()
        video.setPlaybackParameters(PlaybackParameters(speed))
    }

    // 进度刷新：拖进度条时别跟它抢，松手才真正 seek
    LaunchedEffect(item.id) {
        while (true) {
            if (!dragging) {
                positionMs = video.currentPosition.coerceAtLeast(0L)
                if (video.duration > 0) durationMs = video.duration
            }
            delay(if (controlsVisible) 300 else 900)
        }
    }

    // 缓存进度：后端后台会把这个文件剩下的块补齐，这里只是给个「已缓存」的实时反馈
    LaunchedEffect(item.id) {
        while (true) {
            val r = runCatching { Api.get("/api/play/meta?id=${item.id}") }.getOrNull()
            if (r != null && !r.has("size")) {
                val e = r.str("error")
                if (e.isNotEmpty()) backendHint = e
            }
            if (r != null && r.has("size")) {
                val size = r.optLong("size", 0L)
                val bytes = r.optLong("bytes", 0L)
                if (size > 0) {
                    cachedPct = ((bytes * 100) / size).toInt()
                    totalMb = String.format("%.1f MB", size / 1048576.0)
                }
                backendHint = r.str("lastError")
                r.optJSONArray("diag")?.let { d ->
                    backendDiag = (0 until d.length()).map { d.optString(it) }
                }
                val logs = r.optJSONArray("log")
                if (logs != null) {
                    backendLog = (0 until logs.length()).map { logs.optString(it) }
                }
            }
            delay(3000)
        }
    }

    // 控件自动收起：播放中 3 秒不动就藏起来，免得挡住画面
    LaunchedEffect(controlsVisible, playing, controlsHold, dragging) {
        if (controlsVisible && playing && !controlsHold && !dragging) {
            delay(3000)
            controlsVisible = false
        }
    }
    // 提示只闪一下
    LaunchedEffect(hudSeq) {
        if (hud.isNotEmpty()) {
            delay(640)
            hud = ""
        }
    }

    Box(
        Modifier
            .fillMaxSize()
            .background(Color(0xFF000000))
            .onSizeChanged { rootHeightPx = it.height.toFloat().coerceAtLeast(1f) },
    ) {
        AndroidView(
            factory = { ctx ->
                PlayerView(ctx).apply {
                    player = video
                    // 控制条自己画：原生那套在深色画面上偏亮，也做不了双击快进/上滑调音量
                    useController = false
                    setShowNextButton(false)
                    setShowPreviousButton(false)
                    layoutParams = ViewGroup.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT,
                    )
                }
            },
            modifier = Modifier.fillMaxSize(),
        )

        // 手势层：单击切控件、双击左/右半边 ∓/+10s、左右滑动拖进度（步长 1 秒）、
        // 左右半边上下滑分别调亮度和音量
        Box(
            Modifier
                .fillMaxSize()
                .pointerInput(item.id) {
                    val slop = 14.dp.toPx()
                    // 横向每滑过约 12dp 走 1 秒，和「拖动进度条步长 1 秒」对应
                    val seekStepPx = 12.dp.toPx()
                    awaitEachGesture {
                        val down = awaitFirstDown(requireUnconsumed = false)
                        val leftHalf = down.position.x < size.width / 2f
                        val t0 = System.currentTimeMillis()
                        val v0 = volume
                        val b0 = brightness
                        val startPos = video.currentPosition.coerceAtLeast(0L)
                        val durMs = video.duration.takeIf { it > 0 } ?: durationMs
                        var moved = 0f
                        var mode = 0 // 0 未定，1 音量，2 亮度，3 横向拖进度，-1 忽略
                        var upAt = t0
                        while (true) {
                            val ev = awaitPointerEvent()
                            val ch = ev.changes.firstOrNull { it.id == down.id } ?: break
                            if (!ch.pressed) {
                                upAt = System.currentTimeMillis()
                                break
                            }
                            val dx = ch.position.x - down.position.x
                            val dy = ch.position.y - down.position.y
                            moved = maxOf(moved, hypot(dx, dy))
                            if (mode == 0 && moved > slop) {
                                singleTapJob?.cancel()
                                singleTapJob = null
                                when {
                                    abs(dx) > abs(dy) -> {
                                        if (durMs > 0) {
                                            mode = 3
                                            controlsVisible = true
                                            controlsHold = true
                                            dragging = true
                                            dragMs = startPos
                                            hud = fmt(startPos) + " / " + fmt(durMs)
                                        } else {
                                            mode = -1
                                        }
                                    }
                                    else -> {
                                        mode = if (leftHalf) 2 else 1
                                        controlsVisible = true
                                    }
                                }
                            }
                            if (mode == 3) {
                                ch.consume()
                                val steps = (dx / seekStepPx).roundToInt()
                                val maxPos = (durMs - 150L).coerceAtLeast(0L)
                                val target = (startPos + steps * 1000L).coerceIn(0L, maxPos)
                                if (target != dragMs) {
                                    dragMs = target
                                    val sign = if (steps >= 0) "+" else "−"
                                    hud = fmt(target) + " / " + fmt(durMs) + "  " + sign + abs(steps) + "s"
                                }
                            } else if (mode == 1 || mode == 2) {
                                ch.consume()
                                // 半屏多一点走完整个量程，跟网页端 -dy / (h*0.55) 一致
                                val ratio = -dy / (size.height * 0.55f)
                                if (mode == 1) setVolumeLive(v0 + ratio) else setBrightnessLive(b0 + ratio)
                            }
                        }
                        // 松手：横向拖动落定到目标进度
                        if (mode == 3) {
                            val target = dragMs
                            video.seekTo(target)
                            positionMs = target
                            dragging = false
                            controlsHold = false
                            hudSeq += 1
                            return@awaitEachGesture
                        }
                        // 松手：竖向手势收尾（落盘 + 提示自动消失）
                        if (mode == 1 || mode == 2) {
                            if (mode == 2) prefs.edit().putFloat("player_bright", brightness).apply()
                            hudSeq += 1
                            return@awaitEachGesture
                        }
                        if (mode == -1) return@awaitEachGesture
                        // 拖动过但没走有效手势：当滑动忽略，不做点击
                        if (moved > slop || upAt - t0 > 700) return@awaitEachGesture

                        val now = System.currentTimeMillis()
                        if (now - lastTapAt < 300) {
                            // 双击：左退右进 10 秒
                            lastTapAt = 0
                            singleTapJob?.cancel()
                            singleTapJob = null
                            seekBy(if (leftHalf) -10_000L else 10_000L)
                        } else {
                            lastTapAt = now
                            // 单击：等一小会儿，确认不是双击再切控件
                            singleTapJob?.cancel()
                            singleTapJob = scope.launch {
                                delay(240)
                                controlsVisible = !controlsVisible
                                hud = ""
                            }
                        }
                    }
                },
        )

        // 左右两侧居中的亮度 / 音量按钮：必须按住按钮再上下滑才生效，避免在画面上乱滑误触
        if (controlsVisible && !pipMode) {
            SideAdjustButton(
                icon = SideAdjustIcon.BRIGHTNESS,
                modifier = Modifier.align(Alignment.CenterStart).padding(start = 14.dp),
                onDragStart = {
                    sideBrightStart = brightness
                    controlsHold = true
                },
                onDragDelta = { deltaPx ->
                    setBrightnessLive(sideBrightStart + deltaPx / (rootHeightPx * 0.55f))
                },
                onDragEnd = {
                    prefs.edit().putFloat("player_bright", brightness).apply()
                    controlsHold = false
                    hudSeq += 1
                },
            )
            SideAdjustButton(
                icon = SideAdjustIcon.VOLUME,
                modifier = Modifier.align(Alignment.CenterEnd).padding(end = 14.dp),
                onDragStart = {
                    sideVolumeStart = volume
                    controlsHold = true
                },
                onDragDelta = { deltaPx ->
                    setVolumeLive(sideVolumeStart + deltaPx / (rootHeightPx * 0.55f))
                },
                onDragEnd = {
                    controlsHold = false
                    hudSeq += 1
                },
            )
        }

        // 显示系统栏时，顶部按钮整体让开状态栏高度，避免和系统时间/图标叠在一起
        val topBarInset = if (immersive) Modifier else Modifier.windowInsetsPadding(
            WindowInsets.statusBars.only(WindowInsetsSides.Top),
        )

        // 左上：关闭；右上：全屏 / 横竖屏 / 小窗（按播放器习惯放右上角，拇指够得到）
        if (controlsVisible) {
            Box(Modifier.align(Alignment.TopStart).then(topBarInset).padding(12.dp)) {
                PlayerPill(t("关闭", "Close")) { onClose() }
            }
        }

        Column(
            Modifier
                .align(Alignment.TopEnd)
                .then(topBarInset)
                .padding(12.dp),
            horizontalAlignment = Alignment.End,
        ) {
            if (controlsVisible) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    PlayerIconButton(if (immersive) PlayerIcon.COLLAPSE else PlayerIcon.EXPAND) { toggleImmersive() }
                    PlayerIconButton(PlayerIcon.ROTATE) { toggleOrientation() }
                    PlayerIconButton(PlayerIcon.PIP) { enterPip() }
                }
                Spacer(Modifier.height(6.dp))
            }
            if (!pipMode) Text(
                buildString {
                    append(if (buffering) t("正在加载…", "Loading…") else t("预览壁纸", "Previewing"))
                    if (totalMb.isNotEmpty()) append(" · $totalMb")
                    if (cachedPct >= 0) append(t(" · 已缓存 $cachedPct%", " · cached $cachedPct%"))
                },
                color = Color(0xCCFFFFFF),
                fontSize = 11.sp,
            )
            // 只有真出问题时才把后端原因和日志摊开，正常播放时不打扰画面
            val showDebug = backendHint.isNotEmpty() || error != null
            if (showDebug) {
                if (backendHint.isNotEmpty()) {
                    Text(
                        backendHint,
                        color = Color(0xFFFFB4B4),
                        fontSize = 10.sp,
                        maxLines = 2,
                        modifier = Modifier.padding(top = 4.dp),
                    )
                }
                if (backendDiag.isNotEmpty()) {
                    Column(modifier = Modifier.padding(top = 4.dp), horizontalAlignment = Alignment.End) {
                        backendDiag.forEach { line ->
                            Text(line, color = Color(0xFFFF9A9A), fontSize = 10.sp, maxLines = 2)
                        }
                    }
                }
                if (backendLog.isNotEmpty()) {
                    Column(modifier = Modifier.padding(top = 2.dp), horizontalAlignment = Alignment.End) {
                        backendLog.takeLast(6).forEach { line ->
                            Text(line, color = Color(0x99FFE0E0), fontSize = 9.sp, maxLines = 1)
                        }
                    }
                }
            }
        }

        // 中间的播放/暂停
        if (controlsVisible) {
            Box(
                Modifier
                    .align(Alignment.Center)
                    .size(64.dp)
                    .clip(CircleShape)
                    .background(Color(0x33000000))
                    .pointerInput(Unit) {
                        detectTapGestures {
                            if (video.isPlaying) video.pause() else video.play()
                            playing = video.isPlaying
                            controlsVisible = true
                        }
                    },
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    if (playing) "❚❚" else "▶",
                    color = Color(0xFFFFFFFF),
                    fontSize = 22.sp,
                    fontWeight = FontWeight.Bold,
                )
            }
        }

        // 双击快进 / 音量亮度的临时提示
        if (hud.isNotEmpty()) {
            Text(
                hud,
                color = Color(0xFFFFFFFF),
                fontSize = 13.sp,
                modifier = Modifier
                    .align(Alignment.Center)
                    .padding(top = 100.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .background(Color(0x66000000))
                    .padding(horizontal = 12.dp, vertical = 6.dp),
            )
        }

        // 底部控制条：进度 + 时间 + 倍速 + 音量
        if (controlsVisible) {
            Column(
                Modifier
                    .align(Alignment.BottomCenter)
                    .fillMaxWidth()
                    .background(Color(0x88000000))
                    .padding(horizontal = 14.dp, vertical = 8.dp),
            ) {
                Slider(
                    value = if (dragging) dragMs.toFloat() else positionMs.toFloat(),
                    onValueChange = { v ->
                        dragging = true
                        dragMs = v.toLong()
                    },
                    onValueChangeFinished = {
                        video.seekTo(dragMs)
                        positionMs = dragMs
                        dragging = false
                    },
                    valueRange = 0f..(durationMs.coerceAtLeast(1L)).toFloat(),
                    colors = SliderDefaults.colors(
                        thumbColor = Color(0xFFFFFFFF),
                        activeTrackColor = Color(0xFF4C8DFF),
                        inactiveTrackColor = Color(0x44FFFFFF),
                    ),
                )
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        fmt(if (dragging) dragMs else positionMs) + " / " + fmt(durationMs),
                        color = Color(0xCCFFFFFF),
                        fontSize = 11.sp,
                    )
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        // 倍速：1.0 → 1.5 → 2.0 → 3.0 循环，和网页端 pc-speed 一致
                        PlayerPill(String.format("%.1f×", speed)) {
                            val i = SPEEDS.indexOfFirst { it == speed }
                            applySpeed(SPEEDS[(i + 1) % SPEEDS.size])
                            bump(t("倍速", "Speed") + " " + String.format("%.1f×", speed))
                        }
                        Spacer(Modifier.width(10.dp))
                        Text(if (volume <= 0.001f) "🔇" else "🔊", color = Color(0xFFFFFFFF), fontSize = 13.sp)
                        Spacer(Modifier.width(6.dp))
                        Slider(
                            value = volume,
                            onValueChange = { setVolumeLive(it) },
                            onValueChangeFinished = { hudSeq += 1 },
                            valueRange = 0f..1f,
                            steps = (mediaVolMax - mediaVolMin - 1).coerceAtLeast(0),
                            modifier = Modifier.width(100.dp).height(26.dp),
                            colors = SliderDefaults.colors(
                                thumbColor = Color(0xFFFFFFFF),
                                activeTrackColor = Color(0xFF4C8DFF),
                                inactiveTrackColor = Color(0x44FFFFFF),
                            ),
                        )
                    }
                }
            }
        }

        val e = error
        if (e != null) {
            Column(
                Modifier
                    .align(Alignment.Center)
                    .fillMaxWidth()
                    .padding(24.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Text(e, color = Color(0xFFFFB4B4), fontSize = 13.sp, lineHeight = 20.sp)
                Spacer(Modifier.height(12.dp))
                PlayerPill(t("返回详情", "Back")) { onClose() }
            }
        }
    }
}

/** 屏幕左右两侧的亮度 / 音量悬浮按钮图标 */
private enum class SideAdjustIcon { BRIGHTNESS, VOLUME }

/**
 * 侧边调节按钮：只有按住按钮并纵向拖动超过阈值才开始调节，轻点不改变任何状态；
 * 滑动过程中指针可以移出按钮范围，松手才结束。这样不会和画面上左右滑动拖进度互相误触。
 */
@Composable
private fun SideAdjustButton(
    icon: SideAdjustIcon,
    modifier: Modifier = Modifier,
    onDragStart: () -> Unit,
    onDragDelta: (Float) -> Unit,
    onDragEnd: () -> Unit,
) {
    var pressed by remember { mutableStateOf(false) }
    val startRef by rememberUpdatedState(onDragStart)
    val deltaRef by rememberUpdatedState(onDragDelta)
    val endRef by rememberUpdatedState(onDragEnd)
    Box(
        modifier
            .size(46.dp)
            .clip(CircleShape)
            .background(if (pressed) Color(0x99000000) else Color(0x66000000))
            .border(1.dp, if (pressed) Color(0x88FFFFFF) else Color(0x33FFFFFF), CircleShape)
            .pointerInput(icon) {
                val slop = 10.dp.toPx()
                awaitEachGesture {
                    val down = awaitFirstDown(requireUnconsumed = false)
                    down.consume()
                    pressed = true
                    var lastY = down.position.y
                    var accY = 0f
                    var dragging = false
                    try {
                        while (true) {
                            val ev = awaitPointerEvent()
                            val ch = ev.changes.firstOrNull { it.id == down.id } ?: break
                            if (!ch.pressed) break
                            val dy = ch.position.y - lastY
                            lastY = ch.position.y
                            if (!dragging) {
                                accY += dy
                                if (abs(accY) > slop) {
                                    dragging = true
                                    startRef()
                                    deltaRef(-accY)
                                    ch.consume()
                                }
                            } else {
                                // 手指向上滑为正：增大亮度/音量
                                deltaRef(-dy)
                                ch.consume()
                            }
                        }
                    } finally {
                        if (dragging) endRef()
                        pressed = false
                    }
                }
            },
        contentAlignment = Alignment.Center,
    ) {
        Canvas(Modifier.size(24.dp)) { drawSideAdjustIcon(icon) }
    }
}

private fun DrawScope.drawSideAdjustIcon(icon: SideAdjustIcon) {
    val s = size.minDimension
    val w = s * 0.085f
    val c = Offset(size.width / 2f, size.height / 2f)
    when (icon) {
        SideAdjustIcon.BRIGHTNESS -> {
            drawCircle(Color.White, radius = s * 0.16f, center = c, style = Stroke(width = w))
            for (i in 0 until 8) {
                val a = Math.toRadians(i * 45.0)
                val ca = cos(a).toFloat()
                val sa = sin(a).toFloat()
                drawLine(
                    Color.White,
                    Offset(c.x + ca * s * 0.27f, c.y + sa * s * 0.27f),
                    Offset(c.x + ca * s * 0.42f, c.y + sa * s * 0.42f),
                    strokeWidth = w,
                    cap = StrokeCap.Round,
                )
            }
        }
        SideAdjustIcon.VOLUME -> {
            val speaker = Path().apply {
                moveTo(s * 0.10f, s * 0.40f)
                lineTo(s * 0.27f, s * 0.40f)
                lineTo(s * 0.50f, s * 0.22f)
                lineTo(s * 0.50f, s * 0.78f)
                lineTo(s * 0.27f, s * 0.60f)
                lineTo(s * 0.10f, s * 0.60f)
                close()
            }
            drawPath(speaker, Color.White)
            drawArc(
                Color.White, startAngle = -48f, sweepAngle = 96f, useCenter = false,
                topLeft = Offset(s * 0.46f, s * 0.34f), size = Size(s * 0.24f, s * 0.32f),
                style = Stroke(width = w, cap = StrokeCap.Round),
            )
            drawArc(
                Color.White, startAngle = -45f, sweepAngle = 90f, useCenter = false,
                topLeft = Offset(s * 0.42f, s * 0.22f), size = Size(s * 0.40f, s * 0.56f),
                style = Stroke(width = w, cap = StrokeCap.Round),
            )
        }
    }
}

/**
 * 播放页专用药丸按钮：黑底 + 白字 + 白描边。
 * 画面底色可能很亮也可能很黑，透明玻璃按钮会「融进去」看不见，所以用固定的高对比配色。
 */
@Composable
private fun PlayerPill(text: String, onClick: () -> Unit) {
    Text(
        text,
        color = Color(0xFFFFFFFF),
        fontSize = 12.sp,
        fontWeight = FontWeight.Medium,
        modifier = Modifier
            .clip(RoundedCornerShape(50))
            .background(Color(0xB0000000))
            .border(1.dp, Color(0x40FFFFFF), RoundedCornerShape(50))
            .pointerInput(text) { detectTapGestures { onClick() } }
            .padding(horizontal = 12.dp, vertical = 7.dp),
    )
}

/** 右上角三个控件的图标：手绘，保证在按钮正中且大小一致（字符图标各机型差异太大） */
private enum class PlayerIcon { EXPAND, COLLAPSE, ROTATE, PIP }

@Composable
private fun PlayerIconButton(kind: PlayerIcon, onClick: () -> Unit) {
    Box(
        Modifier
            .size(42.dp)
            .clip(CircleShape)
            .background(Color(0xB0000000))
            .border(1.dp, Color(0x40FFFFFF), CircleShape)
            .pointerInput(kind) { detectTapGestures { onClick() } },
        contentAlignment = Alignment.Center,
    ) {
        Canvas(Modifier.size(22.dp)) { drawPlayerIcon(kind) }
    }
}

private fun DrawScope.drawPlayerIcon(kind: PlayerIcon) {
    val s = size.minDimension
    val w = s * 0.11f
    val c = Offset(size.width / 2f, size.height / 2f)
    when (kind) {
        // 四角括号朝外：进全屏
        PlayerIcon.EXPAND -> {
            val m = s * 0.10f
            val l = s * 0.32f
            drawLine(Color.White, Offset(m, m), Offset(m + l, m), strokeWidth = w)
            drawLine(Color.White, Offset(m, m), Offset(m, m + l), strokeWidth = w)
            drawLine(Color.White, Offset(s - m, m), Offset(s - m - l, m), strokeWidth = w)
            drawLine(Color.White, Offset(s - m, m), Offset(s - m, m + l), strokeWidth = w)
            drawLine(Color.White, Offset(m, s - m), Offset(m + l, s - m), strokeWidth = w)
            drawLine(Color.White, Offset(m, s - m), Offset(m, s - m - l), strokeWidth = w)
            drawLine(Color.White, Offset(s - m, s - m), Offset(s - m - l, s - m), strokeWidth = w)
            drawLine(Color.White, Offset(s - m, s - m), Offset(s - m, s - m - l), strokeWidth = w)
        }
        // 四角括号朝内：退出全屏
        PlayerIcon.COLLAPSE -> {
            val o = s * 0.30f
            val l = s * 0.26f
            drawLine(Color.White, Offset(o, o), Offset(o + l, o), strokeWidth = w)
            drawLine(Color.White, Offset(o, o), Offset(o, o + l), strokeWidth = w)
            drawLine(Color.White, Offset(s - o, o), Offset(s - o - l, o), strokeWidth = w)
            drawLine(Color.White, Offset(s - o, o), Offset(s - o, o + l), strokeWidth = w)
            drawLine(Color.White, Offset(o, s - o), Offset(o + l, s - o), strokeWidth = w)
            drawLine(Color.White, Offset(o, s - o), Offset(o, s - o - l), strokeWidth = w)
            drawLine(Color.White, Offset(s - o, s - o), Offset(s - o - l, s - o), strokeWidth = w)
            drawLine(Color.White, Offset(s - o, s - o), Offset(s - o, s - o - l), strokeWidth = w)
        }
        // 旋转箭头：一圈弧 + 箭头
        PlayerIcon.ROTATE -> {
            val r = s * 0.30f
            drawArc(
                color = Color.White,
                startAngle = 200f,
                sweepAngle = 260f,
                useCenter = false,
                topLeft = Offset(c.x - r, c.y - r),
                size = Size(r * 2f, r * 2f),
                style = Stroke(width = w),
            )
            val a = Math.toRadians(100.0)
            val tip = Offset(c.x + r * cos(a).toFloat(), c.y + r * sin(a).toFloat())
            val path = Path().apply {
                moveTo(tip.x - s * 0.10f, tip.y - s * 0.13f)
                lineTo(tip.x + s * 0.15f, tip.y - s * 0.02f)
                lineTo(tip.x - s * 0.06f, tip.y + s * 0.12f)
                close()
            }
            drawPath(path, Color.White)
        }
        // 画中画：大框 + 右下小框
        PlayerIcon.PIP -> {
            val m = s * 0.10f
            drawRect(
                color = Color.White,
                topLeft = Offset(m, m),
                size = Size(s - m * 2f, s - m * 2f),
                style = Stroke(width = w),
            )
            drawRect(
                color = Color.White,
                topLeft = Offset(c.x + s * 0.02f, c.y + s * 0.06f),
                size = Size(s * 0.26f, s * 0.16f),
            )
        }
    }
}
