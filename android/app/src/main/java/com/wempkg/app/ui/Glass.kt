package com.wempkg.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * Liquid Glass（折射玻璃）而不是 glassmorphism（毛玻璃）。
 * 关键词：玻璃后面要有鲜艳内容、边缘更亮更弯、只有浮层/控件是玻璃，内容本身不透明。
 */
object Glass {
    val Bg0 = Color(0xFF060608)
    val Bg1 = Color(0xFF0B0B10)
    val Ink = Color(0xFFFAFAFC)
    val InkDim = Color(0xFFC3C5CE)
    val InkFaint = Color(0xFF878A96)

    val Orange = Color(0xFFFF7A2E)
    val Pink = Color(0xFFFF2E86)
    val Violet = Color(0xFF7C5CFF)
    val Cyan = Color(0xFF21D4D4)

    val Danger = Color(0xFFFF6B7A)
    val Ok = Color(0xFF4BE3A2)

    /** 玻璃本体：几乎透明、低着色，靠后面的彩色背景透出来 */
    val panelFill = Brush.verticalGradient(
        listOf(Color(0x16FFFFFF), Color(0x08FFFFFF), Color(0x03FFFFFF)),
    )

    /** 镜面高光边：上缘亮白，斜向衰减，右下带一点点色散 */
    val edge = Brush.linearGradient(
        listOf(
            Color(0x8AFFFFFF),
            Color(0x33FFFFFF),
            Color(0x1AFF7A2E),
            Color(0x12FFFFFF),
        ),
    )

    /** 边缘色散（只在边缘轻轻一点，不做彩虹描边） */
    val dispersion = Brush.linearGradient(
        listOf(
            Color(0x0021D4D4),
            Color(0x2E21D4D4),
            Color(0x00FFFFFF),
            Color(0x2AFF2E86),
            Color(0x00FF7A2E),
        ),
    )

    val accent = Brush.horizontalGradient(listOf(Orange, Pink))
}

/** 背景：近黑底 + 大片鲜艳渐变（玻璃要折射的东西），不是一团糊的模糊圆 */
@Composable
fun GlassBackdrop() {
    Box(
        Modifier
            .fillMaxSize()
            .background(Brush.verticalGradient(listOf(Color(0xFF070709), Color(0xFF020203)))),
    ) {
        Box(
            Modifier
                .fillMaxSize()
                .background(
                    Brush.radialGradient(
                        listOf(Glass.Orange.copy(alpha = 0.85f), Glass.Orange.copy(alpha = 0.30f), Color.Transparent),
                        center = Offset(40f, 60f),
                        radius = 900f,
                    ),
                ),
        )
        Box(
            Modifier
                .fillMaxSize()
                .background(
                    Brush.radialGradient(
                        listOf(Glass.Violet.copy(alpha = 0.78f), Glass.Violet.copy(alpha = 0.26f), Color.Transparent),
                        center = Offset(1000f, 500f),
                        radius = 1100f,
                    ),
                ),
        )
        Box(
            Modifier
                .fillMaxSize()
                .background(
                    Brush.radialGradient(
                        listOf(Glass.Pink.copy(alpha = 0.55f), Color.Transparent),
                        center = Offset(200f, 1500f),
                        radius = 900f,
                    ),
                ),
        )
        Box(
            Modifier
                .fillMaxSize()
                .background(
                    Brush.radialGradient(
                        listOf(Glass.Cyan.copy(alpha = 0.36f), Color.Transparent),
                        center = Offset(900f, 1800f),
                        radius = 800f,
                    ),
                ),
        )
        // 底部压暗一点，保证列表文字可读
        Box(
            Modifier
                .fillMaxSize()
                .background(
                    Brush.verticalGradient(
                        listOf(Color(0x00000000), Color(0x1A000000), Color(0x88000000)),
                    ),
                ),
        )
    }
}

/** 玻璃面板：清透 + 上缘镜面高光 + 边缘细微色散 + 柔和投影 */
@Composable
fun GlassPanel(
    modifier: Modifier = Modifier,
    shape: Shape = RoundedCornerShape(28.dp),
    padding: PaddingValues = PaddingValues(16.dp),
    elevated: Boolean = false,
    content: @Composable ColumnScope.() -> Unit,
) {
    Box(
        modifier
            .shadow(
                if (elevated) 28.dp else 14.dp,
                shape,
                clip = false,
                ambientColor = Color(0x66000000),
                spotColor = Color(0x88000000),
            )
            .clip(shape)
            .background(Glass.panelFill)
            .border(1.dp, Glass.edge, shape)
            .border(0.6.dp, Glass.dispersion, shape),
    ) {
        // 上缘的一道细高光，模拟弧面反射
        Box(
            Modifier
                .fillMaxWidth()
                .height(1.2.dp)
                .padding(horizontal = 26.dp)
                .background(
                    Brush.horizontalGradient(
                        listOf(Color(0x00FFFFFF), Color(0xE6FFFFFF), Color(0x00FFFFFF)),
                    ),
                ),
        )
        Column(Modifier.padding(padding), content = content)
    }
}

/** 主按钮：暖色渐变玻璃；次按钮：清透描边 */
@Composable
fun GlassButton(
    text: String,
    modifier: Modifier = Modifier,
    primary: Boolean = false,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val shape = RoundedCornerShape(18.dp)
    Box(
        modifier
            .clip(shape)
            .background(
                when {
                    !enabled -> Brush.verticalGradient(listOf(Color(0x10FFFFFF), Color(0x08FFFFFF)))
                    primary -> Brush.horizontalGradient(
                        listOf(Glass.Orange.copy(alpha = 0.92f), Glass.Pink.copy(alpha = 0.88f)),
                    )
                    else -> Brush.verticalGradient(listOf(Color(0x1AFFFFFF), Color(0x06FFFFFF)))
                },
            )
            .border(1.dp, if (primary && enabled) SolidColor(Color(0x99FFFFFF)) else Glass.edge, shape)
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 18.dp, vertical = 11.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text,
            color = if (enabled) Glass.Ink else Glass.InkFaint,
            fontSize = 14.sp,
            fontWeight = if (primary) FontWeight.SemiBold else FontWeight.Medium,
        )
    }
}

/** 标签胶囊 */
@Composable
fun GlassChip(text: String, modifier: Modifier = Modifier) {
    Box(
        modifier
            .clip(RoundedCornerShape(50))
            .background(Color(0x0FFFFFFF))
            .border(0.8.dp, Color(0x2EFFFFFF), RoundedCornerShape(50))
            .padding(horizontal = 10.dp, vertical = 4.dp),
    ) {
        Text(text, color = Glass.InkDim, fontSize = 11.sp)
    }
}

/** 可选择的胶囊（画质档位/模式开关） */
@Composable
fun GlassChoiceChip(text: String, selected: Boolean, onClick: () -> Unit) {
    val shape = RoundedCornerShape(50)
    Box(
        Modifier
            .clip(shape)
            .background(
                if (selected) {
                    Brush.horizontalGradient(listOf(Glass.Orange.copy(alpha = 0.40f), Glass.Pink.copy(alpha = 0.32f)))
                } else {
                    Brush.verticalGradient(listOf(Color(0x12FFFFFF), Color(0x04FFFFFF)))
                },
            )
            .border(1.dp, if (selected) Color(0x8AFFFFFF) else Color(0x24FFFFFF), shape)
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 6.dp),
    ) {
        Text(
            text,
            color = if (selected) Glass.Ink else Glass.InkDim,
            fontSize = 11.sp,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
        )
    }
}

/** 顶部标题：大字号、紧字距，副标题小写灰 */
@Composable
fun GlassHeader(title: String, subtitle: String, trailing: @Composable RowScope.() -> Unit = {}) {
    Row(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 20.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Column {
            Text(
                title,
                color = Glass.Ink,
                fontSize = 26.sp,
                fontWeight = FontWeight.Black,
                letterSpacing = (-0.4).sp,
            )
            Text(subtitle, color = Glass.InkFaint, fontSize = 11.sp, letterSpacing = 0.6.sp)
        }
        Row(verticalAlignment = Alignment.CenterVertically, content = trailing)
    }
}

/** 底部导航：真正浮起来的一条玻璃胶囊 */
@Composable
fun GlassNavBar(selected: Int, onSelect: (Int) -> Unit, items: List<Pair<String, String>>) {
    Row(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 6.dp)
            .shadow(18.dp, RoundedCornerShape(26.dp), clip = false, ambientColor = Color(0x66000000), spotColor = Color(0x99000000))
            .clip(RoundedCornerShape(26.dp))
            .background(Glass.panelFill)
            .border(1.dp, Glass.edge, RoundedCornerShape(26.dp))
            .border(0.6.dp, Glass.dispersion, RoundedCornerShape(26.dp))
            .padding(horizontal = 5.dp, vertical = 4.dp),
        horizontalArrangement = Arrangement.SpaceEvenly,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        items.forEachIndexed { index, (glyph, label) ->
            val active = index == selected
            Box(
                Modifier
                    .weight(1f)
                    .clip(RoundedCornerShape(24.dp))
                    .background(
                        if (active) {
                            Brush.horizontalGradient(
                                listOf(Glass.Orange.copy(alpha = 0.32f), Glass.Pink.copy(alpha = 0.26f)),
                            )
                        } else {
                            Brush.verticalGradient(listOf(Color.Transparent, Color.Transparent))
                        },
                    )
                    .clickable { onSelect(index) }
                    .padding(vertical = 5.dp),
                contentAlignment = Alignment.Center,
            ) {
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Text(glyph, fontSize = 13.sp, color = if (active) Glass.Ink else Glass.InkFaint)
                    Text(
                        label,
                        fontSize = 9.sp,
                        color = if (active) Glass.Ink else Glass.InkFaint,
                        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                    )
                }
            }
        }
    }
}

/** 空态/错误提示：半透明小卡 */
@Composable
fun GlassHint(text: String, modifier: Modifier = Modifier, action: (@Composable () -> Unit)? = null) {
    GlassPanel(modifier.fillMaxWidth(), padding = PaddingValues(18.dp)) {
        Text(text, color = Glass.InkDim, fontSize = 13.sp, lineHeight = 20.sp)
        if (action != null) {
            Box(Modifier.padding(top = 12.dp)) { action() }
        }
    }
}

/** 玻璃输入框：清透底 + 细描边 */
@Composable
fun GlassInput(
    value: String,
    onValueChange: (String) -> Unit,
    placeholder: String,
    modifier: Modifier = Modifier,
    singleLine: Boolean = true,
    password: Boolean = false,
    minHeight: Dp = 44.dp,
) {
    BasicTextField(
        value = value,
        onValueChange = onValueChange,
        singleLine = singleLine,
        textStyle = TextStyle(color = Glass.Ink, fontSize = 13.sp, lineHeight = 20.sp),
        cursorBrush = SolidColor(Glass.Orange),
        visualTransformation = if (password) PasswordVisualTransformation() else VisualTransformation.None,
        modifier = modifier,
        decorationBox = { inner ->
            Box(
                Modifier
                    .fillMaxWidth()
                    .heightIn(min = minHeight)
                    .clip(RoundedCornerShape(16.dp))
                    .background(Brush.verticalGradient(listOf(Color(0x10FFFFFF), Color(0x04FFFFFF)))
                    )
                    .border(0.8.dp, Color(0x26FFFFFF), RoundedCornerShape(16.dp))
                    .padding(horizontal = 12.dp, vertical = 10.dp),
            ) {
                if (value.isEmpty()) Text(placeholder, color = Glass.InkFaint, fontSize = 13.sp)
                inner()
            }
        },
    )
}
