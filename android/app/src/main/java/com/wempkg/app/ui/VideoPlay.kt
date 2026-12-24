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
import androidx.compose.foundation.layout.displayCutout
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
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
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
 *   - 左右滑动拖动进度，步长 1 秒；
 *   - 亮度和音量只在屏幕两侧的悬浮按钮上按住滑动调节，画面上不再响应上下滑动；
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
    // 当前正在按住拖动的侧边按钮（只用于高亮反馈）
    var activeSide by remember { mutableStateOf<PlayerIcon?>(null) }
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
    // 退后台时主动停过播放器：ExoPlayer 的 stop() 会回到 IDLE，回前台必须重新 prepare 才能出画面
    var stoppedInBackground by remember { mutableStateOf(false) }
    var resumePosMs by remember { mutableStateOf(0L) }
    var resumeAudioPosMs by remember { mutableStateOf(0L) }
    var resumeShouldPlay by remember { mutableStateOf(false) }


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
        // 记下停播位置：stop() 后回前台要从这里接着放，而不是回到 0 或停在黑屏。
        // 同一轮退后台可能被 ON_STOP 和退出小窗各触发一次，第二次别用已归零的位置覆盖第一次
        if (!stoppedInBackground) {
            resumePosMs = runCatching { video.currentPosition }.getOrDefault(0L).coerceAtLeast(0L)
            resumeAudioPosMs = runCatching { audioPlayer?.currentPosition ?: 0L }.getOrDefault(0L).coerceAtLeast(0L)
            // 退后台前是暂停状态就只恢复画面，不擅自自动开播
            resumeShouldPlay = runCatching { video.playWhenReady }.getOrDefault(false) ||
                audioPlayer?.playWhenReady == true
        }
        stoppedInBackground = true
        Logx.i("player", "退到后台停播：位置 ${resumePosMs}ms，之前${if (resumeShouldPlay) "在播" else "暂停"}")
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

    /** 回到前台后续播：上次退后台被 stop() 置成了 IDLE，必须重新 prepare 才会重新绑定画面 */
    fun resumeAfterBackground() {
        if (!stoppedInBackground) return
        stoppedInBackground = false
        Logx.i("player", "回到前台续播：位置 ${resumePosMs}ms，${if (resumeShouldPlay) "继续播放" else "保持暂停"}")
        // 重新开播会重新向后端要流，下次退后台要再通知一次 close
        playClosed = false
        val a = audioPlayer
        if (a != null) {
            // 纯音频兜底会话还活着：只恢复音频，画面本来就修不了
            runCatching {
                a.seekTo(resumeAudioPosMs)
                a.prepare()
                a.playWhenReady = resumeShouldPlay
                a.volume = 1f
            }
            audioRetryJob?.cancel()
            audioRetryJob = null
            return
        }
        if (error != null || video.playerError != null) {
            // 之前已经判定失败：保持错误提示，交给用户点重试，避免回前台自动重试刷屏
            return
        }
        buffering = true
        val applied = runCatching {
            video.prepare()
            if (resumePosMs > 0L) video.seekTo(resumePosMs)
            video.playWhenReady = resumeShouldPlay
            video.volume = 1f
        }.isSuccess
        if (!applied) buffering = false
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
                hud = t("改整机亮度需要「修改系统设置」权限，去系统设置里允许后即可生效", "Allow “Modify system settings” to change system brightness")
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
            } else if (event == Lifecycle.Event.ON_RESUME) {
                // 退后台时 stop() 过，回前台重新 prepare 续播
                resumeAfterBackground()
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

    // 横屏时前置摄像头会变成侧边挖孔：按系统 displayCutout 动态取左右/顶部安全边距，
    // 只有挖孔所在的一侧是非零值，按钮和命中区都往内让开，没有挖孔的一侧保持原位。
    val density = LocalDensity.current
    val layoutDirection = LocalLayoutDirection.current
    val landscape = LocalConfiguration.current.orientation == Configuration.ORIENTATION_LANDSCAPE
    val cutoutLeftPx = if (landscape) WindowInsets.displayCutout.getLeft(density, layoutDirection).toFloat() else 0f
    val cutoutRightPx = if (landscape) WindowInsets.displayCutout.getRight(density, layoutDirection).toFloat() else 0f
    val cutoutTopPx = if (landscape) WindowInsets.displayCutout.getTop(density).toFloat() else 0f
    val cutoutLeftDp = with(density) { cutoutLeftPx.toDp() }
    val cutoutRightDp = with(density) { cutoutRightPx.toDp() }
    val cutoutTopDp = with(density) { cutoutTopPx.toDp() }

    Box(Modifier.fillMaxSize().background(Color(0xFF000000))) {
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

        // 手势层：单击切控件、双击左/右半边 ∓/+10s、左右滑动拖进度（步长 1 秒）；
        // 上下滑动不再调节亮度/音量，亮度和音量只由两侧悬浮按钮按住滑动控制
        Box(
            Modifier
                .fillMaxSize()
                .pointerInput(item.id, cutoutLeftPx, cutoutRightPx) {
                    val slop = 14.dp.toPx()
                    // 横向每滑过约 12dp 走 1 秒，和「拖动进度条步长 1 秒」对应
                    val seekStepPx = 12.dp.toPx()
                    // 侧边按钮 46dp + 距边 14dp -> 圆心距边 37dp，命中区半径放大到 30dp；
                    // 横屏挖孔侧再额外加上 cutout 安全边距，和按钮实际位置保持一致。
                    // 圆心位置每次按下时按当前布局尺寸重算，旋转/分屏改变宽高后也不会用到旧值
                    val sideCenterInset = 37.dp.toPx()
                    val sideHitRadius = 30.dp.toPx()
                    awaitEachGesture {
                        val down = awaitFirstDown(requireUnconsumed = false)
                        val sideCenterLeft = sideCenterInset + cutoutLeftPx
                        val sideCenterRight = size.width - sideCenterInset - cutoutRightPx
                        val leftHalf = down.position.x < size.width / 2f
                        val t0 = System.currentTimeMillis()
                        val startPos = video.currentPosition.coerceAtLeast(0L)
                        val durMs = video.duration.takeIf { it > 0 } ?: durationMs
                        val centerY = size.height / 2f
                        val hitSide: PlayerIcon? = if (controlsVisible && !pipMode &&
                            abs(down.position.y - centerY) <= sideHitRadius
                        ) {
                            when {
                                abs(down.position.x - sideCenterLeft) <= sideHitRadius -> PlayerIcon.BRIGHTNESS
                                abs(down.position.x - sideCenterRight) <= sideHitRadius -> PlayerIcon.VOLUME
                                else -> null
                            }
                        } else null
                        // 侧边按钮：按下就保持控件显示，但没滑过阈值（轻点）不改变任何值
                        var mode = when (hitSide) {
                            PlayerIcon.BRIGHTNESS -> 4
                            PlayerIcon.VOLUME -> 5
                            else -> 0
                        } // 0 未定，3 横向拖进度，4 亮度按钮，5 音量按钮，-1 忽略
                        val sideStart = when (hitSide) {
                            PlayerIcon.BRIGHTNESS -> brightness
                            PlayerIcon.VOLUME -> volume
                            else -> 0f
                        }
                        var sideStarted = false
                        if (hitSide != null) {
                            singleTapJob?.cancel()
                            singleTapJob = null
                            activeSide = hitSide
                            controlsHold = true
                        }
                        var moved = 0f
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
                            if ((mode == 4 || mode == 5) && moved > slop) {
                                ch.consume()
                                sideStarted = true
                                // 半屏多一点走完整个量程，向上滑增大
                                val ratio = -dy / (size.height * 0.55f)
                                if (mode == 4) setBrightnessLive(sideStart + ratio) else setVolumeLive(sideStart + ratio)
                                continue
                            }
                            if (mode == 0 && moved > slop) {
                                singleTapJob?.cancel()
                                singleTapJob = null
                                mode = if (abs(dx) > abs(dy) && durMs > 0) {
                                    controlsVisible = true
                                    controlsHold = true
                                    dragging = true
                                    dragMs = startPos
                                    hud = fmt(startPos) + " / " + fmt(durMs)
                                    3
                                } else {
                                    -1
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
                            }
                        }
                        // 松手：侧边按钮收尾（只有真的拖动过才落盘/闪提示）
                        if (mode == 4 || mode == 5) {
                            if (sideStarted) {
                                if (mode == 4) prefs.edit().putFloat("player_bright", brightness).apply()
                                hudSeq += 1
                            }
                            controlsHold = false
                            activeSide = null
                            return@awaitEachGesture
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

        // 左右两侧居中的亮度 / 音量按钮：必须按住按钮再上下滑才生效，避免在画面上乱滑误触；
        // 触摸由整屏手势层按按钮命中区统一接管，按钮本身只负责显示，避免叠加层抢事件
        if (controlsVisible && !pipMode) {
            SideAdjustButton(
                icon = PlayerIcon.BRIGHTNESS,
                active = activeSide == PlayerIcon.BRIGHTNESS,
                modifier = Modifier.align(Alignment.CenterStart).padding(start = 14.dp + cutoutLeftDp),
            )
            SideAdjustButton(
                icon = if (volume <= 0.001f) PlayerIcon.VOLUME_MUTE else PlayerIcon.VOLUME,
                active = activeSide == PlayerIcon.VOLUME,
                modifier = Modifier.align(Alignment.CenterEnd).padding(end = 14.dp + cutoutRightDp),
            )
        }

        // 显示系统栏时，顶部按钮整体让开状态栏高度，避免和系统时间/图标叠在一起
        val topBarInset = if (immersive) Modifier else Modifier.windowInsetsPadding(
            WindowInsets.statusBars.only(WindowInsetsSides.Top),
        )

        // 左上：关闭；右上：全屏 / 横竖屏 / 小窗（按播放器习惯放右上角，拇指够得到）
        if (controlsVisible) {
            Box(
                Modifier
                    .align(Alignment.TopStart)
                    .then(topBarInset)
                    .padding(start = 12.dp + cutoutLeftDp, top = 12.dp + cutoutTopDp),
            ) {
                PlayerIconButton(PlayerIcon.CLOSE) { onClose() }
            }
        }

        Column(
            Modifier
                .align(Alignment.TopEnd)
                .then(topBarInset)
                .padding(end = 12.dp + cutoutRightDp, top = 12.dp + cutoutTopDp),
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
                Canvas(Modifier.size(30.dp)) {
                    drawPlayerIcon(if (playing) PlayerIcon.PAUSE else PlayerIcon.PLAY)
                }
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
                        Canvas(Modifier.size(18.dp)) {
                            drawPlayerIcon(if (volume <= 0.001f) PlayerIcon.VOLUME_MUTE else PlayerIcon.VOLUME)
                        }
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

/** 屏幕左右两侧的亮度 / 音量悬浮按钮视觉（触摸由整屏手势层按命中区接管） */
@Composable
private fun SideAdjustButton(
    icon: PlayerIcon,
    active: Boolean,
    modifier: Modifier = Modifier,
) {
    Box(
        modifier
            .size(46.dp)
            .clip(CircleShape)
            .background(if (active) Color(0xAA000000) else Color(0x7A000000))
            .border(1.dp, if (active) Color(0x99FFFFFF) else Color(0x30FFFFFF), CircleShape),
        contentAlignment = Alignment.Center,
    ) {
        Canvas(Modifier.size(24.dp)) { drawPlayerIcon(icon) }
    }
}

/**
 * 播放页专用药丸按钮：黑底 + 白字 + 浅描边。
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
            .background(Color(0xA8000000))
            .border(1.dp, Color(0x38FFFFFF), RoundedCornerShape(50))
            .pointerInput(text) { detectTapGestures { onClick() } }
            .padding(horizontal = 12.dp, vertical = 7.dp),
    )
}

/** 播放器全部控件图标：统一 24 网格、圆头圆角描边，按 MIUIX 线性图标风格绘制 */
private enum class PlayerIcon { CLOSE, EXPAND, COLLAPSE, ROTATE, PIP, PLAY, PAUSE, BRIGHTNESS, VOLUME, VOLUME_MUTE }

@Composable
private fun PlayerIconButton(kind: PlayerIcon, onClick: () -> Unit) {
    Box(
        Modifier
            .size(42.dp)
            .clip(CircleShape)
            .background(Color(0xA8000000))
            .border(1.dp, Color(0x38FFFFFF), CircleShape)
            .pointerInput(kind) { detectTapGestures { onClick() } },
        contentAlignment = Alignment.Center,
    ) {
        Canvas(Modifier.size(24.dp)) { drawPlayerIcon(kind) }
    }
}

private fun DrawScope.drawPlayerIcon(kind: PlayerIcon) {
    val unit = size.minDimension / 24f
    val ink = Color.White
    val strokeWidth = 1.9f * unit
    val lineStyle = Stroke(width = strokeWidth, cap = StrokeCap.Round, join = StrokeJoin.Round)
    fun pt(x: Float, y: Float) = Offset(x * unit, y * unit)
    fun roundPath(build: Path.() -> Unit): Path = Path().apply(build)

    when (kind) {
        PlayerIcon.CLOSE -> {
            drawLine(ink, pt(6.8f, 6.8f), pt(17.2f, 17.2f), strokeWidth, StrokeCap.Round)
            drawLine(ink, pt(17.2f, 6.8f), pt(6.8f, 17.2f), strokeWidth, StrokeCap.Round)
        }

        // 四角括号朝外：进全屏
        PlayerIcon.EXPAND -> {
            val p = roundPath {
                moveTo(4.8f * unit, 9.2f * unit); lineTo(4.8f * unit, 4.8f * unit); lineTo(9.2f * unit, 4.8f * unit)
                moveTo(14.8f * unit, 4.8f * unit); lineTo(19.2f * unit, 4.8f * unit); lineTo(19.2f * unit, 9.2f * unit)
                moveTo(4.8f * unit, 14.8f * unit); lineTo(4.8f * unit, 19.2f * unit); lineTo(9.2f * unit, 19.2f * unit)
                moveTo(14.8f * unit, 19.2f * unit); lineTo(19.2f * unit, 19.2f * unit); lineTo(19.2f * unit, 14.8f * unit)
            }
            drawPath(p, ink, style = lineStyle)
        }

        // 四角括号朝内：退出全屏
        PlayerIcon.COLLAPSE -> {
            val p = roundPath {
                moveTo(8.8f * unit, 8.8f * unit); lineTo(12.6f * unit, 8.8f * unit)
                moveTo(8.8f * unit, 8.8f * unit); lineTo(8.8f * unit, 12.6f * unit)
                moveTo(15.2f * unit, 8.8f * unit); lineTo(11.4f * unit, 8.8f * unit)
                moveTo(15.2f * unit, 8.8f * unit); lineTo(15.2f * unit, 12.6f * unit)
                moveTo(8.8f * unit, 15.2f * unit); lineTo(12.6f * unit, 15.2f * unit)
                moveTo(8.8f * unit, 15.2f * unit); lineTo(8.8f * unit, 11.4f * unit)
                moveTo(15.2f * unit, 15.2f * unit); lineTo(11.4f * unit, 15.2f * unit)
                moveTo(15.2f * unit, 15.2f * unit); lineTo(15.2f * unit, 11.4f * unit)
            }
            drawPath(p, ink, style = lineStyle)
        }

        // 旋转箭头：圆角弧线 + 圆角箭头
        PlayerIcon.ROTATE -> {
            val c = pt(12f, 12f)
            val r = 7.1f * unit
            val startDeg = -48f
            val sweepDeg = 286f
            drawArc(
                color = ink,
                startAngle = startDeg,
                sweepAngle = sweepDeg,
                useCenter = false,
                topLeft = Offset(c.x - r, c.y - r),
                size = Size(r * 2f, r * 2f),
                style = lineStyle,
            )
            val endRad = Math.toRadians((startDeg + sweepDeg).toDouble())
            val end = Offset(c.x + r * cos(endRad).toFloat(), c.y + r * sin(endRad).toFloat())
            // 在弧线末端画一个沿切线方向的圆角三角箭头
            val tangent = Math.toRadians((startDeg + sweepDeg + 90.0))
            val dir = Offset(cos(tangent).toFloat(), sin(tangent).toFloat())
            val perp = Offset(-dir.y, dir.x)
            val tip = end + dir * (3.0f * unit)
            val base = end - dir * (1.6f * unit)
            val head = roundPath {
                moveTo(tip.x, tip.y)
                lineTo((base.x + perp.x * 2.3f * unit), (base.y + perp.y * 2.3f * unit))
                lineTo((base.x - perp.x * 2.3f * unit), (base.y - perp.y * 2.3f * unit))
                close()
            }
            drawPath(head, ink)
            drawPath(head, ink, style = Stroke(width = 1.1f * unit, cap = StrokeCap.Round, join = StrokeJoin.Round))
        }

        // 画中画：圆角大屏 + 右下角实心小屏
        PlayerIcon.PIP -> {
            drawRoundRect(
                color = ink,
                topLeft = pt(4.2f, 5.2f),
                size = Size(15.6f * unit, 13.6f * unit),
                cornerRadius = CornerRadius(2.8f * unit, 2.8f * unit),
                style = lineStyle,
            )
            drawRoundRect(
                color = ink,
                topLeft = pt(12.2f, 12.2f),
                size = Size(5.8f * unit, 4.0f * unit),
                cornerRadius = CornerRadius(1.2f * unit, 1.2f * unit),
            )
        }

        // 播放：圆角实心三角
        PlayerIcon.PLAY -> {
            val tri = roundPath {
                moveTo(8.2f * unit, 5.8f * unit)
                lineTo(18.7f * unit, 12.0f * unit)
                lineTo(8.2f * unit, 18.2f * unit)
                close()
            }
            drawPath(tri, ink)
            drawPath(
                tri, ink,
                style = Stroke(width = 1.5f * unit, cap = StrokeCap.Round, join = StrokeJoin.Round),
            )
        }

        // 暂停：两条圆角竖条
        PlayerIcon.PAUSE -> {
            val barW = 3.4f * unit
            val barH = 14.0f * unit
            val rad = CornerRadius(1.5f * unit, 1.5f * unit)
            drawRoundRect(ink, topLeft = pt(7.0f, 5.0f), size = Size(barW, barH), cornerRadius = rad)
            drawRoundRect(ink, topLeft = pt(13.6f, 5.0f), size = Size(barW, barH), cornerRadius = rad)
        }

        // 亮度：圆角太阳
        PlayerIcon.BRIGHTNESS -> {
            val c = pt(12f, 12f)
            drawCircle(ink, radius = 3.4f * unit, center = c, style = Stroke(width = strokeWidth))
            for (i in 0 until 8) {
                val a = Math.toRadians(i * 45.0)
                val ca = cos(a).toFloat()
                val sa = sin(a).toFloat()
                drawLine(
                    ink,
                    Offset(c.x + ca * 6.2f * unit, c.y + sa * 6.2f * unit),
                    Offset(c.x + ca * 8.3f * unit, c.y + sa * 8.3f * unit),
                    strokeWidth = strokeWidth,
                    cap = StrokeCap.Round,
                )
            }
        }

        // 音量 / 静音：圆角喇叭 + 圆角声波 / 叉
        PlayerIcon.VOLUME, PlayerIcon.VOLUME_MUTE -> {
            val speaker = roundPath {
                moveTo(3.6f * unit, 9.4f * unit)
                lineTo(7.0f * unit, 9.4f * unit)
                lineTo(11.4f * unit, 5.6f * unit)
                lineTo(11.4f * unit, 18.4f * unit)
                lineTo(7.0f * unit, 14.6f * unit)
                lineTo(3.6f * unit, 14.6f * unit)
                close()
            }
            drawPath(speaker, ink)
            drawPath(
                speaker, ink,
                style = Stroke(width = 1.2f * unit, cap = StrokeCap.Round, join = StrokeJoin.Round),
            )
            if (kind == PlayerIcon.VOLUME) {
                drawArc(
                    color = ink, startAngle = -48f, sweepAngle = 96f, useCenter = false,
                    topLeft = pt(11.2f, 8.6f), size = Size(5.0f * unit, 6.8f * unit),
                    style = Stroke(width = 1.8f * unit, cap = StrokeCap.Round),
                )
                drawArc(
                    color = ink, startAngle = -45f, sweepAngle = 90f, useCenter = false,
                    topLeft = pt(10.8f, 5.9f), size = Size(9.4f * unit, 12.2f * unit),
                    style = Stroke(width = 1.8f * unit, cap = StrokeCap.Round),
                )
            } else {
                drawLine(ink, pt(15.2f, 9.6f), pt(19.8f, 14.4f), 1.8f * unit, StrokeCap.Round)
                drawLine(ink, pt(19.8f, 9.6f), pt(15.2f, 14.4f), 1.8f * unit, StrokeCap.Round)
            }
        }
    }
}
