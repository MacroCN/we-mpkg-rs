package com.wempkg.app.ui

import android.view.ViewGroup
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.ui.PlayerView
import kotlinx.coroutines.delay
import java.net.URLEncoder

/**
 * 视频壁纸在线播放（对齐 we-mpkg 的视频播放模块）。
 *
 * 后端 /api/play/video 是「边下边播」：按 Range 只从 Steam CDN 拉播放器真正要的 chunk，
 * 不用等整个 mpkg 下完、打包完。这里直接用 ExoPlayer 播这个 URL，拖动进度条也只补新位置的块。
 * 视频音轨解不了时自动走 /api/play/audio 兜底（后端用 ffmpeg 抽只含音轨的 AAC）。
 */
@Composable
fun VideoPlayScreen(item: ShopItem, onClose: () -> Unit) {
    val context = LocalContext.current
    var error by remember { mutableStateOf<String?>(null) }
    var buffering by remember { mutableStateOf(true) }
    var cachedPct by remember { mutableStateOf(-1) }
    // 后端最近一次拉流失败的原因（节点/网络问题会写在这里，比播放器泛型报错有用）
    var backendHint by remember { mutableStateOf("") }
    // 后端最近 8 条拉流日志：看是哪一步失败（节点重连/换节点/校验失败/超时）
    var backendLog by remember { mutableStateOf(listOf<String>()) }
    // 诊断结论单独留一块（不会被滚动日志冲掉），方便一眼看出卡在哪
    var backendDiag by remember { mutableStateOf(listOf<String>()) }
    var totalMb by remember { mutableStateOf("") }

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
            }

            override fun onPlayerError(e: PlaybackException) {
                // 画面解不了（HEVC/10bit 之类）：静音视频，改播后端抽出来的纯音频
                if (audioPlayer == null) {
                    runCatching {
                        video.volume = 0f
                        val a = ExoPlayer.Builder(context).build().apply {
                            setMediaItem(MediaItem.Builder().setUri(playUrl("audio")).build())
                            prepare()
                            playWhenReady = true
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

    Box(Modifier.fillMaxSize().background(Color(0xFF000000))) {
        AndroidView(
            factory = { ctx ->
                PlayerView(ctx).apply {
                    player = video
                    useController = true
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

        Row(
            Modifier
                .fillMaxWidth()
                .padding(12.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            GlassButton(t("关闭", "Close")) { onClose() }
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
                // 后端拉流失败时把真实原因带出来（节点卡住/校验失败/超时），
                // 否则界面只有播放器那句看不懂的 error code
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
                if (backendLog.isNotEmpty() && error == null) {
                    Column(modifier = Modifier.padding(top = 2.dp), horizontalAlignment = Alignment.End) {
                        backendLog.takeLast(8).forEach { line ->
                            Text(line, color = Color(0x99FFE0E0), fontSize = 9.sp, maxLines = 1)
                        }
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
