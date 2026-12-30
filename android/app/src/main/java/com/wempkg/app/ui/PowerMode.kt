package com.wempkg.app.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.dp
import coil3.decode.BitmapFactoryDecoder
import coil3.request.CachePolicy
import coil3.request.ImageRequest
import coil3.request.crossfade

/** 统一性能档位：联动玻璃效果、纹理批次、列表图片解码与省电行为 */
enum class PowerMode(val key: String, val glassPreset: GlassPreset) {
    PERFORMANCE("performance", GlassPreset.FULL),
    BALANCED("balanced", GlassPreset.BALANCED),
    SAVER("saver", GlassPreset.SAVER);

    companion object {
        fun fromKey(key: String?): PowerMode = entries.firstOrNull { it.key == key } ?: PERFORMANCE
    }
}

/**
 * 档位切换：写入本地偏好；玻璃风格下同步玻璃预设。
 * Miuix 风格没有玻璃效果且隐藏了玻璃配置，切换档位时不应在后台改写用户的玻璃配置。
 * 服务端同步由 GlassApp 统一发送。
 */
fun applyPowerMode(context: android.content.Context, mode: PowerMode, applyGlassPreset: Boolean = !Glass.solid) {
    UiPrefs.setPowerMode(context, mode.key)
    GlassBridge.powerMode = mode.key
    if (applyGlassPreset) GlassConfigStore.applyPreset(context, mode.glassPreset)
}

// 省流细项配置与持久化见 DataSaver.kt

private val staticDecoderFactory = BitmapFactoryDecoder.Factory()

/**
 * 列表/网格预览图模型：
 * - 省电档：按显示尺寸解码 + 静态帧（不播动图）+ 关闭淡入
 * - 省流模式：网络缓存设为 DISABLED（优先用内存/磁盘缓存，未缓存时不自动下载）
 * 详情大图不走这里，避免用户主动打开时被省流拦截。
 */
@Composable
fun rememberFeedImageModel(url: String, widthDp: Int): Any {
    val context = LocalContext.current
    val density = LocalDensity.current
    val saver = GlassBridge.powerMode == PowerMode.SAVER.key
    val dataSaver = GlassBridge.dataSaverConfig.cachedOnlyPreviews
    val px = with(density) { widthDp.dp.roundToPx() }.coerceAtLeast(64)
    return remember(url, saver, dataSaver, px) {
        if (!saver && !dataSaver) {
            url
        } else {
            ImageRequest.Builder(context).data(url).apply {
                if (saver) {
                    size(px)
                    decoderFactory(staticDecoderFactory)
                    crossfade(false)
                }
                if (dataSaver) networkCachePolicy(CachePolicy.DISABLED)
            }.build()
        }
    }
}

/** 详情主图：省流开启「详情主图仅使用缓存」时，网络缓存禁用，只显示已缓存图片 */
@Composable
fun rememberDetailImageModel(url: String): Any {
    val context = LocalContext.current
    val cachedOnly = GlassBridge.dataSaverConfig.cachedOnlyDetail
    return remember(url, cachedOnly) {
        if (!cachedOnly) {
            url
        } else {
            ImageRequest.Builder(context).data(url)
                .networkCachePolicy(CachePolicy.DISABLED)
                .build()
        }
    }
}
