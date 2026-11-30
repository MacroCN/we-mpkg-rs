package com.wempkg.app.ui

import android.view.ViewGroup
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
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
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.ui.PlayerView
import kotlinx.coroutines.delay
import java.net.URLEncoder

/** 网页端 player.js 的倍速档位，循环切换 */
private val SPEEDS = listOf(1.0f, 1.5f, 2.0f, 3.0f)

/**
 * 视频壁纸在线播放（对齐 we-mpkg 的视频播放模块）。
 *
 * 后端 /api/play/video 是「边下边播」：按 Range 只从 Steam CDN 拉播放器真正要的 chunk，
 * 不用等整个 mpkg 下完、打包完。这里直接用 ExoPlayer 播这个 URL，拖动进度条也只补新位置的块。
 * 视频音轨解不了时自动走 /api/play/audio 兜底（后端用 ffmpeg 抽只含音轨的 AAC）。
 *
 * 控制条按网页端 player.html 的手感自绘，不用 ExoPlayer 原生那套：
 * 单击画面切控件、双击左/右半边 ∓/+10 秒并闪提示、倍速按 1.0/1.5/2.0/3.0 循环、音量滑块，
 * 播放中 3 秒不动自动收起。
 */
@Composable
fun VideoPlayScreen(item: ShopItem, onClose: () -> Unit) {
    val context = LocalContext.current
    val prefs = remember { context.getSharedPreferences("ui_prefs", android.content.Context.MODE_PRIVATE) }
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
    var speed by remember { mutableStateOf(prefs.getFloat("player_speed", 1.0f)) }
    var volume by remember { mutableStateOf(prefs.getFloat("player_volume", 1.0f)) }
    // 双击快进 / 调音量的临时提示（"+10s"、"音量 60%"），闪一下就没
    var hud by remember { mutableStateOf("") }
    var hudSeq by remember { mutableStateOf(0) }

    fun playUrl(seg: String): String {
        val b = Api.base.trimEnd('/')
        val tok = if (Api.token.isNotEmpty()) "&token=" + URLEncoder.encode(Api.token, "UTF-8") else ""
        return "$b/api/play/$seg?id=" + URLEncoder.encode(item.id, "UTF-8") + tok
    }

    // 视频播放器：先只播画面；音轨不行再补一个纯音频播放器
    val video = remember {
        ExoPlayer.Builder(context).build().apply {
            val mi = MediaItem.Builder().setUri(playUrl("video")).build()
            setMediaItem(mi)
            prepare()
            playWhenReady = true
        }
    }
    var audioPlayer by remember { mutableStateOf<ExoPlayer?>(null) }

    DisposableEffect(Unit) {
        val listener = object : Player.Listener {
            override fun onPlaybackStateChanged(state: Int) {
                buffering = state == Player.STATE_BUFFERING
                if (state == Player.STATE_READY) {
                    if (video.duration > 0) durationMs = video.duration
                    playing = video.isPlaying
                }
            }

            override fun onIsPlayingChanged(isPlaying: Boolean) {
                playing = isPlaying
            }

            override fun onPlayerError(e: PlaybackException) {
                // 画面解不了（HEVC/10bit 之类）：静音视频，改播后端抽出来的纯音频
                if (audioPlayer == null) {
                    val vol = volume
                    runCatching {
                        video.volume = 0f
                        val a = ExoPlayer.Builder(context).build().apply {
                            setMediaItem(MediaItem.Builder().setUri(playUrl("audio")).build())
                            prepare()
                            playWhenReady = true
                            volume = vol
                        }
                        audioPlayer = a
                    }.onFailure {
                        error = t("播放失败：", "Playback failed: ") + (e.message ?: "")
                    }
                } else {
                    error = t("播放失败：", "Playback failed: ") + (e.message ?: "")
                }
            }
        }
        video.addListener(listener)
        onDispose {
            video.removeListener(listener)
            video.release()
            audioPlayer?.release()
            audioPlayer = null
        }
    }

    // 初始音量/倍速（记住上次用的，和网页端存 localStorage 一个意思）
    LaunchedEffect(Unit) {
        video.volume = volume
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
    LaunchedEffect(controlsVisible, playing) {
        if (controlsVisible && playing) {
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
        bump((if (deltaMs > 0) "+" else "−") + (Math.abs(deltaMs) / 1000) + "s")
    }

    fun applySpeed(s: Float) {
        speed = s
        // ExoPlayer 没有 playbackRate，倍速走 PlaybackParameters（音画一起变）
        video.setPlaybackParameters(PlaybackParameters(s))
        audioPlayer?.setPlaybackParameters(PlaybackParameters(s))
        prefs.edit().putFloat("player_speed", s).apply()
    }

    fun applyVolume(v: Float) {
        val nv = v.coerceIn(0f, 1f)
        volume = nv
        // 有音频兜底在播时，控制的是兜底那条音轨
        val a = audioPlayer
        if (a != null) {
            a.volume = nv
            video.volume = 0f
        } else {
            video.volume = nv
        }
        prefs.edit().putFloat("player_volume", nv).apply()
        bump(t("音量", "Volume") + " ${(nv * 100).toInt()}%")
    }

    fun fmt(ms: Long): String {
        val total = (ms / 1000).coerceAtLeast(0)
        return "%d:%02d".format(total / 60, total % 60)
    }

    Box(Modifier.fillMaxSize().background(Color(0xFF000000))) {
        AndroidView(
            factory = { ctx ->
                PlayerView(ctx).apply {
                    player = video
                    // 控制条自己画：原生那套在深色画面上偏亮，也做不了双击快进/音量滑块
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

        // 手势层：单击切控件，双击左/右半边 ∓/+10 秒
        Box(
            Modifier
                .fillMaxSize()
                .pointerInput(item.id) {
                    detectTapGestures(
                        onTap = {
                            controlsVisible = !controlsVisible
                            hud = ""
                        },
                        onDoubleTap = { off ->
                            seekBy(if (off.x < size.width / 2f) -10_000L else 10_000L)
                        },
                    )
                },
        )

        // 顶部状态：拉流 / 总大小 / 已缓存百分比
        Row(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = 14.dp, vertical = 12.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.Top,
        ) {
            if (controlsVisible) {
                GlassButton(t("关闭", "Close")) { onClose() }
            } else {
                Spacer(Modifier.size(1.dp))
            }
            Column(horizontalAlignment = Alignment.End) {
                Text(
                    buildString {
                        append(if (buffering) t("正在拉流…", "Streaming…") else t("在线播放", "Playing"))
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

        // 双击快进 / 音量变化的临时提示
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
                        Text(
                            String.format("%.1f×", speed),
                            color = Color(0xFFFFFFFF),
                            fontSize = 12.sp,
                            modifier = Modifier
                                .clip(RoundedCornerShape(50))
                                .background(Color(0x33FFFFFF))
                                .pointerInput(speed) {
                                    detectTapGestures {
                                        val i = SPEEDS.indexOfFirst { it == speed }
                                        applySpeed(SPEEDS[(i + 1) % SPEEDS.size])
                                        bump(t("倍速", "Speed") + " " + String.format("%.1f×", speed))
                                    }
                                }
                                .padding(horizontal = 10.dp, vertical = 4.dp),
                        )
                        Spacer(Modifier.width(10.dp))
                        Text(if (volume <= 0.001f) "🔇" else "🔊", color = Color(0xFFFFFFFF), fontSize = 13.sp)
                        Spacer(Modifier.width(6.dp))
                        Slider(
                            value = volume,
                            onValueChange = { applyVolume(it) },
                            valueRange = 0f..1f,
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
                GlassButton(t("返回详情", "Back")) { onClose() }
            }
        }
    }
}
