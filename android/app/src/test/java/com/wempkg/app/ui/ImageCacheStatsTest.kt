package com.wempkg.app.ui

import java.util.concurrent.atomic.LongAdder
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** 图片加载计数的实现约束与快照口径。 */
class ImageCacheStatsTest {
    @Test fun countersUseLongAdder() {
        val fields = listOf(
            "requests", "memoryHits", "diskHits", "networkHits",
            "otherHits", "errors", "canceled",
        )
        for (name in fields) {
            val type = ImageCacheStats::class.java.getDeclaredField(name).type
            assertEquals("$name 应使用 LongAdder", LongAdder::class.java, type)
        }
    }

    @Test fun snapshotStaysInRange() {
        val s = ImageCacheStats.snapshot()
        assertTrue(s.requests >= 0)
        assertTrue(s.memoryHits >= 0 && s.diskHits >= 0 && s.networkHits >= 0 && s.otherHits >= 0)
        assertTrue(s.errors >= 0 && s.canceled >= 0)
        assertTrue(s.hitRate >= 0.0 && s.hitRate <= 1.0)
    }
}
