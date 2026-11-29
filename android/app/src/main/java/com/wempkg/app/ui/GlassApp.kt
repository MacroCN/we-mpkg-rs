package com.wempkg.app.ui

import android.app.Activity
import android.view.View
import android.view.ViewGroup
import android.widget.LinearLayout
import androidx.compose.foundation.layout.Box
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
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay

/**
 * Compose 宿主：MainActivity 在服务起来后调用 create() 拿到这个 View，
 * 用它替换 WebView 作为唯一界面（3.1.0 起网页版下线）。
 */
object GlassHost {
    @JvmStatic
    fun create(activity: Activity, baseUrl: String): View {
        val view = ComposeView(activity)
        view.setContent { GlassApp(baseUrl) }
        view.layoutParams = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            0,
            1f,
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

    @JvmStatic
    fun gotoSettings() {
        requestedTab = 3
    }

    @JvmStatic
    fun onBack(): Boolean {
        if (detailItem != null || detailId != null) {
            detailItem = null
            detailId = null
            return true
        }
        return false
    }
}

@Composable
fun GlassTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = darkColorScheme(
            background = Glass.Bg0,
            surface = Glass.Bg1,
            primary = Glass.Cyan,
            onPrimary = Color(0xFF04121E),
            secondary = Glass.Violet,
            onBackground = Glass.Ink,
            onSurface = Glass.Ink,
            error = Glass.Danger,
        ),
        content = content,
    )
}

@Composable
fun GlassApp(baseUrl: String) {
    var serverUrl by remember { mutableStateOf(baseUrl.trimEnd('/')) }
    var ready by remember { mutableStateOf(false) }
    var bootError by remember { mutableStateOf<String?>(null) }
    Api.base = serverUrl

    // 取消独立启动页后，界面先挂在服务上；Node 冷启动要几秒，这里轮询到能用为止
    LaunchedEffect(serverUrl) {
        ready = false
        bootError = null
        while (true) {
            val ok = runCatching { Api.get("/api/settings") }.isSuccess
            if (ok) {
                ready = true
                break
            }
            bootError = "本地服务还没就绪…"
            delay(800)
        }
    }

    GlassTheme {
        var tab by remember { mutableStateOf(0) }
        LaunchedEffect(GlassBridge.requestedTab) {
            GlassBridge.requestedTab?.let { tab = it; GlassBridge.requestedTab = null }
        }
        Box(Modifier.fillMaxSize()) {
            GlassBackdrop()
            Column(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing)) {
                Box(Modifier.weight(1f)) {
                    if (!ready) {
                        BootScreen(bootError, serverUrl)
                    } else {
                        key(serverUrl) {
                            when (tab) {
                                0 -> BrowseScreen()
                                1 -> JobsScreen()
                                2 -> OutputsScreen()
                                else -> SettingsScreen(
                                    currentUrl = serverUrl,
                                    onServerChange = { serverUrl = it },
                                )
                            }
                        }
                    }
                }
                GlassNavBar(
                    selected = tab,
                    onSelect = { tab = it },
                    items = listOf(
                        "◈" to "工坊",
                        "↓" to "任务",
                        "▤" to "成品",
                        "◍" to "设置",
                    ),
                )
            }
        }
    }
}

@Composable
private fun BootScreen(error: String?, serverUrl: String) {
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        GlassPanel(Modifier.fillMaxWidth().padding(32.dp), padding = PaddingValues(20.dp)) {
            Text("正在连接 we-mpkg-rs", color = Glass.Ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            Spacer(Modifier.height(6.dp))
            Text(serverUrl, color = Glass.InkFaint, fontSize = 11.sp)
            if (error != null) {
                Spacer(Modifier.height(10.dp))
                Text(error, color = Glass.InkDim, fontSize = 12.sp)
            }
        }
    }
}
