package com.wempkg.app.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.After
import org.junit.Before
import org.junit.Test
import java.util.Locale

class UpdateDownloaderTest {
    private var oldLocale: Locale = Locale.getDefault()

    @Before fun setUp() { Locale.setDefault(Locale.US) }
    @After fun tearDown() { Locale.setDefault(oldLocale) }

    @Test fun apkFileNameUsesSupportedAbiAndSafeVersion() {
        assertEquals("we-mpkg-rs-android-arm64-3.4.6-beta.4.apk",
            UpdateDownloader.apkFileName("arm64", "3.4.6-beta.4"))
        assertEquals("we-mpkg-rs-android-armv7-3.4.6-beta.4.apk",
            UpdateDownloader.apkFileName("armv7", "3.4.6-beta.4"))
        // 未知 ABI 不落进路径；版本号里的分隔符/空白被归一化
        assertEquals("we-mpkg-rs-android-arm64-3.4.6_beta_4.apk",
            UpdateDownloader.apkFileName("x86_64/../", " 3.4.6 beta 4 "))
        assertEquals("we-mpkg-rs-android-arm64-unknown.apk",
            UpdateDownloader.apkFileName("arm64", ""))
        assertEquals("we-mpkg-rs-android-arm64-unknown.apk",
            UpdateDownloader.apkFileName("arm64", "..."))
        val unsafe = UpdateDownloader.apkFileName("arm64", "../../etc/passwd")
        assertFalse(unsafe.contains("/"))
        assertFalse(unsafe.contains(".."))
        val longName = UpdateDownloader.apkFileName("arm64", "9".repeat(100))
        assertTrue(longName.length < 140)
        assertTrue(longName.endsWith(".apk"))
        assertFalse(longName.contains("/"))
    }

    @Test fun legacyApkFileNameKeepsOldSchemeWithoutAbi() {
        assertEquals("we-mpkg-rs-android-3.4.5.apk", UpdateDownloader.legacyApkFileName("3.4.5"))
        assertEquals("we-mpkg-rs-android-unknown.apk", UpdateDownloader.legacyApkFileName(""))
    }

    @Test fun stateMbTextHandlesKnownAndUnknownTotal() {
        assertEquals("1.5/10.0 MB", UpdateDownloader.State(done = 1572864, total = 10485760).mbText)
        assertEquals("1.0 MB", UpdateDownloader.State(done = 1048576, total = 0).mbText)
    }
}
