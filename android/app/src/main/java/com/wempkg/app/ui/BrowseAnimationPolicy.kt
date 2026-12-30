package com.wempkg.app.ui

/**
 * 工坊缩略图动图播放策略：只在「工坊页可见 + 未滚动 + App 在前台 + 非省电档 + 无全屏浮层」
 * 时才播放 GIF/动态 WebP，避免玻璃模式下整屏 Backdrop 因为一堆看不见/不该动的动画每帧重录。
 */
internal object BrowseAnimationPolicy {
    fun previewAllowed(
        scrolling: Boolean,
        currentTab: Int,
        resumed: Boolean,
        saverMode: Boolean,
        overlayOpen: Boolean,
    ): Boolean = !scrolling && currentTab == 0 && resumed && !saverMode && !overlayOpen
}
