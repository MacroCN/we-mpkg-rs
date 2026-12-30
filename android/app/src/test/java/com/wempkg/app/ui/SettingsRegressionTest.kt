package com.wempkg.app.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** 设置页纯逻辑回归：风格联动、性能档位说明、省流配置序列化。 */
class SettingsRegressionTest {
    @Test fun miuixHidesGlassConfigAndSkipsPresetChanges() {
        assertTrue(SettingsLinkage.isMiuix(SettingsLinkage.STYLE_MIUIX))
        assertFalse(SettingsLinkage.isMiuix(SettingsLinkage.STYLE_GLASS))
        assertFalse(SettingsLinkage.showGlassConfig(SettingsLinkage.STYLE_MIUIX))
        assertTrue(SettingsLinkage.showGlassConfig(SettingsLinkage.STYLE_GLASS))
        assertFalse(SettingsLinkage.applyGlassPresetOnPowerChange(SettingsLinkage.STYLE_MIUIX))
        assertTrue(SettingsLinkage.applyGlassPresetOnPowerChange(SettingsLinkage.STYLE_GLASS))
    }

    @Test fun glassPresetOnlySyncsWhenReturningToGlassWithoutCustom() {
        assertFalse(SettingsLinkage.syncGlassPresetOnStyleChange(SettingsLinkage.STYLE_MIUIX, false))
        assertTrue(SettingsLinkage.syncGlassPresetOnStyleChange(SettingsLinkage.STYLE_GLASS, false))
        assertFalse(SettingsLinkage.syncGlassPresetOnStyleChange(SettingsLinkage.STYLE_GLASS, true))
        assertTrue(SettingsLinkage.syncGlassPresetOnStyleChange("", false), "非 miuix 按玻璃风格处理，与样式映射保持一致")
    }

    @Test fun powerModeSummaryMentionsGlassOnlyWhenGlassEnabled() {
        Lang.apply(false)
        try {
            for (mode in listOf(PowerMode.PERFORMANCE.key, PowerMode.BALANCED.key, PowerMode.SAVER.key)) {
                assertTrue(powerModeSummary(mode, glassEnabled = true).contains("玻璃"))
                assertFalse(powerModeSummary(mode, glassEnabled = false).contains("玻璃"))
            }
            Lang.apply(true)
            for (mode in listOf(PowerMode.PERFORMANCE.key, PowerMode.BALANCED.key, PowerMode.SAVER.key)) {
                assertTrue(powerModeSummary(mode, glassEnabled = true).contains("glass"))
                assertFalse(powerModeSummary(mode, glassEnabled = false).contains("glass"))
            }
        } finally {
            Lang.apply(false)
        }
    }

    @Test fun dataSaverJsonRoundTripAndCount() {
        val cfg = DataSaverConfig(
            cachedOnlyPreviews = true,
            disablePrefetch = true,
            cachedOnlyDetail = true,
            skipBrowseRefresh = true,
        )
        assertEquals(4, cfg.enabledCount)
        assertTrue(cfg.anyEnabled)
        assertEquals(cfg, DataSaverConfig.fromJson(cfg.toJsonString()))

        val onlyDetail = DataSaverConfig(cachedOnlyDetail = true)
        assertEquals(1, onlyDetail.enabledCount)
        assertEquals(onlyDetail, DataSaverConfig.fromJson(onlyDetail.toJsonString()))
        assertEquals(DataSaverConfig(), DataSaverConfig.fromJson("not-json"))
        assertEquals(DataSaverConfig(), DataSaverConfig.fromJson(null))
        assertFalse(DataSaverConfig().anyEnabled)
    }
}
