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

    /** 折痕中缝宽度：系统没给铰链宽度（连续折痕 bounds=0）时也保留最小 24dp。 */
    fun foldGutterDp(hingeWidthDp: Float): Float =
        hingeWidthDp.coerceIn(MIN_FOLD_GUTTER_DP, MAX_FOLD_GUTTER_DP)

    /** 列表横向间距：竖向折痕时把间距撑到折痕中缝宽度，保证双列的缝隙正对折痕。 */
    fun gridGapDp(baseDp: Float, hasVerticalFold: Boolean, hingeWidthDp: Float): Float =
        if (hasVerticalFold) maxOf(baseDp, foldGutterDp(hingeWidthDp)) else baseDp
}
