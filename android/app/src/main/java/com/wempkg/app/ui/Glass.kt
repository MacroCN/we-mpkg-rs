package com.wempkg.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.blur
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** 液态玻璃色板：深蓝黑底 + 冷光高光 + 一点紫粉的虹彩 */
object Glass {
    val Bg0 = Color(0xFF05070C)
    val Bg1 = Color(0xFF0A1322)
    val Bg2 = Color(0xFF101E30)
    val Ink = Color(0xFFF3F7FF)
    val InkDim = Color(0xFF9EADC4)
    val InkFaint = Color(0xFF6A7A90)
    val Cyan = Color(0xFF6ED2FF)
    val Violet = Color(0xFFA98CFF)
    val Pink = Color(0xFFFF9FD0)
    val Danger = Color(0xFFFF7B8C)
    val Ok = Color(0xFF67E2B4)

    /** 玻璃体主色：顶部更亮、底部接近透明，模拟折射后的纵向衰减 */
    val panelFill = Brush.verticalGradient(
        listOf(Color(0x2BFFFFFF), Color(0x12FFFFFF), Color(0x08FFFFFF)),
    )

    /** 虹彩描边：左冷右暖，角落更亮 */
    val edge = Brush.linearGradient(
        listOf(
            Color(0x59FFFFFF),
            Color(0x2E6ED2FF),
            Color(0x26A98CFF),
            Color(0x14FFFFFF),
        ),
    )
}

/** 背景：深色渐变 + 三团模糊光斑，Compose 的 blur 在 12 以下自动退化为不模糊 */
@Composable
fun GlassBackdrop() {
    Box(Modifier.fillMaxSize().background(Brush.verticalGradient(listOf(Glass.Bg0, Glass.Bg1, Glass.Bg0)))) {
        Blob(Glass.Cyan.copy(alpha = 0.30f), 300.dp, 40.dp, (-90).dp)
        Blob(Glass.Violet.copy(alpha = 0.24f), 260.dp, 200.dp, 120.dp)
        Blob(Glass.Pink.copy(alpha = 0.12f), 220.dp, 260.dp, 300.dp)
    }
}

@Composable
private fun Blob(color: Color, size: Dp, x: Dp, y: Dp) {
    Box(
        Modifier
            .offset(x = x, y = y)
            .size(size)
            .blur(90.dp)
            .background(Brush.radialGradient(listOf(color, Color.Transparent)), CircleShape),
    )
}

/** 一块玻璃面板：投影 + 内渐变 + 虹彩描边，内容纵向排列 */
@Composable
fun GlassPanel(
    modifier: Modifier = Modifier,
    shape: Shape = RoundedCornerShape(24.dp),
    padding: PaddingValues = PaddingValues(16.dp),
    elevated: Boolean = false,
    content: @Composable ColumnScope.() -> Unit,
) {
    Column(
        modifier
            .shadow(if (elevated) 24.dp else 12.dp, shape, clip = false)
            .clip(shape)
            .background(Glass.panelFill)
            .border(1.dp, Glass.edge, shape)
            .padding(padding),
        content = content,
    )
}

/** 玻璃按钮：主按钮带冷光渐变，次按钮只留描边 */
@Composable
fun GlassButton(
    text: String,
    modifier: Modifier = Modifier,
    primary: Boolean = false,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val shape = RoundedCornerShape(18.dp)
    val fill = if (primary) {
        Brush.horizontalGradient(listOf(Glass.Cyan.copy(alpha = 0.85f), Glass.Violet.copy(alpha = 0.80f)))
    } else {
        Brush.verticalGradient(listOf(Color(0x22FFFFFF), Color(0x0AFFFFFF)))
    }
    Box(
        modifier
            .clip(shape)
            .background(if (enabled) fill else Brush.verticalGradient(listOf(Color(0x14FFFFFF), Color(0x08FFFFFF))))
            .border(1.dp, if (primary) SolidColor(Color(0x66FFFFFF)) else Glass.edge, shape)
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 11.dp),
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
            .background(Color(0x14FFFFFF))
            .border(1.dp, Color(0x26FFFFFF), RoundedCornerShape(50))
            .padding(horizontal = 10.dp, vertical = 4.dp),
    ) {
        Text(text, color = Glass.InkDim, fontSize = 11.sp)
    }
}

/** 顶部标题区：大标题 + 副标题，右侧可放操作 */
@Composable
fun GlassHeader(title: String, subtitle: String, trailing: @Composable RowScope.() -> Unit = {}) {
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Column {
            Text(title, color = Glass.Ink, fontSize = 24.sp, fontWeight = FontWeight.Bold)
            Text(subtitle, color = Glass.InkFaint, fontSize = 12.sp)
        }
        Row(verticalAlignment = Alignment.CenterVertically, content = trailing)
    }
}

/** 底部导航：整条玻璃条 + 选中项的高光胶囊 */
@Composable
fun GlassNavBar(selected: Int, onSelect: (Int) -> Unit, items: List<Pair<String, String>>) {
    Row(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 10.dp)
            .clip(RoundedCornerShape(26.dp))
            .background(Brush.verticalGradient(listOf(Color(0x26FFFFFF), Color(0x0AFFFFFF))))
            .border(1.dp, Glass.edge, RoundedCornerShape(26.dp))
            .padding(6.dp),
        horizontalArrangement = Arrangement.SpaceEvenly,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        items.forEachIndexed { index, (glyph, label) ->
            val active = index == selected
            Box(
                Modifier
                    .weight(1f)
                    .clip(RoundedCornerShape(20.dp))
                    .background(
                        if (active) {
                            Brush.horizontalGradient(
                                listOf(Glass.Cyan.copy(alpha = 0.28f), Glass.Violet.copy(alpha = 0.24f)),
                            )
                        } else {
                            Brush.verticalGradient(listOf(Color.Transparent, Color.Transparent))
                        },
                    )
                    .clickable { onSelect(index) }
                    .padding(vertical = 8.dp),
                contentAlignment = Alignment.Center,
            ) {
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Text(glyph, fontSize = 15.sp, color = if (active) Glass.Ink else Glass.InkFaint)
                    Text(
                        label,
                        fontSize = 11.sp,
                        color = if (active) Glass.Ink else Glass.InkFaint,
                        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                    )
                }
            }
        }
    }
}

/** 空态/错误提示的玻璃卡 */
@Composable
fun GlassHint(text: String, modifier: Modifier = Modifier, action: (@Composable () -> Unit)? = null) {
    GlassPanel(modifier.fillMaxWidth(), padding = PaddingValues(18.dp)) {
        Text(text, color = Glass.InkDim, fontSize = 13.sp, lineHeight = 20.sp)
        if (action != null) {
            Box(Modifier.padding(top = 12.dp)) { action() }
        }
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
                    Brush.horizontalGradient(listOf(Glass.Cyan.copy(alpha = 0.35f), Glass.Violet.copy(alpha = 0.30f)))
                } else {
                    Brush.verticalGradient(listOf(Color(0x14FFFFFF), Color(0x08FFFFFF)))
                },
            )
            .border(1.dp, if (selected) Color(0x59FFFFFF) else Color(0x26FFFFFF), shape)
            .clickable(onClick = onClick)
            .padding(horizontal = 11.dp, vertical = 6.dp),
    ) {
        Text(text, color = if (selected) Glass.Ink else Glass.InkDim, fontSize = 11.sp)
    }
}

/** 玻璃输入框：占位文案 + 可选密码模式，多行用于贴凭据 */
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
        cursorBrush = SolidColor(Glass.Cyan),
        visualTransformation = if (password) PasswordVisualTransformation() else VisualTransformation.None,
        modifier = modifier,
        decorationBox = { inner ->
            Box(
                Modifier
                    .fillMaxWidth()
                    .heightIn(min = minHeight)
                    .clip(RoundedCornerShape(16.dp))
                    .background(Brush.verticalGradient(listOf(Color(0x1AFFFFFF), Color(0x08FFFFFF)))
                    )
                    .border(1.dp, Color(0x26FFFFFF), RoundedCornerShape(16.dp))
                    .padding(horizontal = 12.dp, vertical = 10.dp),
            ) {
                if (value.isEmpty()) Text(placeholder, color = Glass.InkFaint, fontSize = 13.sp)
                inner()
            }
        },
    )
}
