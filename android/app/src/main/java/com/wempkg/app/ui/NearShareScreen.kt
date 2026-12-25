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
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/** 后台收尾：离开页面时停掉发送会话或配对服务（即使界面协程被取消也能发出请求） */
private object NearShareBg {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    fun stopSend(appCtx: android.content.Context) {
        scope.launch {
            runCatching { Api.post("/api/near/stop") }
            // 兜底：如果 start/send 请求在离开瞬间才完成，稍后再停一次，避免会话残留
            delay(900)
            runCatching {
                val st = Api.get("/api/near/status")
                if (st.optBoolean("active", false)) Api.post("/api/near/stop")
            }
            runCatching { KeepAliveService.syncNode(appCtx) }
        }
    }

    fun stopStation(appCtx: android.content.Context) {
        scope.launch {
            runCatching { Api.post("/api/near/pair/stop") }
            delay(900)
            runCatching {
                val st = Api.get("/api/near/pair/status")
                if (st.optBoolean("active", false)) Api.post("/api/near/pair/stop")
            }
            runCatching { KeepAliveService.syncNode(appCtx) }
        }
    }
}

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
                        if (mode == "send") t("发送给已配对设备", "Send to paired device") else t("附近设备", "Nearby devices"),
                        color = Glass.Ink, fontSize = 22.sp, fontWeight = FontWeight.Bold,
                    )
                    Text(
                        if (mode == "send") {
                            t("选择已配对的车机等设备，同一 Wi-Fi/热点下直传", "Pick a paired device — same Wi-Fi/hotspot, direct transfer")
                        } else {
                            t("二维码用于配对：对方扫码加入已配对列表，之后可直接发送", "QR is for pairing: scan once, then send from the paired list")
                        },
                        color = Glass.InkFaint, fontSize = 11.sp,
                    )
                }
            }
            if (!netGranted) {
                LocalNetworkGate(ctx)
            } else if (mode == "send") {
                SendToPairedPane(sendNames)
            } else {
                NearbyDevicesPane()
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
                t("Android 17 起访问局域网地址需要本地网络权限。授权后才能展示配对二维码或连接已配对设备，画面与文件都不会上传到互联网。",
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

private fun parseJsonObjects(arr: JSONArray?): List<JSONObject> =
    if (arr == null) emptyList() else (0 until arr.length()).mapNotNull { arr.optJSONObject(it) }

private fun parseDevices(root: JSONObject?): List<JSONObject> = parseJsonObjects(root?.arrOf("devices"))

private suspend fun loadPairedDevices(): List<JSONObject> {
    return try {
        parseDevices(Api.get("/api/near/paired"))
    } catch (c: CancellationException) {
        throw c
    } catch (_: Exception) {
        emptyList()
    }
}

/** 配对二维码扫描面板：相机权限、扫描与错误处理共用 */
@Composable
private fun PairScannerPanel(
    busy: Boolean,
    error: String?,
    onQr: (String) -> Unit,
    onCancel: () -> Unit,
) {
    val ctx = LocalContext.current
    var cameraGranted by remember {
        mutableStateOf(ContextCompat.checkSelfPermission(ctx, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED)
    }
    var camError by remember { mutableStateOf<String?>(null) }
    val cameraLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        cameraGranted = granted
    }
    LaunchedEffect(Unit) {
        if (!cameraGranted) cameraLauncher.launch(Manifest.permission.CAMERA)
    }
    if (cameraGranted) {
        GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(12.dp)) {
            Box(Modifier.fillMaxWidth().height(300.dp).clip(RoundedCornerShape(20.dp)).background(Color.Black)) {
                CameraScanner(
                    enabled = !busy,
                    onQr = onQr,
                    onError = { msg -> camError = msg },
                )
                if (busy) {
                    Box(Modifier.fillMaxSize().background(Color(0x88000000)), contentAlignment = Alignment.Center) {
                        Text(t("正在配对…", "Pairing…"), color = Color.White, fontSize = 13.sp)
                    }
                }
            }
            Spacer(Modifier.height(10.dp))
            Text(
                t("把对方设备（例如车机）展示的配对二维码放入框内", "Point at the pairing QR shown on the other device (e.g. car head unit)"),
                color = Glass.InkDim, fontSize = 12.sp,
            )
            if (!camError.isNullOrBlank()) {
                Spacer(Modifier.height(6.dp))
                Text(t("相机启动失败：", "Camera failed: ") + camError, color = Glass.Danger, fontSize = 11.sp)
            }
            if (!error.isNullOrBlank()) {
                Spacer(Modifier.height(6.dp))
                Text("✘ $error", color = Glass.Danger, fontSize = 11.sp)
            }
            Spacer(Modifier.height(10.dp))
            GlassButton(t("取消扫码", "Cancel scan"), modifier = Modifier.fillMaxWidth(), enabled = !busy) { onCancel() }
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
            GlassButton(t("取消", "Cancel"), modifier = Modifier.fillMaxWidth()) { onCancel() }
        }
    }
}

@Composable
private fun IncomingTaskCard(
    task: JSONObject,
    importNote: String,
    busy: Boolean,
    onPause: () -> Unit,
    onResume: () -> Unit,
    onCancel: () -> Unit,
    onRetry: () -> Unit,
    onClear: () -> Unit,
) {
    val state = task.str("state")
    val total = task.optLong("totalBytes", 0L)
    val done = task.optLong("doneBytes", 0L)
    val pct = task.intOf("percent").coerceIn(0, 100)
    val speed = task.optLong("speed", 0L)
    val eta = task.intOf("eta")
    GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(18.dp)) {
        Text(
            when (state) {
                "receiving" -> t("正在接收…", "Receiving…")
                "paused" -> t("已暂停", "Paused")
                "done" -> if (task.optBoolean("hasFailed", false)) t("部分文件接收失败", "Some files failed") else t("接收完成", "Receive complete")
                "failed" -> t("接收失败", "Receive failed")
                "cancelled" -> t("已取消", "Cancelled")
                else -> state
            },
            color = Glass.Ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold,
        )
        Spacer(Modifier.height(4.dp))
        Text(
            t("来自：", "From: ") + task.str("senderName") + " · " + task.str("host") + ":" + task.intOf("port"),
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
        if (task.str("error").isNotBlank()) {
            Spacer(Modifier.height(6.dp))
            Text("✘ " + task.str("error"), color = Glass.Danger, fontSize = 11.sp)
        }
        if (importNote.isNotBlank()) {
            Spacer(Modifier.height(6.dp))
            Text(importNote, color = Glass.InkDim, fontSize = 11.sp)
        }

        val files = task.arrOf("files")
        if (files != null) {
            Spacer(Modifier.height(10.dp))
            for (i in 0 until files.length()) {
                val f = files.optJSONObject(i) ?: continue
                val fs = f.str("status")
                val fTotal = f.optLong("total", 0L)
                val fDone = f.optLong("done", 0L)
                val fpct = if (fTotal > 0) ((fDone * 100) / fTotal).toInt().coerceIn(0, 100) else 0
                Column(Modifier.fillMaxWidth().padding(vertical = 4.dp)) {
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

        Spacer(Modifier.height(10.dp))
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            when (state) {
                "receiving" -> {
                    GlassButton(t("暂停", "Pause"), modifier = Modifier.weight(1f), enabled = !busy, onClick = onPause)
                    GlassButton(t("取消", "Cancel"), modifier = Modifier.weight(1f), danger = true, enabled = !busy, onClick = onCancel)
                }
                "paused" -> {
                    GlassButton(t("继续", "Resume"), modifier = Modifier.weight(1f), primary = true, enabled = !busy, onClick = onResume)
                    GlassButton(t("取消", "Cancel"), modifier = Modifier.weight(1f), danger = true, enabled = !busy, onClick = onCancel)
                }
                else -> {
                    if (task.optBoolean("hasFailed", false)) {
                        GlassButton(t("重试失败项", "Retry failed"), modifier = Modifier.weight(1f), primary = true, enabled = !busy, onClick = onRetry)
                    }
                    GlassButton(t("清除记录", "Clear"), modifier = Modifier.weight(1f), enabled = !busy, onClick = onClear)
                }
            }
        }
    }
}

@Composable
private fun NearbyDevicesPane() {
    val appCtx = LocalContext.current.applicationContext
    val scope = rememberCoroutineScope()
    var loading by remember { mutableStateOf(true) }
    var station by remember { mutableStateOf<JSONObject?>(null) }
    var devices by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var error by remember { mutableStateOf<String?>(null) }
    var startTick by remember { mutableStateOf(0) }
    var showScanner by remember { mutableStateOf(false) }
    var scanBusy by remember { mutableStateOf(false) }
    var scanError by remember { mutableStateOf<String?>(null) }
    var receiverTask by remember { mutableStateOf<JSONObject?>(null) }
    var dismissedTaskId by remember { mutableStateOf("") }
    var importNote by remember { mutableStateOf("") }
    var importedFor by remember { mutableStateOf("") }
    var recvBusy by remember { mutableStateOf(false) }

    LaunchedEffect(startTick) {
        loading = true
        error = null
        devices = loadPairedDevices()
        try {
            val body = JSONObject().put("deviceName", android.os.Build.MODEL ?: "Android")
            val r = Api.postOk("/api/near/pair/start", body)
            station = r.objOf("station")
            KeepAliveService.syncNode(appCtx)
        } catch (c: CancellationException) {
            throw c
        } catch (e: Exception) {
            error = e.message ?: t("启动配对服务失败", "Failed to start pairing service")
        } finally {
            loading = false
        }
    }

    // 轮询配对服务状态（包含已授权发送到本机的设备）与后台接收进度
    LaunchedEffect(startTick) {
        while (isActive) {
            delay(800)
            val st = runCatching { Api.get("/api/near/pair/status").objOf("station") }.getOrNull()
            if (st != null) station = st
            val snap = runCatching { Api.get("/api/near/receive") }.getOrNull()
            val task = snap?.objOf("task")
            if (task != null) {
                val id = task.str("id")
                val active = snap?.optBoolean("active", false) == true
                if (id.isNotBlank() && id != dismissedTaskId) {
                    val sameTask = receiverTask?.str("id") == id
                    val sameState = receiverTask?.str("state") == task.str("state")
                    if (active || !sameTask || !sameState) receiverTask = task
                }
            }
        }
    }

    DisposableEffect(Unit) {
        onDispose { NearShareBg.stopStation(appCtx) }
    }

    // 完成后自动导入第一个 .mpkg 到壁纸引擎
    LaunchedEffect(receiverTask?.str("id"), receiverTask?.str("state")) {
        val current = receiverTask ?: return@LaunchedEffect
        if (current.str("state") != "done") return@LaunchedEffect
        if (importedFor == current.str("id")) return@LaunchedEffect
        importedFor = current.str("id")
        val dir = runCatching { Api.get("/api/settings").str("outputDir") }.getOrDefault("")
        val arr = current.arrOf("files") ?: return@LaunchedEffect
        val firstMpkg = (0 until arr.length()).mapNotNull { arr.optJSONObject(it) }.firstOrNull {
            it.str("status") == "done" && it.str("savedName").endsWith(".mpkg")
        } ?: return@LaunchedEffect
        val path = if (dir.isBlank()) firstMpkg.str("savedName") else dir.trimEnd('/') + "/" + firstMpkg.str("savedName")
        val msg = Native.get()?.openMpkg(path).orEmpty()
        importNote = msg
        if (msg.isNotBlank()) Toast.makeText(appCtx, msg, Toast.LENGTH_SHORT).show()
    }

    fun beginPair(text: String) {
        if (scanBusy) return
        scanBusy = true
        scanError = null
        scope.launch {
            try {
                val body = JSONObject().put("qr", text).put("deviceName", android.os.Build.MODEL ?: "Android")
                val r = Api.postOk("/api/near/pair", body)
                val dev = r.objOf("device")
                Toast.makeText(
                    appCtx,
                    t("已配对：", "Paired: ") + (dev?.str("name") ?: ""),
                    Toast.LENGTH_SHORT,
                ).show()
                devices = loadPairedDevices()
                showScanner = false
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                scanError = e.message ?: t("配对失败", "Pairing failed")
            } finally {
                scanBusy = false
            }
        }
    }

    fun removeDevice(id: String) {
        scope.launch {
            try {
                Api.postOk("/api/near/paired/remove", JSONObject().put("id", id))
                devices = loadPairedDevices()
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                Toast.makeText(appCtx, e.message ?: t("移除失败", "Remove failed"), Toast.LENGTH_SHORT).show()
            }
        }
    }

    fun postReceive(path: String) {
        recvBusy = true
        scope.launch {
            try {
                val r = Api.postOk(path)
                val task = r.objOf("task")
                if (task != null) receiverTask = task
                KeepAliveService.syncNode(appCtx)
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                Toast.makeText(appCtx, e.message ?: t("操作失败", "Action failed"), Toast.LENGTH_SHORT).show()
            } finally {
                recvBusy = false
            }
        }
    }

    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 20.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (loading && station == null) {
            GlassHint(t("正在启动配对服务…", "Starting pairing service…"), Modifier.fillMaxWidth())
        } else if (station == null) {
            GlassHint("✘ " + (error ?: t("启动配对服务失败", "Failed to start pairing service")), Modifier.fillMaxWidth()) {
                GlassButton(t("重试", "Retry"), primary = true) { startTick++ }
            }
        } else {
            val s = station!!
            GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(18.dp)) {
                Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
                    QrImage(
                        s.str("qr"),
                        size = 220.dp,
                        description = t("附近设备配对二维码", "Nearby pairing QR code"),
                    )
                    Spacer(Modifier.height(12.dp))
                    Text(
                        t("让手机扫描此二维码完成配对", "Scan this QR code with the phone to pair"),
                        color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold,
                    )
                    Spacer(Modifier.height(4.dp))
                    Text(
                        s.str("deviceName") + " · " + s.str("host") + ":" + s.intOf("port"),
                        color = Glass.InkFaint, fontSize = 11.sp,
                    )
                    Spacer(Modifier.height(4.dp))
                    Text(
                        t("二维码只用于配对；离开本页会关闭配对服务", "QR is only for pairing; leaving this page closes the pairing service"),
                        color = Glass.InkFaint, fontSize = 10.sp,
                    )
                }
            }

            if (!showScanner) {
                GlassButton(
                    t("扫码配对其他设备", "Scan to pair another device"),
                    modifier = Modifier.fillMaxWidth(),
                    primary = true,
                ) {
                    scanError = null
                    scanBusy = false
                    showScanner = true
                }
            } else {
                PairScannerPanel(
                    busy = scanBusy,
                    error = scanError,
                    onQr = { text -> beginPair(text) },
                    onCancel = { showScanner = false; scanError = null; scanBusy = false },
                )
            }
        }

        receiverTask?.let { task ->
            IncomingTaskCard(
                task = task,
                importNote = importNote,
                busy = recvBusy,
                onPause = { postReceive("/api/near/receive/pause") },
                onResume = { postReceive("/api/near/receive/resume") },
                onCancel = { postReceive("/api/near/receive/cancel") },
                onRetry = { postReceive("/api/near/receive/retry") },
                onClear = {
                    dismissedTaskId = task.str("id")
                    receiverTask = null
                    importNote = ""
                },
            )
        }

        GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
            Text(t("已配对设备（本机可发送）", "Paired devices (this device can send)"), color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
            Spacer(Modifier.height(8.dp))
            if (devices.isEmpty()) {
                Text(
                    t("还没有。扫描车机等设备的配对二维码，配对后会出现在这里。", "None yet. Scan a car head unit's pairing QR to add it here."),
                    color = Glass.InkDim, fontSize = 12.sp,
                )
            } else {
                for (d in devices) {
                    Row(Modifier.fillMaxWidth().padding(vertical = 5.dp), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text(d.str("name"), color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
                            Text(d.str("host") + ":" + d.intOf("port"), color = Glass.InkFaint, fontSize = 10.sp)
                        }
                        Spacer(Modifier.width(8.dp))
                        GlassButton(t("移除", "Remove"), danger = true) { removeDevice(d.str("id")) }
                    }
                }
            }
        }

        val authorized = parseJsonObjects(station?.arrOf("paired"))
        if (authorized.isNotEmpty()) {
            GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
                Text(t("已授权向本机发送", "Allowed to send to this device"), color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                Spacer(Modifier.height(6.dp))
                for (d in authorized) {
                    Text(
                        t("手机", "Phone") + " · " + d.str("name"),
                        color = Glass.InkDim, fontSize = 12.sp, modifier = Modifier.padding(vertical = 3.dp),
                    )
                }
            }
        }
    }
}

@Composable
private fun SendToPairedPane(names: List<String>) {
    val appCtx = LocalContext.current.applicationContext
    val scope = rememberCoroutineScope()
    var loading by remember { mutableStateOf(true) }
    var devices by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var error by remember { mutableStateOf<String?>(null) }
    var showScanner by remember { mutableStateOf(false) }
    var scanBusy by remember { mutableStateOf(false) }
    var scanError by remember { mutableStateOf<String?>(null) }
    var sending by remember { mutableStateOf(false) }
    var sendBusy by remember { mutableStateOf(false) }
    var target by remember { mutableStateOf<JSONObject?>(null) }
    var status by remember { mutableStateOf<JSONObject?>(null) }

    LaunchedEffect(Unit) {
        devices = loadPairedDevices()
        loading = false
        if (devices.isEmpty()) showScanner = true
    }

    // 发送中轮询发送端会话进度
    LaunchedEffect(sending) {
        if (!sending) return@LaunchedEffect
        while (isActive) {
            val snap = runCatching { Api.get("/api/near/status") }.getOrNull()
            if (snap != null) {
                status = snap
                val live = snap.objOf("session")
                val liveTarget = live?.objOf("target") ?: snap.objOf("target")
                if (liveTarget != null) target = liveTarget
                if (!snap.optBoolean("active", false)) break
            }
            delay(700)
        }
    }

    DisposableEffect(Unit) {
        onDispose { NearShareBg.stopSend(appCtx) }
    }

    fun beginPair(text: String) {
        if (scanBusy) return
        scanBusy = true
        scanError = null
        scope.launch {
            try {
                val body = JSONObject().put("qr", text).put("deviceName", android.os.Build.MODEL ?: "Android")
                val r = Api.postOk("/api/near/pair", body)
                val dev = r.objOf("device")
                Toast.makeText(
                    appCtx,
                    t("已配对：", "Paired: ") + (dev?.str("name") ?: ""),
                    Toast.LENGTH_SHORT,
                ).show()
                devices = loadPairedDevices()
                showScanner = false
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                scanError = e.message ?: t("配对失败", "Pairing failed")
            } finally {
                scanBusy = false
            }
        }
    }

    fun removeDevice(id: String) {
        scope.launch {
            try {
                Api.postOk("/api/near/paired/remove", JSONObject().put("id", id))
                devices = loadPairedDevices()
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                Toast.makeText(appCtx, e.message ?: t("移除失败", "Remove failed"), Toast.LENGTH_SHORT).show()
            }
        }
    }

    fun startSend(device: JSONObject) {
        if (sendBusy) return
        sendBusy = true
        error = null
        scope.launch {
            try {
                val body = JSONObject()
                    .put("deviceId", device.str("id"))
                    .put("names", JSONArray(names))
                    .put("deviceName", android.os.Build.MODEL ?: "Android")
                val r = Api.postOk("/api/near/send", body)
                status = r
                target = r.objOf("target") ?: device
                sending = true
                showScanner = false
                KeepAliveService.syncNode(appCtx)
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                error = e.message ?: t("发送失败", "Send failed")
            } finally {
                sendBusy = false
            }
        }
    }

    fun stopSendAndReset() {
        if (sendBusy) return
        sendBusy = true
        scope.launch {
            runCatching { Api.post("/api/near/stop") }
            sending = false
            status = null
            target = null
            error = null
            devices = loadPairedDevices()
            KeepAliveService.syncNode(appCtx)
            sendBusy = false
        }
    }

    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 20.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (loading) {
            GlassHint(t("正在读取已配对设备…", "Loading paired devices…"), Modifier.fillMaxWidth())
        } else if (sending) {
            val cur = status?.objOf("session")
            val transfers = cur?.arrOf("transfers")
            val completed = cur?.intOf("completed") ?: 0
            val targetName = target?.str("name").orEmpty().ifBlank { cur?.objOf("target")?.str("name") ?: t("已配对设备", "Paired device") }
            GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(18.dp)) {
                Text(t("发送到：", "Sending to: ") + targetName, color = Glass.Ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
                Spacer(Modifier.height(4.dp))
                Text(
                    t("已通知对方接收，等待对方开始下载…", "Notified the device; waiting for it to start downloading…"),
                    color = Glass.InkFaint, fontSize = 11.sp,
                )
                Spacer(Modifier.height(10.dp))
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
                } else if (completed > 0) {
                    Text(t("对方已完成接收（共 $completed 个）", "Receiver finished ($completed file(s))"), color = Glass.InkDim, fontSize = 12.sp)
                }
                if (transfers == null || transfers.length() == 0) {
                    Spacer(Modifier.height(4.dp))
                    Text(
                        t("若对方无反应，请确认对方设备已打开「附近设备」配对页面且处于同一 Wi-Fi/热点。", "If nothing happens, make sure the other device has the Nearby devices page open on the same Wi-Fi/hotspot."),
                        color = Glass.InkFaint, fontSize = 10.sp, lineHeight = 16.sp,
                    )
                }
            }

            GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
                Text(t("发送内容（${names.size} 项）", "Sending (${names.size})"), color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                Spacer(Modifier.height(8.dp))
                val files = cur?.arrOf("files")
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

            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                GlassButton(t("停止发送", "Stop sending"), modifier = Modifier.weight(1f), danger = true, enabled = !sendBusy) {
                    stopSendAndReset()
                }
                GlassButton(t("返回设备列表", "Back to devices"), modifier = Modifier.weight(1f), enabled = !sendBusy) {
                    stopSendAndReset()
                }
            }
        } else {
            GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
                Text(t("待发送（${names.size} 项）", "To send (${names.size})"), color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                Spacer(Modifier.height(6.dp))
                Text(names.joinToString(t("、", ", ")), color = Glass.InkDim, fontSize = 11.sp, maxLines = 4)
            }

            if (devices.isEmpty()) {
                GlassHint(t("还没有已配对设备。先扫描车机等设备展示的配对二维码。", "No paired devices yet. Scan the pairing QR shown on the car head unit first."), Modifier.fillMaxWidth())
            }

            if (showScanner) {
                PairScannerPanel(
                    busy = scanBusy,
                    error = scanError,
                    onQr = { text -> beginPair(text) },
                    onCancel = { showScanner = false; scanError = null; scanBusy = false },
                )
            } else if (devices.isNotEmpty()) {
                GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
                    Text(t("选择要发送到的设备", "Choose a device"), color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                    Spacer(Modifier.height(8.dp))
                    for (d in devices) {
                        Row(Modifier.fillMaxWidth().padding(vertical = 5.dp), verticalAlignment = Alignment.CenterVertically) {
                            Column(Modifier.weight(1f)) {
                                Text(d.str("name"), color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
                                Text(d.str("host") + ":" + d.intOf("port"), color = Glass.InkFaint, fontSize = 10.sp)
                            }
                            Spacer(Modifier.width(8.dp))
                            GlassButton(t("发送", "Send"), primary = true, enabled = !sendBusy) { startSend(d) }
                            Spacer(Modifier.width(6.dp))
                            GlassButton(t("移除", "Remove"), danger = true, enabled = !sendBusy) { removeDevice(d.str("id")) }
                        }
                    }
                }
                GlassButton(
                    t("扫码配对新设备", "Scan to pair a new device"),
                    modifier = Modifier.fillMaxWidth(),
                    enabled = !sendBusy,
                ) {
                    scanError = null
                    scanBusy = false
                    showScanner = true
                }
            } else if (!showScanner) {
                GlassButton(
                    t("扫码配对设备", "Scan to pair device"),
                    modifier = Modifier.fillMaxWidth(),
                    primary = true,
                ) {
                    scanError = null
                    scanBusy = false
                    showScanner = true
                }
            }

            error?.let {
                Text("✘ $it", color = Glass.Danger, fontSize = 11.sp)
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
        DecodeHintType.TRY_HARDER to true,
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
