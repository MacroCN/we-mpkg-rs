package com.wempkg.app.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.snap
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.asComposeRenderEffect
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.graphics.BlurEffect
import androidx.compose.ui.graphics.layer.GraphicsLayer
import androidx.compose.ui.graphics.layer.drawLayer
import androidx.compose.ui.graphics.TileMode
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.unit.IntSize
import kotlin.math.roundToInt
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlin.math.cos
import kotlin.math.sin

/**
 * Miuix 风格 + 液态玻璃：
 * - 版式按 Miuix/HyperOS：大圆角（22~32dp）、大标题、胶囊按钮、克制的灰阶层级；
 * - 玻璃只用在浮层与导航上：半透明 + 上缘高光 + 极细描边，内容卡片保持实底以保证可读性；
 * - 背景接近纯色，只留两层极淡的冷色光晕给玻璃提供折射层次，不铺彩色渐变。
 */
object Glass {
    /** 当前主题；由 GlassApp 按「跟随系统/浅色/深色」设置写入 */
    var dark by mutableStateOf(true)
        private set

    fun applyDark(v: Boolean) {
        if (dark != v) dark = v
    }

    val Bg0: Color get() = if (dark) Color(0xFF0B0B0D) else Color(0xFFF4F5F7)
    val Bg1: Color get() = if (dark) Color(0xFF131316) else Color(0xFFFFFFFF)

    val Ink: Color get() = if (dark) Color(0xFFF7F7FA) else Color(0xFF16171A)
    val InkDim: Color get() = if (dark) Color(0xFFB7BAC2) else Color(0xFF4C5058)
    val InkFaint: Color get() = if (dark) Color(0xFF82858F) else Color(0xFF868B94)

    /** Miuix 强调色 */
    val Blue = Color(0xFF3482FF)
    val BlueDeep = Color(0xFF2A6BDB)

    /** 供主题/状态复用（保持名字稳定） */
    val Cyan = Color(0xFF3BA7FF)
    val Violet = Color(0xFF7C8CFF)
    val Orange = Color(0xFF3482FF)

    val Danger: Color get() = if (dark) Color(0xFFFF5D6C) else Color(0xFFD92B3C)
    val Ok: Color get() = if (dark) Color(0xFF3DD68C) else Color(0xFF1F9D5C)
    /** 提醒色：Web 类型不能打包这类「能用但有坑」的提示 */
    val Warn: Color get() = if (dark) Color(0xFFFFB84D) else Color(0xFFB46800)

    /** 内容卡片 */
    val card: Color get() = if (dark) Color(0xFF17171B) else Color(0xFFFFFFFF)
    val cardHigh: Color get() = if (dark) Color(0xFF1E1E23) else Color(0xFFFFFFFF)

    /** 输入框 / 筛选区 */
    val field: Color get() = if (dark) Color(0xFF1B1B20) else Color(0xFFEDEFF3)

    /** 极细分隔线 */
    val line: Color get() = if (dark) Color(0x14FFFFFF) else Color(0x11000000)

    /** 浅色胶囊底（次按钮 / 标签 / 未选中项） */
    val chip: Color get() = if (dark) Color(0x1FFFFFFF) else Color(0x0F000000)
    val chipSolid: Color get() = if (dark) Color(0xFF1E1E24) else Color(0xFFE9ECF1)

    /** 玻璃面板填充 */
    /** 底栏：半透明玻璃实底（要能透出底下卡片，但不能糊成一片） */
    val NavFill: Color get() = if (dark) Color(0x9E12161C) else Color(0xB8FFFFFF)
    val NavEdge: Color get() = if (dark) Color(0x2EFFFFFF) else Color(0x1AFFFFFF)
    val NavPill: Color get() = if (dark) Color(0x3DFFFFFF) else Color(0x403482FF)
    val NavShadow: Color get() = if (dark) Color(0x40000000) else Color(0x14000000)

    /**
     * 液态玻璃的三个色层（对齐 BiliPai / iOS26 的做法）：
     * - glassTint：极薄的染色，只负责把底下模糊内容"提"起来，不糊白
     * - glassRim：刃口高光，上亮下暗，玻璃的厚度感全靠这圈线
     * - glassPill：选中胶囊比底栏再厚一档，能做出一层叠一层的透镜
     */
    val glassTint: Brush get() = if (dark) {
        Brush.verticalGradient(listOf(Color(0x33FFFFFF), Color(0x1FFFFFFF), Color(0x14FFFFFF)))
    } else {
        Brush.verticalGradient(listOf(Color(0x52FFFFFF), Color(0x38FFFFFF), Color(0x1FFFFFFF)))
    }

    val glassPillTint: Brush get() = if (dark) {
        // 深色底上染色一高就成浅灰板，边缘再叠描边就成了「圆环」；压到能看出选中即可
        Brush.verticalGradient(listOf(Color(0x2EFFFFFF), Color(0x1CFFFFFF), Color(0x12FFFFFF)))
    } else {
        Brush.verticalGradient(listOf(Color(0x5AFFFFFF), Color(0x3AFFFFFF), Color(0x24FFFFFF)))
    }

    val glassRimColors: List<Color> get() = if (dark) {
        listOf(Color(0x99FFFFFF), Color(0x1AFFFFFF), Color(0x4DFFFFFF))
    } else {
        listOf(Color(0xD9FFFFFF), Color(0x1FFFFFFF), Color(0x73FFFFFF))
    }

    val glassRim: Brush get() = Brush.verticalGradient(glassRimColors)

    /** 玻璃里的可读性压色：只压中间一条，边缘保持通透 */
    val glassScrim: Brush get() = if (dark) {
        Brush.verticalGradient(listOf(Color(0x14FFFFFF), Color(0x0AFFFFFF), Color(0x14FFFFFF)))
    } else {
        Brush.verticalGradient(listOf(Color(0x1FFFFFFF), Color(0x0FFFFFFF), Color(0x1FFFFFFF)))
    }

    /** 控件统一描边：按钮 / 胶囊 / 输入框 / 卡片都用这一条，避免有的有一圈线、有的没有 */
    val stroke: Color get() = if (dark) Color(0x33FFFFFF) else Color(0x1A000000)
    /** 卡片描边：比控件再淡一档，白底卡片上是一条若隐若现的墨线 */
    val cardEdge: Color get() = if (dark) Color(0x24FFFFFF) else Color(0x12000000)

    /** 卡片/面板的统一投影色：只做柔和落影，不做四面泛光（泛光就是之前那圈怪阴影） */
    val Shadow: Color get() = if (dark) Color(0x40000000) else Color(0x12000000)

    val panelFill: Brush get() = if (dark) {
        Brush.verticalGradient(listOf(Color(0x1FFFFFFF), Color(0x14FFFFFF), Color(0x0DFFFFFF)))
    } else {
        Brush.verticalGradient(listOf(Color(0xE6FFFFFF), Color(0xCCFFFFFF), Color(0xB3FFFFFF)))
    }

    /** 玻璃边缘 */
    val edge: Brush get() = if (dark) {
        Brush.verticalGradient(listOf(Color(0x40FFFFFF), Color(0x14FFFFFF), Color(0x0AFFFFFF)))
    } else {
        Brush.verticalGradient(listOf(Color(0xB3FFFFFF), Color(0x59FFFFFF), Color(0x33FFFFFF)))
    }

    val highlight: Brush get() = if (dark) {
        Brush.horizontalGradient(listOf(Color(0x00FFFFFF), Color(0xB3FFFFFF), Color(0x00FFFFFF)))
    } else {
        Brush.horizontalGradient(listOf(Color(0x00FFFFFF), Color(0xFFFFFFFF), Color(0x00FFFFFF)))
    }

    val accent: Brush get() = SolidColor(Blue)
}

/** 背景：近纯色 + 两层极淡冷光，给玻璃一点折射内容 */
@Composable
fun GlassBackdrop() {
    Box(Modifier.fillMaxSize().background(Glass.Bg0)) {
        Box(
            Modifier
                .fillMaxSize()
                .background(
                    Brush.radialGradient(
                        listOf(
                            Color(if (Glass.dark) 0x1F3482FF else 0x143482FF),
                            Color(if (Glass.dark) 0x0A3482FF else 0x083482FF),
                            Color.Transparent,
                        ),
                        center = Offset(120f, -80f),
                        radius = 1100f,
                    ),
                ),
        )
        Box(
            Modifier
                .fillMaxSize()
                .background(
                    Brush.radialGradient(
                        listOf(Color(if (Glass.dark) 0x147C8CFF else 0x0F7C8CFF), Color.Transparent),
                        center = Offset(900f, 2100f),
                        radius = 1000f,
                    ),
                ),
        )
    }
}

/** 玻璃浮层：半透明填充 + 上缘高光 + 收边 */
@Composable
fun GlassPanel(
    modifier: Modifier = Modifier,
    shape: Shape = RoundedCornerShape(28.dp),
    padding: PaddingValues = PaddingValues(18.dp),
    elevated: Boolean = false,
    content: @Composable ColumnScope.() -> Unit,
) {
    Box(
        modifier
            .shadow(
                if (elevated) 14.dp else 6.dp,
                shape,
                clip = false,
                ambientColor = Color.Transparent,
                spotColor = Glass.Shadow,
            )
            .clip(shape)
            .background(Glass.panelFill)
            .border(1.dp, Glass.edge, shape),
    ) {
        Box(
            Modifier
                .fillMaxWidth()
                .height(1.dp)
                .padding(horizontal = 28.dp)
                .background(Glass.highlight),
        )
        Column(Modifier.padding(padding), content = content)
    }
}

/** 按钮：Miuix 胶囊，主按钮实底蓝，次按钮浅玻璃 */
@Composable
fun GlassButton(
    text: String,
    modifier: Modifier = Modifier,
    primary: Boolean = false,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val shape = RoundedCornerShape(50)
    Box(
        modifier
            .clip(shape)
            .background(
                when {
                    !enabled -> SolidColor(Glass.chipSolid)
                    primary -> SolidColor(Glass.Blue)
                    else -> SolidColor(Glass.chip)
                },
            )
            .border(
                1.dp,
                if (primary && enabled) Color(0x33FFFFFF) else Glass.stroke,
                shape,
            )
            .clickable(enabled = enabled, onClick = onClick)
            .height(36.dp)
            .padding(horizontal = 16.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text,
            color = if (enabled) Glass.Ink else Glass.InkFaint,
            fontSize = 13.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            softWrap = false,
        )
    }
}

/** 只读标签 */
@Composable
fun GlassChip(text: String, modifier: Modifier = Modifier) {
    Box(
        modifier
            .clip(RoundedCornerShape(50))
            .background(Glass.chip)
            .border(1.dp, Glass.stroke, RoundedCornerShape(50))
            .padding(horizontal = 10.dp, vertical = 5.dp),
    ) {
        Text(text, color = Glass.InkDim, fontSize = 11.sp)
    }
}

/** 可选胶囊：选中 = Miuix 蓝实底 */
@Composable
fun GlassChoiceChip(
    text: String,
    selected: Boolean,
    modifier: Modifier = Modifier,
    /** 紧凑模式：左右内边距收窄，用于必须挤进一行的筛选条 */
    dense: Boolean = false,
    onClick: () -> Unit,
) {
    val shape = RoundedCornerShape(50)
    Box(
        modifier
            .clip(shape)
            // 未选中也走玻璃：透明底 + 一圈极细刃口，和搜索框/底栏是同一套材质
            .background(if (selected) SolidColor(Glass.Blue) else Glass.glassTint)
            .border(
                1.dp,
                if (selected) Color(0x33FFFFFF) else (if (Glass.dark) Color(0x2EFFFFFF) else Color(0x33000000)),
                shape,
            )
            .clickable(onClick = onClick)
            .height(36.dp)
            .padding(horizontal = if (dense) 11.dp else 14.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text,
            color = if (selected) Color.White else Glass.InkDim,
            // 紧凑模式字号降到 12sp：筛选条必须一行放得下 5 个 chip（带计数也不折行）
            fontSize = if (dense) 12.sp else 13.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            softWrap = false,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/** 页面大标题：Miuix 的「大标题 + 小副标」 */
@Composable
fun GlassHeader(title: String, subtitle: String, trailing: @Composable RowScope.() -> Unit = {}) {
    Row(
        Modifier
            .fillMaxWidth()
            .padding(start = 22.dp, end = 20.dp, top = 18.dp, bottom = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Column {
            Text(
                title,
                color = Glass.Ink,
                fontSize = 28.sp,
                fontWeight = FontWeight.Bold,
                letterSpacing = (-0.5).sp,
            )
            Text(subtitle, color = Glass.InkFaint, fontSize = 12.sp)
        }
        Row(verticalAlignment = Alignment.CenterVertically, content = trailing)
    }
}

/** 导航图标：统一 18~20dp 视觉重量，避免用字符时大小不一 */
@Composable
fun NavGlyph(kind: Int, tint: Color, modifier: Modifier = Modifier) {
    Canvas(modifier) {
        val s = size.minDimension
        val c = Offset(size.width / 2f, size.height / 2f)
        val sw = s * 0.1f
        when (kind) {
            0 -> {
                val r = s * 0.33f
                val path = Path().apply {
                    moveTo(c.x, c.y - r)
                    lineTo(c.x + r, c.y)
                    lineTo(c.x, c.y + r)
                    lineTo(c.x - r, c.y)
                    close()
                }
                drawPath(path, tint, style = Stroke(width = sw, join = StrokeJoin.Round))
            }
            1 -> {
                drawLine(tint, Offset(c.x, c.y - s * 0.30f), Offset(c.x, c.y + s * 0.12f), sw, StrokeCap.Round)
                drawLine(tint, Offset(c.x - s * 0.17f, c.y - s * 0.02f), Offset(c.x, c.y + s * 0.15f), sw, StrokeCap.Round)
                drawLine(tint, Offset(c.x + s * 0.17f, c.y - s * 0.02f), Offset(c.x, c.y + s * 0.15f), sw, StrokeCap.Round)
                drawLine(tint, Offset(c.x - s * 0.24f, c.y + s * 0.30f), Offset(c.x + s * 0.24f, c.y + s * 0.30f), sw, StrokeCap.Round)
            }
            2 -> {
                for (i in -1..1) {
                    val y = c.y + i * s * 0.21f
                    drawLine(tint, Offset(c.x - s * 0.24f, y), Offset(c.x + s * 0.24f, y), sw, StrokeCap.Round)
                }
            }
            else -> {
                drawCircle(tint, radius = s * 0.16f, center = c, style = Stroke(width = sw))
                for (i in 0 until 8) {
                    val a = (Math.PI * i / 4).toFloat()
                    val x1 = c.x + s * 0.24f * cos(a)
                    val y1 = c.y + s * 0.24f * sin(a)
                    val x2 = c.x + s * 0.33f * cos(a)
                    val y2 = c.y + s * 0.33f * sin(a)
                    drawLine(tint, Offset(x1, y1), Offset(x2, y2), sw, StrokeCap.Round)
                }
            }
        }
    }
}

/** 底部导航：悬浮玻璃胶囊 + 随选中项滑动的药丸 + 按下/拖动的“水滴跟手”反馈（参考 IT 之家） */
@Composable
fun GlassNavBar(
    selected: Int,
    onSelect: (Int) -> Unit,
    items: List<Pair<String, String>>,
    /** 页面横向滑动时的连续位置（currentPage + offsetFraction），药丸跟着手指走 */
    progress: Float = -1f,
    /** 底下的内容被录进这一层：底栏把它局部放大 + 模糊后裁进胶囊，就是透镜折射 */
    lensLayer: GraphicsLayer? = null,
    /** 双击同一格：回到该页顶部 */
    onDoubleTap: (Int) -> Unit = {},
) {
    if (items.isEmpty()) return
    val padH = 26.dp
    val padV = 8.dp
    val gap = 6.dp
    val barH = 62.dp
    // 胶囊在窗口里的绝对位置：折射层要把整屏内容平移过来才画得对
    var barOrigin by remember { mutableStateOf<Offset?>(null) }
    // 药丸在窗口里的绝对位置：药丸内部那层“水滴透镜”要靠它对齐
    var pillOrigin by remember { mutableStateOf<Offset?>(null) }
    // 按住时药丸该停在哪一格（-1 = 没按住）：只用于「松手落到哪一页 + 过格震动」
    var hoverIdx by remember { mutableStateOf(-1) }
    var pressed by remember { mutableStateOf(false) }
    // 按住拖动时药丸的连续位置（胶囊坐标 px）：跟手指连续走，不跳格，这样拖动才是顺的
    var dragPx by remember { mutableStateOf<Float?>(null) }
    // 拖动速度（px/s）→ 横向拉长（水流被拖着走的那种形变）
    var dragVel by remember { mutableStateOf(0f) }
    // 横向形变的目标值：拖动时按速度给，松手归零；实际绘制值由弹簧过渡，
    // 以前松手直接把 stretch 置 0，宽度会「啪」一下弹回，这是顿挫感的主要来源之一
    var stretchTarget by remember { mutableStateOf(0f) }
    // 过格震动的节流时间戳（BiliPai 的做法：同一次拖动里两次 tick 至少隔 50ms，不然是嗡嗡一片）
    var lastTickMs by remember { mutableStateOf(0L) }
    // 四个图标的真实中心（窗口坐标）：命中和药丸都以它为准，不再靠 dp 公式推算
    val iconCx = remember { mutableStateListOf<Float>() }
    // 手势层的左缘（窗口坐标）：手指坐标是这一层内的，换算成窗口坐标才好比
    var rowLeftX by remember { mutableStateOf(0f) }
    val pressP by animateFloatAsState(
        targetValue = if (pressed) 1f else 0f,
        animationSpec = spring(dampingRatio = 0.5f, stiffness = Spring.StiffnessMediumLow),
        label = "press",
    )
    // 形变平滑：松手回弹走弹簧，而不是瞬间归零
    val stretch by animateFloatAsState(
        targetValue = stretchTarget,
        animationSpec = spring(dampingRatio = 0.85f, stiffness = 320f),
        label = "stretch",
    )
    // 拖动强度（0=没拖，1=正在拖）：药丸跟着手指就鼓一点，这是「膨胀」的第二个来源
    val dragP by animateFloatAsState(
        targetValue = if (dragPx != null) 1f else 0f,
        animationSpec = spring(dampingRatio = 0.75f, stiffness = 380f),
        label = "dragP",
    )
    // 底栏图标/文字单独录一层：药丸的透镜就是采样这一层（放大它），这样玻璃压在图标上时才有折射
    val iconLayer = androidx.compose.ui.graphics.rememberGraphicsLayer()
    // 按压强度：按住或拖动时鼓起来，松手弹簧回落。膨胀、透镜、色散全挂在这个值上，
    // 静置时它是 0，所以药丸就是一块平的玻璃，只有刃口反光
    val pressMix = maxOf(pressP, dragP)
    val haptic = LocalHapticFeedback.current
    val density = LocalDensity.current
    // 双击回顶：上一次点按落在哪一格 + 什么时候（同一格 400ms 内两次算双击）
    var lastTapSlot by remember { mutableStateOf(-1) }
    var lastTapMs by remember { mutableStateOf(0L) }

    BoxWithConstraints(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = padH, vertical = padV),
    ) {
        val seg = (maxWidth - gap * 2) / items.size
        val pos = if (progress >= 0f && !progress.isNaN()) progress else selected.toFloat()
        // 静止时药丸跟着翻页进度走；按住时直接以手指为中心
        // 中心优先用图标实测位置（相对胶囊左缘），没测到再退回 dp 公式
        fun measuredCenter(i: Int): Float {
            val ox = barOrigin?.x ?: 0f
            val c = iconCx.getOrNull(i)
            return if (c != null) c - ox
            else with(density) { (gap + seg * i + seg / 2).toPx() }
        }
        val pc = pos.coerceIn(0f, (items.size - 1).toFloat())
        val pc0 = pc.toInt()
        val pc1 = (pc0 + 1).coerceAtMost(items.size - 1)
        val pcFrac = pc - pc0
        val idleCenterPx = measuredCenter(pc0) * (1f - pcFrac) + measuredCenter(pc1) * pcFrac
        // 拖拽时药丸跟手指连续走（BiliPai 的做法：位置是连续的槽位小数，不是一格一格跳）；
        // 松手才落回最近的图标中心，这样既不会顿挫，落点又永远精确在图标上
        val targetCenterPx = dragPx ?: idleCenterPx
        val pagerDriving = dragPx == null && progress >= 0f && !progress.isNaN()
        val centerPx by animateFloatAsState(
            targetValue = targetCenterPx,
            animationSpec = when {
                // 按住拖动：临界阻尼 + 更高刚度，只抹掉手指抖动，几乎不滞后
                dragPx != null -> spring(dampingRatio = 1f, stiffness = 1200f)
                // 页面本身在横向滑动：progress 是连续的，直接跟，别再叠一层 240ms 缓动（那正是拖尾/顿的来源）
                pagerDriving -> snap()
                // 松手落位 / 点按切页：临界阻尼弹簧，快速贴住且不过冲，比 240ms 线性缓动利落
                else -> spring(dampingRatio = 1f, stiffness = 520f, visibilityThreshold = 0.02f)
            },
            label = "pillCenter",
        )
        val pillCenter = with(density) { centerPx.toDp() }
        // 一格的真实宽度：图标中心间距（实测），没测到用公式
        val cellPx = if (items.size > 1 && iconCx.size >= items.size) {
            (measuredCenter(items.size - 1) - measuredCenter(0)) / (items.size - 1)
        } else with(density) { seg.toPx() }
        val cellDp = with(density) { cellPx.toDp() }
        // 布局宽度固定成一格；按下鼓起 / 拖拽拉长全部交给 graphicsLayer 的 scaleX，
        // 这样拖动时不必逐帧重新布局（重排才是顿挫的来源），只更新绘制层
        val pillW = cellDp.coerceAtMost(maxWidth - gap * 2)
        val pillX = (pillCenter - pillW / 2).coerceIn(gap, maxWidth - gap - pillW)
        val pillY = gap - 1.dp * pressP
        val pillH = barH - gap * 2 + 2.dp * pressP
        val shape = RoundedCornerShape(30.dp)

        // 三层叠放：底栏玻璃 / 药丸 / 图标层。
        // 药丸必须独立一层：塞在底栏 content 里会被底栏的 clip 裁掉阴影，
        // 边缘也只能和底栏共用同一条边界，永远凸不起来。
        Box(
            Modifier
                .fillMaxWidth()
                .height(barH),
        ) {
        // 液态玻璃外壳：真实背景模糊 + 极薄染色 + 刃口高光（结构和 BiliPai 的 liquid glass 一致）
        LiquidGlass(
            modifier = Modifier
                .fillMaxWidth()
                .height(barH)
                .onGloballyPositioned { barOrigin = it.positionInRoot() },
            radius = 30.dp,
            lens = lensLayer,
            lensScale = 1.18f,
            blurPx = 48f,
            shadowDp = 16.dp,
            depth = true,
            // 手画的厚边/扫光交给法线高光推导，这里只留极淡的壁厚暗示
            edge = 0.16f,
            // 底栏本身是条扁凸玻璃，常驻一点边缘弯折；单位是像素位移
            refract = 3.5f,
            refractZoom = 0.99f,
            chroma = 1.1f,
            refractSpec = 0.28f,
            refractBand = 22.dp,
        ) {}


            Row(
                Modifier
                    .fillMaxSize()
                    // 记录要在 padding 之前：层尺寸才是整个底栏，原点也正好是底栏左上角，
                    // 药丸用相对底栏的 offset 就能对齐采样
                    .drawWithContent {
                        iconLayer.record { this@drawWithContent.drawContent() }
                        drawLayer(iconLayer)
                    }
                    .padding(horizontal = gap)
                    // 按下拖动统一在这里收：谁在手指底下谁亮，松手才真正跳页
                    // 手势层左缘也要量出来：手指坐标是这层内部的，命中和药丸都换算到窗口坐标
                    .onGloballyPositioned { rowLeftX = it.positionInRoot().x }
                    .pointerInput(items.size) {
                        awaitEachGesture {
                            val down = awaitFirstDown(requireUnconsumed = false)
                            val n = items.size
                            // 兜底：图标还没量到时，按这一层自身宽度等分
                            val fallbackCell = size.width.toFloat() / n.coerceAtLeast(1)
                            fun cx(i: Int): Float =
                                iconCx.getOrNull(i) ?: (rowLeftX + fallbackCell * (i + 0.5f))
                            // 直接跟「图标真实中心」比距离，不再经 dp 公式换算出格子
                            fun pick(px: Float, from: Int): Int {
                                var i = from.coerceIn(0, n - 1)
                                while (i < n - 1 && px >= cx(i) + (cx(i + 1) - cx(i)) * 0.72f) i++
                                while (i > 0 && px <= cx(i) - (cx(i) - cx(i - 1)) * 0.72f) i--
                                return i
                            }
                            pressed = true
                            val bx = barOrigin?.x ?: 0f
                            val loC = measuredCenter(0)
                            val hiC = measuredCenter(n - 1)
                            val pressX = rowLeftX + down.position.x
                            // 起手直接取最近的那个图标做基准
                            var lastIdx = (0 until n).minByOrNull { kotlin.math.abs(pressX - cx(it)) } ?: 0
                            hoverIdx = lastIdx
                            // 纯点按不动药丸（保持"落点精确在图标上"）；只有真的拖起来才切到连续跟手
                            dragPx = null
                            dragVel = 0f
                            var prevX = down.position.x
                            var prevT = down.uptimeMillis
                            var lastX = down.position.x
                            while (true) {
                                val ev = awaitPointerEvent()
                                val ch = ev.changes.firstOrNull { it.id == down.id } ?: break
                                val x = ch.position.x
                                val dt = (ch.uptimeMillis - prevT).coerceAtLeast(1)
                                // 速度只用来做横向形变：换算成 px/s 再平滑，避免逐帧抖动直接进形变
                                val v = (x - prevX) / dt * 1000f
                                dragVel = dragVel * 0.65f + v * 0.35f
                                stretchTarget = (dragVel / 6000f).coerceIn(-0.10f, 0.10f)
                                prevX = x
                                prevT = ch.uptimeMillis
                                lastX = x
                                // 位置：拖过 3dp 才开始连续跟手，之后只做边界夹紧
                                if (dragPx == null && kotlin.math.abs(x - down.position.x) > 8f) {
                                    dragPx = ((rowLeftX + x) - bx).coerceIn(loC, hiC)
                                }
                                if (dragPx != null) {
                                    dragPx = ((rowLeftX + x) - bx).coerceIn(loC, hiC)
                                }
                                // 换页判定仍然是过格 72%（不改变药丸的连续运动，只决定松手落到哪一页）
                                val idx = pick(rowLeftX + x, lastIdx)
                                if (idx != lastIdx) {
                                    lastIdx = idx
                                    hoverIdx = idx
                                    if (ch.uptimeMillis - lastTickMs >= 50L) {
                                        lastTickMs = ch.uptimeMillis
                                        haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                                    }
                                }
                                ch.consume()
                                if (!ch.pressed) break
                            }
                            // 点按判定用总位移，不看 dragPx（8px 起手是给药丸跟手的，手指轻抖就超标）
                            val wasDrag = kotlin.math.abs(lastX - down.position.x) > 42f
                            pressed = false
                            hoverIdx = -1
                            dragPx = null
                            dragVel = 0f
                            stretchTarget = 0f
                            if (!wasDrag && lastIdx == lastTapSlot && down.uptimeMillis - lastTapMs < 450L) {
                                lastTapMs = 0L
                                lastTapSlot = -1
                                onDoubleTap(lastIdx)
                            } else {
                                if (!wasDrag) {
                                    lastTapSlot = lastIdx
                                    lastTapMs = down.uptimeMillis
                                }
                                onSelect(lastIdx)
                            }
                        }
                    },
                verticalAlignment = Alignment.CenterVertically,
            ) {
                items.forEachIndexed { index, (_, label) ->
                    val active = index == selected
                    // 离当前页越近越大，滑动过程连续变化（IT 之家那种图标跟手效果）
                    val near = (1f - kotlin.math.abs(pos - index)).coerceIn(0f, 1f)
                    val scale = 1f + 0.16f * near
                    Column(
                        Modifier
                            .weight(1f)
                            .fillMaxHeight()
                            // 记下这一格图标的真实中心（窗口坐标），药丸和命中都用它
                            .onGloballyPositioned { co ->
                                val c = co.positionInRoot().x + co.size.width / 2f
                                // 只在真的变了才写状态：每帧都写会触发无谓的重复布局（抖动风险）
                                if (iconCx.size > index) {
                                    if (kotlin.math.abs(iconCx[index] - c) > 0.5f) iconCx[index] = c
                                } else {
                                    iconCx.add(c)
                                }
                            },
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.Center,
                    ) {
                        NavGlyph(
                            kind = index,
                            // 选中药丸是浅灰透明白：浅色主题用深墨字，深色主题用白字，两边都读得清
                            // 选中用近纯黑/纯白，未选中也压到能一眼看清（之前用 InkDim 在玻璃上发灰）
                            tint = if (active) (if (Glass.dark) Color.White else Color(0xFF0A0A0C))
                            else (if (Glass.dark) Color(0xFFC6C9D2) else Color(0xFF33363D)),
                            modifier = Modifier
                                .size(23.dp)
                                .graphicsLayer {
                                    scaleX = scale
                                    scaleY = scale
                                    // 放大时略微上移，像从玻璃里凸出来
                                    translationY = if (active) -1.5f else 0f
                                },
                        )
                        Spacer(Modifier.height(3.dp))
                        Text(
                            label,
                            fontSize = 10.5.sp,
                            color = if (active) (if (Glass.dark) Color.White else Color(0xFF0A0A0C))
                            else (if (Glass.dark) Color(0xFFB9BCC6) else Color(0xFF41444C)),
                            fontWeight = if (active) FontWeight.Bold else FontWeight.SemiBold,
                        )
                    }
                }
            }
            // 药丸：独立一层，排在图标层之上。透镜采样的是「图标层」而不是页面内容，
            // 所以盖住图标时看到的是放大后的图标/文字，玻璃才真的压在底栏上
            LiquidGlass(
                modifier = Modifier
                    .offset(x = pillX, y = pillY)
                    .width(pillW)
                    .height(pillH)
                    .onGloballyPositioned { pillOrigin = it.positionInRoot() }
                    .graphicsLayer {
                        // 按住才鼓起来：横向鼓、纵向也抬高一点，松手弹回（像手指压住一块软玻璃）
                        scaleX = 1f + 0.12f * pressP + 0.10f * dragP + stretch
                        scaleY = 1f + 0.07f * pressP + 0.07f * dragP
                    },
                radius = 24.dp,
                lens = iconLayer,
                // 静置 = 平玻璃（不放大）；鼓起来之后才像凸透镜一样放大
                lensScale = 1f + 0.10f * pressMix,
                lensOrigin = Offset(with(density) { pillX.toPx() }, with(density) { pillY.toPx() }),
                // 静置不该模糊：平玻璃只是微微压暗，鼓起来才有一点雾度
                blurPx = 12f * pressMix,
                tint = Glass.glassPillTint,
                // 鼓得越高，影越深（离底栏更远）
                shadowDp = 11.dp + 8.dp * pressMix,
                depth = true,
                glow = pressMix,
                // 静置只留极淡一点刃口；弯折/色散/放大/高光都挂在按住上
                edge = 0.05f + 0.16f * pressMix,
                rimAlpha = 0.42f + 0.5f * pressMix,
                // 按住鼓起来才有边缘弯折，单位是像素位移（14px 在 20dp 的带里刚好）
                refract = 14f * pressMix,
                refractZoom = 1f - 0.05f * pressMix,
                chroma = 2.4f * pressMix,
                // 法线镜面高光：拐角自然更亮，静置也有，鼓起来更强
                refractSpec = 0.16f + 0.55f * pressMix,
                refractBand = 20.dp,
            ) {}
        }
    }
}

/**
 * 边缘折射着色器。做法参考三处开源实现：
 *  - Kyant0/AndroidLiquidGlass：圆角矩形算内法线，位移沿法线走，而不是以中心做径向缩放
 *  - skydoves/Cloudy：折射、色散、阴影、高光拆成独立可调项
 *  - liquid-glass-js：specular 高光由同一个表面法线推导（而不是手画一条扫光）
 *
 * 只在 Android 13+ 用；shader 编译失败或旧设备退回「模糊 + 渐变边」。
 */
private val LENS_AGSL = """
uniform shader content;
uniform float2 res;
uniform float radius;
uniform float band;
uniform float shift;
uniform float chroma;
uniform float zoom;
uniform float spec;

half4 main(float2 p) {
    float2 c = res * 0.5;
    float2 d = p - c;
    // 变量名不能叫 half：它是 AGSL 的类型关键字，上一版就是因此编译失败（日志已证实）
    float2 hh = res * 0.5 - float2(radius, radius);
    float2 q = abs(d) - hh;

    // 圆角矩形的内法线：角落指向角点，直边指向最近的边。
    // 位移必须沿法线走（Kyant0/AndroidLiquidGlass 的做法），不能以中心做径向缩放，
    // 否则就是「整块内容被缩小」，边缘还会和外面撞出一条错位线。
    float2 nrm = float2(0.0, 0.0);
    if (q.x > 0.0 || q.y > 0.0) {
        nrm = normalize(max(q, float2(0.0001, 0.0001)));
    } else if (q.x > q.y) {
        if (d.x > 0.0) { nrm = float2(1.0, 0.0); } else { nrm = float2(-1.0, 0.0); }
    } else {
        if (d.y > 0.0) { nrm = float2(0.0, 1.0); } else { nrm = float2(0.0, -1.0); }
    }

    float sdf = length(max(q, float2(0.0, 0.0))) + min(max(q.x, q.y), 0.0) - radius;
    float inner = max(-sdf, 0.0);
    float t = inner / max(band, 1.0);
    float fall = exp(-t * t * 1.9);

    float2 sp = c + d * zoom - nrm * (shift * fall);
    sp = clamp(sp, float2(0.0, 0.0), res);
    half4 col = content.eval(sp);

    // 最外圈 3 点平均：位移后的内容与未位移内容相邻处本来就有接缝，先揉开
    float soft = 1.0 - smoothstep(0.0, 0.28, t);
    if (soft > 0.02) {
        float2 tang = normalize(float2(-nrm.y, nrm.x) + float2(0.0001, 0.0001));
        half4 sa = content.eval(clamp(sp + tang * 2.4, float2(0.0, 0.0), res));
        half4 sb = content.eval(clamp(sp - tang * 2.4, float2(0.0, 0.0), res));
        col = mix(col, (col + sa + sb) / 3.0, soft * 0.85);
    }

    // 色散沿法线，方向与位移一致（不同波长折射角不同，方向必然相同）
    float cb = exp(-t * t * 5.5);
    if (cb > 0.002 && chroma > 0.0) {
        float off = chroma * cb;
        half4 cr = content.eval(clamp(sp - nrm * off, float2(0.0, 0.0), res));
        half4 cbl = content.eval(clamp(sp + nrm * off, float2(0.0, 0.0), res));
        col.r = mix(col.r, cr.r, 0.6);
        col.b = mix(col.b, cbl.b, 0.6);
    }

    // 镜面高光由同一条法线推导（liquid-glass-js 的做法）：光源固定在左上，
    // 拐角自然更亮、上缘比下缘亮，形状变了高光也跟着变，不是贴上去的一条光带
    float2 lightDir = normalize(float2(-0.55, -1.0));
    float lam = clamp(dot(nrm, lightDir), 0.0, 1.0);
    float rim = exp(-t * t * 3.2);
    float hi = spec * pow(lam, 4.0) * rim;
    col.r += half(hi * 0.62);
    col.g += half(hi * 0.66);
    col.b += half(hi * 0.74);

    // 下沿内壁补一点极弱反射，避免底边发死
    float bot = clamp(-nrm.y, 0.0, 1.0) * exp(-t * t * 2.4) * spec * 0.18;
    col.r += half(bot);
    col.g += half(bot);
    col.b += half(bot * 1.2);

    return col;
}
""".trimIndent()

/**
 * 液态玻璃面：底下的真实内容先模糊，再压一层极薄染色，最后描一圈刃口高光。
 *
 * 和 BiliPai 的 liquid glass 同一套结构（backdrop blur → tint → rim → 内容），
 * 只是把它的 miuix blur 换成本工程已经在用的 BlurEffect + GraphicsLayer 折射，
 * 这样不引第三方库，Android 12 以下自动退化成「半透明 + 刃口」也不会崩。
 *
 * @param lens 底下的内容图层（页面自己 record 出来的），传了就做真实模糊
 * @param lensScale 折射放大倍率：胶囊 > 底栏 > 面板
 */
@Composable
fun LiquidGlass(
    modifier: Modifier = Modifier,
    radius: Dp = 22.dp,
    lens: GraphicsLayer? = null,
    lensScale: Float = 1.06f,
    blurPx: Float = 46f,
    tint: Brush? = null,
    shadowDp: Dp = 10.dp,
    /** 更强的立体感：叠第二层柔影 + 顶部高光带 + 底部暗收边（底栏/药丸这种会浮起来的用） */
    depth: Boolean = false,
    /** 0~1：边缘被照亮（按下/拖动时手指压住玻璃，刃口和表面光斑一起变亮） */
    glow: Float = 0f,
    /** 0~1：边缘透镜（凸玻璃的厚边：上缘聚光、下缘折暗、再叠一圈方向性扫光） */
    edge: Float = 0f,
    /** 采样图层的原点覆盖：lens 若是「局部坐标」录的层（原点不在窗口 0,0），传它相对自己的偏移 */
    lensOrigin: Offset? = null,
    /** 边缘弯折：沿边法线的最大位移（px），0 = 不做折射 */
    refract: Float = 0f,
    /** 中心放大：<1 把采样点往内收（画面变大），1 = 不放大 */
    refractZoom: Float = 1f,
    /** 边缘色散像素（R/B 反向偏移），一般 1~3px */
    chroma: Float = 0f,
    /** 边缘镜面高光强度（由法线推导，0 = 不要） */
    refractSpec: Float = 0f,
    /** 边缘扭曲带宽度 */
    refractBand: Dp = 12.dp,
    /** 刃口描边强度倍率：静置的药丸要压到 0.4 左右，否则在深色底上是一圈发光的环 */
    rimAlpha: Float = 1f,
    content: @Composable BoxScope.() -> Unit,
) {
    val shape = RoundedCornerShape(radius)
    val density = LocalDensity.current
    var origin by remember { mutableStateOf(Offset.Zero) }
    Box(
        modifier
            .onGloballyPositioned { co ->
                val p = co.positionInRoot()
                if (kotlin.math.abs(p.x - origin.x) > 0.5f || kotlin.math.abs(p.y - origin.y) > 0.5f) origin = p
            }
            // 近影：贴边、颜色略深，负责把玻璃“压”在内容上（层次感的底子）
            .shadow(
                shadowDp,
                shape,
                clip = false,
                ambientColor = Color.Transparent,
                spotColor = Glass.NavShadow,
            )
            // 远影：更大更淡，制造离地高度（只叠一层的话看着像贴纸，不像浮起来的玻璃）
            .then(
                if (depth) Modifier.shadow(
                    shadowDp * 2.0f,
                    shape,
                    clip = false,
                    ambientColor = Glass.NavShadow.copy(alpha = 0.28f),
                    spotColor = Color.Transparent,
                ) else Modifier,
            )
            .clip(shape)
            .drawWithContent {
                drawContent()
                val w = with(density) { 1.1.dp.toPx() }
                val r = with(density) { radius.toPx() }
                val cr = CornerRadius(r)
                if (depth) {
                    // 顶部高光带：光从上面打下来，玻璃上表面最亮、往下迅速衰减
                    val topA = (if (Glass.dark) 0.10f else 0.34f) + 0.22f * glow
                    drawRoundRect(
                        brush = Brush.verticalGradient(
                            0f to Color.White.copy(alpha = topA),
                            0.42f to Color.White.copy(alpha = if (Glass.dark) 0.02f else 0.06f),
                            0.85f to Color.Transparent,
                        ),
                        size = Size(size.width, size.height),
                        cornerRadius = cr,
                    )
                    // 透镜凸起：左上角一团柔和亮斑，让表面看起来是拱起来的而不是平的
                    drawRoundRect(
                        brush = Brush.radialGradient(
                            colors = listOf(
                                Color.White.copy(alpha = (if (Glass.dark) 0.06f else 0.12f) + 0.20f * glow),
                                Color.Transparent,
                            ),
                            center = Offset(size.width * 0.26f, size.height * 0.18f),
                            radius = (size.width * 0.55f).coerceAtLeast(1f),
                        ),
                        size = Size(size.width, size.height),
                        cornerRadius = cr,
                    )
                    // 底部收暗：光线打不到的底面，给边缘一点体积感（没有它就是一块平板）
                    drawRoundRect(
                        brush = Brush.verticalGradient(
                            0.55f to Color.Transparent,
                            1f to Color.Black.copy(alpha = if (Glass.dark) 0.16f else 0.10f),
                        ),
                        size = Size(size.width, size.height),
                        cornerRadius = cr,
                    )
                    // 内侧一圈细高光（inset）：只在该亮的时候画（按下/拖动）。
                    // 静置也画的话会和刃口叠成两条平行亮线，看着就是「一圈发光的环」而不是玻璃。
                    if (glow > 0.02f) drawRoundRect(
                        brush = Brush.verticalGradient(
                            0f to Color.White.copy(alpha = if (Glass.dark) 0.16f else 0.55f),
                            0.5f to Color.White.copy(alpha = 0.05f),
                            1f to Color.White.copy(alpha = 0.02f),
                        ),
                        topLeft = Offset(w * 2f, w * 2f),
                        size = Size(size.width - w * 4f, size.height - w * 4f),
                        cornerRadius = CornerRadius((r - w * 2f).coerceAtLeast(0f)),
                        style = Stroke(width = w),
                    )
                }
                if (edge > 0.01f) {
                    // 厚边：凸透镜边缘把背景折进来——上缘聚光、中段透明、下缘折暗、最底再回一道亮；
                    // 用一圈宽 stroke 做，宽度就是“玻璃壁厚”
                    // 壁厚暗示：只用 1.5px 贴边的极淡渐变，不再画宽带——
                    // 带状渐变会在里面留下一条能看见的亮/暗界线（就是「内圈边界线」）
                    val ringW = (w * 1.5f).coerceAtMost(r * 0.9f)
                    drawRoundRect(
                        brush = Brush.verticalGradient(
                            0f to Color.White.copy(alpha = 0.16f * edge),
                            0.45f to Color.White.copy(alpha = 0.03f * edge),
                            0.75f to Color.Black.copy(alpha = 0.03f * edge),
                            1f to Color.White.copy(alpha = 0.12f * edge),
                        ),
                        topLeft = Offset(ringW / 2f, ringW / 2f),
                        size = Size(size.width - ringW, size.height - ringW),
                        cornerRadius = CornerRadius((r - ringW / 2f).coerceAtLeast(0f)),
                        style = Stroke(width = ringW),
                    )
                    // 扫光：一圈方向性反射，左上那段最亮（光源在左上），右下补一点
                    drawRoundRect(
                        brush = Brush.sweepGradient(
                            0f to Color.White.copy(alpha = 0.42f * edge),
                            0.14f to Color.White.copy(alpha = 0.07f * edge),
                            0.42f to Color.White.copy(alpha = 0.015f * edge),
                            0.62f to Color.White.copy(alpha = 0.13f * edge),
                            0.82f to Color.White.copy(alpha = 0.04f * edge),
                            1f to Color.White.copy(alpha = 0.42f * edge),
                        ),
                        topLeft = Offset(w / 2f, w / 2f),
                        size = Size(size.width - w, size.height - w),
                        cornerRadius = CornerRadius((r - w / 2f).coerceAtLeast(0f)),
                        style = Stroke(width = w * 1.3f),
                    )
                    // 厚边过曝线：贴着刃口内侧 1px 的亮线，把边缘“切”出来
                    drawRoundRect(
                        brush = Brush.verticalGradient(
                            0f to Color.White.copy(alpha = 0.50f * edge),
                            0.5f to Color.White.copy(alpha = 0.10f * edge),
                            1f to Color.White.copy(alpha = 0.32f * edge),
                        ),
                        topLeft = Offset(w * 1.8f, w * 1.8f),
                        size = Size(size.width - w * 3.6f, size.height - w * 3.6f),
                        cornerRadius = CornerRadius((r - w * 1.8f).coerceAtLeast(0f)),
                        style = Stroke(width = w),
                    )
                }
                // 刃口：一圈 1dp 的渐变描边，顶上最亮、中间几乎没有、底下回一点
                drawRoundRect(
                    brush = if (rimAlpha >= 0.999f) Glass.glassRim else Brush.verticalGradient(
                        Glass.glassRimColors.map { it.copy(alpha = it.alpha * rimAlpha) },
                    ),
                    topLeft = Offset(w / 2f, w / 2f),
                    size = Size(size.width - w, size.height - w),
                    cornerRadius = CornerRadius((r - w / 2f).coerceAtLeast(0f)),
                    style = Stroke(width = w),
                )
                if (glow > 0.01f) {
                    // 按下/拖动：刃口再压一道更宽更亮的光边（手指把边缘照亮的观感）
                    drawRoundRect(
                        brush = Brush.verticalGradient(
                            0f to Color.White.copy(alpha = 0.80f * glow),
                            0.45f to Color.White.copy(alpha = 0.28f * glow),
                            1f to Color.White.copy(alpha = 0.55f * glow),
                        ),
                        topLeft = Offset(w / 2f, w / 2f),
                        size = Size(size.width - w, size.height - w),
                        cornerRadius = CornerRadius((r - w / 2f).coerceAtLeast(0f)),
                        style = Stroke(width = w * 1.8f),
                    )
                    // 内侧再收一道（壁厚被点亮）
                    drawRoundRect(
                        brush = Brush.verticalGradient(
                            0f to Color.White.copy(alpha = 0.5f * glow),
                            1f to Color.White.copy(alpha = 0.18f * glow),
                        ),
                        topLeft = Offset(w * 3f, w * 3f),
                        size = Size(size.width - w * 6f, size.height - w * 6f),
                        cornerRadius = CornerRadius((r - w * 3f).coerceAtLeast(0f)),
                        style = Stroke(width = w),
                    )
                }
            },
    ) {
        if (lens != null && android.os.Build.VERSION.SDK_INT >= 31) {
            val lensShader = if (refract > 0f && android.os.Build.VERSION.SDK_INT >= 33) {
                remember {
                    runCatching { android.graphics.RuntimeShader(LENS_AGSL) }
                        .onFailure { android.util.Log.e("LiquidGlass", "AGSL 编译失败", it) }
                        .getOrNull()
                }
            } else null
            val radiusPx = with(density) { radius.toPx() }
            val bandPx = with(density) { refractBand.toPx() }
            // 两层嵌套，而不是 createChainEffect：
            // 外层（着色器）的 "content" 绑定的是自己的子节点，所以必须真的有一个子节点在画东西。
            // 以前模糊和着色器挂在同一层、内容只有 drawBehind，链式效果拿不到输入，整块直接画空
            // ——表现就是「边缘透镜完全没生效」。
            Box(
                Modifier
                    .matchParentSize()
                    .graphicsLayer {
                        val sh = lensShader
                        var fx: androidx.compose.ui.graphics.RenderEffect? = null
                        if (sh != null && size.width > 0f && size.height > 0f) {
                            fx = runCatching {
                                sh.setFloatUniform("res", size.width, size.height)
                                sh.setFloatUniform("radius", radiusPx)
                                sh.setFloatUniform("band", bandPx)
                                sh.setFloatUniform("shift", refract)
                                sh.setFloatUniform("zoom", refractZoom)
                                sh.setFloatUniform("chroma", chroma)
                                sh.setFloatUniform("spec", refractSpec)
                                android.graphics.RenderEffect
                                    .createRuntimeShaderEffect(sh, "content")
                                    .asComposeRenderEffect()
                            }.onFailure {
                                android.util.Log.e("LiquidGlass", "边缘折射 effect 创建失败", it)
                            }.getOrNull()
                        }
                        renderEffect = fx
                    },
            ) {
                Box(
                    Modifier
                        .matchParentSize()
                        .graphicsLayer {
                            renderEffect = if (blurPx > 0.5f) BlurEffect(blurPx, blurPx, TileMode.Clamp) else null
                        }
                        .drawBehind {
                            val o = lensOrigin ?: origin
                            val s = lensScale
                            val t = drawContext.transform
                            t.translate(
                                size.width / 2f - s * (o.x + size.width / 2f),
                                size.height / 2f - s * (o.y + size.height / 2f),
                            )
                            t.scale(s, s, Offset(0f, 0f))
                            drawLayer(lens)
                        },
                )
            }
        }
        Box(Modifier.matchParentSize().background(tint ?: Glass.glassTint))
        content()
    }
}

/** 空态/错误提示 */
@Composable
fun GlassHint(text: String, modifier: Modifier = Modifier, action: (@Composable () -> Unit)? = null) {
    GlassPanel(modifier.fillMaxWidth(), padding = PaddingValues(20.dp)) {
        Text(text, color = Glass.InkDim, fontSize = 13.sp, lineHeight = 21.sp)
        if (action != null) {
            Box(Modifier.padding(top = 12.dp)) { action() }
        }
    }
}

/** 输入框：Miuix 圆角实底 */
@Composable
fun GlassInput(
    value: String,
    onValueChange: (String) -> Unit,
    placeholder: String,
    modifier: Modifier = Modifier,
    singleLine: Boolean = true,
    password: Boolean = false,
    minHeight: Dp = 46.dp,
) {
    BasicTextField(
        value = value,
        onValueChange = onValueChange,
        singleLine = singleLine,
        textStyle = TextStyle(color = Glass.Ink, fontSize = 14.sp, lineHeight = 20.sp),
        cursorBrush = SolidColor(Glass.Blue),
        visualTransformation = if (password) PasswordVisualTransformation() else VisualTransformation.None,
        modifier = modifier,
        decorationBox = { inner ->
            Box(
                Modifier
                    .fillMaxWidth()
                    .heightIn(min = minHeight)
                    .clip(RoundedCornerShape(16.dp))
                    .background(Glass.field)
                    .border(1.dp, Glass.stroke, RoundedCornerShape(16.dp))
                    .padding(horizontal = 14.dp, vertical = 11.dp),
            ) {
                if (value.isEmpty()) Text(placeholder, color = Glass.InkFaint, fontSize = 14.sp)
                inner()
            }
        },
    )
}

/** 小工具：实底卡片修饰（Miuix 卡片：大圆角、无描边、轻投影） */
fun Modifier.miuixCard(radius: Dp = 22.dp): Modifier = this
    .shadow(5.dp, RoundedCornerShape(radius), clip = false, ambientColor = Color.Transparent, spotColor = Glass.Shadow)
    .clip(RoundedCornerShape(radius))
    .background(Glass.card)
    .border(1.dp, Glass.cardEdge, RoundedCornerShape(radius))

/** 玻璃卡片修饰：用于需要透出背景的浮层卡片 */
fun Modifier.miuixGlass(radius: Dp = 26.dp): Modifier = this
    .clip(RoundedCornerShape(radius))
    .background(Glass.panelFill)
    .border(1.dp, Glass.edge, RoundedCornerShape(radius))
