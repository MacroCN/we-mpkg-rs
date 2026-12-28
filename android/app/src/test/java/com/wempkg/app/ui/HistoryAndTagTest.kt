package com.wempkg.app.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class HistoryAndTagTest {
    @Test fun parseItemIdAcceptsBareAndSteamUrls() {
        assertEquals("2983846453", BrowseHistory.parseItemId("2983846453"))
        assertEquals("12345678", BrowseHistory.parseItemId(" 12345678 "))
        assertEquals("2983846453",
            BrowseHistory.parseItemId("https://steamcommunity.com/sharedfiles/filedetails/?id=2983846453"))
        assertEquals("12345678",
            BrowseHistory.parseItemId("https://steamcommunity.com/sharedfiles/filedetails?id=12345678&searchtext=x"))
        assertEquals("1234567890",
            BrowseHistory.parseItemId("https://steamcommunity.com/workshop/filedetails/?id=1234567890"))
    }

    @Test fun parseItemIdRejectsShortNumbersAndPlainKeywords() {
        assertNull(BrowseHistory.parseItemId(""))
        assertNull(BrowseHistory.parseItemId("   "))
        assertNull(BrowseHistory.parseItemId("2024"))
        assertNull(BrowseHistory.parseItemId("1234567"))
        assertNull(BrowseHistory.parseItemId("123456789012345678901"))
        assertNull(BrowseHistory.parseItemId("neon city"))
        assertNull(BrowseHistory.parseItemId("https://steamcommunity.com/sharedfiles/filedetails/"))
    }

    @Test fun tagZhUsesDictionaryThenPrefixRules() {
        assertEquals("视频", tagZh("Video"))
        assertEquals("超宽标清", tagZh("Ultrawide Standard Definition"))
        assertEquals("标清", tagZh("Standard Definition"))
        assertEquals("超宽 1080p", tagZh("Ultrawide 1080p"))
        assertEquals("超宽 4K", tagZh("Ultrawide 4K"))
        assertEquals("双屏 1080p", tagZh("Dual 1080p"))
        assertEquals("三屏 4K", tagZh("Triple 4K"))
        assertEquals("竖屏 2K", tagZh("Portrait 2K"))
        assertEquals("UnknownTag", tagZh("UnknownTag"))
        assertEquals("其他特性", GROUP_ZH["Miscellaneous"])
        assertEquals("分辨率", GROUP_ZH["Resolution"])
    }
}
