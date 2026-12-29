package com.wempkg.app.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.grid.LazyGridState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import kotlinx.coroutines.flow.distinctUntilChanged

/**
 * 所有 Tab 顶栏共用的折叠容器。
 * 旧实现只对内容做 slide/fade，AnimatedVisibility 仍保留整块高度，退出动画结束时高度才瞬间塌掉，
 * 表现为顶栏先滑走、内容停一下再跳上去。这里改成高度收缩 + 淡出，内容区跟着平滑上移。
 */
@Composable
fun CollapsingTopBar(visible: Boolean, content: @Composable () -> Unit) {
    AnimatedVisibility(
        visible = visible,
        enter = fadeIn(tween(160)) + expandVertically(tween(200), expandFrom = Alignment.Top),
        exit = fadeOut(tween(120)) + shrinkVertically(tween(180), shrinkTowards = Alignment.Top),
    ) {
        content()
    }
}

/**
 * 统一的滚动方向判定：上滑收起顶栏，下滑或回到顶部展开。
 * - 用 Long 累计位置，避免长列表 index * 100000 溢出
 * - 反向滚动先清零累计，避免来回小幅抖动把两个方向攒在一起
 * - 只改 GlassBridge.topBarVisible，不隐藏底栏（工坊仍保留原有底栏联动）
 */
private suspend fun collectTopBarScroll(
    stateFlow: kotlinx.coroutines.flow.Flow<Pair<Long, Long>>,
    topThreshold: Long,
) {
    var prev = -1L
    var acc = 0L
    stateFlow.distinctUntilChanged().collect { (cur, topOffset) ->
        if (prev < 0L) { prev = cur; return@collect }
        val d = cur - prev
        prev = cur
        // topOffset 是当前页内偏移；已滚到最顶附近时无论方向都展开
        if (cur <= topThreshold) {
            acc = 0L
            if (!GlassBridge.topBarVisible) GlassBridge.topBarVisible = true
            return@collect
        }
        if (d > 0L) {
            if (acc < 0L) acc = 0L
            acc += d
            if (acc > 90L) {
                if (GlassBridge.topBarVisible) GlassBridge.topBarVisible = false
                acc = 0L
            }
        } else if (d < 0L) {
            if (acc > 0L) acc = 0L
            acc += d
            if (acc < -36L) {
                if (!GlassBridge.topBarVisible) GlassBridge.topBarVisible = true
                acc = 0L
            }
        }
    }
}

@Composable
fun TopBarScrollHider(state: LazyListState) {
    LaunchedEffect(state) {
        snapshotFlow {
            val pos = state.firstVisibleItemIndex.toLong() * 100_000L + state.firstVisibleItemScrollOffset
            pos to state.firstVisibleItemScrollOffset.toLong()
        }.let { flow -> collectTopBarScroll(flow, topThreshold = 12L) }
    }
}

@Composable
fun TopBarScrollHider(state: LazyGridState) {
    LaunchedEffect(state) {
        snapshotFlow {
            val pos = state.firstVisibleItemIndex.toLong() * 100_000L + state.firstVisibleItemScrollOffset
            pos to state.firstVisibleItemScrollOffset.toLong()
        }.let { flow -> collectTopBarScroll(flow, topThreshold = 12L) }
    }
}

@Composable
fun TopBarScrollHider(state: ScrollState) {
    LaunchedEffect(state) {
        snapshotFlow { state.value.toLong() to state.value.toLong() }
            .let { flow -> collectTopBarScroll(flow, topThreshold = 12L) }
    }
}

fun formatBytes(bytes: Long): String = when {
    bytes <= 0 -> "0 B"
    bytes < 1024 -> "$bytes B"
    bytes < 1024 * 1024 -> String.format(java.util.Locale.US, "%.0f KB", bytes / 1024.0)
    bytes < 1024L * 1024 * 1024 -> String.format(java.util.Locale.US, "%.1f MB", bytes / 1024.0 / 1024.0)
    else -> String.format(java.util.Locale.US, "%.2f GB", bytes / 1024.0 / 1024.0 / 1024.0)
}
