package com.wempkg.app.ui

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.LifecycleOwner
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.MultiFormatReader
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.HybridBinarizer
import com.wempkg.app.KeepAliveService
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/** 后台收尾：离开发送页时停止分享会话（即使界面协程被取消也能发出请求） */
private object NearShareBg {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    fun stopSend(appCtx: android.content.Context) {
        scope.launch {
            runCatching { Api.post("/api/near/stop") }
            // 兜底：如果 start 请求在离开瞬间才完成，稍后再停一次，避免会话残留
            delay(900)
            runCatching {
                val st = Api.get("/api/near/status")
                if (st.optBoolean("active", false)) Api.post("/api/near/stop")
            }
            runCatching { KeepAliveService.syncNode(appCtx) }
        }
    }
}

private val NEAR_BG = Color(0xFF0B0B0D)

@Composable
fun NearShareScreen(mode: String, sendNames: List<String>, onClose: () -> Unit) {
    val ctx = LocalContext.current
    var netGranted by remember { mutableStateOf(Native.get()?.hasLocalNetworkPermission() ?: true) }

    DisposableEffect(Unit) {
        Native.onLocalNetwork = { granted -> netGranted = granted }
        onDispose { Native.onLocalNetwork = null }
    }

    Box(Modifier.fillMaxSize().background(Glass.Bg0)) {
        Column(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing)) {
            Row(
                Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 12.dp, bottom = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                GlassButton(t("← 返回", "← Back")) { onClose() }
                Spacer(Modifier.width(12.dp))
                Column(Modifier.weight(1f)) {
                    Text(
                        if (mode == "send") t("附近发送", "Nearby send") else t("扫码接收", "Scan to receive"),
                        color = Glass.Ink, fontSize = 22.sp, fontWeight = FontWeight.Bold,
                    )
                    Text(
                        if (mode == "send") {
                            t("同一 Wi-Fi/热点下，对方扫码即可直传", "Same Wi-Fi/hotspot — the other device scans to receive")
                        } else {
                            t("扫描发送端的二维码，断点续传并校验完整性", "Scan the sender's QR code; resumes and verifies SHA-256")
                        },
                        color = Glass.InkFaint, fontSize = 11.sp,
                    )
                }
            }
            if (!netGranted) {
                LocalNetworkGate(ctx)
            } else if (mode == "send") {
                SendPane(sendNames)
            } else {
                ReceivePane()
            }
        }
    }
}

@Composable
private fun LocalNetworkGate(ctx: android.content.Context) {
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(18.dp)) {
            Text(t("需要「附近的设备」权限", "Nearby devices permission required"), color = Glass.Ink, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
            Spacer(Modifier.height(8.dp))
            Text(
                t("Android 17 起访问局域网地址需要本地网络权限。授权后才能生成分享二维码或连接发送端，画面与文件都不会上传到互联网。",
                  "Android 17+ requires local network permission to reach LAN addresses. It is only used for direct device-to-device sharing."),
                color = Glass.InkDim, fontSize = 12.sp, lineHeight = 19.sp,
            )
            Spacer(Modifier.height(12.dp))
            GlassButton(t("授予本地网络权限", "Grant local network permission"), modifier = Modifier.fillMaxWidth(), primary = true) {
                Native.get()?.requestLocalNetworkPermission()
            }
            Spacer(Modifier.height(8.dp))
            GlassButton(t("打开系统设置", "Open system settings"), modifier = Modifier.fillMaxWidth()) {
                try {
                    val it = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + ctx.packageName))
                    it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    ctx.startActivity(it)
                } catch (_: Throwable) { }
            }
        }
    }
}

@Composable
private fun SendPane(names: List<String>) {
    val appCtx = LocalContext.current.applicationContext
    val scope = rememberCoroutineScope()
    var loading by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf<String?>(null) }
    var session by remember { mutableStateOf<JSONObject?>(null) }
    var status by remember { mutableStateOf<JSONObject?>(null) }
    var startTick by remember { mutableStateOf(0) }
    var stopped by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    val left = remember { AtomicBoolean(false) }

    LaunchedEffect(names, startTick) {
        loading = true
        error = null
        stopped = false
        try {
            val body = JSONObject()
                .put("names", JSONArray(names))
                .put("deviceName", android.os.Build.MODEL ?: "Android")
            val r = Api.postOk("/api/near/start", body)
            if (left.get()) {
                runCatching { Api.post("/api/near/stop") }
                return@LaunchedEffect
            }
            session = r.objOf("session")
            status = r
            KeepAliveService.syncNode(appCtx)
        } catch (c: CancellationException) {
            throw c
        } catch (e: Exception) {
            error = e.message ?: t("开始分享失败", "Failed to start sharing")
        } finally {
            loading = false
        }
    }

    // 轮询传输进度
    LaunchedEffect(session?.str("id"), startTick) {
        if (session == null) return@LaunchedEffect
        while (true) {
            val snap = runCatching { Api.get("/api/near/status") }.getOrNull()
            if (snap != null) {
                status = snap
                val active = snap.optBoolean("active", false)
                val live = snap.objOf("session")
                if (live != null) session = live
                if (!active) {
                    if (live == null) stopped = true
                    break
                }
            }
            delay(1000)
        }
    }

    DisposableEffect(Unit) {
        onDispose {
            left.set(true)
            NearShareBg.stopSend(appCtx)
        }
    }

    val live = status?.objOf("session") ?: session
    val s = live ?: session
    val active = status?.optBoolean("active", false) == true

    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 20.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        when {
            loading -> GlassHint(t("正在准备分享二维码…", "Preparing share QR…"), Modifier.fillMaxWidth())
            error != null -> GlassHint("✘ $error", Modifier.fillMaxWidth()) {
                GlassButton(t("重试", "Retry"), primary = true) { startTick++ }
            }
            stopped || s == null || !active && status != null && live == null -> {
                GlassHint(t("分享已停止。", "Sharing stopped."), Modifier.fillMaxWidth()) {
                    GlassButton(t("重新生成二维码", "Generate new QR"), primary = true) { startTick++ }
                }
            }
            else -> {
                GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(18.dp)) {
                    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
                        QrImage(
                            s.str("qr"),
                            size = 220.dp,
                            description = t("附近分享二维码", "Nearby share QR code"),
                        )
                        Spacer(Modifier.height(12.dp))
                        Text(t("让对方打开「成品库 → 扫码接收」扫描二维码", "Ask the other device to open Library → Scan to receive"), color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                        Spacer(Modifier.height(4.dp))
                        Text(
                            s.str("deviceName") + " · " + s.str("host") + ":" + s.intOf("port"),
                            color = Glass.InkFaint, fontSize = 11.sp,
                        )
                        Spacer(Modifier.height(4.dp))
                        Text(
                            t("仅在局域网内有效，退出本页即停止分享", "LAN only; leaving this page stops sharing"),
                            color = Glass.InkFaint, fontSize = 10.sp,
                        )
                    }
                }

                GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
                    Text(t("分享内容（${names.size} 项）", "Sharing (${names.size})"), color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                    Spacer(Modifier.height(8.dp))
                    val files = s.arrOf("files")
                    if (files != null) {
                        for (i in 0 until files.length()) {
                            val f = files.optJSONObject(i) ?: continue
                            Row(Modifier.fillMaxWidth().padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                                Text(f.str("name"), color = Glass.Ink, fontSize = 12.sp, modifier = Modifier.weight(1f), maxLines = 2)
                                Spacer(Modifier.width(8.dp))
                                Text(humanSize(f.optLong("size", 0L)), color = Glass.InkFaint, fontSize = 11.sp)
                            }
                        }
                    }
                }

                val transfers = s.arrOf("transfers")
                val doneCount = s.intOf("completed")
                GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
                    Text(t("传输状态", "Transfer status"), color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                    Spacer(Modifier.height(8.dp))
                    if (transfers != null && transfers.length() > 0) {
                        for (i in 0 until transfers.length()) {
                            val tr = transfers.optJSONObject(i) ?: continue
                            val total = tr.optLong("total", 0L)
                            val done = tr.optLong("done", 0L)
                            val pct = if (total > 0) ((done * 100) / total).toInt().coerceIn(0, 100) else 0
                            Text(tr.str("name") + " · " + tr.str("ip"), color = Glass.InkDim, fontSize = 11.sp, maxLines = 2)
                            Spacer(Modifier.height(4.dp))
                            ProgressBar(pct)
                            Spacer(Modifier.height(3.dp))
                            Text("${humanSize(done)} / ${humanSize(total)} · $pct%", color = Glass.InkFaint, fontSize = 10.sp)
                            Spacer(Modifier.height(8.dp))
                        }
                    } else {
                        Text(
                            if (doneCount > 0) t("对方已完成接收（共 $doneCount 个）", "Receiver finished ($doneCount file(s))")
                            else t("等待对方扫码连接…", "Waiting for the other device to scan…"),
                            color = Glass.InkDim, fontSize = 12.sp,
                        )
                    }
                    if (doneCount > 0 && (transfers == null || transfers.length() == 0)) {
                        Spacer(Modifier.height(4.dp))
                        Text(t("可以继续让其他设备扫码，或停止分享", "Other devices can still scan, or stop sharing"), color = Glass.InkFaint, fontSize = 10.sp)
                    }
                }

                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    GlassButton(
                        t("停止分享", "Stop sharing"),
                        modifier = Modifier.weight(1f),
                        danger = true,
                        enabled = !busy,
                    ) {
                        busy = true
                        scope.launch {
                            try {
                                runCatching { Api.post("/api/near/stop") }
                                stopped = true
                                status = null
                                session = null
                                KeepAliveService.syncNode(appCtx)
                            } finally {
                                busy = false
                            }
                        }
                    }
                    GlassButton(
                        t("重新生成", "Regenerate"),
                        modifier = Modifier.weight(1f),
                        enabled = !busy,
                    ) { startTick++ }
                }
            }
        }
    }
}

@Composable
private fun ReceivePane() {
    val ctx = LocalContext.current
    val appCtx = ctx.applicationContext
    val scope = rememberCoroutineScope()
    var checking by remember { mutableStateOf(true) }
    var task by remember { mutableStateOf<JSONObject?>(null) }
    var probe by remember { mutableStateOf<JSONObject?>(null) }
    var qr by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var scanning by remember { mutableStateOf(false) }
    var outputDir by remember { mutableStateOf("") }
    var importedFor by remember { mutableStateOf("") }
    var importNote by remember { mutableStateOf("") }
    var cameraGranted by remember {
        mutableStateOf(ContextCompat.checkSelfPermission(ctx, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED)
    }
    val cameraLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        cameraGranted = granted
        if (!granted) error = t("需要相机权限才能扫码。", "Camera permission is required to scan.")
    }

    // 进入页面先看是否有后台进行中/刚完成的接收任务，有就直接恢复进度
    LaunchedEffect(Unit) {
        val snap = runCatching { Api.get("/api/near/receive") }.getOrNull()
        val t0 = snap?.objOf("task")
        if (t0 != null && (snap?.optBoolean("active", false) == true || t0.str("state") == "done" || t0.str("state") == "failed")) {
            task = t0
            outputDir = runCatching { Api.get("/api/settings").str("outputDir") }.getOrDefault("")
        }
        checking = false
        if (task == null) scanning = true
    }

    LaunchedEffect(scanning, cameraGranted) {
        if (scanning && !cameraGranted) cameraLauncher.launch(Manifest.permission.CAMERA)
    }

    // 轮询接收任务
    LaunchedEffect(task?.str("id")) {
        val id = task?.str("id") ?: return@LaunchedEffect
        while (true) {
            val snap = runCatching { Api.get("/api/near/receive") }.getOrNull()
            val live = snap?.objOf("task")
            if (live != null && live.str("id") == id) task = live
            if (snap?.optBoolean("active", false) != true) {
                KeepAliveService.syncNode(appCtx)
                break
            }
            delay(500)
        }
    }

    // 完成后自动导入第一个 .mpkg 到壁纸引擎，并缓存输出目录
    LaunchedEffect(task?.str("id"), task?.str("state")) {
        val current = task ?: return@LaunchedEffect
        if (current.str("state") != "done") return@LaunchedEffect
        if (importedFor == current.str("id")) return@LaunchedEffect
        importedFor = current.str("id")
        val dir = runCatching { Api.get("/api/settings").str("outputDir") }.getOrDefault("")
        outputDir = dir
        val arr = current.arrOf("files") ?: return@LaunchedEffect
        val firstMpkg = (0 until arr.length()).mapNotNull { arr.optJSONObject(it) }.firstOrNull {
            it.str("status") == "done" && it.str("savedName").endsWith(".mpkg")
        } ?: return@LaunchedEffect
        val path = if (dir.isBlank()) firstMpkg.str("savedName") else dir.trimEnd('/') + "/" + firstMpkg.str("savedName")
        val msg = Native.get()?.openMpkg(path).orEmpty()
        importNote = msg
        if (msg.isNotBlank()) Toast.makeText(ctx, msg, Toast.LENGTH_SHORT).show()
    }

    fun beginProbe(text: String) {
        scanning = false
        qr = text
        busy = true
        error = null
        probe = null
        scope.launch {
            try {
                val r = Api.postOk("/api/near/probe", JSONObject().put("qr", text))
                probe = r.objOf("sender") ?: r
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                error = e.message ?: t("连接发送端失败", "Failed to reach sender")
                scanning = true
            } finally {
                busy = false
            }
        }
    }

    fun startReceive() {
        if (qr.isBlank()) return
        busy = true
        error = null
        scope.launch {
            try {
                val r = Api.postOk("/api/near/receive", JSONObject().put("qr", qr))
                task = r.objOf("task")
                probe = null
                scanning = false
                importNote = ""
                KeepAliveService.syncNode(appCtx)
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                error = e.message ?: t("开始接收失败", "Failed to start receiving")
                scanning = true
            } finally {
                busy = false
            }
        }
    }

    fun resetToScan() {
        task = null
        probe = null
        qr = ""
        error = null
        importNote = ""
        busy = false
        scanning = true
    }

    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 20.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        when {
            checking -> GlassHint(t("正在检查接收任务…", "Checking receive task…"), Modifier.fillMaxWidth())

            task != null -> {
                val cur = task!!
                val state = cur.str("state")
                val total = cur.optLong("totalBytes", 0L)
                val done = cur.optLong("doneBytes", 0L)
                val pct = cur.intOf("percent").coerceIn(0, 100)
                val speed = cur.optLong("speed", 0L)
                val eta = cur.intOf("eta")
                GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(18.dp)) {
                    Text(
                        when (state) {
                            "receiving" -> t("正在接收…", "Receiving…")
                            "paused" -> t("已暂停", "Paused")
                            "done" -> if (cur.optBoolean("hasFailed", false)) t("部分文件接收失败", "Some files failed") else t("接收完成", "Receive complete")
                            "failed" -> t("接收失败", "Receive failed")
                            "cancelled" -> t("已取消", "Cancelled")
                            else -> state
                        },
                        color = Glass.Ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold,
                    )
                    Spacer(Modifier.height(4.dp))
                    Text(
                        t("来自：", "From: ") + cur.str("senderName") + " · " + cur.str("host") + ":" + cur.intOf("port"),
                        color = Glass.InkFaint, fontSize = 11.sp,
                    )
                    if (state == "receiving" || state == "paused") {
                        Spacer(Modifier.height(10.dp))
                        ProgressBar(pct)
                        Spacer(Modifier.height(6.dp))
                        val info = buildList {
                            add("${humanSize(done)} / ${humanSize(total)} · $pct%")
                            if (state == "receiving" && speed > 0) add(humanSize(speed) + "/s")
                            if (state == "receiving" && eta > 0) add(t("剩 ${eta}s", "${eta}s left"))
                        }.joinToString(" · ")
                        Text(info, color = Glass.InkDim, fontSize = 11.sp)
                    }
                    if (cur.str("error").isNotBlank()) {
                        Spacer(Modifier.height(6.dp))
                        Text("✘ " + cur.str("error"), color = Glass.Danger, fontSize = 11.sp)
                    }
                    if (importNote.isNotBlank()) {
                        Spacer(Modifier.height(6.dp))
                        Text(importNote, color = Glass.InkDim, fontSize = 11.sp)
                    }
                }

                val files = cur.arrOf("files")
                if (files != null) {
                    GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
                        Text(t("文件（${files.length()} 项）", "Files (${files.length()})"), color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                        Spacer(Modifier.height(8.dp))
                        for (i in 0 until files.length()) {
                            val f = files.optJSONObject(i) ?: continue
                            val fs = f.str("status")
                            val fTotal = f.optLong("total", 0L)
                            val fDone = f.optLong("done", 0L)
                            val fpct = if (fTotal > 0) ((fDone * 100) / fTotal).toInt().coerceIn(0, 100) else 0
                            Column(Modifier.fillMaxWidth().padding(vertical = 5.dp)) {
                                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                                    Text(f.str("name"), color = Glass.Ink, fontSize = 12.sp, modifier = Modifier.weight(1f), maxLines = 2)
                                    Spacer(Modifier.width(8.dp))
                                    Text(
                                        when (fs) {
                                            "done" -> t("已完成", "Done")
                                            "skipped" -> t("已存在", "Exists")
                                            "downloading" -> "$fpct%"
                                            "paused" -> t("已暂停", "Paused")
                                            "failed" -> t("失败", "Failed")
                                            "cancelled" -> t("已取消", "Cancelled")
                                            else -> t("等待中", "Waiting")
                                        },
                                        color = if (fs == "failed") Glass.Danger else Glass.InkFaint,
                                        fontSize = 11.sp,
                                    )
                                }
                                if (fs == "downloading" || fs == "paused") {
                                    Spacer(Modifier.height(4.dp))
                                    ProgressBar(fpct)
                                    Spacer(Modifier.height(3.dp))
                                    Text("${humanSize(fDone)} / ${humanSize(fTotal)}", color = Glass.InkFaint, fontSize = 10.sp)
                                }
                                if (fs == "done" || fs == "skipped") {
                                    val saved = f.str("savedName")
                                    if (saved.isNotBlank()) {
                                        Spacer(Modifier.height(2.dp))
                                        Text(
                                            (if (fs == "skipped") t("成品库已有，跳过：", "Already in library: ") else t("已保存：", "Saved: ")) + saved,
                                            color = Glass.InkFaint, fontSize = 10.sp, maxLines = 2,
                                        )
                                    }
                                }
                                if (f.str("error").isNotBlank()) {
                                    Spacer(Modifier.height(2.dp))
                                    Text("✘ " + f.str("error"), color = Glass.Danger, fontSize = 10.sp)
                                }
                            }
                        }
                    }
                }

                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    when (state) {
                        "receiving" -> {
                            GlassButton(t("暂停", "Pause"), modifier = Modifier.weight(1f), enabled = !busy) {
                                busy = true
                                scope.launch {
                                    try {
                                        val r = Api.postOk("/api/near/receive/pause")
                                        task = r.objOf("task") ?: task
                                    } catch (e: Exception) {
                                        error = e.message
                                    } finally { busy = false }
                                }
                            }
                            GlassButton(t("取消", "Cancel"), modifier = Modifier.weight(1f), danger = true, enabled = !busy) {
                                busy = true
                                scope.launch {
                                    try {
                                        val r = Api.postOk("/api/near/receive/cancel")
                                        task = r.objOf("task") ?: task
                                        KeepAliveService.syncNode(appCtx)
                                    } catch (e: Exception) {
                                        error = e.message
                                    } finally { busy = false }
                                }
                            }
                        }
                        "paused" -> {
                            GlassButton(t("继续", "Resume"), modifier = Modifier.weight(1f), primary = true, enabled = !busy) {
                                busy = true
                                scope.launch {
                                    try {
                                        val r = Api.postOk("/api/near/receive/resume")
                                        task = r.objOf("task") ?: task
                                        KeepAliveService.syncNode(appCtx)
                                    } catch (e: Exception) {
                                        error = e.message
                                    } finally { busy = false }
                                }
                            }
                            GlassButton(t("取消", "Cancel"), modifier = Modifier.weight(1f), danger = true, enabled = !busy) {
                                busy = true
                                scope.launch {
                                    try {
                                        val r = Api.postOk("/api/near/receive/cancel")
                                        task = r.objOf("task") ?: task
                                        KeepAliveService.syncNode(appCtx)
                                    } catch (e: Exception) {
                                        error = e.message
                                    } finally { busy = false }
                                }
                            }
                        }
                        else -> {
                            if (cur.optBoolean("hasFailed", false)) {
                                GlassButton(t("重试失败项", "Retry failed"), modifier = Modifier.weight(1f), primary = true, enabled = !busy) {
                                    busy = true
                                    error = null
                                    scope.launch {
                                        try {
                                            val r = Api.postOk("/api/near/receive/retry")
                                            task = r.objOf("task") ?: task
                                            KeepAliveService.syncNode(appCtx)
                                        } catch (e: Exception) {
                                            error = e.message
                                        } finally { busy = false }
                                    }
                                }
                            }
                            GlassButton(t("继续收其他文件", "Scan another"), modifier = Modifier.weight(1f), primary = !cur.optBoolean("hasFailed", false)) {
                                resetToScan()
                            }
                        }
                    }
                }
                error?.let {
                    Spacer(Modifier.height(6.dp))
                    Text("✘ $it", color = Glass.Danger, fontSize = 11.sp)
                }
            }

            probe != null -> {
                val s = probe!!
                GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(18.dp)) {
                    Text(t("发现发送端", "Sender found"), color = Glass.Ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
                    Spacer(Modifier.height(4.dp))
                    Text(s.str("deviceName") + " · " + s.str("host") + ":" + s.intOf("port"), color = Glass.InkFaint, fontSize = 11.sp)
                    Spacer(Modifier.height(10.dp))
                    val files = s.arrOf("files")
                    if (files != null) {
                        for (i in 0 until files.length()) {
                            val f = files.optJSONObject(i) ?: continue
                            Row(Modifier.fillMaxWidth().padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                                Text(f.str("name"), color = Glass.Ink, fontSize = 12.sp, modifier = Modifier.weight(1f), maxLines = 2)
                                Spacer(Modifier.width(8.dp))
                                Text(humanSize(f.optLong("size", 0L)), color = Glass.InkFaint, fontSize = 11.sp)
                            }
                        }
                    }
                    Spacer(Modifier.height(8.dp))
                    Text(
                        t("共 ${files?.length() ?: 0} 项 · ${humanSize(s.optLong("totalBytes", 0L))}", "${files?.length() ?: 0} files · ${humanSize(s.optLong("totalBytes", 0L))}"),
                        color = Glass.InkDim, fontSize = 12.sp,
                    )
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    GlassButton(t("开始接收", "Start receiving"), modifier = Modifier.weight(1f), primary = true, enabled = !busy) { startReceive() }
                    GlassButton(t("重新扫码", "Scan again"), modifier = Modifier.weight(1f), enabled = !busy) {
                        probe = null; qr = ""; error = null; scanning = true
                    }
                }
                error?.let {
                    Text("✘ $it", color = Glass.Danger, fontSize = 11.sp)
                }
            }

            scanning -> {
                if (cameraGranted) {
                    GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(12.dp)) {
                        Box(Modifier.fillMaxWidth().height(320.dp).clip(RoundedCornerShape(20.dp)).background(Color.Black)) {
                            CameraScanner(enabled = scanning, onQr = { text -> beginProbe(text) }, onError = { msg ->
                                error = t("相机启动失败：", "Camera failed: ") + msg
                            })
                            if (busy) {
                                Box(Modifier.fillMaxSize().background(Color(0x88000000)), contentAlignment = Alignment.Center) {
                                    Text(t("正在连接发送端…", "Connecting to sender…"), color = Color.White, fontSize = 13.sp)
                                }
                            }
                        }
                        Spacer(Modifier.height(10.dp))
                        Text(
                            t("把发送端的二维码放入框内，识别后自动连接", "Point at the sender's QR code — it connects automatically"),
                            color = Glass.InkDim, fontSize = 12.sp,
                        )
                    }
                    error?.let {
                        Spacer(Modifier.height(4.dp))
                        Text("✘ $it", color = Glass.Danger, fontSize = 11.sp)
                    }
                } else {
                    GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(18.dp)) {
                        Text(t("需要相机权限", "Camera permission required"), color = Glass.Ink, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                        Spacer(Modifier.height(6.dp))
                        Text(t("只在本机解码二维码，不会拍照或上传画面。", "QR decoding happens on-device; nothing is photographed or uploaded."), color = Glass.InkDim, fontSize = 12.sp)
                        Spacer(Modifier.height(10.dp))
                        GlassButton(t("授予相机权限", "Grant camera permission"), modifier = Modifier.fillMaxWidth(), primary = true) {
                            cameraLauncher.launch(Manifest.permission.CAMERA)
                        }
                        Spacer(Modifier.height(8.dp))
                        GlassButton(t("打开系统设置", "Open system settings"), modifier = Modifier.fillMaxWidth()) {
                            try {
                                val it = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + ctx.packageName))
                                it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                                ctx.startActivity(it)
                            } catch (_: Throwable) { }
                        }
                    }
                }
            }

            else -> {
                GlassHint(t("准备扫码…", "Ready to scan…"), Modifier.fillMaxWidth())
            }
        }
    }
}

@Composable
private fun CameraScanner(enabled: Boolean, onQr: (String) -> Unit, onError: (String) -> Unit) {
    val ctx = LocalContext.current
    val owner = ctx as? LifecycleOwner ?: return
    val previewView = remember {
        PreviewView(ctx).apply {
            scaleType = PreviewView.ScaleType.FILL_CENTER
            implementationMode = PreviewView.ImplementationMode.COMPATIBLE
        }
    }
    val executor = remember { Executors.newSingleThreadExecutor() }

    DisposableEffect(enabled, owner) {
        var provider: ProcessCameraProvider? = null
        val active = AtomicBoolean(true)
        if (enabled) {
            try {
                val future = ProcessCameraProvider.getInstance(ctx)
                future.addListener({
                    if (!active.get()) return@addListener
                    try {
                        val p = future.get()
                        provider = p
                        val preview = Preview.Builder().build().also { it.setSurfaceProvider(previewView.surfaceProvider) }
                        val analysis = ImageAnalysis.Builder()
                            .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                            .build()
                        val analyzer = QrAnalyzer { text ->
                            if (active.compareAndSet(true, false)) {
                                android.os.Handler(android.os.Looper.getMainLooper()).post { onQr(text) }
                            }
                        }
                        analysis.setAnalyzer(executor, analyzer)
                        p.unbindAll()
                        p.bindToLifecycle(owner, CameraSelector.DEFAULT_BACK_CAMERA, preview, analysis)
                    } catch (t: Throwable) {
                        onError(t.message ?: t.javaClass.simpleName)
                    }
                }, ContextCompat.getMainExecutor(ctx))
            } catch (t: Throwable) {
                onError(t.message ?: t.javaClass.simpleName)
            }
        }
        onDispose {
            active.set(false)
            try { provider?.unbindAll() } catch (_: Throwable) { }
        }
    }

    DisposableEffect(Unit) {
        onDispose {
            try { executor.shutdown() } catch (_: Throwable) { }
        }
    }

    AndroidView(
        factory = { previewView },
        modifier = Modifier.fillMaxSize(),
    )
}

/** CameraX 分析器：取 Y 平面转成灰度图，按旋转角摆正后交给 ZXing 解 QR */
private class QrAnalyzer(private val onFound: (String) -> Unit) : ImageAnalysis.Analyzer {
    private val reader = MultiFormatReader()
    private val hints: Map<DecodeHintType, Any> = mapOf(
        DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE),
        DecodeHintType.TRY_HARDER to Boolean.TRUE,
        DecodeHintType.CHARACTER_SET to "UTF-8",
    )
    private var lastDecodeAt = 0L

    override fun analyze(image: ImageProxy) {
        try {
            val now = System.currentTimeMillis()
            if (now - lastDecodeAt < 150) return
            lastDecodeAt = now
            val text = decode(image) ?: return
            onFound(text)
        } catch (_: Throwable) {
            // 解码失败/帧不完整直接丢帧，下一帧继续
        } finally {
            image.close()
        }
    }

    private fun decode(image: ImageProxy): String? {
        val plane = image.planes.firstOrNull() ?: return null
        val w = image.width
        val h = image.height
        if (w <= 0 || h <= 0) return null
        val rowStride = plane.rowStride
        val buffer = plane.buffer.duplicate()
        val bytes = ByteArray(w * h)
        for (row in 0 until h) {
            val start = row * rowStride
            if (start + w > buffer.limit()) break
            buffer.position(start)
            buffer.get(bytes, row * w, w)
        }
        val rot = image.imageInfo.rotationDegrees
        val out: ByteArray
        val rw: Int
        val rh: Int
        when (rot) {
            90 -> {
                rw = h; rh = w
                out = ByteArray(rw * rh)
                for (y in 0 until h) {
                    for (x in 0 until w) {
                        out[x * rw + (h - 1 - y)] = bytes[y * w + x]
                    }
                }
            }
            180 -> {
                rw = w; rh = h
                out = ByteArray(rw * rh)
                for (y in 0 until h) {
                    for (x in 0 until w) {
                        out[(h - 1 - y) * w + (w - 1 - x)] = bytes[y * w + x]
                    }
                }
            }
            270 -> {
                rw = h; rh = w
                out = ByteArray(rw * rh)
                for (y in 0 until h) {
                    for (x in 0 until w) {
                        out[(w - 1 - x) * h + y] = bytes[y * w + x]
                    }
                }
            }
            else -> {
                rw = w; rh = h
                out = bytes
            }
        }
        val source = PlanarYUVLuminanceSource(out, rw, rh, 0, 0, rw, rh, false)
        val bitmap = BinaryBitmap(HybridBinarizer(source))
        return try {
            reader.decode(bitmap, hints).text
        } catch (_: Throwable) {
            null
        }
    }
}
