package com.wempkg.app.ui

import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.grid.LazyGridState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.snapshotFlow
import kotlinx.coroutines.flow.distinctUntilChanged

/**
 * 所有 Tab 共用：列表上滑（内容向上滚）隐藏顶栏，下滑或回到顶部恢复。
 * 只改 GlassBridge.topBarVisible，不隐藏底栏（工坊仍保留原有底栏联动）。
 */
@Composable
fun TopBarScrollHider(state: LazyListState) {
    LaunchedEffect(state) {
        var prev = state.firstVisibleItemIndex * 100_000 + state.firstVisibleItemScrollOffset
        var upAcc = 0f
        snapshotFlow { state.firstVisibleItemIndex to state.firstVisibleItemScrollOffset }
            .distinctUntilChanged()
            .collect { (idx, off) ->
                val cur = idx * 100_000 + off
                val d = cur - prev
                prev = cur
                if (idx == 0 && off < 24) {
                    upAcc = 0f
                    if (!GlassBridge.topBarVisible) GlassBridge.topBarVisible = true
                } else if (d > 0) {
                    upAcc += d
                    if (upAcc > 150f && GlassBridge.topBarVisible) {
                        GlassBridge.topBarVisible = false
                        upAcc = 0f
                    }
                } else if (d < -30) {
                    upAcc = 0f
                    if (!GlassBridge.topBarVisible) GlassBridge.topBarVisible = true
                }
            }
    }
}

@Composable
fun TopBarScrollHider(state: LazyGridState) {
    LaunchedEffect(state) {
        var prev = state.firstVisibleItemIndex * 100_000 + state.firstVisibleItemScrollOffset
        var upAcc = 0f
        snapshotFlow { state.firstVisibleItemIndex to state.firstVisibleItemScrollOffset }
            .distinctUntilChanged()
            .collect { (idx, off) ->
                val cur = idx * 100_000 + off
                val d = cur - prev
                prev = cur
                if (idx == 0 && off < 24) {
                    upAcc = 0f
                    if (!GlassBridge.topBarVisible) GlassBridge.topBarVisible = true
                } else if (d > 0) {
                    upAcc += d
                    if (upAcc > 150f && GlassBridge.topBarVisible) {
                        GlassBridge.topBarVisible = false
                        upAcc = 0f
                    }
                } else if (d < -30) {
                    upAcc = 0f
                    if (!GlassBridge.topBarVisible) GlassBridge.topBarVisible = true
                }
            }
    }
}

@Composable
fun TopBarScrollHider(state: ScrollState) {
    LaunchedEffect(state) {
        var prev = state.value
        var upAcc = 0f
        snapshotFlow { state.value }
            .distinctUntilChanged()
            .collect { cur ->
                val d = cur - prev
                prev = cur
                if (cur < 24) {
                    upAcc = 0f
                    if (!GlassBridge.topBarVisible) GlassBridge.topBarVisible = true
                } else if (d > 0) {
                    upAcc += d
                    if (upAcc > 150f && GlassBridge.topBarVisible) {
                        GlassBridge.topBarVisible = false
                        upAcc = 0f
                    }
                } else if (d < -30) {
                    upAcc = 0f
                    if (!GlassBridge.topBarVisible) GlassBridge.topBarVisible = true
                }
            }
    }
}

fun formatBytes(bytes: Long): String = when {
    bytes <= 0 -> "0 B"
    bytes < 1024 -> "$bytes B"
    bytes < 1024 * 1024 -> String.format(java.util.Locale.US, "%.0f KB", bytes / 1024.0)
    bytes < 1024L * 1024 * 1024 -> String.format(java.util.Locale.US, "%.1f MB", bytes / 1024.0 / 1024.0)
    else -> String.format(java.util.Locale.US, "%.2f GB", bytes / 1024.0 / 1024.0 / 1024.0)
}
