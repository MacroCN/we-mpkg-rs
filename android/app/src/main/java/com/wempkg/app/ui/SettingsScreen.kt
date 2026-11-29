package com.wempkg.app.ui

import android.graphics.Bitmap
import android.widget.Toast
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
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
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject

/** 设置：登录（扫码/账号密码/凭据导入）、输出目录、运行环境与更新检查 */
@Composable
fun SettingsScreen(
    currentUrl: String,
    onServerChange: (String) -> Unit,
    themeMode: String = "auto",
    onThemeMode: (String) -> Unit = {},
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    var settings by remember { mutableStateOf<JSONObject?>(null) }
    var login by remember { mutableStateOf<JSONObject?>(null) }
    var loadError by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var mode by remember { mutableStateOf("qr") }
    var qrUrl by remember { mutableStateOf<String?>(null) }
    var account by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var guardCode by remember { mutableStateOf("") }
    var tokenText by remember { mutableStateOf("") }
    var hint by remember { mutableStateOf<String?>(null) }
    var updateMsg by remember { mutableStateOf<String?>(null) }
    val isLocal = currentUrl.contains("127.0.0.1")
    var showRemote by remember { mutableStateOf(!isLocal) }
    var remoteUrl by remember { mutableStateOf(if (isLocal) "" else currentUrl) }
    var remoteToken by remember { mutableStateOf("") }
    var proxyText by remember { mutableStateOf<String?>(null) }
    var proxyMsg by remember { mutableStateOf<String?>(null) }
    var cdnMsg by remember { mutableStateOf<String?>(null) }
    var cdnServers by remember { mutableStateOf<List<Triple<String, String, Int>>>(emptyList()) }
    var cdnTesting by remember { mutableStateOf(false) }

    suspend fun refresh() {
        settings = Api.get("/api/settings")
        login = Api.get("/api/login/status")
        loadError = null
        runCatching {
            val arr = Api.get("/api/cdn/nodes").arrOf("servers")
            cdnServers = if (arr == null) emptyList() else (0 until arr.length()).mapNotNull { i ->
                val o = arr.optJSONObject(i) ?: return@mapNotNull null
                Triple(
                    o.str("host"),
                    if (o.optBoolean("ok", false)) "${o.optInt("latencyMs", 0)} ms" else "✘",
                    if (o.optBoolean("ok", false)) 1 else 0,
                )
            }
        }
    }

    LaunchedEffect(Unit) {
        runCatching { refresh() }.onFailure { loadError = it.message }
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
                hint = "✔ 已登录：" + r.str("accountName").ifEmpty { "未知账号" }
                break
            }
            if (r.str("state") == "failed") {
                hint = "✘ " + r.str("error").ifEmpty { "登录失败" }
                break
            }
        }
    }

    // 系统目录选择器回来：写回服务并刷新
    DisposableEffect(Unit) {
        Native.onOutputDir = { path ->
            scope.launch {
                runCatching { Api.post("/api/settings", JSONObject().put("outputDir", path)) }
                    .onSuccess { hint = "✔ 输出目录已改为 $path"; refresh() }
                    .onFailure { hint = "✘ 写入失败：" + it.message }
            }
        }
        onDispose { Native.onOutputDir = null }
    }

    Column(Modifier.fillMaxSize()) {
        GlassHeader("设置", "3.1.0-beta · Compose") {}
        val d = settings
        if (d == null) {
            GlassHint(loadError ?: "读取中…", Modifier.padding(16.dp)) {
                GlassButton("重试", primary = true) {
                    scope.launch { runCatching { refresh() }.onFailure { loadError = it.message } }
                }
            }
            return@Column
        }
        Column(
            Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 4.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // ---- 运行模式（原启动页的职责收进来）----
            GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
                SectionTitle("运行模式")
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    GlassChoiceChip("本地", isLocal && !showRemote) {
                        showRemote = false
                        if (!isLocal) {
                            Native.get()?.startLocal()
                            onServerChange("http://127.0.0.1:3092")
                        }
                    }
                    GlassChoiceChip("远程", showRemote) { showRemote = true }
                }
                Spacer(Modifier.height(10.dp))
                InfoRow("当前地址", currentUrl)
                if (showRemote) {
                    Spacer(Modifier.height(10.dp))
                    GlassInput(remoteUrl, { remoteUrl = it }, "电脑端地址，如 http://192.168.1.5:3090")
                    Spacer(Modifier.height(8.dp))
                    GlassInput(remoteToken, { remoteToken = it }, "远程访问 token（可留空）", password = true)
                    Spacer(Modifier.height(10.dp))
                    GlassButton("连接远程", primary = true, enabled = remoteUrl.isNotBlank()) {
                        val url = remoteUrl.trim()
                        Native.get()?.startRemote(url, remoteToken.trim())
                        onServerChange(url)
                    }
                } else {
                    Spacer(Modifier.height(6.dp))
                    Text("本地模式：手机自己跑 Node + 打包引擎；要连电脑就在上面切「远程」。", color = Glass.InkFaint, fontSize = 11.sp)
                }
            }

            // ---- 账号 ----
            GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
                SectionTitle("Steam 账号")
                val loggedIn = d.optBoolean("hasToken", false) || login?.optBoolean("hasToken", false) == true
                if (loggedIn) {
                    InfoRow("状态", "已登录")
                    InfoRow("账号", d.str("accountName").ifEmpty { login?.str("accountName").orEmpty().ifEmpty { "—" } })
                    Spacer(Modifier.height(10.dp))
                    GlassButton("退出登录") {
                        scope.launch {
                            runCatching { Api.post("/api/logout") }
                                .onSuccess { hint = "已退出登录"; qrUrl = null; refresh() }
                                .onFailure { hint = "✘ " + it.message }
                        }
                    }
                } else {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        GlassChoiceChip("扫码登录", mode == "qr") { mode = "qr"; hint = null }
                        GlassChoiceChip("账号密码", mode == "password") { mode = "password"; hint = null }
                        GlassChoiceChip("导入凭据", mode == "token") { mode = "token"; hint = null }
                    }
                    Spacer(Modifier.height(12.dp))

                    when (mode) {
                        "qr" -> {
                            val url = qrUrl
                            if (url == null) {
                                GlassButton("生成登录二维码", primary = true, enabled = !busy) {
                                    busy = true
                                    scope.launch {
                                        val r = runCatching { Api.post("/api/login/start") }.getOrNull()
                                        val u = r?.str("url").orEmpty()
                                        if (u.isNotEmpty()) {
                                            qrUrl = u
                                            login = JSONObject().put("state", "pending")
                                            hint = "用 Steam App 扫码确认"
                                        } else {
                                            hint = "✘ " + (r?.str("error").orEmpty().ifEmpty { "生成失败" })
                                        }
                                        busy = false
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
                                GlassButton("重新生成") { qrUrl = null; hint = null }
                            }
                        }

                        "password" -> {
                            GlassInput(account, { account = it }, "Steam 账号")
                            Spacer(Modifier.height(8.dp))
                            GlassInput(password, { password = it }, "密码", password = true)
                            if (state == "needCode") {
                                Spacer(Modifier.height(8.dp))
                                GlassInput(guardCode, { guardCode = it }, "Steam Guard 验证码")
                                Spacer(Modifier.height(8.dp))
                                GlassButton("提交验证码", primary = true, enabled = !busy) {
                                    busy = true
                                    scope.launch {
                                        val r = runCatching {
                                            Api.post("/api/login/code", JSONObject().put("code", guardCode.trim()))
                                        }.getOrNull()
                                        hint = if (r?.optBoolean("ok", false) == true) "验证码已提交" else "✘ " + (r?.str("error").orEmpty())
                                        busy = false
                                    }
                                }
                            } else {
                                Spacer(Modifier.height(10.dp))
                                GlassButton("登录", primary = true, enabled = !busy) {
                                    busy = true
                                    scope.launch {
                                        val r = runCatching {
                                            Api.post(
                                                "/api/login/credentials",
                                                JSONObject().put("accountName", account.trim()).put("password", password),
                                            )
                                        }.getOrNull()
                                        if (r == null) {
                                            hint = "✘ 请求失败"
                                        } else {
                                            login = JSONObject()
                                                .put("state", r.str("state").ifEmpty { if (r.optBoolean("ok", false)) "pending" else "failed" })
                                                .put("error", r.str("error"))
                                            hint = if (r.optBoolean("ok", false)) "已提交，按提示确认" else "✘ " + r.str("error")
                                        }
                                        busy = false
                                    }
                                }
                            }
                        }

                        else -> {
                            GlassInput(tokenText, { tokenText = it }, "粘贴 token.json 的内容", singleLine = false, minHeight = 96.dp)
                            Spacer(Modifier.height(10.dp))
                            GlassButton("导入凭据", primary = true, enabled = tokenText.isNotBlank()) {
                                val msg = Native.get()?.importToken(tokenText.trim()) ?: "当前环境不支持导入"
                                hint = msg
                                if (msg.startsWith("✔")) {
                                    tokenText = ""
                                    scope.launch { refresh() }
                                }
                            }
                        }
                    }
                }
                hint?.let {
                    Spacer(Modifier.height(10.dp))
                    Text(it, color = if (it.startsWith("✘")) Glass.Danger else Glass.InkDim, fontSize = 11.sp)
                }
            }

            // ---- 网络代理 ----
            GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
                SectionTitle("网络代理")
                InfoRow("当前", d.str("proxy").ifEmpty { "跟随系统" })
                InfoRow("系统代理", d.str("defaultProxy").ifEmpty { "—" })
                Spacer(Modifier.height(10.dp))
                GlassInput(
                    proxyText ?: d.str("proxy"),
                    { proxyText = it },
                    "http://127.0.0.1:7890（留空 = 跟随系统）",
                )
                Spacer(Modifier.height(10.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    GlassButton("保存", primary = true, enabled = !busy) {
                        busy = true
                        scope.launch {
                            val value = proxyText ?: d.str("proxy")
                            runCatching { Api.post("/api/settings", JSONObject().put("proxy", value)) }
                                .onSuccess {
                                    proxyMsg = "✔ 已保存"
                                    proxyText = null
                                    refresh()
                                }
                                .onFailure { proxyMsg = "✘ " + it.message }
                            busy = false
                        }
                    }
                    GlassButton("恢复默认", enabled = !busy) {
                        busy = true
                        scope.launch {
                            runCatching { Api.post("/api/settings", JSONObject().put("proxy", "")) }
                                .onSuccess {
                                    proxyMsg = "✔ 已恢复跟随系统"
                                    proxyText = null
                                    refresh()
                                }
                                .onFailure { proxyMsg = "✘ " + it.message }
                            busy = false
                        }
                    }
                    GlassButton("测试", enabled = !busy) {
                        busy = true
                        scope.launch {
                            val r = runCatching { Api.post("/api/proxy/test", JSONObject()) }.getOrNull()
                            proxyMsg = when {
                                r == null -> "✘ 测试失败"
                                r.optBoolean("ok", false) -> "✔ 可用：" + r.str("message")
                                else -> "✘ " + r.str("error").ifEmpty { r.str("message").ifEmpty { "不可用" } }
                            }
                            busy = false
                        }
                    }
                }
                proxyMsg?.let { Spacer(Modifier.height(8.dp)); Text(it, color = if (it.startsWith("✘")) Glass.Danger else Glass.InkDim, fontSize = 11.sp) }
            }

            // ---- 输出目录 ----
            GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
                SectionTitle("输出目录")
                InfoRow("当前", d.str("outputDir").ifEmpty { "未设置" })
                InfoRow("默认", d.str("defaultOutputDir"))
                Spacer(Modifier.height(10.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    GlassButton("选择目录") { Native.get()?.pickFolder() }
                    GlassButton("恢复默认", enabled = !busy) {
                        val def = d.str("defaultOutputDir")
                        if (def.isBlank()) {
                            hint = "当前环境没有默认目录"
                        } else {
                            busy = true
                            scope.launch {
                                runCatching { Api.post("/api/settings", JSONObject().put("outputDir", def)) }
                                    .onSuccess { hint = "✔ 已恢复默认目录"; refresh() }
                                    .onFailure { hint = "✘ " + it.message }
                                busy = false
                            }
                        }
                    }
                }
            }

            // ---- 下载节点 ----
            GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
                SectionTitle("下载节点")
                Text(
                    "下载按这里的延迟顺序走，节点失败自动换下一台。",
                    color = Glass.InkFaint,
                    fontSize = 11.sp,
                )
                Spacer(Modifier.height(8.dp))
                if (cdnServers.isEmpty()) {
                    Text("还没有测速结果，点「测速」开始。", color = Glass.InkFaint, fontSize = 11.sp)
                } else {
                    cdnServers.take(8).forEach { (host, ms, ok) ->
                        Row(
                            Modifier.fillMaxWidth().padding(vertical = 3.dp),
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(host, color = Glass.InkDim, fontSize = 11.sp, maxLines = 1, modifier = Modifier.weight(1f))
                            Text(ms, color = if (ok == 1) Glass.Ok else Glass.Danger, fontSize = 11.sp)
                        }
                    }
                }
                Spacer(Modifier.height(10.dp))
                GlassButton(if (cdnTesting) "测速中…" else "测速", enabled = !cdnTesting) {
                    cdnTesting = true
                    cdnMsg = "正在测速，可能要点时间…"
                    scope.launch {
                        val r = runCatching { Api.post("/api/cdn/test", JSONObject()) }.getOrNull()
                        cdnMsg = when {
                            r == null -> "✘ 测速失败"
                            r.optBoolean("ok", false) -> "✔ 测速完成"
                            else -> "✘ " + r.str("error").ifEmpty { "测速失败" }
                        }
                        runCatching { refresh() }
                        cdnTesting = false
                    }
                }
                cdnMsg?.let {
                    Spacer(Modifier.height(8.dp))
                    Text(it, color = if (it.startsWith("✘")) Glass.Danger else Glass.InkDim, fontSize = 11.sp)
                }
            }

            // ---- 显示 ----
            GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
                SectionTitle("显示")
                Text("界面外观", color = Glass.InkFaint, fontSize = 11.sp)
                Spacer(Modifier.height(8.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf("auto" to "跟随系统", "light" to "浅色", "dark" to "深色").forEach { (k, label) ->
                        GlassChoiceChip(label, themeMode == k) { onThemeMode(k) }
                    }
                }
                Spacer(Modifier.height(8.dp))
                Text("只影响这台设备的界面颜色，不影响打包结果。", color = Glass.InkFaint, fontSize = 11.sp)
            }

            // ---- 运行环境 ----
            GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
                SectionTitle("运行环境")
                InfoRow("平台", d.str("platform"))
                InfoRow("打包引擎", d.str("engine").ifEmpty { "未就绪" })
                InfoRow("应用版本", com.wempkg.app.BuildConfig.VERSION_NAME)
                Spacer(Modifier.height(10.dp))
                GlassButton("检查更新", enabled = !busy) {
                    busy = true
                    scope.launch {
                        val r = runCatching { Api.get("/api/update/check") }.getOrNull()
                        updateMsg = when {
                            r == null -> "✘ 检查失败"
                            r.optBoolean("hasUpdate", false) -> "发现新版本 " + r.str("latest") + "（当前 " + r.str("current") + "）"
                            else -> "已是最新版本 " + r.str("current").ifEmpty { com.wempkg.app.BuildConfig.VERSION_NAME }
                        }
                        busy = false
                    }
                }
                updateMsg?.let { Spacer(Modifier.height(8.dp)); Text(it, color = Glass.InkDim, fontSize = 11.sp) }
            }

            GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
                SectionTitle("关于")
                InfoRow("版本", com.wempkg.app.BuildConfig.VERSION_NAME)
                InfoRow("项目", "MacroCN/we-mpkg-rs")
                Spacer(Modifier.height(8.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    GlassButton("下载页") {
                        openUrl(context, "https://github.com/MacroCN/we-mpkg-rs/releases")
                    }
                    GlassButton("问题反馈") {
                        openUrl(context, "https://github.com/MacroCN/we-mpkg-rs/issues")
                    }
                }
            }

            GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
                SectionTitle("应用")
                Text("退出后会关闭本地 Node 服务，下载与打包会中断。", color = Glass.InkFaint, fontSize = 11.sp)
                Spacer(Modifier.height(10.dp))
                GlassButton("退出应用") { Native.get()?.quitApp() ?: run { hint = "当前环境不支持退出" } }
                Spacer(Modifier.height(10.dp))
                InfoRow("文件访问权限", if (Native.get()?.allFilesAccess() == true) "已授权" else "未授权（只能存应用私有目录）")
                Spacer(Modifier.height(6.dp))
                GlassButton("去授权") { Native.get()?.requestAllFiles() }
            }
            Spacer(Modifier.height(8.dp))
        }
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

@Composable
private fun QrImage(content: String, modifier: Modifier = Modifier) {
    val bitmap = remember(content) { runCatching { qrBitmap(content, 512) }.getOrNull() }
    if (bitmap == null) {
        Text("二维码生成失败，请重试", color = Glass.Danger, fontSize = 12.sp)
        return
    }
    Box(Modifier.clip(RoundedCornerShape(18.dp)).background(Color.White).padding(10.dp)) {
        Image(bitmap.asImageBitmap(), contentDescription = "登录二维码", modifier = modifier.size(200.dp))
    }
}

private fun qrBitmap(content: String, size: Int): Bitmap {
    val matrix = QRCodeWriter().encode(content, BarcodeFormat.QR_CODE, size, size)
    val pixels = IntArray(size * size)
    for (y in 0 until size) {
        for (x in 0 until size) {
            pixels[y * size + x] = if (matrix.get(x, y)) 0xFF05070C.toInt() else 0xFFFFFFFF.toInt()
        }
    }
    return Bitmap.createBitmap(pixels, size, size, Bitmap.Config.ARGB_8888)
}

private fun stateText(login: JSONObject?): String = when (login?.str("state")) {
    "pending" -> "等待手机确认…"
    "needCode" -> "需要在下方填 Steam Guard 验证码"
    "failed" -> "✘ " + (login?.str("error").orEmpty())
    else -> ""
}

@Composable
private fun SectionTitle(text: String) {
    Text(text, color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
    Spacer(Modifier.height(8.dp))
}

@Composable
private fun InfoRow(label: String, value: String) {
    Row(Modifier.fillMaxWidth().padding(vertical = 3.dp), horizontalArrangement = Arrangement.SpaceBetween) {
        Text(label, color = Glass.InkFaint, fontSize = 12.sp)
        Text(value, color = Glass.InkDim, fontSize = 12.sp, maxLines = 1, modifier = Modifier.padding(start = 12.dp))
    }
}
