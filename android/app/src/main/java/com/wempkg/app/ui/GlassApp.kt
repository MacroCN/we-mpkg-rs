package com.wempkg.app.ui

import android.app.Activity
import android.view.View
import android.view.ViewGroup
import android.widget.LinearLayout
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.text.font.FontWeight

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

    @JvmStatic
    fun onBack(): Boolean {
        if (detailId != null) {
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
    Api.base = baseUrl.trimEnd('/')
    GlassTheme {
        var tab by remember { mutableStateOf(0) }
        Box(Modifier.fillMaxSize()) {
            GlassBackdrop()
            Column(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing)) {
                Box(Modifier.weight(1f)) {
                    when (tab) {
                        0 -> BrowseScreen()
                        1 -> JobsScreen()
                        2 -> OutputsScreen()
                        else -> SettingsScreen()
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
