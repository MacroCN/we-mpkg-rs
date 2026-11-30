package com.wempkg.app.ui

import android.content.Context
import coil.ImageLoader
import coil.decode.GifDecoder
import coil.decode.ImageDecoderDecoder
import coil.disk.DiskCache
import coil.memory.MemoryCache

/**
 * 统一的 Coil ImageLoader。
 *
 * 工坊里很多预览是 GIF / 动态 WebP（Steam 的 preview 字段就是这种），
 * Coil 默认只有静态解码器：GIF 要么只出第一帧、要么整块黑屏。这里补上：
 * - GifDecoder：旧机型（API < 28）走自定义解码
 * - ImageDecoderDecoder：API 28+ 走系统 ImageDecoder，动图（GIF/WebP/HEIF）都能播
 */
object ImageLoaderSetup {

    @Volatile
    private var installed = false

    @JvmStatic
    fun install(context: Context) {
        if (installed) return
        installed = true
        val app = context.applicationContext
        val loader = ImageLoader.Builder(app)
            .components {
                // imageDecoderEnabled 打开时优先用系统解码器，动图更省内存也更稳
                add(ImageDecoderDecoder.Factory())
                add(GifDecoder.Factory())
            }
            .crossfade(true)
            .memoryCache {
                MemoryCache.Builder(app)
                    .maxSizePercent(0.20)
                    .build()
            }
            .diskCache {
                DiskCache.Builder()
                    .directory(app.cacheDir.resolve("image_cache"))
                    .maxSizeBytes(200L * 1024 * 1024)
                    .build()
            }
            .build()
        coil.Coil.setImageLoader(loader)
    }
}
