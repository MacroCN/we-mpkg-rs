package com.wempkg.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.draw.clip
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** 双栏时按左右两列各自累计高度，把下一张卡片放到较矮的一列，消除按行对齐产生的空白 */
@Composable
internal fun SettingsCardGrid(
    twoCol: Boolean,
    modifier: Modifier = Modifier,
    /** 列间距；折叠屏竖向折痕时由调用方放大到折痕中缝宽度 */
    gap: Dp = 12.dp,
    content: @Composable () -> Unit,
) {
    Layout(content = content, modifier = modifier) { measurables, constraints ->
        val gapPx = gap.roundToPx()
        val fullW = constraints.maxWidth
        val cardW = if (twoCol) ((fullW - gapPx).coerceAtLeast(0)) / 2 else fullW
        val childConstraints = Constraints(minWidth = cardW, maxWidth = cardW)
        val placeables = measurables.map { it.measure(childConstraints) }
        if (!twoCol) {
            var y = 0
            val positions = placeables.map { p ->
                val top = y
                y += p.height + gapPx
                top
            }
            layout(fullW, (y - gapPx).coerceAtLeast(0)) {
                placeables.forEachIndexed { i, p -> p.placeRelative(0, positions[i]) }
            }
        } else {
            var yLeft = 0
            var yRight = 0
            val positions = ArrayList<Pair<Int, Int>>(placeables.size)
            for (p in placeables) {
                if (yLeft <= yRight) {
                    positions.add(0 to yLeft)
                    yLeft += p.height + gapPx
                } else {
                    positions.add(cardW + gapPx to yRight)
                    yRight += p.height + gapPx
                }
            }
            layout(fullW, (maxOf(yLeft, yRight) - gapPx).coerceAtLeast(0)) {
                placeables.forEachIndexed { i, p ->
                    p.placeRelative(positions[i].first, positions[i].second)
                }
            }
        }
    }
}

@Composable
internal fun SettingsCard(title: String, modifier: Modifier = Modifier.fillMaxWidth(), content: @Composable () -> Unit) {
    GlassPanel(modifier, padding = PaddingValues(horizontal = 16.dp, vertical = 12.dp)) {
        Text(title, color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
        Spacer(Modifier.height(4.dp))
        content()
    }
}

/**
 * 一级页上的开关行：左边标题 + 一行说明，右边是自绘的胶囊开关。
 * 为什么不用 Material3 的 Switch：这里的底色/滑轨都走 Glass 调色板，默认 M3 开关
 * 在深色玻璃底上会亮成一块白，跟整页风格对不上。
 */
@Composable
fun SettingToggleRow(
    label: String,
    summary: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
) {
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 52.dp)
            .clickable { onCheckedChange(!checked) }
            .padding(vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(label, color = Glass.Ink, fontSize = 13.sp)
            Spacer(Modifier.height(2.dp))
            Text(summary, color = Glass.InkFaint, fontSize = 12.sp, lineHeight = 17.sp)
        }
        Spacer(Modifier.width(12.dp))
        SwitchPill(checked) { onCheckedChange(it) }
    }
}

/** 胶囊开关本体：轨道 46x28，滑块 22，开着时滑块靠右并铺强调色 */
@Composable
fun SwitchPill(checked: Boolean, onCheckedChange: (Boolean) -> Unit) {
    val trackW = 46.dp
    val trackH = 28.dp
    val pad = 3.dp
    val knob = trackH - pad * 2
    Row(
        Modifier
            .size(trackW, trackH)
            .clip(RoundedCornerShape(50))
            .background(if (checked) Glass.Blue else Glass.chipSolid)
            .clickable { onCheckedChange(!checked) }
            .padding(pad),
        horizontalArrangement = if (checked) Arrangement.End else Arrangement.Start,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.size(knob).clip(RoundedCornerShape(50)).background(Color.White))
    }
}

@Composable
internal fun SettingRow(
    label: String,
    summary: String,
    chevron: Boolean = true,
    danger: Boolean = false,
    onClick: (() -> Unit)? = null,
) {
    val clickModifier = if (onClick != null) Modifier.clickable { onClick.invoke() } else Modifier
    Row(
        Modifier
            .fillMaxWidth()
            .then(clickModifier)
            .heightIn(min = 48.dp)
            .padding(vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            label,
            color = if (danger) Glass.Danger else Glass.Ink,
            fontSize = 13.sp,
            modifier = Modifier.weight(0.9f),
        )
        Text(
            summary,
            color = Glass.InkFaint,
            fontSize = 12.sp,
            textAlign = TextAlign.End,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1.1f).padding(start = 12.dp),
        )
        if (chevron) {
            Text(
                "›",
                color = if (danger) Glass.Danger else Glass.InkFaint,
                fontSize = 18.sp,
                modifier = Modifier.padding(start = 8.dp),
            )
        }
    }
}

/** 需要完整展示内容的值行：标题在上、内容在下，允许自然换行，不再单行省略 */
@Composable
internal fun SettingStackRow(label: String, summary: String) {
    Column(
        Modifier
            .fillMaxWidth()
            .padding(vertical = 10.dp),
    ) {
        Text(label, color = Glass.Ink, fontSize = 13.sp)
        Spacer(Modifier.height(3.dp))
        Text(summary, color = Glass.InkFaint, fontSize = 12.sp, lineHeight = 18.sp)
    }
}

/** 性能模式三档选择：纵向卡片列出，标题和说明各有独立行距，避免挤在窄下拉菜单里 */
@Composable
internal fun PowerModeSelector(
    selectedKey: String,
    glassEnabled: Boolean,
    onSelect: (String) -> Unit,
) {
    val options = listOf(
        PowerMode.PERFORMANCE.key to t("性能", "Performance"),
        PowerMode.BALANCED.key to t("平衡", "Balanced"),
        PowerMode.SAVER.key to t("省电", "Saver"),
    )
    Column(
        Modifier.fillMaxWidth().padding(top = 6.dp, bottom = 2.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        options.forEach { (key, label) ->
            val selected = key == selectedKey
            val brief = when (key) {
                PowerMode.BALANCED.key -> if (glassEnabled) t(
                    "轻量玻璃效果 · 纹理 16 张/批 · 原尺寸预览",
                    "Lighter glass · 16 textures/batch · full-size previews",
                ) else t("纹理 16 张/批 · 原尺寸预览", "16 textures/batch · full-size previews")
                PowerMode.SAVER.key -> if (glassEnabled) t(
                    "关闭玻璃模糊 · 纹理 8 张/批 · 下采样静态预览",
                    "No glass blur · 8 textures/batch · downsampled static previews",
                ) else t("纹理 8 张/批 · 下采样静态预览", "8 textures/batch · downsampled static previews")
                else -> if (glassEnabled) t(
                    "完整玻璃效果 · 纹理 32 张/批 · 原尺寸预览",
                    "Full glass · 32 textures/batch · full-size previews",
                ) else t("纹理 32 张/批 · 原尺寸预览", "32 textures/batch · full-size previews")
            }
            Row(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(14.dp))
                    .background(
                        if (selected) Glass.Blue.copy(alpha = if (Glass.dark) 0.18f else 0.10f)
                        else Glass.chipSolid.copy(alpha = if (Glass.dark) 0.45f else 0.55f),
                    )
                    .border(
                        1.dp,
                        if (selected) Glass.Blue.copy(alpha = 0.55f) else Glass.line,
                        RoundedCornerShape(14.dp),
                    )
                    .clickable { onSelect(key) }
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.Top,
            ) {
                Box(
                    Modifier
                        .padding(top = 1.dp)
                        .size(18.dp)
                        .clip(RoundedCornerShape(50))
                        .background(if (selected) Glass.Blue else Color.Transparent)
                        .border(1.5.dp, if (selected) Glass.Blue else Glass.InkFaint.copy(alpha = 0.55f), RoundedCornerShape(50)),
                    contentAlignment = Alignment.Center,
                ) {
                    if (selected) {
                        Box(Modifier.size(7.dp).clip(RoundedCornerShape(50)).background(Color.White))
                    }
                }
                Spacer(Modifier.width(10.dp))
                Column(Modifier.weight(1f)) {
                    Text(
                        label,
                        color = if (selected) Glass.Blue else Glass.Ink,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                    Spacer(Modifier.height(2.dp))
                    Text(
                        brief,
                        color = if (selected) Glass.InkDim else Glass.InkFaint,
                        fontSize = 11.5.sp,
                        lineHeight = 16.sp,
                    )
                }
            }
        }
    }
}

internal fun powerModeLabel(key: String): String = when (key) {
    PowerMode.BALANCED.key -> t("平衡","Balanced")
    PowerMode.SAVER.key -> t("省电","Saver")
    else -> t("性能","Performance")
}

internal fun powerModeSummary(key: String, glassEnabled: Boolean = true): String = when (key) {
    PowerMode.BALANCED.key -> if (glassEnabled) t(
        "玻璃降低模糊与折射；纹理批量 16 张；列表图按原尺寸解码",
        "Lighter glass; 16 textures per batch; full-size list previews",
    ) else t(
        "纹理批量 16 张；列表图按原尺寸解码",
        "16 textures per batch; full-size list previews",
    )
    PowerMode.SAVER.key -> if (glassEnabled) t(
        "玻璃关闭模糊/折射；纹理 8 张/批；列表图下采样、静态帧并收紧解码预算",
        "Blur/refraction off; 8 textures per batch; downsampled static previews with tighter decode budget",
    ) else t(
        "纹理 8 张/批；列表图下采样、静态帧并收紧解码预算",
        "8 textures per batch; downsampled static previews with tighter decode budget",
    )
    else -> if (glassEnabled) t(
        "玻璃完整效果；纹理批量 32 张；列表图按原尺寸解码",
        "Full glass effect; 32 textures per batch; full-size list previews",
    ) else t(
        "纹理批量 32 张；列表图按原尺寸解码",
        "32 textures per batch; full-size list previews",
    )
}

internal fun dataSaverSummary(cfg: DataSaverConfig): String =
    if (cfg.anyEnabled) t("已开启 ${cfg.enabledCount} 项", "${cfg.enabledCount} on") else t("未开启", "Off")

@Composable
internal fun SettingSelectRow(
    label: String,
    value: String,
    selected: String,
    options: List<Pair<String, String>>,
    optionDescriptions: Map<String, String> = emptyMap(),
    onSelect: (String) -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val menuWidth = minOf(maxWidth, 280.dp)
        Row(
            Modifier
                .fillMaxWidth()
                .clickable { expanded = true }
                .heightIn(min = 48.dp)
                .padding(vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                label,
                color = Glass.Ink,
                fontSize = 13.sp,
                modifier = Modifier.weight(0.9f),
            )
            Row(
                Modifier.weight(1.1f).padding(start = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    value,
                    color = Glass.InkFaint,
                    fontSize = 12.sp,
                    textAlign = TextAlign.End,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Text(
                    "▾",
                    color = Glass.InkFaint,
                    fontSize = 14.sp,
                    modifier = Modifier.padding(start = 6.dp),
                )
            }
        }
        DropdownMenu(
            expanded = expanded,
            onDismissRequest = { expanded = false },
            modifier = Modifier.width(menuWidth),
            offset = DpOffset(maxWidth - menuWidth, 2.dp),
            shape = RoundedCornerShape(14.dp),
            containerColor = Glass.cardHigh,
            tonalElevation = 0.dp,
            shadowElevation = 12.dp,
        ) {
            options.forEach { (key, text) ->
                val desc = optionDescriptions[key]
                DropdownMenuItem(
                    text = {
                        Column {
                            Text(text, color = Glass.Ink, fontSize = 13.sp)
                            if (!desc.isNullOrBlank()) {
                                Text(desc, color = Glass.InkFaint, fontSize = 10.5.sp, lineHeight = 14.sp)
                            }
                        }
                    },
                    trailingIcon = {
                        if (key == selected) Text("✓", color = Glass.Blue, fontSize = 13.sp)
                    },
                    onClick = {
                        expanded = false
                        onSelect(key)
                    },
                )
            }
        }
    }
}

@Composable
internal fun SettingsRowDivider() {
    Box(Modifier.fillMaxWidth().height(1.dp).background(Glass.line))
}

@Composable
internal fun cleanupGroupLabel(key: String, fallback: String): String = when (key) {
    "temp" -> t("打包临时文件", "Packing temp")
    "local" -> t("本机导入任务缓存", "Local import tasks")
    "plans" -> t("续转计划", "Resume plans")
    "shader" -> t("着色器缓存", "Shader cache")
    "preview" -> t("播放/预览缓存", "Play/preview cache")
    "manifests" -> t("清单缓存", "Manifest cache")
    "residue" -> t("成品目录临时残留", "Output temp residue")
    "toolbox" -> t("工具箱提取/解包", "Toolbox extract/unpack")
    "logs" -> t("日志", "Logs")
    "other" -> t("其他缓存", "Other cache")
    else -> fallback.ifBlank { t("其他缓存", "Other cache") }
}

@Composable
internal fun SheetTitle(text: String) {
    Text(text, color = Glass.Ink, fontSize = 18.sp, fontWeight = FontWeight.Bold)
    Spacer(Modifier.height(12.dp))
}

@Composable
internal fun SheetFooter(onDone: () -> Unit) {
    Spacer(Modifier.height(20.dp))
    GlassButton(t("完成","Done"), modifier = Modifier.fillMaxWidth(), onClick = onDone)
}

@Composable
internal fun InfoRow(label: String, value: String) {
    Row(Modifier.fillMaxWidth().padding(vertical = 4.dp)) {
        Text(
            label,
            color = Glass.InkFaint,
            fontSize = 12.sp,
            modifier = Modifier.weight(0.4f),
        )
        Text(
            value,
            color = Glass.InkDim,
            fontSize = 12.sp,
            textAlign = TextAlign.End,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(0.6f).padding(start = 12.dp),
        )
    }
}
