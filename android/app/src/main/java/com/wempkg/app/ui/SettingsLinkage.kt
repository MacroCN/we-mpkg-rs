package com.wempkg.app.ui

/**
 * 界面风格与性能档位/玻璃配置之间的纯逻辑联动规则。
 * 抽出来便于单测锁定：Miuix 下隐藏玻璃配置，改档位不后台改写玻璃预设，
 * 切回玻璃且没有本地自定义时才按当前档位同步预设。
 */
internal object SettingsLinkage {
    const val STYLE_MIUIX = "miuix"
    const val STYLE_GLASS = "glass"

    fun isMiuix(uiStyle: String): Boolean = uiStyle == STYLE_MIUIX

    fun showGlassConfig(uiStyle: String): Boolean = !isMiuix(uiStyle)

    fun applyGlassPresetOnPowerChange(uiStyle: String): Boolean = !isMiuix(uiStyle)

    fun syncGlassPresetOnStyleChange(newStyle: String, hasLocalCustom: Boolean): Boolean =
        !isMiuix(newStyle) && !hasLocalCustom
}
