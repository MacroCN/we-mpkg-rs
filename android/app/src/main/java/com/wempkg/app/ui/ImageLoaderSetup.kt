package com.wempkg.app.ui

import android.content.Context
import android.os.Build
import coil3.ImageLoader
import coil3.SingletonImageLoader
import coil3.disk.DiskCache
import coil3.gif.AnimatedImageDecoder
import coil3.gif.GifDecoder
import coil3.memory.MemoryCache
import coil3.network.okhttp.OkHttpNetworkFetcherFactory
import coil3.request.crossfade
import okio.Path.Companion.toOkioPath

/**
 * 统一的 Coil ImageLoader。
 *
 * 工坊里很多预览是 GIF / 动态 WebP（Steam 的 preview 字段就是这种），
 * Coil 默认只有静态解码器：GIF 要么只出第一帧、要么整块黑屏。这里补上：
 * - GifDecoder：旧机型（API < 28）走自定义解码
 * - AnimatedImageDecoder：API 28+ 走系统 ImageDecoder，动图（GIF/WebP/HEIF）都能播
 * - OkHttpNetworkFetcherFactory：Coil 3 网络加载拆成独立模块，工坊网络缩略图需要显式注册
 */
object ImageLoaderSetup {

    @Volatile
    private var installed = false

    @JvmStatic
    fun install(context: Context) {
        if (installed) return
        installed = true
        SingletonImageLoader.setSafe { app ->
            ImageLoader.Builder(app)
                .components {
                    // API 28+ 用系统 ImageDecoder 解动图；旧机型回落到 GifDecoder
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                        add(AnimatedImageDecoder.Factory())
                    } else {
                        add(GifDecoder.Factory())
                    }
                    add(OkHttpNetworkFetcherFactory())
                }
                .crossfade(true)
                .eventListener(ImageCacheStats.listener)
                .memoryCache {
                    MemoryCache.Builder()
                        .maxSizePercent(app, 0.20)
                        .build()
                }
                .diskCache {
                    DiskCache.Builder()
                        .directory(app.cacheDir.resolve("image_cache").toOkioPath())
                        .maxSizeBytes(200L * 1024 * 1024)
                        .build()
                }
                .build()
        }
    }
}
