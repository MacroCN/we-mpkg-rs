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
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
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
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalConfiguration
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
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 附近分享悬浮弹窗：配对弹窗（展示本机二维码 / 扫描对方 / 管理已配对设备）或
 * 发送弹窗（选择已配对设备后通知接收）。传输过程统一在「任务」页显示，传输记录在「成品库」显示。
 * 关闭弹窗不会停止后台配对服务，也不会停止已经开始的发送会话。
 */
@Composable
fun NearSharePopup(mode: String, sendNames: List<String>, onClose: () -> Unit) {
    val ctx = LocalContext.current
    var netGranted by remember { mutableStateOf(Native.get()?.hasLocalNetworkPermission() ?: true) }
    val appear = remember(mode) { Animatable(0f) }
    LaunchedEffect(mode) { appear.animateTo(1f, tween(200)) }
    DisposableEffect(Unit) {
        Native.onLocalNetwork = { granted -> netGranted = granted }
        onDispose { Native.onLocalNetwork = null }
    }

    val shape = RoundedCornerShape(26.dp)
    Box(Modifier.fillMaxSize()) {
        Box(
            Modifier
                .fillMaxSize()
                .graphicsLayer { alpha = appear.value }
                .background(if (Glass.dark) Color(0x99000000) else Color(0x66000000))
                .pointerInput(mode) { detectTapGestures { onClose() } },
        )
        val foldInfo = LocalFoldInfo.current
        val windowWidthDp = LocalConfiguration.current.screenWidthDp.toFloat()
        val foldPane = foldInfo.hasVerticalHinge &&
            windowWidthDp >= UiLayoutPolicy.NAV_FOLD_GUTTER_MIN_WIDTH_DP
        BoxWithConstraints(
            Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing),
            contentAlignment = if (foldPane) Alignment.CenterStart else Alignment.Center,
        ) {
            val cardW = UiLayoutPolicy.overlayCardWidthDp(
                maxWidth.value,
                560f,
                0.94f,
                foldInfo.hasVerticalHinge,
                foldInfo.hingeWidthDp,
            ).dp
            val cardH = minOf(maxHeight * 0.88f, 820.dp)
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
                    .border(1.dp, if (Glass.dark) Color(0x33FFFFFF) else Color(0x14000000), shape),
            ) {
                Column(Modifier.fillMaxSize()) {
                    Row(
                        Modifier.fillMaxWidth().padding(start = 18.dp, end = 14.dp, top = 14.dp, bottom = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(Modifier.weight(1f)) {
                            Text(
                                if (mode == "send") t("发送给已配对设备", "Send to paired device") else t("附近设备", "Nearby devices"),
                                color = Glass.Ink, fontSize = 19.sp, fontWeight = FontWeight.Bold,
                            )
                            Text(
                                if (mode == "send") {
                                    t("选择已配对设备；同一 Wi-Fi/热点下会自动更新对方地址，无需重新配对", "Pick a paired device; its address is rediscovered automatically on the same Wi-Fi/hotspot")
                                } else {
                                    t("二维码用于配对；关闭弹窗后配对服务仍在后台运行，IP 变化会自动重新发现", "QR is for pairing; the service stays in the background and rediscovers changed IPs")
                                },
                                color = Glass.InkFaint, fontSize = 10.5.sp, lineHeight = 15.sp,
                            )
                        }
                        Spacer(Modifier.width(8.dp))
                        GlassButton(t("关闭", "Close")) { onClose() }
                    }
                    Box(Modifier.fillMaxWidth().weight(1f)) {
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
        }
    }
}

@Composable
private fun LocalNetworkGate(ctx: android.content.Context) {
    Column(
        Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(16.dp),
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

internal fun parseJsonObjects(arr: JSONArray?): List<JSONObject> =
    if (arr == null) emptyList() else (0 until arr.length()).mapNotNull { arr.optJSONObject(it) }

private fun parseDevices(root: JSONObject?): List<JSONObject> = parseJsonObjects(root?.arrOf("devices"))

private fun stationPairedSig(station: JSONObject?): String =
    parseJsonObjects(station?.arrOf("paired")).joinToString(",") { it.str("id") + ":" + it.str("name") }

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
    var removingId by remember { mutableStateOf("") }
    var unpairingId by remember { mutableStateOf("") }
    var pairedSig by remember { mutableStateOf("") }

    LaunchedEffect(startTick) {
        loading = true
        error = null
        devices = loadPairedDevices()
        try {
            val body = JSONObject().put("deviceName", android.os.Build.MODEL ?: "Android")
            val r = Api.postOk("/api/near/pair/start", body)
            station = r.objOf("station")
            pairedSig = stationPairedSig(station)
            KeepAliveService.syncNode(appCtx)
        } catch (c: CancellationException) {
            throw c
        } catch (e: Exception) {
            error = e.message ?: t("启动配对服务失败", "Failed to start pairing service")
        } finally {
            loading = false
        }
    }

    // 只轮询配对服务状态；关闭弹窗不会停止后台配对服务。对方扫码/解除配对后自动刷新已配对列表。
    LaunchedEffect(startTick) {
        while (isActive) {
            delay(1200)
            val st = runCatching { Api.get("/api/near/pair/status").objOf("station") }.getOrNull() ?: continue
            val sig = stationPairedSig(st)
            if (sig != pairedSig) {
                pairedSig = sig
                devices = loadPairedDevices()
            }
            station = st
        }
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
                val prefix = if (r.optBoolean("bidirectional", false)) {
                    t("已双向配对：", "Paired both ways: ")
                } else {
                    t("已配对：", "Paired: ")
                }
                Toast.makeText(appCtx, prefix + (dev?.str("name") ?: ""), Toast.LENGTH_SHORT).show()
                devices = loadPairedDevices()
                val st = runCatching { Api.get("/api/near/pair/status").objOf("station") }.getOrNull()
                if (st != null) {
                    station = st
                    pairedSig = stationPairedSig(st)
                }
                showScanner = false
                // 双向配对后本机也会信任对方来发送：同步拉起后台待接收保活
                KeepAliveService.syncNode(appCtx)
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
        if (removingId.isNotBlank()) return
        removingId = id
        scope.launch {
            try {
                Api.postOk("/api/near/paired/remove", JSONObject().put("id", id))
                devices = loadPairedDevices()
                val st = runCatching { Api.get("/api/near/pair/status").objOf("station") }.getOrNull()
                if (st != null) {
                    station = st
                    pairedSig = stationPairedSig(st)
                }
                KeepAliveService.syncNode(appCtx)
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                val msg = e.message ?: t("断开失败", "Disconnect failed")
                Toast.makeText(appCtx, msg, Toast.LENGTH_SHORT).show()
            } finally {
                removingId = ""
            }
        }
    }

    fun unpairTrusted(id: String) {
        if (unpairingId.isNotBlank()) return
        unpairingId = id
        scope.launch {
            try {
                Api.postOk("/api/near/pair/unpair", JSONObject().put("id", id))
                devices = loadPairedDevices()
                val st = runCatching { Api.get("/api/near/pair/status").objOf("station") }.getOrNull()
                if (st != null) {
                    station = st
                    pairedSig = stationPairedSig(st)
                }
                KeepAliveService.syncNode(appCtx)
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                Toast.makeText(appCtx, e.message ?: t("断开失败", "Disconnect failed"), Toast.LENGTH_SHORT).show()
            } finally {
                unpairingId = ""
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
                        t("配对服务在后台保持运行；收到的文件只会保存到「成品库」，不会自动打开壁纸引擎", "Pairing stays active in the background; received files are only saved to Library, not auto-imported"),
                        color = Glass.InkFaint, fontSize = 10.sp, lineHeight = 15.sp,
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

        GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
            Text(t("已配对设备", "Paired devices"), color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
            Spacer(Modifier.height(8.dp))
            if (devices.isEmpty()) {
                Text(
                    t("还没有。让对方扫描上方二维码，或扫描对方设备的配对二维码，配对后会出现在这里。", "None yet. Let the other device scan the QR above, or scan the other device's pairing QR to pair."),
                    color = Glass.InkDim, fontSize = 12.sp,
                )
            } else {
                for (d in devices) {
                    val id = d.str("id")
                    Row(Modifier.fillMaxWidth().padding(vertical = 5.dp), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text(d.str("name"), color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
                            Text(d.str("host") + ":" + d.intOf("port"), color = Glass.InkFaint, fontSize = 10.sp)
                        }
                        Spacer(Modifier.width(8.dp))
                        GlassButton(
                            if (removingId == id) t("断开中…", "Disconnecting…") else t("断开配对", "Disconnect"),
                            danger = true,
                            enabled = removingId.isBlank() || removingId == id,
                        ) { removeDevice(id) }
                    }
                }
            }
        }

        // 双向配对的设备已在上面的已配对列表里展示，这里只保留旧版单向配对留下的“仅允许发往本机”设备
        val pairedIds = devices.map { it.str("id") }.toSet()
        val authorized = parseJsonObjects(station?.arrOf("paired")).filter { it.str("id") !in pairedIds }
        if (authorized.isNotEmpty()) {
            GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
                Text(t("已授权向本机发送", "Allowed to send to this device"), color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                Spacer(Modifier.height(6.dp))
                for (d in authorized) {
                    val id = d.str("id")
                    Row(Modifier.fillMaxWidth().padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            d.str("name"),
                            color = Glass.InkDim, fontSize = 12.sp, modifier = Modifier.weight(1f), maxLines = 1,
                        )
                        Spacer(Modifier.width(8.dp))
                        GlassButton(
                            if (unpairingId == id) t("断开中…", "Disconnecting…") else t("断开", "Disconnect"),
                            danger = true,
                            enabled = unpairingId.isBlank() || unpairingId == id,
                        ) { unpairTrusted(id) }
                    }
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
    var sendBusy by remember { mutableStateOf(false) }
    var sendDeviceId by remember { mutableStateOf("") }
    var removingId by remember { mutableStateOf("") }

    LaunchedEffect(Unit) {
        devices = loadPairedDevices()
        loading = false
        if (devices.isEmpty()) showScanner = true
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
                val prefix = if (r.optBoolean("bidirectional", false)) {
                    t("已双向配对：", "Paired both ways: ")
                } else {
                    t("已配对：", "Paired: ")
                }
                Toast.makeText(appCtx, prefix + (dev?.str("name") ?: ""), Toast.LENGTH_SHORT).show()
                devices = loadPairedDevices()
                // 双向配对后本机开始监听对方来发：同步拉起后台待接收保活
                KeepAliveService.syncNode(appCtx)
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
        if (removingId.isNotBlank()) return
        removingId = id
        scope.launch {
            try {
                Api.postOk("/api/near/paired/remove", JSONObject().put("id", id))
                devices = loadPairedDevices()
                KeepAliveService.syncNode(appCtx)
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                Toast.makeText(appCtx, e.message ?: t("断开失败", "Disconnect failed"), Toast.LENGTH_SHORT).show()
            } finally {
                removingId = ""
            }
        }
    }

    fun startSend(device: JSONObject) {
        if (sendBusy) return
        sendBusy = true
        sendDeviceId = device.str("id")
        error = null
        val lease = KeepAliveService.hold(appCtx, "near-send")
        scope.launch {
            try {
                val body = JSONObject()
                    .put("deviceId", device.str("id"))
                    .put("names", JSONArray(names))
                    .put("deviceName", android.os.Build.MODEL ?: "Android")
                Api.postOk("/api/near/send", body)
                KeepAliveService.syncNode(appCtx)
                Toast.makeText(
                    appCtx,
                    t("已通知对方接收，传输进度见「任务」页", "Receiver notified — check progress in Jobs"),
                    Toast.LENGTH_SHORT,
                ).show()
                // 关闭弹窗并跳到任务页；发送会话在后台继续，关闭弹窗不会停止
                GlassBridge.closeNear()
                GlassBridge.requestedTab = 2
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                error = e.message ?: t("发送失败", "Send failed")
                devices = loadPairedDevices()
            } finally {
                KeepAliveService.release(lease)
                sendBusy = false
                sendDeviceId = ""
            }
        }
    }

    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 20.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
            Text(t("待发送（${names.size} 项）", "To send (${names.size})"), color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
            Spacer(Modifier.height(6.dp))
            Text(names.joinToString(t("、", ", ")), color = Glass.InkDim, fontSize = 11.sp, maxLines = 4)
        }

        if (loading) {
            GlassHint(t("正在读取已配对设备…", "Loading paired devices…"), Modifier.fillMaxWidth())
        } else {
            if (devices.isEmpty()) {
                GlassHint(t("还没有已配对设备。让对方扫码配对，或扫描对方设备展示的配对二维码。", "No paired devices yet. Let the other device scan your QR, or scan the pairing QR shown on the other device."), Modifier.fillMaxWidth())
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
                    Spacer(Modifier.height(4.dp))
                    Text(
                        t("同一 Wi-Fi/热点下会自动寻找对方的新地址，无需重新配对", "On the same Wi-Fi/hotspot, a changed address is found automatically without re-pairing"),
                        color = Glass.InkFaint, fontSize = 10.sp,
                    )
                    Spacer(Modifier.height(8.dp))
                    for (d in devices) {
                        val id = d.str("id")
                        Row(Modifier.fillMaxWidth().padding(vertical = 5.dp), verticalAlignment = Alignment.CenterVertically) {
                            Column(Modifier.weight(1f)) {
                                Text(d.str("name"), color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
                                Text(d.str("host") + ":" + d.intOf("port"), color = Glass.InkFaint, fontSize = 10.sp)
                                if (!d.optBoolean("networkCompatible", true)) {
                                    Spacer(Modifier.height(2.dp))
                                    Text(
                                        t("当前手机网络与已配对设备不在同一 Wi-Fi/热点，请先切回同一网络", "Phone and paired device are on different Wi-Fi/hotspot networks — switch to the same network first"),
                                        color = Glass.Danger, fontSize = 10.sp,
                                    )
                                }
                            }
                            Spacer(Modifier.width(8.dp))
                            GlassButton(
                                if (sendBusy && sendDeviceId == id) t("发送中…", "Sending…") else t("发送", "Send"),
                                primary = true,
                                enabled = !sendBusy && removingId.isBlank(),
                            ) { startSend(d) }
                            Spacer(Modifier.width(6.dp))
                            GlassButton(
                                t("断开", "Disconnect"),
                                danger = true,
                                enabled = !sendBusy && (removingId.isBlank() || removingId == id),
                            ) { removeDevice(id) }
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
