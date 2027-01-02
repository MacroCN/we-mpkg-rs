package com.wempkg.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** 构建配置基本约束，确保打包参数没有退化成占位值。 */
class BuildInfoTest {
    @Test fun applicationIdMatches() {
        assertEquals("com.wempkg.rs.app", BuildConfig.APPLICATION_ID)
    }

    @Test fun versionNameIsSet() {
        assertTrue(BuildConfig.VERSION_NAME.isNotBlank())
        assertTrue(BuildConfig.VERSION_NAME.first().isDigit())
        assertFalse(BuildConfig.VERSION_NAME == "0.0.0" && BuildConfig.DEBUG.not())
    }
}
