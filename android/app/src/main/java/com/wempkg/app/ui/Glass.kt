package com.wempkg.app.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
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
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlin.math.floor
import kotlin.math.exp
import kotlin.math.PI
import kotlin.math.round
import androidx.compose.runtime.rememberCoroutineScope
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.first
import androidx.compose.animation.core.Animatable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.withFrameNanos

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
        Brush.verticalGradient(listOf(Color(0x59FFFFFF), Color(0x2EFFFFFF), Color(0x1FFFFFFF)))
    } else {
        Brush.verticalGradient(listOf(Color(0x66FFFFFF), Color(0x47FFFFFF), Color(0x2EFFFFFF)))
    }

    val glassRim: Brush get() = if (dark) {
        Brush.verticalGradient(listOf(Color(0x99FFFFFF), Color(0x1AFFFFFF), Color(0x4DFFFFFF)))
    } else {
        Brush.verticalGradient(listOf(Color(0xD9FFFFFF), Color(0x1FFFFFFF), Color(0x73FFFFFF)))
    }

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

/**
 * 底栏拖动核（照搬 BiliPai 的 DampedDragAnimation 结构，去掉它的 pager 联动）：
 * - 位移是一个以"槽位"为单位的连续小数（0..n-1），拖动时按 delta/cell 累加到目标，
 *   用 spring(1f, 1000f) 临界阻尼跟手：不跳格、不台阶、松手时保留速度落到最近槽
 * - 速度只驱形变：scaleX = base/(1 - v/10*0.75)、scaleY = base*(1 - v/10*0.25)，clamp ±0.2
 *   （v 是"槽位/秒"），位置弹簧本身不被速度拉扯，所以没有拖尾/顿挫
 * - 按下放大 spring(0.6/0.7, 250)，松手先等位移进入 2.5% 范围再收缩
 * - 落地 wobble：松手（或点按切页）时给一次 spring(0.65, 300) 的反冲，scaleX(+s)、scaleY(-1.4s)
 */
private class DockMotion(private val scope: CoroutineScope, slots: Int) {
    private val range = (slots - 1).coerceAtLeast(1).toFloat()
    // 位移：临界阻尼 + 高刚度 = 跟手但不毛刺
    private val posSpec = spring<Float>(dampingRatio = 1f, stiffness = 1000f, visibilityThreshold = 0.001f)
    private val pressSpec = spring<Float>(dampingRatio = 1f, stiffness = 1000f, visibilityThreshold = 0.001f)
    private val sxSpec = spring<Float>(dampingRatio = 0.6f, stiffness = 250f, visibilityThreshold = 0.001f)
    private val sySpec = spring<Float>(dampingRatio = 0.7f, stiffness = 250f, visibilityThreshold = 0.001f)
    private val velSpec = spring<Float>(dampingRatio = 0.5f, stiffness = 300f, visibilityThreshold = 0.01f)
    private val wobSpec = spring<Float>(dampingRatio = 0.65f, stiffness = 300f, visibilityThreshold = 0.001f)

    val pos = Animatable(0f, 0.001f)
    val press = Animatable(0f, 0.001f)
    val sx = Animatable(1f, 0.001f)
    val sy = Animatable(1f, 0.001f)
    // 速度是普通 state：位置弹簧每帧在同步 block 里直接写，不走 suspend
    var velPx by mutableStateOf(0f)
        private set
    val vel = Animatable(0f, 0.01f)
    val wobble = Animatable(0f, 0.001f)

    var target = 0f
        private set
    var dragging by mutableStateOf(false)
        private set
    private var pressedScale = 1f
    private var posJob: Job? = null
    private var relJob: Job? = null
    private var pressJob: Job? = null
    private var lastSlot = 0
    private var lastTick = 0L
    private var hapticOrigin = 0f
    private var hapticActive = false

    fun snapTo(slot: Float) {
        val v = slot.coerceIn(0f, range)
        target = v
        posJob?.cancel()
        relJob?.cancel()
        posJob = scope.launch(start = CoroutineStart.UNDISPATCHED) {
            pos.snapTo(v)
            vel.snapTo(0f); velPx = 0f
        }
    }

    /** 跟随页面横滑：直接对齐，不走弹簧（pager 自己已经在动画） */
    suspend fun followPager(slot: Float) {
        val v = slot.coerceIn(0f, range)
        target = v
        posJob?.cancel(); relJob?.cancel(); pressJob?.cancel()
        val p = sin(PI * (v - floor(v))).toFloat().coerceIn(0f, 1f)
        val sc = 1f + (pressedScale - 1f) * p
        pos.snapTo(v)
        press.snapTo(p)
        sx.snapTo(sc)
        sy.snapTo(sc)
    }

    fun beginDrag(slot: Float) {
        dragging = true
        relJob?.cancel()
        posJob?.cancel()
        posJob = scope.launch(start = CoroutineStart.UNDISPATCHED) { pos.snapTo(pos.value) }
        target = pos.value
        pressedScale = 1.04f
        hapticOrigin = slot.coerceIn(0f, range)
        lastSlot = hapticOrigin.roundToInt()
        hapticActive = false
        lastTick = 0L
        press()
    }

    private fun press() {
        pressJob?.cancel()
        pressJob = scope.launch {
            launch { press.animateTo(1f, pressSpec) }
            launch { sx.animateTo(pressedScale, sxSpec) }
            launch { sy.animateTo(pressedScale, sySpec) }
        }
    }

    /** 拖动：deltaPx 换算成槽位小数累加到目标；返回是否过格（需要震动） */
    fun drag(deltaPx: Float, cellPx: Float, nowMs: Long): Boolean {
        val next = (target + deltaPx / cellPx.coerceAtLeast(1f)).coerceIn(0f, range)
        if (next == target) return hapticTick(next, nowMs)
        target = next
        // 每次重定向都带上当前速度：弹簧不会从静止重新起步（这才是"顿挫"的根）
        val v0 = pos.velocity / cellPx.coerceAtLeast(1f)
        posJob?.cancel()
        posJob = scope.launch(start = CoroutineStart.UNDISPATCHED) {
            pos.animateTo(next, posSpec, initialVelocity = v0 * cellPx) {
                // 位置弹簧有解析速度，直接发布给形变层，不再用指针时间戳差分（那是抖动源）
                velPx = (this.velocity / cellPx.coerceAtLeast(1f)).coerceIn(-30f, 30f)
            }
        }
        return hapticTick(next, nowMs)
    }

    /** BiliPai 的过格策略：起步先过 touch slop；半槽两侧各 8% 滞回；两次反馈至少隔 50ms */
    private fun hapticTick(v: Float, nowMs: Long): Boolean {
        if (!hapticActive) {
            if (abs(v - hapticOrigin) <= 0.12f) return false
            hapticActive = true
        }
        val n = when {
            v > lastSlot + 0.58f || v < lastSlot - 0.58f -> v.roundToInt()
            else -> lastSlot
        }
        val crossed = n != lastSlot
        lastSlot = n
        if (!crossed) return false
        if (lastTick != 0L && nowMs - lastTick < 50L) return false
        lastTick = nowMs
        return true
    }

    fun endDrag(): Int {
        dragging = false
        val slot = target.roundToInt().coerceIn(0, range.toInt())
        // 松手只把目标对齐到最近槽，弹簧带着当前速度滑过去，不从零起步
        val v0 = pos.velocity
        posJob?.cancel()
        posJob = scope.launch(start = CoroutineStart.UNDISPATCHED) {
            pos.animateTo(slot.toFloat(), posSpec, initialVelocity = v0) {
                velPx = 0f // 落地阶段不再加形变
            }
        }
        release(afterLand = true)
        return slot
    }

    /** 点按切页：从当前位置弹簧滑到目标槽，并给一次反冲 */
    fun select(slot: Int) {
        dragging = false
        val v0 = pos.velocity
        target = slot.toFloat()
        posJob?.cancel()
        posJob = scope.launch(start = CoroutineStart.UNDISPATCHED) {
            pos.animateTo(slot.toFloat(), posSpec, initialVelocity = v0)
        }
        recoil()
    }

    private fun recoil(speed: Float = 1.5f) {
        relJob?.cancel()
        relJob = scope.launch {
            wobble.snapTo(0f)
            // BiliPai: 初速 = -(1.8 + 0.5 * tanh(2*speed/3))，回落到 0 的欠阻尼弹簧
            val initV = -(1.8f + 0.5f * (1f - 2f / (exp(2f * speed / 3f) + 1f)))
            wobble.animateTo(0f, wobSpec, initialVelocity = initV)
        }
    }

    fun release(afterLand: Boolean) {
        relJob?.cancel()
        relJob = scope.launch {
            if (afterLand) {
                withFrameNanos { }
                val thr = (range * 0.025f).coerceAtLeast(0.001f)
                snapshotFlow { abs(pos.value - target) }.first { it < thr }
            }
            pressJob?.cancel()
            velPx = 0f
            launch { press.animateTo(0f, pressSpec) }
            launch { sx.animateTo(1f, sxSpec) }
            launch { sy.animateTo(1f, sySpec) }
            launch { vel.animateTo(0f, velSpec) }
            // 落地反冲：收缩和回弹叠在一起，才有"水滴落回"的那一下
            recoil(1.2f)
        }
    }

    fun cancel() {
        dragging = false
        posJob?.cancel(); relJob?.cancel(); pressJob?.cancel()
        scope.launch {
            pos.snapTo(target); press.snapTo(0f); sx.snapTo(1f); sy.snapTo(1f); vel.snapTo(0f); wobble.snapTo(0f)
        }
    }

    /** 形变合成：按下放大 + 速度拉长 + 落地反冲 */
    fun scaleX(): Float {
        val base = sx.value
        val v = velPx
        val stretch = (v / 10f * 0.75f).coerceIn(-0.2f, 0.2f)
        val w = wobble.value.coerceIn(-0.18f, 0.18f)
        return base / (1f - stretch) * (1f + w)
    }
    fun scaleY(): Float {
        val base = sy.value
        val v = velPx
        val stretch = (v / 10f * 0.25f).coerceIn(-0.2f, 0.2f)
        val w = wobble.value.coerceIn(-0.18f, 0.18f)
        return base * (1f - stretch) * (1f - w * 1.4f)
    }
}

/** 底部导航：悬浮液态玻璃胶囊 + 连续槽位的液态指示器（动效对齐 BiliPai FloatingBottomBar） */
@Composable
fun GlassNavBar(
    selected: Int,
    onSelect: (Int) -> Unit,
    items: List<Pair<String, String>>,
    /** 页面横向滑动时的连续位置（currentPage + offsetFraction） */
    progress: Float = -1f,
    /** 底下的内容被录进这一层：底栏把它局部放大 + 模糊后裁进胶囊，就是透镜折射 */
    lensLayer: GraphicsLayer? = null,
    /** 双击某个 tab：回到顶部（当前页再点一次也算） */
    onDoubleTap: (Int) -> Unit = {},
) {
    if (items.isEmpty()) return
    val padH = 26.dp
    val padV = 8.dp
    val gap = 6.dp
    val barH = 62.dp
    val n = items.size
    var barOrigin by remember { mutableStateOf<Offset?>(null) }
    val iconCx = remember { mutableStateListOf<Float>() }
    var rowLeftX by remember { mutableStateOf(0f) }
    val scope = rememberCoroutineScope()
    val motion = remember(n) { DockMotion(scope, n) }
    val haptic = LocalHapticFeedback.current
    val density = LocalDensity.current
    // 外部翻页（横滑/点按）时同步指示器；正在拖动时不被 pager 抢走
    LaunchedEffect(motion) {
        snapshotFlow { progress }.collect { p ->
            if (p.isNaN() || p < 0f) return@collect
            if (motion.dragging) return@collect
            val settled = abs(p - round(p)) < 0.001f
            if (settled) {
                if (motion.target != round(p)) motion.select(p.roundToInt().coerceIn(0, n - 1))
            } else {
                motion.followPager(p.coerceIn(0f, (n - 1).toFloat()))
            }
        }
    }
    LaunchedEffect(selected) {
        if (!motion.dragging && abs(motion.target - selected) > 0.01f) motion.select(selected)
    }

    BoxWithConstraints(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = padH, vertical = padV),
    ) {
        val seg = (maxWidth - gap * 2) / n
        fun measuredCenter(i: Int): Float {
            val ox = barOrigin?.x ?: 0f
            val c = iconCx.getOrNull(i)
            return if (c != null) c - ox
            else with(density) { (gap + seg * i + seg / 2).toPx() }
        }
        val cellPx = if (n > 1 && iconCx.size >= n) {
            (measuredCenter(n - 1) - measuredCenter(0)) / (n - 1)
        } else with(density) { seg.toPx() }
        val cellDp = with(density) { cellPx.toDp() }
        // 指示器中心 = 首格中心 + 槽位 * 格宽（全部在绘制阶段读 Animatable，不触发重组）
        val firstC = measuredCenter(0)
        val pillW = cellDp.coerceAtMost(maxWidth - gap * 2)
        val pillH = barH - gap * 2
        val shape = RoundedCornerShape(30.dp)

        // 液态玻璃外壳
        LiquidGlass(
            modifier = Modifier
                .fillMaxWidth()
                .height(barH)
                .onGloballyPositioned { barOrigin = it.positionInRoot() },
            radius = 30.dp,
            lens = lensLayer,
            lensScale = 1.14f,
            blurPx = 44f,
            shadowDp = 12.dp,
        ) {
            // 指示器：位置/形变全部在 graphicsLayer 里按帧读取
            Box(
                Modifier
                    .offset(x = with(density) { firstC.toDp() } - pillW / 2, y = gap)
                    .width(pillW)
                    .height(pillH + 2.dp)
                    .graphicsLayer {
                        val cx = firstC + motion.pos.value * cellPx
                        translationX = cx - (firstC + pillW.toPx() / 2f)
                        scaleX = motion.scaleX()
                        scaleY = motion.scaleY()
                        translationY = -1.dp.toPx() * motion.press.value
                    }
            ) {
                LiquidGlass(
                    modifier = Modifier.fillMaxSize(),
                    radius = 24.dp,
                    lens = lensLayer,
                    lensScale = 1.30f + 0.05f * motion.press.value,
                    blurPx = 16f,
                    tint = Glass.glassPillTint,
                    shadowDp = 0.dp,
                ) {}
            }
            Row(
                Modifier
                    .fillMaxSize()
                    .padding(horizontal = gap)
                    .onGloballyPositioned { rowLeftX = it.positionInRoot().x }
                    .pointerInput(n) {
                        awaitEachGesture {
                            val down = awaitFirstDown(requireUnconsumed = false)
                            val slop = viewConfiguration.touchSlop
                            fun cx(i: Int): Float =
                                iconCx.getOrNull(i) ?: (rowLeftX + (size.width / n) * (i + 0.5f))
                            val pressX = rowLeftX + down.position.x
                            // 起手以"离哪个图标最近"为基准槽位
                            var lastSlot = (0 until n).minByOrNull { abs(pressX - cx(it)) } ?: 0
                            var started = false
                            var moved = false
                            var prevX = down.position.x
                            var downT = down.uptimeMillis
                            motion.beginDrag(if (motion.dragging) motion.target else lastSlot.toFloat())
                            while (true) {
                                val ev = awaitPointerEvent()
                                val ch = ev.changes.firstOrNull { it.id == down.id } ?: break
                                val x = ch.position.x
                                val dx = x - prevX
                                prevX = x
                                if (!started) {
                                    val tot = ch.position - down.position
                                    if (tot.getDistance() > slop) {
                                        started = true
                                        moved = true
                                        ch.consume()
                                    }
                                } else {
                                    if (dx != 0f) {
                                        ch.consume()
                                        val tick = motion.drag(dx, cellPx, ch.uptimeMillis)
                                        if (tick) haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                                    }
                                }
                                if (!ch.pressed) break
                            }
                            val wasDrag = started
                            val slot = motion.endDrag()
                            motion.snapTo(slot.toFloat())
                            if (wasDrag) {
                                onSelect(slot)
                            } else {
                                val now = down.uptimeMillis
                                val sameSlot = slot == lastSlot
                                if (sameSlot && now - lastTapMs < 400L && lastTapSlot == slot) {
                                    lastTapMs = 0L
                                    onDoubleTap(slot)
                                } else {
                                    lastTapMs = now
                                    lastTapSlot = slot
                                    motion.select(slot)
                                    if (slot != lastSlot) onSelect(slot)
                                }
                            }
                        }
                    },
                verticalAlignment = Alignment.CenterVertically,
            ) {
                items.forEachIndexed { index, (_, label) ->
                    val active = index == selected
                    val near = (1f - abs(progress - index).coerceIn(0f, 1f)).let { if (progress.isNaN() || progress < 0f) (if (active) 1f else 0f) else it }
                    Column(
                        Modifier
                            .weight(1f)
                            .fillMaxHeight()
                            .onGloballyPositioned { co ->
                                val c = co.positionInRoot().x + co.size.width / 2f
                                if (iconCx.size > index) {
                                    if (abs(iconCx[index] - c) > 0.5f) iconCx[index] = c
                                } else iconCx.add(c)
                            },
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.Center,
                    ) {
                        NavGlyph(
                            kind = index,
                            tint = if (active) (if (Glass.dark) Color.White else Color(0xFF0B0B0F)) else (if (Glass.dark) Color(0xFFC9CCD4) else Color(0xFF2B2E36)),
                            modifier = Modifier
                                .size(23.dp)
                                .graphicsLayer {
                                    val sc = 1f + 0.14f * near
                                    scaleX = sc; scaleY = sc
                                    translationY = if (active) -1.5f else 0f
                                },
                        )
                        Spacer(Modifier.height(3.dp))
                        Text(
                            label,
                            fontSize = 10.5.sp,
                            color = if (active) (if (Glass.dark) Color.White else Color(0xFF0B0B0F)) else (if (Glass.dark) Color(0xFFB9BCC5) else Color(0xFF34373F)),
                            fontWeight = if (active) FontWeight.Bold else FontWeight.SemiBold,
                        )
                    }
                }
            }
        }
    }
}

private var lastTapMs = 0L
private var lastTapSlot = -1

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
            .shadow(
                shadowDp,
                shape,
                clip = false,
                ambientColor = Color.Transparent,
                spotColor = Glass.NavShadow,
            )
            .clip(shape)
            .drawWithContent {
                drawContent()
                // 刃口：一圈 1dp 的渐变描边，顶上最亮、中间几乎没有、底下回一点
                val w = with(density) { 1.1.dp.toPx() }
                val r = with(density) { radius.toPx() }
                drawRoundRect(
                    brush = Glass.glassRim,
                    topLeft = Offset(w / 2f, w / 2f),
                    size = Size(size.width - w, size.height - w),
                    cornerRadius = CornerRadius((r - w / 2f).coerceAtLeast(0f)),
                    style = Stroke(width = w),
                )
            },
    ) {
        if (lens != null && android.os.Build.VERSION.SDK_INT >= 31) {
            Box(
                Modifier
                    .matchParentSize()
                    .graphicsLayer {
                        renderEffect = BlurEffect(blurPx, blurPx, TileMode.Clamp)
                    }
                    .drawBehind {
                        val o = origin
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
