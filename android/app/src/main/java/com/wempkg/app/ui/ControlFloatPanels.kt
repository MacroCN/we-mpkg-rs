package com.wempkg.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import java.util.Locale
import kotlin.math.roundToInt

/** 浮窗外壳：居中卡片 + 半透明遮罩，点外部或返回键关闭 */
@Composable
private fun FloatCardDialog(
    title: String,
    subtitle: String,
    onDismiss: () -> Unit,
    content: @Composable ColumnScope.() -> Unit,
) {
    val shape = RoundedCornerShape(26.dp)
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        Box(
            Modifier
                .fillMaxSize()
                .windowInsetsPadding(WindowInsets.safeDrawing)
                .padding(horizontal = 14.dp, vertical = 24.dp),
            contentAlignment = Alignment.Center,
        ) {
            Box(
                Modifier
                    .fillMaxWidth()
                    .fillMaxHeight(0.86f)
                    .widthIn(max = 560.dp)
                    .shadow(24.dp, shape)
                    .clip(shape)
                    .background(Glass.Bg0)
                    .border(1.dp, if (Glass.dark) Color(0x33FFFFFF) else Color(0x14000000), shape),
            ) {
                Column(Modifier.fillMaxSize()) {
                    Row(
                        Modifier.fillMaxWidth().padding(start = 18.dp, end = 14.dp, top = 14.dp, bottom = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(Modifier.weight(1f)) {
                            Text(title, color = Glass.Ink, fontSize = 19.sp, fontWeight = FontWeight.Bold)
                            Text(
                                subtitle,
                                color = Glass.InkFaint,
                                fontSize = 11.sp,
                                lineHeight = 16.sp,
                            )
                        }
                        Spacer(Modifier.width(8.dp))
                        GlassButton(t("关闭", "Close"), compact = true, onClick = onDismiss)
                    }
                    content()
                }
            }
        }
    }
}

@Composable
private fun PanelToggleRow(
    label: String,
    summary: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 50.dp).padding(vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(label, color = Glass.Ink, fontSize = 13.sp)
            Spacer(Modifier.height(2.dp))
            Text(summary, color = Glass.InkFaint, fontSize = 11.sp, lineHeight = 15.sp)
        }
        Spacer(Modifier.width(10.dp))
        SwitchPill(checked, onCheckedChange)
    }
}

@Composable
private fun PanelDivider() {
    Box(Modifier.fillMaxWidth().height(1.dp).background(Glass.line))
}

@Composable
private fun FloatSliderRow(
    label: String,
    valueText: String,
    value: Float,
    range: ClosedFloatingPointRange<Float>,
    steps: Int = 0,
    enabled: Boolean = true,
    onChange: (Float) -> Unit,
    onFinished: () -> Unit,
) {
    Column(Modifier.fillMaxWidth()) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(
                label,
                color = if (enabled) Glass.Ink else Glass.InkFaint,
                fontSize = 13.sp,
                modifier = Modifier.weight(1f),
            )
            Text(valueText, color = Glass.InkDim, fontSize = 12.sp)
        }
        Slider(
            value = value,
            onValueChange = onChange,
            onValueChangeFinished = onFinished,
            valueRange = range,
            steps = steps,
            enabled = enabled,
            modifier = Modifier.fillMaxWidth().height(32.dp),
            colors = SliderDefaults.colors(
                thumbColor = Color.White,
                activeTrackColor = Glass.Blue,
                inactiveTrackColor = if (Glass.dark) Color(0x33FFFFFF) else Color(0x22000000),
            ),
        )
    }
}

/** 玻璃配置浮窗：主要参数滑杆实时预览；JSON 编辑保留在底部不显眼入口 */
@Composable
fun GlassConfigFloat(onDismiss: () -> Unit, onOpenJson: () -> Unit) {
    val context = LocalContext.current
    var draft by remember { mutableStateOf(GlassConfigStore.current()) }
    var dirty by remember { mutableStateOf(false) }
    var tab by remember { mutableStateOf("navBar") }

    fun persistIfDirty() {
        if (dirty) {
            GlassConfigStore.applyLocalConfig(context, GlassConfigStore.current())
            dirty = false
        }
    }

    fun updateEffect(transform: (GlassEffectConfig) -> GlassEffectConfig) {
        val next = when (tab) {
            "floatBar" -> draft.copy(floatBar = transform(draft.floatBar))
            "pill" -> draft.copy(pill = transform(draft.pill))
            else -> draft.copy(navBar = transform(draft.navBar))
        }
        draft = next
        GlassConfigStore.previewLocal(next)
        dirty = true
    }

    fun finish() {
        persistIfDirty()
        onDismiss()
    }

    val e = when (tab) {
        "floatBar" -> draft.floatBar
        "pill" -> draft.pill
        else -> draft.navBar
    }
    val fmt = { v: Float -> String.format(Locale.US, "%.2f", v) }

    FloatCardDialog(
        title = t("玻璃参数", "Glass tuning"),
        subtitle = t("拖动滑杆实时预览，修改会保存为本地自定义配置", "Drag to preview live; changes are saved as a local custom config"),
        onDismiss = { finish() },
    ) {
        Column(
            Modifier.fillMaxWidth().weight(1f).verticalScroll(rememberScrollState())
                .padding(horizontal = 18.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                GlassChoiceChip(t("底栏", "Nav bar"), tab == "navBar", dense = true) { tab = "navBar" }
                GlassChoiceChip(t("悬浮栏", "Float bar"), tab == "floatBar", dense = true) { tab = "floatBar" }
                GlassChoiceChip(t("胶囊", "Pill"), tab == "pill", dense = true) { tab = "pill" }
            }
            PanelDivider()
            PanelToggleRow(
                label = t("背景模糊", "Background blur"),
                summary = t("关闭后不再对后方内容做模糊采样，更省性能", "Disables blur sampling for better performance"),
                checked = e.blurEnabled,
                onCheckedChange = { v ->
                    updateEffect { it.copy(blurEnabled = v) }
                    persistIfDirty()
                },
            )
            FloatSliderRow(
                label = t("模糊半径", "Blur radius"),
                valueText = t("${e.blurRadiusPx.roundToInt()} px", "${e.blurRadiusPx.roundToInt()} px"),
                value = e.blurRadiusPx.coerceIn(0f, 64f),
                range = 0f..64f,
                enabled = e.blurEnabled,
                onChange = { v ->
                    draft = when (tab) {
                        "floatBar" -> draft.copy(floatBar = draft.floatBar.copy(blurRadiusPx = v))
                        "pill" -> draft.copy(pill = draft.pill.copy(blurRadiusPx = v))
                        else -> draft.copy(navBar = draft.navBar.copy(blurRadiusPx = v))
                    }
                    GlassConfigStore.previewLocal(draft)
                    dirty = true
                },
                onFinished = { persistIfDirty() },
            )
            PanelDivider()
            PanelToggleRow(
                label = t("边缘折射", "Edge refraction"),
                summary = t("透镜折射与高光，关闭后只保留玻璃染色", "Lens refraction and highlight; off keeps tint only"),
                checked = e.refractEnabled,
                onCheckedChange = { v ->
                    updateEffect { it.copy(refractEnabled = v) }
                    persistIfDirty()
                },
            )
            FloatSliderRow(
                label = t("折射位移", "Refraction shift"),
                valueText = String.format(Locale.US, "%.0f dp", e.refractShiftDp),
                value = e.refractShiftDp.coerceIn(0f, 40f),
                range = 0f..40f,
                enabled = e.refractEnabled,
                onChange = { v ->
                    draft = when (tab) {
                        "floatBar" -> draft.copy(floatBar = draft.floatBar.copy(refractShiftDp = v))
                        "pill" -> draft.copy(pill = draft.pill.copy(refractShiftDp = v))
                        else -> draft.copy(navBar = draft.navBar.copy(refractShiftDp = v))
                    }
                    GlassConfigStore.previewLocal(draft)
                    dirty = true
                },
                onFinished = { persistIfDirty() },
            )
            FloatSliderRow(
                label = t("折射带宽", "Refraction band"),
                valueText = String.format(Locale.US, "%.0f dp", e.refractBandDp),
                value = e.refractBandDp.coerceIn(0f, 40f),
                range = 0f..40f,
                enabled = e.refractEnabled,
                onChange = { v ->
                    draft = when (tab) {
                        "floatBar" -> draft.copy(floatBar = draft.floatBar.copy(refractBandDp = v))
                        "pill" -> draft.copy(pill = draft.pill.copy(refractBandDp = v))
                        else -> draft.copy(navBar = draft.navBar.copy(refractBandDp = v))
                    }
                    GlassConfigStore.previewLocal(draft)
                    dirty = true
                },
                onFinished = { persistIfDirty() },
            )
            PanelDivider()
            FloatSliderRow(
                label = t("刃口亮度", "Rim brightness"),
                valueText = fmt(e.rimAlpha),
                value = e.rimAlpha.coerceIn(0f, 1f),
                range = 0f..1f,
                onChange = { v ->
                    draft = when (tab) {
                        "floatBar" -> draft.copy(floatBar = draft.floatBar.copy(rimAlpha = v))
                        "pill" -> draft.copy(pill = draft.pill.copy(rimAlpha = v))
                        else -> draft.copy(navBar = draft.navBar.copy(rimAlpha = v))
                    }
                    GlassConfigStore.previewLocal(draft)
                    dirty = true
                },
                onFinished = { persistIfDirty() },
            )
            FloatSliderRow(
                label = t("染色层数", "Tint layers"),
                valueText = t("${e.tintLayers} 层", "${e.tintLayers} layers"),
                value = e.tintLayers.toFloat().coerceIn(1f, 4f),
                range = 1f..4f,
                steps = 2,
                onChange = { v ->
                    val n = v.roundToInt().coerceIn(1, 4)
                    updateEffect { it.copy(tintLayers = n) }
                },
                onFinished = { persistIfDirty() },
            )
            FloatSliderRow(
                label = t("阴影半径", "Shadow radius"),
                valueText = String.format(Locale.US, "%.0f dp", e.shadowRadiusDp),
                value = e.shadowRadiusDp.coerceIn(0f, 30f),
                range = 0f..30f,
                onChange = { v ->
                    draft = when (tab) {
                        "floatBar" -> draft.copy(floatBar = draft.floatBar.copy(shadowRadiusDp = v))
                        "pill" -> draft.copy(pill = draft.pill.copy(shadowRadiusDp = v))
                        else -> draft.copy(navBar = draft.navBar.copy(shadowRadiusDp = v))
                    }
                    GlassConfigStore.previewLocal(draft)
                    dirty = true
                },
                onFinished = { persistIfDirty() },
            )
        }
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TextButton(
                onClick = {
                    persistIfDirty()
                    onOpenJson()
                },
            ) {
                Text(
                    t("高级：编辑 JSON", "Advanced: edit JSON"),
                    color = Glass.InkFaint,
                    fontSize = 11.sp,
                )
            }
            Spacer(Modifier.weight(1f))
            GlassButton(t("完成", "Done"), primary = true, compact = true) { finish() }
        }
    }
}

/** 省流模式浮窗：逐项开关，互不影响 */
@Composable
fun DataSaverFloat(onDismiss: () -> Unit) {
    val context = LocalContext.current
    var cfg by remember { mutableStateOf(GlassBridge.dataSaverConfig) }
    fun set(next: DataSaverConfig) {
        cfg = next
        applyDataSaverConfig(context, next)
    }

    FloatCardDialog(
        title = t("省流模式", "Data saver"),
        subtitle = t("按需选择省流项目，可单独开启或关闭；只影响自动请求，不影响主动下载", "Pick each saving option independently; only automatic requests are affected"),
        onDismiss = onDismiss,
    ) {
        Column(
            Modifier.fillMaxWidth().weight(1f).verticalScroll(rememberScrollState())
                .padding(horizontal = 18.dp),
        ) {
            PanelToggleRow(
                label = t("列表预览仅用缓存", "List previews from cache only"),
                summary = t("不自动下载未缓存的缩略图，未命中时显示占位提示", "Do not download uncached thumbnails; show a placeholder instead"),
                checked = cfg.cachedOnlyPreviews,
                onCheckedChange = { set(cfg.copy(cachedOnlyPreviews = it)) },
            )
            PanelDivider()
            PanelToggleRow(
                label = t("停止翻页预取", "Disable next-page prefetch"),
                summary = t("工坊列表不再提前加载下一页，改为滑到底后手动触发", "Stop prefetching the next page; load manually at the bottom"),
                checked = cfg.disablePrefetch,
                onCheckedChange = { set(cfg.copy(disablePrefetch = it)) },
            )
            PanelDivider()
            PanelToggleRow(
                label = t("详情主图仅用缓存", "Detail image from cache only"),
                summary = t("打开壁纸详情时只显示已缓存封面，不自动下载大图", "Show cached detail covers only; do not download large previews automatically"),
                checked = cfg.cachedOnlyDetail,
                onCheckedChange = { set(cfg.copy(cachedOnlyDetail = it)) },
            )
            PanelDivider()
            PanelToggleRow(
                label = t("启动不自动刷新工坊", "Skip startup workshop refresh"),
                summary = t("已有本地缓存时跳过启动自动刷新列表与筛选分组；下拉刷新或改筛选仍会联网", "When cached data exists, skip startup list/filter refresh; pull-to-refresh or filter changes still fetch"),
                checked = cfg.skipBrowseRefresh,
                onCheckedChange = { set(cfg.copy(skipBrowseRefresh = it)) },
            )
            Spacer(Modifier.height(8.dp))
            Text(
                t("提示：省流不会拦截你主动打开的详情、下载或手动刷新。", "Tip: manual detail opening, downloads and refreshes are never blocked."),
                color = Glass.InkFaint,
                fontSize = 11.sp,
                lineHeight = 16.sp,
            )
        }
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Spacer(Modifier.weight(1f))
            GlassButton(t("完成", "Done"), primary = true, compact = true, onClick = onDismiss)
        }
    }
}
