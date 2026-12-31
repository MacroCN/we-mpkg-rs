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
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.GraphicsLayerScope
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.ContentDrawScope
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.layer.drawLayer
import androidx.compose.ui.graphics.rememberGraphicsLayer
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.Dp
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
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.kyant.backdrop.Backdrop
import com.kyant.backdrop.backdrops.layerBackdrop
import com.kyant.backdrop.backdrops.rememberCombinedBackdrop
import com.kyant.backdrop.backdrops.rememberLayerBackdrop
import com.kyant.backdrop.drawBackdrop
import com.kyant.backdrop.effects.blur
import com.kyant.backdrop.effects.lens
import com.kyant.backdrop.effects.vibrancy
import com.kyant.backdrop.shadow.InnerShadow
import com.kyant.backdrop.shadow.Shadow
import kotlinx.coroutines.CompletableDeferred
import kotlin.math.ceil
import kotlin.math.cos
import kotlin.math.sin

/**
 * Miuix 风格 + 液态玻璃：
 * - 版式按 Miuix/HyperOS：大圆角（22~32dp）、大标题、胶囊按钮、克制的灰阶层级；
 * - 玻璃只用在浮层与导航上：半透明 + 上缘高光 + 极细描边，内容卡片保持实底以保证可读性；
 * - 背景接近纯色，只留两层极淡的冷色光晕给玻璃提供折射层次，不铺彩色渐变。
 */
/** 界面风格：Glass = 液态玻璃；Miuix = 取消玻璃，回到 HyperOS 实底卡片 */
enum class UiStyle { Glass, Miuix }

object Glass {
    /** 当前主题；由 GlassApp 按「跟随系统/浅色/深色」设置写入 */
    var dark by mutableStateOf(true)
        private set

    /** 当前界面风格；由 GlassApp 按「玻璃 / Miuix」设置写入（默认玻璃，老用户不受影响） */
    var style by mutableStateOf(UiStyle.Glass)
        private set

    fun applyDark(v: Boolean) {
        if (dark != v) dark = v
    }

    fun applyStyle(v: UiStyle) {
        if (style != v) style = v
    }

    /** true = 取消玻璃：所有玻璃组件走实底分支，也不再录屏做透镜 */
    val solid: Boolean get() = style == UiStyle.Miuix

    /** 实心档的圆角：HyperOS 卡片是 12~16dp，不是玻璃那套 22~32dp */
    val solidRadius: Dp get() = 16.dp

    val config: GlassConfig get() = GlassConfigStore.config.value
    val palette: GlassPalette get() = if (dark) config.dark else config.light

    val Bg0: Color get() = Color(palette.bg0)
    val Bg1: Color get() = Color(palette.bg1)

    val Ink: Color get() = Color(palette.ink)
    val InkDim: Color get() = Color(palette.inkDim)
    val InkFaint: Color get() = Color(palette.inkFaint)

    /** Miuix 强调色 */
    val Blue: Color get() = Color(palette.blue)
    val BlueDeep: Color get() = Color(palette.blueDeep)

    /** 供主题/状态复用（保持名字稳定） */
    val Cyan: Color get() = Color(palette.cyan)
    val Violet: Color get() = Color(palette.violet)
    val Orange: Color get() = Color(palette.orange)

    val Danger: Color get() = Color(palette.danger)
    val Ok: Color get() = Color(palette.ok)
    /** 提醒色：Web 类型不能打包这类「能用但有坑」的提示 */
    val Warn: Color get() = Color(palette.warn)

    /** 内容卡片 */
    val card: Color get() = Color(palette.card)
    val cardHigh: Color get() = Color(palette.cardHigh)

    /** 输入框 / 筛选区 */
    val field: Color get() = Color(palette.field)

    /** 极细分隔线 */
    val line: Color get() = Color(palette.line)

    /** 浅色胶囊底（次按钮 / 标签 / 未选中项） */
    val chip: Color get() = Color(palette.chip)
    val chipSolid: Color get() = Color(palette.chipSolid)

    val NavFill: Color get() = if (solid) Color(palette.navFillSolid) else Color(palette.navFill)
    val NavEdge: Color get() = if (solid) Color(palette.navEdgeSolid) else Color(palette.navEdge)
    val NavPill: Color get() = if (solid) Color(palette.navPillSolid) else Color(palette.navPill)
    val NavShadow: Color get() = if (solid) Color(palette.navShadowSolid) else Color(palette.navShadow)

    val NavIconActive: Color get() = Color(palette.navIconActive)
    val NavIconInactive: Color get() = Color(palette.navIconInactive)
    val NavTextActive: Color get() = Color(palette.navTextActive)
    val NavTextInactive: Color get() = Color(palette.navTextInactive)

    /**
     * 液态玻璃的几个色层（全部来自 GlassConfig）：
     * - glassTint：极薄的染色，只负责把底下模糊内容"提"起来，不糊白
     * - glassRim：刃口高光，上亮下暗，玻璃的厚度感全靠这圈线
     * - glassPillTint：选中胶囊比底栏再厚一档，能做出一层叠一层的透镜
     */
    val glassTint: Brush get() = if (solid) {
        // Miuix 档：不要再叠半透明白，直接给一块实底（未选中的胶囊/搜索框都走这里）
        SolidColor(chipSolid)
    } else {
        palette.glassTint.toGlassBrush()
    }

    val glassPillTint: Brush get() = if (solid) {
        SolidColor(Color(palette.glassPillTintSolid))
    } else {
        palette.glassPillTint.toGlassBrush()
    }

    val glassRimColors: List<Color> get() = if (solid) {
        // 实底没有刃口，整圈高光收掉，否则就是一圈发光的环
        List(3) { Color.Transparent }
    } else {
        palette.glassRim.map { Color(it.color) }
    }

    val glassRim: Brush get() = Brush.verticalGradient(glassRimColors)

    /** 玻璃里的可读性压色：只压中间一条，边缘保持通透 */
    val glassScrim: Brush get() = if (solid) {
        SolidColor(Color.Transparent)
    } else {
        palette.glassScrim.toGlassBrush()
    }

    /** 控件统一描边：按钮 / 胶囊 / 输入框 / 卡片都用这一条，避免有的有一圈线、有的没有 */
    val stroke: Color get() = Color(palette.stroke)
    /** 卡片描边：比控件再淡一档，白底卡片上是一条若隐若现的墨线 */
    val cardEdge: Color get() = Color(palette.cardEdge)

    /** 卡片/面板的统一投影色：只做柔和落影，不做四面泛光（泛光就是之前那圈怪阴影） */
    val Shadow: Color get() = if (solid) Color(palette.shadowSolid) else Color(palette.shadow)

    val panelFill: Brush get() = if (solid) {
        // Miuix 面板：不透明实底 + 一条极淡描边，不再靠半透明染色撑层次
        SolidColor(card)
    } else {
        palette.panelFill.toGlassBrush()
    }

    /** 玻璃边缘 */
    val edge: Brush get() = if (solid) {
        SolidColor(cardEdge)
    } else {
        palette.edge.toGlassBrush()
    }

    val highlight: Brush get() = if (solid) {
        // 实底没有上缘高光，留一条透明的空带，布局不用改
        SolidColor(Color.Transparent)
    } else {
        palette.highlight.toGlassBrush(vertical = false)
    }

    /** 悬浮搜索栏的整片玻璃染色 / 内嵌浅底（BrowseScreen 使用） */
    val FloatBarTint: Brush get() = if (solid) {
        // Miuix 档：搜索/筛选整板必须是实底，否则列表卡片和标题会透上来盖住筛选文字
        SolidColor(card)
    } else {
        palette.floatBarTint.toGlassBrush()
    }
    val FloatInset: Color get() = Color(palette.floatInset)
    val FloatInsetActive: Color get() = Color(palette.floatInsetActive)

    // ---- 液态玻璃材质（外壳/胶囊表面色与内阴影）----
    /** 底栏外壳：40% 容器底色，再叠一层可读性压色，避免整块靠高模糊糊成实板 */
    val NavShellSurface: Color get() = Color(palette.bg1).copy(alpha = 0.40f)
    val NavShellScrim: Color
        get() = if (dark) Color.Black.copy(alpha = 0.17f) else Color.White.copy(alpha = 0.17f)

    /** 选中胶囊静置表面：只在静止态画 10% 黑白，不常驻模糊/折射 */
    val PillIdleSurface: Color
        get() = if (dark) Color.White.copy(alpha = 0.10f) else Color.Black.copy(alpha = 0.10f)

    /** 悬浮筛选面板降级实底（无 Backdrop 时可读性兜底） */
    val FloatPanelFallback: Color
        get() = Color(palette.bg1).copy(alpha = 0.90f)
    val NavShellFallback: Color
        get() = Color(palette.bg1).copy(alpha = 0.86f)

    /** 主按钮 / 选中胶囊上的强调色文字与描边 */
    val OnAccent: Color get() = Color(palette.onAccent)
    val AccentBorder: Color get() = Color(palette.accentBorder)
    val ChoiceSolidBg: Color get() = Color(palette.choiceSolidBg)
    val ChoiceBorder: Color get() = Color(palette.choiceBorder)

    /** 刃口高光 / 厚度暗边的渐变停靠点（LiquidGlass 绘制时再乘 rimAlpha） */
    val RimStops: List<GlassStop> get() = if (solid) emptyList() else palette.rimStops
    val DepthStops: List<GlassStop> get() = palette.depthStops

    val accent: Brush get() = SolidColor(Blue)
}

/** 将配置里的渐变停靠点转成 Compose Brush；空列表退化为透明，单项退化为实色。 */
private fun List<GlassStop>.toGlassBrush(vertical: Boolean = true): Brush {
    val clean = sortedBy { it.at }
    if (clean.isEmpty()) return SolidColor(Color.Transparent)
    if (clean.size == 1) return SolidColor(Color(clean[0].color))
    val pairs = clean.map { stop ->
        stop.at.coerceIn(0f, 1f) to Color(stop.color)
    }.toTypedArray()
    return if (vertical) Brush.verticalGradient(*pairs) else Brush.horizontalGradient(*pairs)
}

/** 背景：近纯色 + 可配置的多层冷光；Miuix 档是纯色，不要光晕（实底上会显脏） */
@Composable
fun GlassBackdrop() {
    if (Glass.solid) {
        Box(Modifier.fillMaxSize().background(Glass.Bg0))
        return
    }
    val glows = Glass.palette.backdropGlows
    Box(Modifier.fillMaxSize().background(Glass.Bg0)) {
        glows.forEach { glow ->
            val brush = when {
                glow.stops.size < 2 -> SolidColor(Color(glow.stops.firstOrNull()?.color ?: 0L))
                else -> Brush.radialGradient(
                    glow.stops.map { Color(it.color) },
                    center = Offset(glow.centerX, glow.centerY),
                    radius = glow.radius,
                )
            }
            Box(Modifier.fillMaxSize().background(brush))
        }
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
    // Miuix 档收圆角：玻璃的 28dp 大圆角配实底会显得很“胖”，HyperOS 卡片是 16dp
    val shp = if (Glass.solid) RoundedCornerShape(Glass.solidRadius) else shape
    Box(
        modifier
            .shadow(
                if (elevated) 14.dp else 6.dp,
                shp,
                clip = false,
                ambientColor = Color.Transparent,
                spotColor = Glass.Shadow,
            )
            .clip(shp)
            .background(Glass.panelFill)
            .border(1.dp, Glass.edge, shp),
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

/** 订阅/任务/成品共用的批量操作条：液态玻璃胶囊 + 统一“已选 N 项”文案与右侧操作按钮 */
@Composable
fun BatchActionBar(
    selectedCount: Int,
    modifier: Modifier = Modifier,
    actions: @Composable RowScope.() -> Unit,
) {
    val density = LocalDensity.current
    val fx = Glass.config.floatBar
    LiquidGlass(
        modifier = modifier.fillMaxWidth(),
        radius = 30.dp,
        backdrop = if (fx.samplesBackdrop()) GlassBridge.contentBackdrop else null,
        blurPx = if (fx.blurEnabled) fx.blurRadiusPx else 0f,
        shadowDp = fx.shadowRadiusDp.dp,
        shadowLayers = fx.shadowLayers,
        depth = fx.shadowDepth,
        rimLayers = fx.rimLayers,
        rimAlpha = fx.rimAlpha,
        rimWidthDp = fx.rimWidthDp,
        rimWidthScale = fx.rimWidthScale,
        depthWidthScale = fx.depthWidthScale,
        tintLayers = fx.tintLayers,
        refract = if (fx.refractEnabled) with(density) { fx.refractShiftDp.dp.toPx() } else 0f,
        chroma = if (fx.refractEnabled) fx.chroma else 0f,
        refractBand = fx.refractBandDp.dp,
        tint = Glass.FloatBarTint,
        fallbackSurface = { drawRect(Glass.FloatPanelFallback) },
    ) {
        Row(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = 14.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                t("已选 $selectedCount 项", "$selectedCount selected"),
                color = Glass.InkDim,
                fontSize = 12.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                modifier = Modifier.weight(1f),
            )
            actions()
        }
    }
}

class BatchBarState(
    val owner: Any,
    val page: Int,
    val count: Int,
    val actions: @Composable RowScope.() -> Unit,
)

class BatchBackState(
    val owner: Any,
    val page: Int,
    val handler: () -> Boolean,
)

/**
 * 把当前页的批量操作条挂到 GlassApp 的顶层 overlay 里绘制：
 * 页面本身在 contentBackdrop 录制层内，直接在里面用 LiquidGlass 取样自己会递归；
 * 放到 overlay 后就能和底栏/筛选栏共用同一套液态玻璃材质。
 */
@Composable
fun BindBatchBar(
    owner: Any,
    page: Int,
    visible: Boolean,
    selectedCount: Int,
    actions: @Composable RowScope.() -> Unit,
) {
    val latest = rememberUpdatedState(actions)
    DisposableEffect(owner) {
        onDispose { GlassBridge.clearBatchBar(owner) }
    }
    SideEffect {
        if (visible) {
            val actionsFn = latest.value
            GlassBridge.setBatchBar(owner, page, selectedCount) { actionsFn() }
        } else {
            GlassBridge.clearBatchBar(owner)
        }
    }
}

/** 批量模式下拦截系统返回：只退出批量选择，不退出应用（含 API 33+ 的返回回调） */
@Composable
fun BindBatchBack(
    owner: Any,
    page: Int,
    enabled: Boolean,
    onExit: () -> Unit,
) {
    val latest = rememberUpdatedState(onExit)
    DisposableEffect(owner, enabled) {
        if (enabled) {
            GlassBridge.batchBack = BatchBackState(owner, page) {
                latest.value()
                true
            }
        }
        onDispose {
            if (GlassBridge.batchBack?.owner === owner) GlassBridge.batchBack = null
        }
    }
}

/** 按钮：Miuix 胶囊，主按钮实底蓝，次按钮浅玻璃 */
@Composable
fun GlassButton(
    text: String,
    modifier: Modifier = Modifier,
    primary: Boolean = false,
    /** 破坏性操作（移除/删除）：文字与描边用危险色，但底仍是浅胶囊，不抢主按钮 */
    danger: Boolean = false,
    /** 需要一眼看到的操作（例如清空日志）：直接把底色铺成实心危险色 */
    solidFill: Boolean = false,
    enabled: Boolean = true,
    /** 紧凑尺寸：列表行内操作（删除/移除/重转等）使用，高度与字号更小 */
    compact: Boolean = false,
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
                    danger && solidFill -> SolidColor(Glass.Danger)
                    else -> SolidColor(Glass.chip)
                },
            )
            .border(
                1.dp,
                when {
                    !enabled -> Glass.stroke
                    danger -> Glass.Danger.copy(alpha = 0.55f)
                    primary -> Glass.AccentBorder
                    else -> Glass.stroke
                },
                shape,
            )
            .clickable(enabled = enabled, onClick = onClick)
            .height(if (compact) 30.dp else 36.dp)
            .padding(horizontal = if (compact) 11.dp else 16.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text,
            color = when {
                !enabled -> Glass.InkFaint
                danger && solidFill -> Glass.OnAccent
                danger -> Glass.Danger
                else -> Glass.Ink
            },
            fontSize = if (compact) 11.5.sp else 13.sp,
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
    /** 实底：直接压在卡片/壁纸上时，透明底会透成一片花花绿绿，字根本读不出来 */
    solid: Boolean = false,
    onClick: () -> Unit,
) {
    val shape = RoundedCornerShape(50)
    Box(
        modifier
            .clip(shape)
            // 未选中也走玻璃：透明底 + 一圈极细刃口，和搜索框/底栏是同一套材质
            .background(
                when {
                    selected -> SolidColor(Glass.Blue)
                    solid -> SolidColor(Glass.ChoiceSolidBg)
                    else -> Glass.glassTint
                }
            )
            .border(
                1.dp,
                if (selected) Glass.AccentBorder else Glass.ChoiceBorder,
                shape,
            )
            .clickable(onClick = onClick)
            .height(36.dp)
            .padding(horizontal = if (dense) 11.dp else 14.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text,
            color = if (selected) Glass.OnAccent else Glass.InkDim,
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
fun GlassHeader(title: String, subtitle: String = "", trailing: @Composable RowScope.() -> Unit = {}) {
    Row(
        Modifier
            .fillMaxWidth()
            .padding(start = 20.dp, end = 18.dp, top = 12.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Column(Modifier.weight(1f).padding(end = 8.dp)) {
            Text(
                title,
                color = Glass.Ink,
                fontSize = 26.sp,
                fontWeight = FontWeight.Bold,
                letterSpacing = (-0.5).sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (subtitle.isNotBlank()) {
                Spacer(Modifier.height(1.dp))
                Text(subtitle, color = Glass.InkFaint, fontSize = 11.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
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
                // 订阅：五角星
                val outer = s * 0.34f
                val inner = outer * 0.45f
                val path = Path()
                for (i in 0 until 10) {
                    val a = (-Math.PI / 2 + i * Math.PI / 5).toFloat()
                    val r = if (i % 2 == 0) outer else inner
                    val x = c.x + r * cos(a)
                    val y = c.y + r * sin(a)
                    if (i == 0) path.moveTo(x, y) else path.lineTo(x, y)
                }
                path.close()
                drawPath(path, tint, style = Stroke(width = sw, join = StrokeJoin.Round))
            }
            2 -> {
                // 任务：列表横线（下载库入口移到任务页顶栏弹窗）
                for (i in -1..1) {
                    val y = c.y + i * s * 0.21f
                    drawLine(tint, Offset(c.x - s * 0.24f, y), Offset(c.x + s * 0.24f, y), sw, StrokeCap.Round)
                }
            }
            3 -> {
                // 成品：四宫格
                val g = s * 0.11f
                val off = s * 0.13f
                for (dx in listOf(-off, off)) for (dy in listOf(-off, off)) {
                    drawRoundRect(
                        tint,
                        topLeft = Offset(c.x + dx - g, c.y + dy - g),
                        size = androidx.compose.ui.geometry.Size(g * 2, g * 2),
                        cornerRadius = androidx.compose.ui.geometry.CornerRadius(g * 0.5f, g * 0.5f),
                        style = Stroke(width = sw),
                    )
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

/** 底栏液态玻璃外壳：抽成独立 composable，按压动画重组时参数不变可跳过重组，
 *  避免每帧重建 DrawBackdrop 的 RenderEffect。 */
@Composable
private fun GlassNavShell(
    modifier: Modifier,
    barH: Dp,
    backdrop: Backdrop?,
    solid: Boolean,
    navFx: GlassEffectConfig,
    navBlurPx: Float,
    navRefract: Float,
) {
    // 液态玻璃外壳：低模糊 + 24dp 级折射 + 40% 表面染色 + 单层刃口
    LiquidGlass(
        modifier = modifier
            .fillMaxWidth()
            .height(barH),
        radius = 30.dp,
        backdrop = backdrop,
        blurPx = navBlurPx,
        shadowDp = navFx.shadowRadiusDp.dp,
        shadowLayers = navFx.shadowLayers,
        depth = navFx.shadowDepth,
        // Miuix 档用实底；玻璃档的 onDrawSurface 走底栏表面色
        tint = if (solid) SolidColor(Glass.NavFill) else null,
        // Miuix 档在 LiquidGlass 入口直接返回，这两个表面 lambda 不会参与绘制
        surface = {
            drawRect(Glass.NavShellSurface)
            drawRect(Glass.NavShellScrim)
        },
        fallbackSurface = {
            drawRect(Glass.NavShellFallback)
            drawRect(Glass.NavShellScrim)
        },
        rimLayers = navFx.rimLayers,
        rimAlpha = navFx.rimAlpha,
        rimWidthDp = navFx.rimWidthDp,
        rimWidthScale = navFx.rimWidthScale,
        depthWidthScale = navFx.depthWidthScale,
        tintLayers = navFx.tintLayers,
        refract = navRefract,
        chroma = if (navFx.refractEnabled) navFx.chroma else 0f,
        refractBand = navFx.refractBandDp.dp,
    ) {}
}

/**
 * 宽屏横屏侧边导航：与底栏同一套玻璃外壳配色，纵向排列 5 个栏目。
 * 用于平板/展开折叠屏/车机等宽而矮的窗口，避免底部悬浮栏挡住列表底部和批量操作条。
 */
@Composable
fun GlassSideNav(
    selected: Int,
    onSelect: (Int) -> Unit,
    items: List<Pair<String, String>>,
    modifier: Modifier = Modifier,
    backdrop: Backdrop? = null,
) {
    if (items.isEmpty()) return
    val density = LocalDensity.current
    val navFx = Glass.config.navBar
    val navBlurPx = if (navFx.blurEnabled) navFx.blurRadiusPx else 0f
    val navRefract = if (navFx.refractEnabled) with(density) { navFx.refractShiftDp.dp.toPx() } else 0f
    LiquidGlass(
        modifier = modifier,
        radius = 30.dp,
        backdrop = backdrop,
        blurPx = navBlurPx,
        shadowDp = navFx.shadowRadiusDp.dp,
        shadowLayers = navFx.shadowLayers,
        depth = navFx.shadowDepth,
        tint = if (Glass.solid) SolidColor(Glass.NavFill) else null,
        surface = {
            drawRect(Glass.NavShellSurface)
            drawRect(Glass.NavShellScrim)
        },
        fallbackSurface = {
            drawRect(Glass.NavShellFallback)
            drawRect(Glass.NavShellScrim)
        },
        rimLayers = navFx.rimLayers,
        rimAlpha = navFx.rimAlpha,
        rimWidthDp = navFx.rimWidthDp,
        rimWidthScale = navFx.rimWidthScale,
        depthWidthScale = navFx.depthWidthScale,
        tintLayers = navFx.tintLayers,
        refract = navRefract,
        chroma = if (navFx.refractEnabled) navFx.chroma else 0f,
        refractBand = navFx.refractBandDp.dp,
    ) {
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 5.dp, vertical = 8.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            items.forEachIndexed { index, (_, label) ->
                val active = index == selected
                Column(
                    Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(20.dp))
                        .background(if (active) Glass.NavPill else Color.Transparent)
                        .clickable { onSelect(index) }
                        .padding(vertical = 7.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    NavGlyph(
                        kind = index,
                        tint = if (active) Glass.NavIconActive else Glass.NavIconInactive,
                        modifier = Modifier.size(21.dp),
                    )
                    Spacer(Modifier.height(2.dp))
                    Text(
                        label,
                        fontSize = 8.5.sp,
                        maxLines = 1,
                        softWrap = false,
                        color = if (active) Glass.NavTextActive else Glass.NavTextInactive,
                        fontWeight = if (active) FontWeight.Bold else FontWeight.SemiBold,
                    )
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
    /** 整条底栏的布局修饰符（宽屏下由调用方限宽并居中） */
    modifier: Modifier = Modifier,
    /** 页面横向滑动时的连续位置（currentPage + offsetFraction），药丸跟着手指走 */
    progress: Float = -1f,
    /** 整页内容录成的 Backdrop：底栏把它模糊/折射后裁进胶囊 */
    backdrop: Backdrop? = null,
    /** 折叠屏竖向折痕：在底栏中间留出中缝，避免中间 Tab 正好压在折痕上 */
    centerGap: Dp = 0.dp,
    /** 双击同一格：回到该页顶部 */
    onDoubleTap: (Int) -> Unit = {},
) {
    if (items.isEmpty()) return
    val padH = 26.dp
    val padV = 8.dp
    val gap = 6.dp
    val barH = 62.dp
    // 胶囊在窗口里的绝对位置：手势命中换算要用
    var barOrigin by remember { mutableStateOf<Offset?>(null) }
    // 稳定 Modifier：按压动画每帧重组时 GlassNavShell 能直接跳过重组。
    val barShellModifier = remember {
        Modifier.onGloballyPositioned { co -> barOrigin = co.positionInRoot() }
    }
    // 隐藏捕获：可见底栏始终直接画到屏幕，不再被 layerBackdrop 包住；
    // 运动胶囊激活时另起一个「不画到屏幕」的隐藏层，把外壳 + 图标/文字录进 contentLayer，
    // 再由 navBackdrop 重放给胶囊采样。这样按下时可见底栏的绘制路径完全不变，避免闪烁。
    val navCaptureLayer = rememberGraphicsLayer()
    val navBackdropDraw: ContentDrawScope.() -> Unit = remember(navCaptureLayer) {
        { drawLayer(navCaptureLayer) }
    }
    val navBackdrop = rememberLayerBackdrop(onDraw = navBackdropDraw)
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
    // 过格震动的节流时间戳（同一次拖动里两次 tick 至少隔 50ms，不然是嗡嗡一片）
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
    // 按压强度：按住或拖动时鼓起来，松手弹簧回落。膨胀、透镜、色散全挂在这个值上，
    // 静置时它是 0，所以药丸就是一块平的玻璃，只有刃口反光
    val pressMix = maxOf(pressP, dragP)
    val haptic = LocalHapticFeedback.current
    val density = LocalDensity.current
    val navFx = Glass.config.navBar
    val pillFx = Glass.config.pill
    val navBlurPx = if (navFx.blurEnabled) navFx.blurRadiusPx else 0f
    val navRefract = if (navFx.refractEnabled) with(density) { navFx.refractShiftDp.dp.toPx() } else 0f
    val navNeedsBackdrop = navFx.samplesBackdrop()
    // 药丸只有按压/配置开启模糊或折射时才需要录 navBackdrop；
    // 否则每帧白录一整条底栏（底栏自身已经有一层玻璃绘制）。
    val pillNeedsBackdrop = !Glass.solid && pillFx.samplesBackdrop()
    // 双击回顶：上一次点按落在哪一格 + 什么时候（同一格 400ms 内两次算双击）
    var lastTapSlot by remember { mutableStateOf(-1) }
    var lastTapMs by remember { mutableStateOf(0L) }

    val splitGap = centerGap.coerceAtLeast(0.dp)
    val splitAt = if (splitGap > 0.dp && items.size >= 2) items.size / 2 else -1

    BoxWithConstraints(
        modifier
            .fillMaxWidth()
            .padding(horizontal = padH, vertical = padV),
    ) {
        val seg = ((maxWidth - gap * 2 - splitGap).coerceAtLeast(0.dp)) / items.size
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
        // 拖拽时药丸跟手指连续走（位置是连续的槽位小数，不是一格一格跳）；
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
        // 一格的真实宽度：取相邻图标中心的最小间距（实测），折叠屏底栏两侧格宽不等时
        // 也能保证胶囊不越过相邻格子；没测到再用公式兜底。
        val cellPx = if (items.size > 1 && iconCx.size >= items.size) {
            (0 until items.size - 1)
                .minOf { measuredCenter(it + 1) - measuredCenter(it) }
                .coerceAtLeast(1f)
        } else with(density) { seg.toPx() }
        val cellDp = with(density) { cellPx.toDp() }
        // 液态玻璃材质原则：玻璃是承载控件的功能层，控件本身在玻璃之上；
        // 选中指示器是一枚贴合一格的胶囊，按压只轻微放大（不是长成盖住两格的大珠子）。
        val pillW = cellDp.coerceAtMost(maxWidth - gap * 2)
        val pillH = barH - gap * 2
        val pillX = (pillCenter - pillW / 2).coerceIn(gap, (maxWidth - gap - pillW).coerceAtLeast(gap))
        val pillY = gap
        val shape = RoundedCornerShape(30.dp)
        val pillOpticalActive = !Glass.solid && pillNeedsBackdrop && pressMix > 0.01f
        // 就绪判定：隐藏捕获层必须在 draw 阶段真正完成一次 contentLayer.record
        // 之后才把运动胶囊切出来（isReady），不能只等 withFrameNanos 一帧，
        // 否则快速点按/首帧仍可能采到未录制的空图层而闪黑。
        var navCaptureReady by remember(pillOpticalActive) { mutableStateOf(false) }
        val firstRecording = remember(pillOpticalActive) { CompletableDeferred<Unit>() }
        val pendingRecording = rememberUpdatedState(firstRecording)
        LaunchedEffect(pillOpticalActive, firstRecording) {
            if (pillOpticalActive) {
                firstRecording.await()
                navCaptureReady = true
            }
        }
        val pillOpticsVisible = pillOpticalActive && navCaptureReady
        // 运动态胶囊的按压/拖动形变直接改布局尺寸，不再用 drawBackdrop 的 layerBlock：
        // Backdrop 2.0.2 的 layerBlock 逆变换按左上角缩放，而 Compose graphicsLayer 默认按中心缩放，
        // 放大时折射取样会整体偏移；改成尺寸后取样坐标天然与页面/底栏捕获层对齐。
        val pressScaleX = 1f + 0.05f * pressP + 0.04f * dragP + stretch
        val pressScaleY = 1f + 0.03f * pressP
        val opticalW = pillW * pressScaleX
        val opticalH = pillH * pressScaleY
        val opticalX = (pillCenter - opticalW / 2f).coerceIn(
            gap,
            (maxWidth - gap - opticalW).coerceAtLeast(gap),
        )
        val opticalY = gap - (opticalH - pillH) / 2f

        // 三层绘制：
        // 1) 可见底栏（外壳 + 图标行）永远直接按普通路径画到屏幕，按下时不包 layerBackdrop、
        //    不改可见层的绘制结构；
        // 2) 隐藏捕获层只在运动态挂载：把同一份外壳 + 图标行录进 contentLayer，再由
        //    navBackdrop 重放给胶囊采样，自身不向屏幕画任何像素；
        // 3) 运动胶囊要等隐藏捕获在 draw 里真正完成一次录制后才切出来，避免首帧采到空层。
        val drawNavItems: @Composable (Modifier, Boolean) -> Unit = { rowModifier, measureCenters ->
            Row(
                modifier = rowModifier,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                items.forEachIndexed { index, (_, label) ->
                    val active = index == selected
                    if (splitAt > 0 && index == splitAt) {
                        Spacer(Modifier.width(splitGap))
                    }
                    // 有折痕中缝时，左右两组各占一半宽度，中缝严格落在屏幕中线；
                    // 左 2 格 / 右 3 格时两侧单格宽度不同，但点击热区都以实测图标中心判定。
                    val cellWeight = if (splitAt > 0) {
                        val groupCount = if (index < splitAt) splitAt else items.size - splitAt
                        0.5f / groupCount.coerceAtLeast(1)
                    } else 1f
                    Column(
                        Modifier
                            .weight(cellWeight)
                            .fillMaxHeight()
                            .then(
                                if (measureCenters) {
                                    // 记下这一格图标的真实中心（窗口坐标），药丸和命中都用它
                                    Modifier.onGloballyPositioned { co ->
                                        val c = co.positionInRoot().x + co.size.width / 2f
                                        // 只在真的变了才写状态：每帧都写会触发无谓的重复布局（抖动风险）
                                        if (iconCx.size > index) {
                                            if (kotlin.math.abs(iconCx[index] - c) > 0.5f) iconCx[index] = c
                                        } else {
                                            iconCx.add(c)
                                        }
                                    }
                                } else {
                                    Modifier
                                },
                            ),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.Center,
                    ) {
                        NavGlyph(
                            kind = index,
                            // 选中药丸是浅灰透明白：浅色主题用深墨字，深色主题用白字，两边都读得清
                            // 选中用近纯黑/纯白，未选中也压到能一眼看清（之前用 InkDim 在玻璃上发灰）
                            tint = if (active) Glass.NavIconActive else Glass.NavIconInactive,
                            modifier = Modifier.size(23.dp),
                        )
                        Spacer(Modifier.height(3.dp))
                        Text(
                            label,
                            fontSize = if (items.size > 4) 9.5.sp else 10.5.sp,
                            maxLines = 1,
                            softWrap = false,
                            color = if (active) Glass.NavTextActive else Glass.NavTextInactive,
                            fontWeight = if (active) FontWeight.Bold else FontWeight.SemiBold,
                        )
                    }
                }
            }
        }
        Box(
            Modifier
                .fillMaxWidth()
                .height(barH),
        ) {
            // 可见底栏：始终走普通绘制路径，按下/拖动时不改变它的绘制结构。
            GlassNavShell(
                modifier = barShellModifier,
                barH = barH,
                backdrop = if (navNeedsBackdrop) backdrop else null,
                solid = Glass.solid,
                navFx = navFx,
                navBlurPx = navBlurPx,
                navRefract = navRefract,
            )

            if (Glass.solid) {
                // Miuix 档没有透镜：实底药丸压在图标层下面，避免遮住文字
                Box(
                    Modifier
                        .offset(x = pillX, y = pillY)
                        .width(pillW)
                        .height(pillH)
                        .clip(RoundedCornerShape(pillH / 2))
                        .background(Glass.NavPill),
                )
            } else if (!pillOpticsVisible) {
                // 静止态指示器：只画 10% 黑白表面，不常驻模糊/折射（捕获层就绪前先留着，避免闪）
                Box(
                    Modifier
                        .offset(x = pillX, y = pillY)
                        .width(pillW)
                        .height(pillH)
                        .graphicsLayer {
                            scaleX = 1f + 0.05f * pressP + 0.04f * dragP + stretch
                            scaleY = 1f + 0.03f * pressP
                        }
                        .clip(RoundedCornerShape(pillH / 2))
                        .background(Glass.PillIdleSurface),
                )
            }
            drawNavItems(
                Modifier
                    .fillMaxSize()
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
                true,
            )
            // 隐藏捕获层：不画到屏幕，只把底栏内容录进 navBackdrop。
            // 图层顺序放在可见底栏之后、运动胶囊之前，胶囊同帧即可采到本帧底栏。
            if (pillOpticalActive) {
                Box(
                    Modifier
                        .fillMaxWidth()
                        .height(barH)
                        // 外层 drawWithContent 在 layerBackdrop 完成录制之后才 complete：
                        // 这样 isReady 一定对应「contentLayer 和 navBackdrop 都已录好」的一帧。
                        .drawWithContent {
                            drawContent()
                            val pending = pendingRecording.value
                            if (!pending.isCompleted) pending.complete(Unit)
                        }
                        .layerBackdrop(navBackdrop)
                        .drawWithContent {
                            val content = this
                            navCaptureLayer.record {
                                content.drawContent()
                            }
                        },
                ) {
                    GlassNavShell(
                        modifier = Modifier,
                        barH = barH,
                        backdrop = if (navNeedsBackdrop) backdrop else null,
                        solid = Glass.solid,
                        navFx = navFx,
                        navBlurPx = navBlurPx,
                        navRefract = navRefract,
                    )
                    drawNavItems(Modifier.fillMaxSize().padding(horizontal = gap), false)
                }
            }
            // 运动态指示器：按住/拖动时切成双源采样（页面 + 底栏外壳/图标），
            // 只做透镜 + 色散，不再常驻模糊；松手后回到 10% 黑白表面。
            if (pillOpticsVisible) {
                val pillBackdrop = if (backdrop != null) {
                    rememberCombinedBackdrop(backdrop, navBackdrop)
                } else {
                    navBackdrop
                }
                val optical = pressMix.coerceIn(0f, 1f)
                val idleSurface = Glass.PillIdleSurface
                val pillRefract = if (pillFx.refractEnabled) {
                    with(density) { pillFx.refractShiftDp.dp.toPx() }
                } else {
                    0f
                }
                LiquidGlass(
                    modifier = Modifier
                        .offset(x = opticalX, y = opticalY)
                        .width(opticalW)
                        .height(opticalH),
                    radius = opticalH / 2,
                    backdrop = pillBackdrop,
                    blurPx = if (pillFx.blurEnabled) pillFx.blurRadiusPx else 0f,
                    surface = {
                        // 静止态表面本身带 10% alpha（浅色黑 / 深色白）。淡出时必须乘在原 alpha 上，
                        // 不能直接把 alpha 改成 (1 - optical)：按下起手 optical≈0 时会把 10% 黑变成 100% 黑，
                        // 整块胶囊在弹簧爬升的几帧里由纯黑渐变成玻璃，真机表现为点击/按住时黑色闪烁。
                        val idleAlpha = idleSurface.alpha * (1f - optical).coerceIn(0f, 1f)
                        drawRect(idleSurface.copy(alpha = idleAlpha))
                        drawRect(Color.Black.copy(alpha = 0.03f * optical))
                    },
                    fallbackSurface = { drawRect(idleSurface) },
                    // 运动态胶囊不带外层投影，只用内阴影 + 刃口表现凸起
                    shadowDp = 0.dp,
                    shadowLayers = 0,
                    innerShadow = {
                        if (optical <= 0.01f) null else InnerShadow(
                            radius = 8.dp * (pillH.value / 56f).coerceIn(0f, 1f) * optical,
                            offset = DpOffset.Zero,
                            color = Color.Black.copy(alpha = 0.15f),
                            alpha = optical,
                        )
                    },
                    depth = pillFx.shadowDepth,
                    glow = optical,
                    rimLayers = pillFx.rimLayers,
                    rimAlpha = pillFx.rimAlpha * optical,
                    rimWidthDp = pillFx.rimWidthDp,
                    rimWidthScale = pillFx.rimWidthScale,
                    depthWidthScale = pillFx.depthWidthScale,
                    tintLayers = 1,
                    refract = pillRefract * optical,
                    chroma = if (pillFx.refractEnabled) pillFx.chroma else 0f,
                    refractBand = pillFx.refractBandDp.dp * optical,
                ) {}
            }
        }
    }
}

/**
 * 液态玻璃面：通过 Backdrop 取样底层内容 → 模糊 / 折射 / 色散 → 压一层极薄染色 → 绘制刃口与厚度边。
 *
 * 旧版自研的 GraphicsLayer 录屏 + BlurEffect + AGSL 折射已移除：
 *  - Backdrop 负责 backdrop 录制、坐标换算、clip、模糊与折射（Android 12+ 模糊，Android 13+ 折射 + 色散）；
 *  - 低版本或系统关闭 RenderEffect 时，Backdrop 的 blur/lens 自动跳过，只画底层原样 + onDrawSurface 里的半透明底；
 *  - 层数 / 染色次数 / 刃口仍由 GlassEffectConfig 控制；Backdrop 不支持的降采样、放大倍率、
 *    法线扫光（blurDownsample / lensScale / refractZoom / refractSpec）仅保留在配置模型里，不再参与绘制。
 */
@Composable
fun LiquidGlass(
    modifier: Modifier = Modifier,
    radius: Dp = 22.dp,
    /** 传给 Backdrop 的底层内容；为 null 时退回纯色/染色半透明底（首帧、省电模板或 Miuix） */
    backdrop: Backdrop? = null,
    /** 按压形变等图层变换；同时传给 drawBackdrop 做逆变换，保证取样坐标跟随 */
    layerBlock: (GraphicsLayerScope.() -> Unit)? = null,
    blurPx: Float = 46f,
    tint: Brush? = null,
    /** 自定义表面绘制（外壳/药丸表面）；null 时沿用 tintLayers × tint 渐变 */
    surface: (DrawScope.() -> Unit)? = null,
    /** Backdrop 不可用时的降级表面；null 时复用 surface */
    fallbackSurface: (DrawScope.() -> Unit)? = null,
    shadowDp: Dp = 10.dp,
    /** 兼容旧调用：只控制默认的阴影/边缘层数，显式传 shadowLayers / rimLayers 时以显式值为准 */
    depth: Boolean = false,
    shadowLayers: Int = if (depth) 2 else 1,
    /** Backdrop 自带的内阴影（运动态胶囊用；不经过 Compose Modifier.shadow 外层） */
    innerShadow: (() -> InnerShadow?)? = null,
    rimLayers: Int = if (depth) 2 else 1,
    /** 0~1：边缘被照亮（按下/拖动时手指压住玻璃，刃口和表面光斑一起变亮） */
    glow: Float = 0f,
    /** 边缘弯折：沿边法线的最大位移（px），0 = 不做折射 */
    refract: Float = 0f,
    /** 边缘色散强度：> 0 时开启 Backdrop 的色散（布尔开关，不再按像素强度调节） */
    chroma: Float = 0f,
    /** 边缘扭曲带宽度 */
    refractBand: Dp = 12.dp,
    /** 刃口描边强度倍率：静置的药丸要压到 0.4 左右，否则在深色底上是一圈发光的环 */
    rimAlpha: Float = 1f,
    rimWidthDp: Float = 1.2f,
    rimWidthScale: Float = 1.3f,
    depthWidthScale: Float = 1.4f,
    tintLayers: Int = 1,
    content: @Composable BoxScope.() -> Unit,
) {
    // Miuix 档：不录屏、不模糊、不做折射，直接给一块 Miuix 实底卡片。
    // 只改这一处，所有调用点（底栏 / 药丸 / 悬浮搜索栏 / 弹层）自动跟着降级。
    if (Glass.solid) {
        // 圆角沿用调用点自己给的：底栏 30dp、悬浮栏 22dp 这些都是版式的一部分，
        // 统一压到 16dp 会把底栏压成直角片，反而不像 Miuix。
        // 这里必须忽略调用方传入的 tint：玻璃档调用点常传半透明渐变/半透明 navFill，
        // 在 Miuix 档沿用它会让底栏和筛选面板透出下方卡片文字，直接读不清。
        val s = RoundedCornerShape(radius)
        Box(
            modifier
                .clip(s)
                .background(SolidColor(Glass.card))
                .border(1.dp, Glass.cardEdge, s),
        ) {
            content()
        }
        return
    }
    val shape = RoundedCornerShape(radius)
    val density = LocalDensity.current
    val bandPx = with(density) { refractBand.toPx() }
    val radiusPx = with(density) { radius.toPx() }
    val tintBrush = tint ?: Glass.glassTint
    val drawSurface: DrawScope.() -> Unit = surface ?: {
        repeat(tintLayers.coerceIn(1, 4)) { drawRect(tintBrush) }
    }
    val drawFallback: DrawScope.() -> Unit = fallbackSurface ?: drawSurface
    val layers = shadowLayers.coerceIn(0, 4)
    var shadowMod = modifier
    for (i in 0 until layers) {
        // i=0 贴边近影；i>=1 逐层放大、减淡，制造离地高度
        val layerRadius = if (i == 0) shadowDp else shadowDp * (i + 1f)
        shadowMod = shadowMod.shadow(
            layerRadius,
            shape,
            clip = false,
            ambientColor = if (i == 0) Color.Transparent else Glass.NavShadow.copy(alpha = (0.28f / i).coerceIn(0f, 1f)),
            spotColor = if (i == 0) Glass.NavShadow else Color.Transparent,
        )
    }
    // 走 Backdrop 路径时用库自带的 Shadow/InnerShadow 节点画阴影：
    // 不再用 Compose Modifier.shadow 包住带 RenderEffect 的 Backdrop 层，
    // 避免外层 RenderNode 投影与内部缩放/着色器层叠在一起产生黑块。
    val backdropShadow: (() -> Shadow?)? = if (layers > 0 && shadowDp > 0.dp) {
        {
            val r = shadowDp * layers.toFloat()
            Shadow(
                radius = r,
                offset = DpOffset(0.dp, r / 6f),
                color = Glass.NavShadow,
                alpha = 1f,
            )
        }
    } else null
    val rimDraw: DrawScope.() -> Unit = {
        val w = with(density) { rimWidthDp.dp.toPx() }
        // 边缘层数可配：0 全关，1 刃口高光，2 再叠内侧厚度暗边，3 再叠一层内缘反光（用 glassRim 色带）。
        val edgeLayers = rimLayers.coerceIn(0, 3)
        if (edgeLayers >= 1 && rimAlpha > 0.01f) {
            val rimStops = Glass.RimStops
            if (rimStops.isNotEmpty()) {
                val pairs = rimStops.sortedBy { it.at }.map { st ->
                    val c = Color(st.color)
                    st.at.coerceIn(0f, 1f) to c.copy(alpha = (c.alpha * rimAlpha).coerceIn(0f, 1f))
                }.toTypedArray()
                val rimBrush = if (pairs.size == 1) SolidColor(pairs[0].second) else Brush.verticalGradient(*pairs)
                drawRoundRect(
                    brush = rimBrush,
                    topLeft = Offset(w / 2f, w / 2f),
                    size = Size(size.width - w, size.height - w),
                    cornerRadius = CornerRadius((radiusPx - w / 2f).coerceAtLeast(0f)),
                    style = Stroke(width = w * rimWidthScale),
                )
            }
        }
        if (edgeLayers >= 2) {
            val depthStops = Glass.DepthStops
            if (depthStops.isNotEmpty()) {
                val pairs = depthStops.sortedBy { it.at }.map { st ->
                    st.at.coerceIn(0f, 1f) to Color(st.color)
                }.toTypedArray()
                val depthBrush = if (pairs.size == 1) SolidColor(pairs[0].second) else Brush.verticalGradient(*pairs)
                drawRoundRect(
                    brush = depthBrush,
                    topLeft = Offset(w, w),
                    size = Size(size.width - w * 2f, size.height - w * 2f),
                    cornerRadius = CornerRadius((radiusPx - w).coerceAtLeast(0f)),
                    style = Stroke(width = w * depthWidthScale),
                )
            }
        }
        if (edgeLayers >= 3 && rimAlpha > 0.01f) {
            val innerStops = Glass.palette.glassRim.sortedBy { it.at }
            if (innerStops.isNotEmpty()) {
                val pairs = innerStops.map { st ->
                    val c = Color(st.color)
                    st.at.coerceIn(0f, 1f) to c.copy(alpha = (c.alpha * rimAlpha).coerceIn(0f, 1f))
                }.toTypedArray()
                val innerBrush = if (pairs.size == 1) SolidColor(pairs[0].second) else Brush.verticalGradient(*pairs)
                val inset = w * 1.65f
                val innerW = (size.width - inset * 2f).coerceAtLeast(0f)
                val innerH = (size.height - inset * 2f).coerceAtLeast(0f)
                if (innerW > 0f && innerH > 0f) {
                    drawRoundRect(
                        brush = innerBrush,
                        topLeft = Offset(inset, inset),
                        size = Size(innerW, innerH),
                        cornerRadius = CornerRadius((radiusPx - inset).coerceAtLeast(0f)),
                        style = Stroke(width = w * 0.9f),
                    )
                }
            }
        }
    }
    if (backdrop == null) {
        // 还没有 Backdrop（首帧/未挂载/省电模板）：退回降级表面，刃口照常绘制，避免省电档变成一块死板。
        Box(
            shadowMod
                .then(if (layerBlock != null) Modifier.graphicsLayer(layerBlock) else Modifier)
                .clip(shape)
                .drawBehind { drawFallback() }
                .drawWithContent {
                    drawContent()
                    rimDraw()
                },
        ) {
            content()
        }
        return
    }
    Box(
        modifier.drawBackdrop(
            backdrop = backdrop,
            shape = { shape },
            effects = {
                vibrancy()
                if (blurPx > 0.5f) blur(blurPx)
                if (refract > 0.01f && bandPx > 0.01f) {
                    // Backdrop 2.0.2 的 lens() 会先把已有 padding 扣掉 refractionHeight，
                    // 再把扣减后的值写进 shader 的 offset（同时决定扩展后的采样层尺寸）。
                    // 必须在 lens 之前把 padding 垫到「目标值 + refractionHeight」，
                    // 这样 lens 扣完正好是目标值，shader 的 offset 与扩展层完全一致；
                    // 在 lens 之后再补 padding 会导致折射形状留在左上角、边缘采样越界，
                    // 真机上表现为胶囊发黑、折射层错位。
                    val target = ceil(
                        maxOf(
                            padding,
                            refract,
                            if (blurPx > 0.5f) blurPx else 0f,
                        ),
                    ).coerceAtLeast(1f)
                    padding = target + bandPx
                    lens(
                        refractionHeight = bandPx,
                        refractionAmount = refract,
                        depthEffect = depth,
                        chromaticAberration = chroma > 0.01f,
                    )
                }
            },
            layerBlock = layerBlock,
            // 刃口由 onDrawFront 手绘；阴影走库自带的 Shadow/InnerShadow 节点
            highlight = null,
            shadow = backdropShadow,
            innerShadow = innerShadow,
            onDrawSurface = {
                drawSurface()
                // Android 12 以下没有 RenderEffect：Backdrop 会原样画底层内容，补一层不透明底保证可读性
                if (android.os.Build.VERSION.SDK_INT < 31) {
                    drawRect(Glass.Bg0.copy(alpha = 0.55f))
                }
            },
            onDrawFront = rimDraw,
        ),
    ) {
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
