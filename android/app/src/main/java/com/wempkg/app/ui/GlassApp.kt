package com.wempkg.app.ui

import android.app.Activity
import android.view.View
import android.view.ViewGroup
import android.widget.LinearLayout
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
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
import androidx.compose.foundation.layout.width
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.ComposeView
import androidx.compose.foundation.shape.RoundedCornerShape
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
            primary = Glass.Blue,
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

    // 启动动画：至少停留一小段，服务就绪后淡出，整个加载过程都在动画下面完成
    var minElapsed by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        delay(500)
        minElapsed = true
    }
    val splashOn = !(ready && minElapsed)
    val splashAlpha by animateFloatAsState(if (splashOn) 1f else 0f, tween(420), label = "splash")

    GlassTheme {
        var tab by remember { mutableStateOf(0) }
        LaunchedEffect(GlassBridge.requestedTab) {
            GlassBridge.requestedTab?.let { tab = it; GlassBridge.requestedTab = null }
        }
        Box(Modifier.fillMaxSize()) {
            GlassBackdrop()
            if (ready) {
                Column(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing)) {
                    Box(Modifier.weight(1f)) {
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
                    if (splashAlpha < 0.02f) {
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
            if (splashAlpha > 0f) {
                Box(Modifier.fillMaxSize().graphicsLayer { alpha = splashAlpha }) {
                    SplashScreenView(bootError)
                }
            }
        }
    }
}

/** 启动动画：品牌标 + 呼吸光晕 + 三点进度，盖住 Node 冷启动 */
@Composable
private fun SplashScreenView(error: String?) {
    val intro = remember { Animatable(0f) }
    LaunchedEffect(Unit) {
        intro.animateTo(1f, spring(dampingRatio = 0.72f, stiffness = Spring.StiffnessLow))
    }
    val pulseT = rememberInfiniteTransition(label = "splash")
    val pulse by pulseT.animateFloat(
        initialValue = 0.55f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(tween(900), RepeatMode.Reverse),
        label = "pulse",
    )

    Box(Modifier.fillMaxSize().background(Glass.Bg0), contentAlignment = Alignment.Center) {
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            Box(contentAlignment = Alignment.Center) {
                Box(
                    Modifier
                        .height(132.dp)
                        .width(132.dp)
                        .graphicsLayer { alpha = 0.30f * pulse }
                        .clip(RoundedCornerShape(50))
                        .background(Brush.radialGradient(listOf(Glass.Blue, Color.Transparent))),
                )
                Box(
                    Modifier
                        .graphicsLayer {
                            alpha = intro.value
                            scaleX = 0.82f + 0.18f * intro.value
                            scaleY = 0.82f + 0.18f * intro.value
                        }
                        .clip(RoundedCornerShape(28.dp))
                        .background(Brush.verticalGradient(listOf(Color(0xFF4A90FF), Glass.BlueDeep)))
                        .padding(horizontal = 26.dp, vertical = 22.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text("W", color = Color.White, fontSize = 40.sp, fontWeight = FontWeight.Black)
                }
            }
            Spacer(Modifier.height(22.dp))
            Text(
                "we-mpkg-rs",
                color = Glass.Ink,
                fontSize = 18.sp,
                fontWeight = FontWeight.SemiBold,
                modifier = Modifier.graphicsLayer { alpha = intro.value },
            )
            Spacer(Modifier.height(6.dp))
            Text(
                if (error != null) "本地服务启动中…" else "正在准备本地引擎",
                color = Glass.InkFaint,
                fontSize = 12.sp,
                modifier = Modifier.graphicsLayer { alpha = intro.value * pulse },
            )
        }
    }
}
