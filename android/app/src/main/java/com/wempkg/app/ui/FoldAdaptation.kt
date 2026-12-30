package com.wempkg.app.ui

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.window.layout.FoldingFeature
import androidx.window.layout.WindowInfoTracker
import kotlinx.coroutines.flow.collect

/** 当前窗口的折叠特征；没有折叠屏/未展开时保持 [None]。 */
internal data class FoldInfo(
    val hasHinge: Boolean = false,
    val vertical: Boolean = false,
    val halfOpen: Boolean = false,
    val hingeWidthDp: Float = 0f,
    val hingeHeightDp: Float = 0f,
) {
    val hasVerticalHinge: Boolean get() = hasHinge && vertical
    val hasHorizontalHinge: Boolean get() = hasHinge && !vertical
    val gutterDp: Float get() = if (hasVerticalHinge) UiLayoutPolicy.foldGutterDp(hingeWidthDp) else 0f

    companion object {
        val None = FoldInfo()
    }
}

internal val LocalFoldInfo = compositionLocalOf { FoldInfo.None }

/**
 * 监听 WindowInfoTracker 的 FoldingFeature。
 *
 * 仅用于布局避让（底栏中缝、网格列数/间距），不改变页面状态；Activity 旋转/展开由 Manifest
 * configChanges 原地处理，CompositionLocal 更新后会触发重组。
 */
@Composable
internal fun rememberFoldInfo(): FoldInfo {
    val context = LocalContext.current
    val density = LocalDensity.current
    val activity = remember(context) { context.findActivity() }
    var info by remember { mutableStateOf(FoldInfo.None) }
    LaunchedEffect(activity, density.density) {
        val act = activity ?: return@LaunchedEffect
        try {
            WindowInfoTracker.getOrCreate(act).windowLayoutInfo(act).collect { layout ->
                val feature = layout.displayFeatures
                    .filterIsInstance<FoldingFeature>()
                    .firstOrNull()
                info = if (feature == null) {
                    FoldInfo.None
                } else {
                    FoldInfo(
                        hasHinge = true,
                        vertical = feature.orientation == FoldingFeature.Orientation.VERTICAL,
                        halfOpen = feature.state == FoldingFeature.State.HALF_OPENED,
                        hingeWidthDp = feature.bounds.width().toFloat() / density.density,
                        hingeHeightDp = feature.bounds.height().toFloat() / density.density,
                    )
                }
            }
        } catch (_: Throwable) {
            info = FoldInfo.None
        }
    }
    return info
}

private tailrec fun Context.findActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext?.findActivity()
    else -> null
}
