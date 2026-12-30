package com.wempkg.app.ui

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** 动图暂停策略回归：滚动态、离页、后台、省电档或全屏浮层下都不应继续触发重绘。 */
class BrowseAnimationPolicyTest {
    private fun allowed(
        scrolling: Boolean = false,
        tab: Int = 0,
        resumed: Boolean = true,
        saver: Boolean = false,
        overlay: Boolean = false,
    ) = BrowseAnimationPolicy.previewAllowed(scrolling, tab, resumed, saver, overlay)

    @Test fun animatesOnlyWhenWorkshopIsVisibleAndIdle() {
        assertTrue(allowed())
        assertFalse("滚动中暂停缩略图动图", allowed(scrolling = true))
        assertFalse("切到其它 tab 后暂停", allowed(tab = 1))
        assertFalse("App 进后台后暂停", allowed(resumed = false))
        assertFalse("省电档应暂停动图", allowed(saver = true))
        assertFalse("详情/附近/播放等全屏浮层打开时暂停", allowed(overlay = true))
    }
}
