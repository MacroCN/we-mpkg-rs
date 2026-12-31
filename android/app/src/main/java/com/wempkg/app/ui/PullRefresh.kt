package com.wempkg.app.ui

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.unit.dp

/**
 * 各主列表页共用的下拉刷新容器：工坊 / 订阅 / 任务 / 成品库共用同一套最外层刷新指示器。
 * 指示器画在 GlassApp 的 overlay 里，避免被顶栏或悬浮搜索层挡住；这里只同步进度与刷新状态。
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun AppPullToRefreshBox(
    page: Int,
    isRefreshing: Boolean,
    onRefresh: () -> Unit,
    modifier: Modifier = Modifier,
    content: @Composable BoxScope.() -> Unit,
) {
    val active = GlassBridge.currentTab == page
    val refreshState = rememberPullToRefreshState()
    LaunchedEffect(refreshState, active) {
        if (!active) return@LaunchedEffect
        snapshotFlow { refreshState.distanceFraction }.collect { GlassBridge.refreshPull = it }
    }
    LaunchedEffect(isRefreshing, active) {
        if (active) GlassBridge.refreshActive = isRefreshing
    }
    DisposableEffect(active) {
        onDispose {
            if (active) {
                GlassBridge.refreshPull = 0f
                GlassBridge.refreshActive = false
            }
        }
    }
    PullToRefreshBox(
        isRefreshing = isRefreshing,
        onRefresh = onRefresh,
        modifier = modifier,
        state = refreshState,
        indicator = {},
        content = content,
    )
}

/** 空态/错误态也保留可下拉区域，避免没有列表时刷不出来。 */
@Composable
internal fun PullRefreshScrollColumn(content: @Composable ColumnScope.() -> Unit) {
    Column(
        modifier = Modifier.fillMaxSize().verticalScroll(rememberScrollState()),
        content = content,
    )
}

/**
 * 下拉刷新指示器：画在最外层 overlay 里，位置跟着手指往下走，松手刷新时转圈。
 * 没到阈值只画进度环，收手回位。
 */
@Composable
internal fun AppRefreshBadge(modifier: Modifier = Modifier) {
    val pull = GlassBridge.refreshPull.coerceIn(0f, 1f)
    val active = GlassBridge.refreshActive
    if (pull <= 0.01f && !active) return
    val shown = if (active) 1f else (pull * 1.8f).coerceIn(0f, 1f)
    val spin = rememberInfiniteTransition(label = "refresh")
    val angle by spin.animateFloat(
        initialValue = 0f,
        targetValue = 360f,
        animationSpec = infiniteRepeatable(tween(900, easing = LinearEasing)),
        label = "refreshAngle",
    )
    Box(
        modifier
            .offset(y = if (active) 16.dp else (2.dp + 62.dp * pull))
            .graphicsLayer {
                alpha = shown
                val s = 0.72f + 0.28f * shown
                scaleX = s
                scaleY = s
            }
            .size(38.dp)
            .shadow(if (active) 12.dp else 6.dp, CircleShape)
            .background(if (Glass.dark) Color(0xFF1C1E23) else Color.White, CircleShape),
        contentAlignment = Alignment.Center,
    ) {
        Canvas(Modifier.size(18.dp)) {
            val w = 2.4.dp.toPx()
            if (active) {
                drawArc(
                    color = Glass.Blue,
                    startAngle = angle,
                    sweepAngle = 280f,
                    useCenter = false,
                    style = Stroke(width = w, cap = StrokeCap.Round),
                )
            } else {
                drawArc(
                    color = if (Glass.dark) Color(0x33FFFFFF) else Color(0x1F000000),
                    startAngle = -90f,
                    sweepAngle = 360f,
                    useCenter = false,
                    style = Stroke(width = w, cap = StrokeCap.Round),
                )
                drawArc(
                    color = Glass.Blue,
                    startAngle = -90f,
                    sweepAngle = 360f * pull,
                    useCenter = false,
                    style = Stroke(width = w, cap = StrokeCap.Round),
                )
            }
        }
    }
}
