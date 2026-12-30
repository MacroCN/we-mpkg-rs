package com.wempkg.app.ui

import android.content.Context
import androidx.compose.runtime.State
import androidx.compose.runtime.mutableStateOf
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale

/**
 * 一个渐变色停靠点。`at` 是 0..1 的位置，`color` 是 ARGB（0xAARRGGBB）的 Long。
 */
data class GlassStop(val at: Float, val color: Long)

/**
 * 背景光晕层：列表里有几项就叠几层，颜色 / 位置 / 半径全部可配。
 */
data class GlassGlow(
    val stops: List<GlassStop>,
    val centerX: Float,
    val centerY: Float,
    val radius: Float,
)

/**
 * 某个主题（深色 / 浅色）下的整套配色与玻璃渐变。
 * 默认值对应内置「完整」模板（强化液态玻璃参数）；本地 SP 只需要写要覆盖的字段（部分覆盖）。
 */
data class GlassPalette(
    val bg0: Long,
    val bg1: Long,
    val blue: Long,
    val blueDeep: Long,
    val cyan: Long,
    val violet: Long,
    val orange: Long,
    val ink: Long,
    val inkDim: Long,
    val inkFaint: Long,
    val danger: Long,
    val ok: Long,
    val warn: Long,
    val card: Long,
    val cardHigh: Long,
    val field: Long,
    val line: Long,
    val chip: Long,
    val chipSolid: Long,
    val navFill: Long,
    val navFillSolid: Long,
    val navEdge: Long,
    val navEdgeSolid: Long,
    val navPill: Long,
    val navPillSolid: Long,
    val navShadow: Long,
    val navShadowSolid: Long,
    val navIconActive: Long,
    val navIconInactive: Long,
    val navTextActive: Long,
    val navTextInactive: Long,
    val glassTint: List<GlassStop>,
    val glassPillTint: List<GlassStop>,
    val glassPillTintSolid: Long,
    val glassRim: List<GlassStop>,
    val glassScrim: List<GlassStop>,
    val rimStops: List<GlassStop>,
    val depthStops: List<GlassStop>,
    val stroke: Long,
    val cardEdge: Long,
    val shadow: Long,
    val shadowSolid: Long,
    val panelFill: List<GlassStop>,
    val edge: List<GlassStop>,
    val highlight: List<GlassStop>,
    val floatBarTint: List<GlassStop>,
    val floatInset: Long,
    val floatInsetActive: Long,
    val onAccent: Long,
    val accentBorder: Long,
    val choiceSolidBg: Long,
    val choiceBorder: Long,
    val backdropGlows: List<GlassGlow>,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        fun c(name: String, value: Long) { put(name, colorToHex(value)) }
        fun s(name: String, value: List<GlassStop>) { put(name, stopsToJson(value)) }
        c("bg0", bg0); c("bg1", bg1)
        c("blue", blue); c("blueDeep", blueDeep); c("cyan", cyan); c("violet", violet); c("orange", orange)
        c("ink", ink); c("inkDim", inkDim); c("inkFaint", inkFaint)
        c("danger", danger); c("ok", ok); c("warn", warn)
        c("card", card); c("cardHigh", cardHigh); c("field", field); c("line", line)
        c("chip", chip); c("chipSolid", chipSolid)
        c("navFill", navFill); c("navFillSolid", navFillSolid)
        c("navEdge", navEdge); c("navEdgeSolid", navEdgeSolid)
        c("navPill", navPill); c("navPillSolid", navPillSolid)
        c("navShadow", navShadow); c("navShadowSolid", navShadowSolid)
        c("navIconActive", navIconActive); c("navIconInactive", navIconInactive)
        c("navTextActive", navTextActive); c("navTextInactive", navTextInactive)
        s("glassTint", glassTint); s("glassPillTint", glassPillTint)
        c("glassPillTintSolid", glassPillTintSolid)
        s("glassRim", glassRim); s("glassScrim", glassScrim)
        s("rimStops", rimStops); s("depthStops", depthStops)
        c("stroke", stroke); c("cardEdge", cardEdge)
        c("shadow", shadow); c("shadowSolid", shadowSolid)
        s("panelFill", panelFill); s("edge", edge); s("highlight", highlight)
        s("floatBarTint", floatBarTint)
        c("floatInset", floatInset); c("floatInsetActive", floatInsetActive)
        c("onAccent", onAccent); c("accentBorder", accentBorder)
        c("choiceSolidBg", choiceSolidBg); c("choiceBorder", choiceBorder)
        put("backdropGlows", JSONArray().apply {
            backdropGlows.forEach { g ->
                put(JSONObject().apply {
                    put("centerX", g.centerX.toDouble())
                    put("centerY", g.centerY.toDouble())
                    put("radius", g.radius.toDouble())
                    put("stops", stopsToJson(g.stops))
                })
            }
        })
    }

    companion object {
        fun darkDefaults(): GlassPalette = GlassPalette(
            bg0 = 0xFF0B0B0D, bg1 = 0xFF131316,
            blue = 0xFF3482FF, blueDeep = 0xFF2A6BDB, cyan = 0xFF3BA7FF,
            violet = 0xFF7C8CFF, orange = 0xFF3482FF,
            ink = 0xFFF7F7FA, inkDim = 0xFFB7BAC2, inkFaint = 0xFF82858F,
            danger = 0xFFFF5D6C, ok = 0xFF3DD68C, warn = 0xFFFFB84D,
            card = 0xFF17171B, cardHigh = 0xFF1E1E23, field = 0xFF1B1B20,
            line = 0x14FFFFFF, chip = 0x1FFFFFFF, chipSolid = 0xFF1E1E24,
            navFill = 0x9E12161C, navFillSolid = 0xE0121216,
            navEdge = 0x2EFFFFFF, navEdgeSolid = 0x1FFFFFFF,
            navPill = 0x3DFFFFFF, navPillSolid = 0x33FFFFFF,
            navShadow = 0x40000000, navShadowSolid = 0x1F000000,
            navIconActive = 0xFFFFFFFF, navIconInactive = 0xFFC6C9D2,
            navTextActive = 0xFFFFFFFF, navTextInactive = 0xFFB9BCC6,
            // tint 会按 tintLayers 重复叠加：这里按 2 层预补偿，合成后约 26%/16%/9%，不会糊成白板。
            glassTint = stops(0f to 0x22FFFFFF, 0.5f to 0x15FFFFFF, 1f to 0x0CFFFFFF),
            glassPillTint = stops(0f to 0x10FFFFFF, 0.5f to 0x0AFFFFFF, 1f to 0x06FFFFFF),
            glassPillTintSolid = 0xFF2A2A31,
            glassRim = stops(0f to 0xE8FFFFFF, 0.5f to 0x55FFFFFF, 1f to 0x80FFFFFF),
            glassScrim = stops(0f to 0x22FFFFFF, 0.5f to 0x12FFFFFF, 1f to 0x1CFFFFFF),
            rimStops = stops(
                0f to 0xD8FFFFFF, 0.40f to 0x60FFFFFF,
                0.75f to 0x48FFFFFF, 1f to 0xA0FFFFFF,
            ),
            depthStops = stops(
                0f to 0x0AFFFFFF, 0.30f to 0x00000000,
                0.72f to 0x00000000, 1f to 0x4C000000,
            ),
            stroke = 0x44FFFFFF, cardEdge = 0x32FFFFFF,
            shadow = 0x50000000, shadowSolid = 0x28000000,
            panelFill = stops(0f to 0x30FFFFFF, 0.5f to 0x1EFFFFFF, 1f to 0x12FFFFFF),
            edge = stops(0f to 0x54FFFFFF, 0.5f to 0x26FFFFFF, 1f to 0x14FFFFFF),
            highlight = stops(0f to 0x1AFFFFFF, 0.5f to 0xDCFFFFFF, 1f to 0x1AFFFFFF),
            // 交互面板材质：单层约 28% 深色底，模糊后仍能看出底层内容，不再像实心深色板
            floatBarTint = stops(0f to 0x4A15171C, 0.5f to 0x42121418, 1f to 0x3A0F1114),
            floatInset = 0x2AFFFFFF, floatInsetActive = 0x4E3482FF,
            onAccent = 0xFFFFFFFF, accentBorder = 0x4CFFFFFF,
            choiceSolidBg = 0xF2141619, choiceBorder = 0x42FFFFFF,
            backdropGlows = listOf(
                GlassGlow(
                    stops = stops(0f to 0x303482FF, 0.5f to 0x183482FF, 1f to 0x003482FF),
                    centerX = 120f, centerY = -80f, radius = 1300f,
                ),
                GlassGlow(
                    stops = stops(0f to 0x287C8CFF, 1f to 0x007C8CFF),
                    centerX = 900f, centerY = 2100f, radius = 1200f,
                ),
            ),
        )

        fun lightDefaults(): GlassPalette = GlassPalette(
            bg0 = 0xFFF4F5F7, bg1 = 0xFFFFFFFF,
            blue = 0xFF3482FF, blueDeep = 0xFF2A6BDB, cyan = 0xFF3BA7FF,
            violet = 0xFF7C8CFF, orange = 0xFF3482FF,
            ink = 0xFF16171A, inkDim = 0xFF4C5058, inkFaint = 0xFF868B94,
            danger = 0xFFD92B3C, ok = 0xFF1F9D5C, warn = 0xFFB46800,
            card = 0xFFFFFFFF, cardHigh = 0xFFFFFFFF, field = 0xFFEDEFF3,
            line = 0x11000000, chip = 0x0F000000, chipSolid = 0xFFE9ECF1,
            navFill = 0xD0FFFFFF, navFillSolid = 0xF4FFFFFF,
            navEdge = 0x28FFFFFF, navEdgeSolid = 0x20000000,
            navPill = 0x503482FF, navPillSolid = 0x343482FF,
            navShadow = 0x1C000000, navShadowSolid = 0x14000000,
            navIconActive = 0xFF0A0A0C, navIconInactive = 0xFF33363D,
            navTextActive = 0xFF0A0A0C, navTextInactive = 0xFF41444C,
            // tint 会按 tintLayers 重复叠加：这里按 2 层预补偿，合成后约 40%/28%/17%，保持通透。
            glassTint = stops(0f to 0x39FFFFFF, 0.5f to 0x27FFFFFF, 1f to 0x16FFFFFF),
            glassPillTint = stops(0f to 0x30FFFFFF, 0.5f to 0x1FFFFFFF, 1f to 0x12FFFFFF),
            glassPillTintSolid = 0xFFEDF0F5,
            glassRim = stops(0f to 0xEAFFFFFF, 0.5f to 0x32FFFFFF, 1f to 0x8AFFFFFF),
            glassScrim = stops(0f to 0x32FFFFFF, 0.5f to 0x1AFFFFFF, 1f to 0x2AFFFFFF),
            rimStops = stops(
                0f to 0xD8FFFFFF, 0.40f to 0x60FFFFFF,
                0.75f to 0x48FFFFFF, 1f to 0xA0FFFFFF,
            ),
            depthStops = stops(
                0f to 0x2AFFFFFF, 0.30f to 0x00000000,
                0.72f to 0x00000000, 1f to 0x30000000,
            ),
            stroke = 0x2A000000, cardEdge = 0x1E000000,
            shadow = 0x1C000000, shadowSolid = 0x14000000,
            panelFill = stops(0f to 0xF4FFFFFF, 0.5f to 0xDEFFFFFF, 1f to 0xCAFFFFFF),
            edge = stops(0f to 0xCAFFFFFF, 0.5f to 0x72FFFFFF, 1f to 0x4AFFFFFF),
            highlight = stops(0f to 0x1AFFFFFF, 0.5f to 0xFFFFFFFF, 1f to 0x1AFFFFFF),
            // 交互面板材质：单层约 68% 白色底，保留轻折射与边缘弯折
            floatBarTint = stops(0f to 0xAEFFFFFF, 0.5f to 0xAAFFFFFF, 1f to 0xA4F7F8FA),
            floatInset = 0x1A000000, floatInsetActive = 0x3A3482FF,
            onAccent = 0xFFFFFFFF, accentBorder = 0x4CFFFFFF,
            choiceSolidBg = 0xFAFFFFFF, choiceBorder = 0x4A000000,
            backdropGlows = listOf(
                GlassGlow(
                    stops = stops(0f to 0x283482FF, 0.5f to 0x143482FF, 1f to 0x003482FF),
                    centerX = 120f, centerY = -80f, radius = 1300f,
                ),
                GlassGlow(
                    stops = stops(0f to 0x227C8CFF, 1f to 0x007C8CFF),
                    centerX = 900f, centerY = 2100f, radius = 1200f,
                ),
            ),
        )
    }
}

/**
 * 单个玻璃组件的渲染参数。
 *
 * 层数含义（都可配）：
 * - [shadowLayers]：投影层数（1 = 近影，2 = 近影 + 远影，最多 4）
 * - [rimLayers]：边缘层数（0 = 无，1 = 刃口高光，2 = 刃口 + 厚度暗边，3 = 再加一层内缘反光）
 * - [tintLayers]：染色渐变叠加次数（1..4）
 * - [blurDownsample]：模糊前背景降采样倍数（1..4，2 = 缩到 1/2 再模糊放大）
 */
data class GlassEffectConfig(
    // 底栏材质（64dp 基准 / 默认 4dp 模糊 + 24dp 折射 + 40% 表面染色）换算到 px 的默认档：
    // 模糊刻意压小，避免大半径把背景抹成一块纯色；折射带与位移接近 24dp。
    val blurRadiusPx: Float = 14f,
    val blurDownsample: Int = 1,
    val blurEnabled: Boolean = true,
    val shadowRadiusDp: Float = 10f,
    val shadowPressDp: Float = 0f,
    val shadowDepth: Boolean = false,
    val shadowLayers: Int = 1,
    val rimLayers: Int = 1,
    val rimAlpha: Float = 0.32f,
    val rimPressAlpha: Float = 0.10f,
    val rimWidthDp: Float = 0.9f,
    val rimWidthScale: Float = 1f,
    val depthWidthScale: Float = 1f,
    val tintLayers: Int = 1,
    val lensScale: Float = 1f,
    val refractEnabled: Boolean = true,
    val refractShiftDp: Float = 23f,
    val refractZoom: Float = 1f,
    val chroma: Float = 0f,
    val refractSpec: Float = 0f,
    val refractBandDp: Float = 23f,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("blurRadiusPx", blurRadiusPx.toDouble())
        put("blurDownsample", blurDownsample)
        put("blurEnabled", blurEnabled)
        put("shadowRadiusDp", shadowRadiusDp.toDouble())
        put("shadowPressDp", shadowPressDp.toDouble())
        put("shadowDepth", shadowDepth)
        put("shadowLayers", shadowLayers)
        put("rimLayers", rimLayers)
        put("rimAlpha", rimAlpha.toDouble())
        put("rimPressAlpha", rimPressAlpha.toDouble())
        put("rimWidthDp", rimWidthDp.toDouble())
        put("rimWidthScale", rimWidthScale.toDouble())
        put("depthWidthScale", depthWidthScale.toDouble())
        put("tintLayers", tintLayers)
        put("lensScale", lensScale.toDouble())
        put("refractEnabled", refractEnabled)
        put("refractShiftDp", refractShiftDp.toDouble())
        put("refractZoom", refractZoom.toDouble())
        put("chroma", chroma.toDouble())
        put("refractSpec", refractSpec.toDouble())
        put("refractBandDp", refractBandDp.toDouble())
    }

    companion object {
        fun navBar(): GlassEffectConfig = GlassEffectConfig()

        fun floatBar(): GlassEffectConfig = GlassEffectConfig(
            // 弹层/筛选面板：12dp 级模糊 + 半量外壳折射（12dp），单层 68%/28% 表面染色
            blurRadiusPx = 38f,
            blurDownsample = 1,
            blurEnabled = true,
            shadowRadiusDp = 14f,
            shadowPressDp = 0f,
            shadowDepth = false,
            shadowLayers = 1,
            rimLayers = 1,
            rimAlpha = 0.32f,
            rimPressAlpha = 0.12f,
            rimWidthDp = 0.8f,
            rimWidthScale = 1f,
            depthWidthScale = 1f,
            tintLayers = 1,
            lensScale = 1f,
            refractEnabled = true,
            refractShiftDp = 12f,
            refractZoom = 1f,
            chroma = 0f,
            refractSpec = 0f,
            refractBandDp = 12f,
        )

        fun pill(): GlassEffectConfig = GlassEffectConfig(
            // 指示器：静止态只画 10% 黑白表面；运动态才启用 lens(10dp/14dp, depth, 色散)
            blurRadiusPx = 0f,
            blurDownsample = 1,
            blurEnabled = false,
            shadowRadiusDp = 8f,
            shadowPressDp = 4f,
            shadowDepth = true,
            shadowLayers = 1,
            rimLayers = 1,
            rimAlpha = 0.65f,
            rimPressAlpha = 0f,
            rimWidthDp = 1.0f,
            rimWidthScale = 1f,
            depthWidthScale = 1f,
            tintLayers = 1,
            lensScale = 1f,
            refractEnabled = true,
            refractShiftDp = 14f,
            refractZoom = 1f,
            chroma = 0.5f,
            refractSpec = 0f,
            refractBandDp = 10f,
        )
    }
}

/**
 * 内置三档玻璃效果模板（设置页手动选择，不做自动降档）：
 * - [FULL]：完整效果，默认值；
 * - [BALANCED]：降低模糊分辨率/半径，关闭 AGSL 边缘折射，阴影/刃口各留一层；
 * - [SAVER]：关闭背景采样（模糊、折射），仅保留半透明染色与刃口，适合发热或省电场景。
 */
enum class GlassPreset(val key: String) {
    FULL("full"),
    BALANCED("balanced"),
    SAVER("saver");

    fun config(): GlassConfig = when (this) {
        FULL -> GlassConfig()
        BALANCED -> {
            val base = GlassConfig()
            base.copy(
                navBar = base.navBar.copy(
                    blurRadiusPx = 10f,
                    blurDownsample = 2,
                    shadowLayers = 1,
                    rimLayers = 1,
                    // 均衡档仍保留透镜，只收窄折射位移/带宽
                    refractShiftDp = 14f,
                    refractBandDp = 14f,
                ),
                floatBar = base.floatBar.copy(
                    blurRadiusPx = 28f,
                    blurDownsample = 2,
                    shadowLayers = 1,
                    rimLayers = 1,
                    refractShiftDp = 8f,
                    refractBandDp = 8f,
                ),
                pill = base.pill.copy(
                    shadowLayers = 1,
                    rimLayers = 1,
                    // 运动态保留轻量折射，关掉色散
                    refractShiftDp = 10f,
                    refractBandDp = 8f,
                    chroma = 0f,
                ),
            )
        }
        SAVER -> {
            val base = GlassConfig()
            base.copy(
                navBar = base.navBar.copy(
                    blurEnabled = false,
                    blurRadiusPx = 0f,
                    blurDownsample = 1,
                    shadowRadiusDp = 16f,
                    shadowLayers = 1,
                    rimLayers = 1,
                    lensScale = 1f,
                    refractEnabled = false,
                ),
                floatBar = base.floatBar.copy(
                    blurEnabled = false,
                    blurRadiusPx = 0f,
                    blurDownsample = 1,
                    shadowRadiusDp = 16f,
                    shadowLayers = 1,
                    rimLayers = 1,
                    lensScale = 1f,
                    refractEnabled = false,
                ),
                pill = base.pill.copy(
                    blurEnabled = false,
                    blurRadiusPx = 0f,
                    shadowRadiusDp = 8f,
                    shadowLayers = 1,
                    rimLayers = 1,
                    lensScale = 1f,
                    refractEnabled = false,
                ),
            )
        }
    }

    companion object {
        fun fromKey(key: String?): GlassPreset = values().firstOrNull { it.key == key } ?: FULL
    }
}

/** 这组效果在当前系统版本上是否真的会采样背景图层（模糊需 API 31+，AGSL 折射需 API 33+）。 */
fun GlassEffectConfig.samplesBackdrop(): Boolean {
    val sdk = android.os.Build.VERSION.SDK_INT
    return (sdk >= 31 && blurEnabled && blurRadiusPx > 0.5f) ||
        (sdk >= 33 && refractEnabled && refractShiftDp > 0f)
}

/**
 * 液态玻璃总配置：颜色（深/浅两套）+ 底栏 / 悬浮搜索栏 / 选中胶囊三处玻璃参数。
 *
 * 读取顺序：内置三档模板（本地 SP / ui_prefs / glass_preset）或本地自定义 JSON（ui_prefs / glass_config）。
 * 两者互斥：选择模板会清掉自定义 JSON，保存自定义 JSON 会清掉模板键。不进行任何网络下发。
 */
data class GlassConfig(
    // v2：切换为分层液态玻璃材质（低模糊 + 强折射 + 单层表面）；旧版本地 JSON 在加载时会迁移到新效果参数
    val version: Int = 2,
    val dark: GlassPalette = GlassPalette.darkDefaults(),
    val light: GlassPalette = GlassPalette.lightDefaults(),
    val navBar: GlassEffectConfig = GlassEffectConfig.navBar(),
    val floatBar: GlassEffectConfig = GlassEffectConfig.floatBar(),
    val pill: GlassEffectConfig = GlassEffectConfig.pill(),
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("version", version)
        put("dark", dark.toJson())
        put("light", light.toJson())
        put("navBar", navBar.toJson())
        put("floatBar", floatBar.toJson())
        put("pill", pill.toJson())
    }

    companion object {
        fun fromJson(obj: JSONObject, base: GlassConfig = GlassConfig()): GlassConfig {
            val effects = obj.optJSONObject("effects")
            fun effect(name: String, fb: GlassEffectConfig): GlassEffectConfig {
                val o = obj.optJSONObject(name) ?: effects?.optJSONObject(name) ?: return fb
                return parseEffect(o, fb)
            }
            return GlassConfig(
                version = obj.intOr("version", base.version),
                dark = obj.optJSONObject("dark")?.let { parsePalette(it, base.dark) } ?: base.dark,
                light = obj.optJSONObject("light")?.let { parsePalette(it, base.light) } ?: base.light,
                navBar = effect("navBar", base.navBar),
                floatBar = effect("floatBar", base.floatBar),
                pill = effect("pill", base.pill),
            )
        }

        private fun parseEffect(o: JSONObject, base: GlassEffectConfig): GlassEffectConfig =
            GlassEffectConfig(
                blurRadiusPx = o.floatOr("blurRadiusPx", base.blurRadiusPx),
                blurDownsample = o.intOr("blurDownsample", base.blurDownsample).coerceIn(1, 4),
                blurEnabled = o.boolOr("blurEnabled", base.blurEnabled),
                shadowRadiusDp = o.floatOr("shadowRadiusDp", base.shadowRadiusDp),
                shadowPressDp = o.floatOr("shadowPressDp", base.shadowPressDp),
                shadowDepth = o.boolOr("shadowDepth", base.shadowDepth),
                shadowLayers = o.intOr("shadowLayers", base.shadowLayers).coerceIn(1, 4),
                rimLayers = o.intOr("rimLayers", base.rimLayers).coerceIn(0, 3),
                rimAlpha = o.floatOr("rimAlpha", base.rimAlpha),
                rimPressAlpha = o.floatOr("rimPressAlpha", base.rimPressAlpha),
                rimWidthDp = o.floatOr("rimWidthDp", base.rimWidthDp),
                rimWidthScale = o.floatOr("rimWidthScale", base.rimWidthScale),
                depthWidthScale = o.floatOr("depthWidthScale", base.depthWidthScale),
                tintLayers = o.intOr("tintLayers", base.tintLayers).coerceIn(1, 4),
                lensScale = o.floatOr("lensScale", base.lensScale),
                refractEnabled = o.boolOr("refractEnabled", base.refractEnabled),
                refractShiftDp = o.floatOr("refractShiftDp", base.refractShiftDp),
                refractZoom = o.floatOr("refractZoom", base.refractZoom),
                chroma = o.floatOr("chroma", base.chroma),
                refractSpec = o.floatOr("refractSpec", base.refractSpec),
                refractBandDp = o.floatOr("refractBandDp", base.refractBandDp),
            )

        private fun parsePalette(o: JSONObject, base: GlassPalette): GlassPalette = GlassPalette(
            bg0 = o.colorOr("bg0", base.bg0),
            bg1 = o.colorOr("bg1", base.bg1),
            blue = o.colorOr("blue", base.blue),
            blueDeep = o.colorOr("blueDeep", base.blueDeep),
            cyan = o.colorOr("cyan", base.cyan),
            violet = o.colorOr("violet", base.violet),
            orange = o.colorOr("orange", base.orange),
            ink = o.colorOr("ink", base.ink),
            inkDim = o.colorOr("inkDim", base.inkDim),
            inkFaint = o.colorOr("inkFaint", base.inkFaint),
            danger = o.colorOr("danger", base.danger),
            ok = o.colorOr("ok", base.ok),
            warn = o.colorOr("warn", base.warn),
            card = o.colorOr("card", base.card),
            cardHigh = o.colorOr("cardHigh", base.cardHigh),
            field = o.colorOr("field", base.field),
            line = o.colorOr("line", base.line),
            chip = o.colorOr("chip", base.chip),
            chipSolid = o.colorOr("chipSolid", base.chipSolid),
            navFill = o.colorOr("navFill", base.navFill),
            navFillSolid = o.colorOr("navFillSolid", base.navFillSolid),
            navEdge = o.colorOr("navEdge", base.navEdge),
            navEdgeSolid = o.colorOr("navEdgeSolid", base.navEdgeSolid),
            navPill = o.colorOr("navPill", base.navPill),
            navPillSolid = o.colorOr("navPillSolid", base.navPillSolid),
            navShadow = o.colorOr("navShadow", base.navShadow),
            navShadowSolid = o.colorOr("navShadowSolid", base.navShadowSolid),
            navIconActive = o.colorOr("navIconActive", base.navIconActive),
            navIconInactive = o.colorOr("navIconInactive", base.navIconInactive),
            navTextActive = o.colorOr("navTextActive", base.navTextActive),
            navTextInactive = o.colorOr("navTextInactive", base.navTextInactive),
            glassTint = o.stopsOr("glassTint", base.glassTint),
            glassPillTint = o.stopsOr("glassPillTint", base.glassPillTint),
            glassPillTintSolid = o.colorOr("glassPillTintSolid", base.glassPillTintSolid),
            glassRim = o.stopsOr("glassRim", base.glassRim),
            glassScrim = o.stopsOr("glassScrim", base.glassScrim),
            rimStops = o.stopsOr("rimStops", base.rimStops),
            depthStops = o.stopsOr("depthStops", base.depthStops),
            stroke = o.colorOr("stroke", base.stroke),
            cardEdge = o.colorOr("cardEdge", base.cardEdge),
            shadow = o.colorOr("shadow", base.shadow),
            shadowSolid = o.colorOr("shadowSolid", base.shadowSolid),
            panelFill = o.stopsOr("panelFill", base.panelFill),
            edge = o.stopsOr("edge", base.edge),
            highlight = o.stopsOr("highlight", base.highlight),
            floatBarTint = o.stopsOr("floatBarTint", base.floatBarTint),
            floatInset = o.colorOr("floatInset", base.floatInset),
            floatInsetActive = o.colorOr("floatInsetActive", base.floatInsetActive),
            onAccent = o.colorOr("onAccent", base.onAccent),
            accentBorder = o.colorOr("accentBorder", base.accentBorder),
            choiceSolidBg = o.colorOr("choiceSolidBg", base.choiceSolidBg),
            choiceBorder = o.colorOr("choiceBorder", base.choiceBorder),
            backdropGlows = o.glowsOr("backdropGlows", base.backdropGlows),
        )
    }
}

/** 运行时配置仓库：只从本地 SP 读取，变更直接驱动 Compose 重组。 */
object GlassConfigStore {
    private const val PREFS = "ui_prefs"
    private const val KEY = "glass_config"
    private const val PRESET_KEY = "glass_preset"

    private val state = mutableStateOf(GlassConfig())
    val config: State<GlassConfig> get() = state

    fun current(): GlassConfig = state.value

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    /** 启动首帧前调用：同步读 SP，避免先闪一帧默认配色。 */
    fun loadLocal(context: Context) {
        val p = prefs(context)
        val preset = GlassPreset.fromKey(p.getString(PRESET_KEY, null))
        val raw = p.getString(KEY, null)
        state.value = when {
            raw.isNullOrBlank() -> preset.config()
            else -> {
                val parsed = parseJson(raw) ?: preset.config()
                if (parsed.version < 2) {
                    // 旧版 beta.8 及之前保存的自定义配置：保留配色，效果参数迁移到新默认，
                    // 否则旧的 60px 模糊/3.5dp 折射/2 层染色会让新分层渲染看起来仍然“没生效”。
                    val migrated = parsed.copy(
                        version = 2,
                        navBar = GlassEffectConfig.navBar(),
                        floatBar = GlassEffectConfig.floatBar(),
                        pill = GlassEffectConfig.pill(),
                    )
                    p.edit().putString(KEY, migrated.toJson().toString()).apply()
                    migrated
                } else {
                    parsed
                }
            }
        }
    }

    /** 仅更新内存中的预览状态（滑杆拖动时实时生效，不频繁写盘） */
    fun previewLocal(cfg: GlassConfig) {
        state.value = cfg
    }

    /** 保存一份完整配置为本地自定义并立即生效 */
    fun applyLocalConfig(context: Context, cfg: GlassConfig) {
        state.value = cfg
        prefs(context).edit()
            .putString(KEY, cfg.toJson().toString())
            .remove(PRESET_KEY)
            .apply()
    }

    /** 把一份 JSON 写进本地 SP 并立即生效；非法 JSON 返回 false。保存后退出内置模板。 */
    fun applyLocalJson(context: Context, raw: String): Boolean {
        val cfg = parseJson(raw) ?: return false
        applyLocalConfig(context, cfg)
        return true
    }

    /** 当前是否存有本地自定义配置（决定设置页显示「自定义」还是模板名）。 */
    fun hasLocal(context: Context): Boolean = prefs(context).contains(KEY)

    /** 当前选中的内置模板；存在本地自定义 JSON 时返回 null。 */
    fun currentPreset(context: Context): GlassPreset? {
        val p = prefs(context)
        if (p.contains(KEY)) return null
        return GlassPreset.fromKey(p.getString(PRESET_KEY, null))
    }

    /** 选择内置三档模板之一：立即生效并清掉自定义 JSON 覆盖。 */
    fun applyPreset(context: Context, preset: GlassPreset) {
        state.value = preset.config()
        prefs(context).edit()
            .putString(PRESET_KEY, preset.key)
            .remove(KEY)
            .apply()
    }

    /** 清除本地自定义配置，恢复内置默认（完整模板）。 */
    fun resetLocal(context: Context) {
        applyPreset(context, GlassPreset.FULL)
    }

    fun parseJson(raw: String): GlassConfig? = runCatching {
        GlassConfig.fromJson(JSONObject(raw), GlassConfig())
    }.getOrNull()
}

// ---------------- 解析辅助 ----------------

private fun stops(vararg pairs: Pair<Float, Long>): List<GlassStop> =
    pairs.map { GlassStop(it.first, it.second) }

private fun colorToHex(value: Long): String =
    String.format(Locale.US, "#%08X", value and 0xFFFFFFFFL)

private fun stopsToJson(list: List<GlassStop>): JSONArray = JSONArray().apply {
    list.forEach { s ->
        put(JSONObject().apply {
            put("at", s.at.toDouble())
            put("color", colorToHex(s.color))
        })
    }
}

private fun colorOf(v: Any?, fallback: Long): Long {
    if (v == null || v == JSONObject.NULL) return fallback
    if (v is Number) return v.toLong() and 0xFFFFFFFFL
    val s = v.toString().trim().removePrefix("#").removePrefix("0x").removePrefix("0X")
    if (s.isEmpty()) return fallback
    val parsed = s.toLongOrNull(16) ?: return fallback
    return when (s.length) {
        6 -> 0xFF000000L or parsed
        8 -> parsed and 0xFFFFFFFFL
        else -> fallback
    }
}

private fun parseStops(arr: JSONArray?, fallback: List<GlassStop>): List<GlassStop> {
    if (arr == null) return fallback
    val out = ArrayList<GlassStop>(arr.length())
    val n = arr.length()
    for (i in 0 until n) {
        val o = arr.optJSONObject(i) ?: continue
        if (!o.has("color")) continue
        val defaultAt = if (n <= 1) 0f else i.toFloat() / (n - 1).toFloat()
        val at = o.floatOr("at", defaultAt).coerceIn(0f, 1f)
        out.add(GlassStop(at, colorOf(o.opt("color"), 0L)))
    }
    return out.sortedBy { it.at }
}

private fun parseGlows(arr: JSONArray?, fallback: List<GlassGlow>): List<GlassGlow> {
    if (arr == null) return fallback
    val out = ArrayList<GlassGlow>(arr.length())
    for (i in 0 until arr.length()) {
        val o = arr.optJSONObject(i) ?: continue
        val st = parseStops(o.optJSONArray("stops"), emptyList())
        if (st.size < 2) continue
        out.add(
            GlassGlow(
                stops = st,
                centerX = o.floatOr("centerX", 0f),
                centerY = o.floatOr("centerY", 0f),
                radius = o.floatOr("radius", 1000f).coerceAtLeast(1f),
            ),
        )
    }
    return out
}

private fun JSONObject.floatOr(key: String, fallback: Float): Float {
    if (!has(key) || isNull(key)) return fallback
    return when (val v = opt(key)) {
        is Number -> v.toFloat()
        is String -> v.toFloatOrNull() ?: fallback
        else -> fallback
    }
}

private fun JSONObject.intOr(key: String, fallback: Int): Int {
    if (!has(key) || isNull(key)) return fallback
    return when (val v = opt(key)) {
        is Number -> v.toInt()
        is String -> v.toIntOrNull() ?: fallback
        else -> fallback
    }
}

private fun JSONObject.boolOr(key: String, fallback: Boolean): Boolean {
    if (!has(key) || isNull(key)) return fallback
    return when (val v = opt(key)) {
        is Boolean -> v
        is String -> v.equals("true", ignoreCase = true) || v == "1"
        is Number -> v.toInt() != 0
        else -> fallback
    }
}

private fun JSONObject.colorOr(key: String, fallback: Long): Long =
    if (!has(key) || isNull(key)) fallback else colorOf(opt(key), fallback)

private fun JSONObject.stopsOr(key: String, fallback: List<GlassStop>): List<GlassStop> =
    parseStops(optJSONArray(key), fallback)

private fun JSONObject.glowsOr(key: String, fallback: List<GlassGlow>): List<GlassGlow> =
    parseGlows(optJSONArray(key), fallback)