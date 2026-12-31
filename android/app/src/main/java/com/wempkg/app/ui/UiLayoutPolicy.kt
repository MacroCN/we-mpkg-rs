package com.wempkg.app.ui

/**
 * 折叠屏/宽屏布局的纯策略函数，集中放在这里方便 JVM 单测覆盖。
 *
 * 宽度阈值以窗口可用宽度（dp）为准，不依赖 smallestScreenWidthDp：
 * 折叠屏展开横屏常见 900×557~669dp 这类“宽而矮”窗口，按 shortest side 判断会让布局随系统 density 漂移。
 */
internal object UiLayoutPolicy {
    const val COMPACT_HEIGHT_DP = 680f
    const val TWO_COL_MIN_WIDTH_DP = 600f
    const val THREE_COL_MIN_WIDTH_DP = 840f
    const val MIN_FOLD_GUTTER_DP = 24f
    const val MAX_FOLD_GUTTER_DP = 48f

    const val NAV_MAX_WIDTH_DP = 560f
    const val NAV_FOLD_GUTTER_MIN_WIDTH_DP = 600f
    const val SIDE_RAIL_MIN_WIDTH_DP = 840f
    const val SIDE_RAIL_WIDTH_DP = 64f
    const val SIDE_RAIL_CONTENT_INSET_DP = 76f
    const val FLOAT_BAR_MAX_WIDTH_DP = 840f
    const val SHEET_MAX_WIDTH_DP = 640f

    fun isCompactHeight(heightDp: Float): Boolean = heightDp < COMPACT_HEIGHT_DP

    /**
     * 列表/卡片网格列数：600dp 双列，840dp 三列。
     * 竖向折痕时强制偶数（最多双列），让列间空隙落在屏幕中线，避开折痕压住中间列。
     */
    fun listGridColumns(widthDp: Float, hasVerticalFold: Boolean): Int = when {
        widthDp >= THREE_COL_MIN_WIDTH_DP && !hasVerticalFold -> 3
        widthDp >= TWO_COL_MIN_WIDTH_DP -> 2
        else -> 1
    }

    fun settingsColumns(widthDp: Float): Int =
        if (widthDp >= TWO_COL_MIN_WIDTH_DP) 2 else 1

    /** 宽而矮的横屏窗口（平板横屏/展开折叠屏/车机）改用左侧竖向导航，给内容区腾出完整高度。 */
    fun useSideRail(widthDp: Float, heightDp: Float): Boolean =
        widthDp >= SIDE_RAIL_MIN_WIDTH_DP && widthDp > heightDp

    /** 折痕中缝宽度：系统没给铰链宽度（连续折痕 bounds=0）时也保留最小 24dp。 */
    fun foldGutterDp(hingeWidthDp: Float): Float =
        hingeWidthDp.coerceIn(MIN_FOLD_GUTTER_DP, MAX_FOLD_GUTTER_DP)

    /** 列表横向间距：竖向折痕时把间距撑到折痕中缝宽度，保证双列的缝隙正对折痕。 */
    fun gridGapDp(baseDp: Float, hasVerticalFold: Boolean, hingeWidthDp: Float): Float =
        if (hasVerticalFold) maxOf(baseDp, foldGutterDp(hingeWidthDp)) else baseDp

    /**
     * 底栏中缝宽度：只有宽屏（展开/平板）且确实有竖向折痕时才插中缝。
     * 外屏或普通手机即使系统误报 FoldingFeature 也不能在 560dp 上限的底栏正中挖空。
     */
    fun navCenterGapDp(widthDp: Float, hasVerticalFold: Boolean, hingeWidthDp: Float): Float =
        if (hasVerticalFold && widthDp >= NAV_FOLD_GUTTER_MIN_WIDTH_DP) foldGutterDp(hingeWidthDp) else 0f

    /**
     * 弹层/详情卡片宽度：普通窗口按原比例与上限；宽屏竖向折痕时收进左侧单屏内，
     * 避免卡片正文和按钮正好被折痕从中间压住。调用方在折痕模式下将卡片靠左摆放。
     */
    fun overlayCardWidthDp(
        availableWidthDp: Float,
        capDp: Float,
        widthRatio: Float,
        hasVerticalFold: Boolean,
        hingeWidthDp: Float,
    ): Float {
        val normal = minOf(availableWidthDp * widthRatio, capDp)
        if (!hasVerticalFold || availableWidthDp < NAV_FOLD_GUTTER_MIN_WIDTH_DP) return normal
        val pane = (availableWidthDp - foldGutterDp(hingeWidthDp)) / 2f - 16f
        return minOf(normal, pane.coerceAtLeast(240f))
    }
}
