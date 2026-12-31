package com.wempkg.app.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class UiLayoutPolicyTest {
    @Test fun listGridColumnsUseWidthBreakpoints() {
        assertEquals(1, UiLayoutPolicy.listGridColumns(445f, hasVerticalFold = false))
        assertEquals(2, UiLayoutPolicy.listGridColumns(600f, hasVerticalFold = false))
        assertEquals(3, UiLayoutPolicy.listGridColumns(840f, hasVerticalFold = false))
        assertEquals(3, UiLayoutPolicy.listGridColumns(946f, hasVerticalFold = false))
    }

    @Test fun verticalFoldKeepsEvenColumnsForCreaseGap() {
        assertEquals(2, UiLayoutPolicy.listGridColumns(900f, hasVerticalFold = true))
        assertEquals(2, UiLayoutPolicy.listGridColumns(600f, hasVerticalFold = true))
        assertEquals(1, UiLayoutPolicy.listGridColumns(480f, hasVerticalFold = true))
    }

    @Test fun foldGutterUsesMinimumAndCap() {
        assertEquals(24f, UiLayoutPolicy.foldGutterDp(0f), 0.001f)
        assertEquals(24f, UiLayoutPolicy.foldGutterDp(12f), 0.001f)
        assertEquals(32f, UiLayoutPolicy.foldGutterDp(32f), 0.001f)
        assertEquals(48f, UiLayoutPolicy.foldGutterDp(120f), 0.001f)
    }

    @Test fun gridGapExpandsOnlyForVerticalFold() {
        assertEquals(10f, UiLayoutPolicy.gridGapDp(10f, false, 0f), 0.001f)
        assertEquals(24f, UiLayoutPolicy.gridGapDp(10f, true, 0f), 0.001f)
        assertEquals(32f, UiLayoutPolicy.gridGapDp(10f, true, 32f), 0.001f)
        assertEquals(24f, UiLayoutPolicy.gridGapDp(12f, true, 0f), 0.001f)
        assertEquals(26f, UiLayoutPolicy.gridGapDp(26f, true, 26f), 0.001f)
    }

    @Test fun navCenterGapOnlyOnWideVerticalFold() {
        assertEquals(0f, UiLayoutPolicy.navCenterGapDp(445f, hasVerticalFold = true, hingeWidthDp = 0f), 0.001f)
        assertEquals(0f, UiLayoutPolicy.navCenterGapDp(599f, hasVerticalFold = true, hingeWidthDp = 0f), 0.001f)
        assertEquals(24f, UiLayoutPolicy.navCenterGapDp(600f, hasVerticalFold = true, hingeWidthDp = 0f), 0.001f)
        assertEquals(24f, UiLayoutPolicy.navCenterGapDp(900f, hasVerticalFold = true, hingeWidthDp = 0f), 0.001f)
        assertEquals(32f, UiLayoutPolicy.navCenterGapDp(900f, hasVerticalFold = true, hingeWidthDp = 32f), 0.001f)
        assertEquals(0f, UiLayoutPolicy.navCenterGapDp(900f, hasVerticalFold = false, hingeWidthDp = 32f), 0.001f)
    }

    @Test fun overlayCardShrinksIntoPaneOnlyOnWideVerticalFold() {
        assertEquals(409.4f, UiLayoutPolicy.overlayCardWidthDp(445f, 660f, 0.92f, true, 0f), 0.001f)
        assertEquals(660f, UiLayoutPolicy.overlayCardWidthDp(900f, 660f, 0.92f, false, 0f), 0.001f)
        assertEquals(422f, UiLayoutPolicy.overlayCardWidthDp(900f, 660f, 0.92f, true, 0f), 0.001f)
        assertEquals(418f, UiLayoutPolicy.overlayCardWidthDp(900f, 660f, 0.92f, true, 32f), 0.001f)
        assertEquals(272f, UiLayoutPolicy.overlayCardWidthDp(600f, 660f, 0.94f, true, 0f), 0.001f)
    }

    @Test fun sideRailOnlyOnWideLandscapeWindows() {
        assertFalse(UiLayoutPolicy.useSideRail(900f, 900f))
        assertFalse(UiLayoutPolicy.useSideRail(800f, 360f))
        assertFalse(UiLayoutPolicy.useSideRail(900f, 950f))
        assertTrue(UiLayoutPolicy.useSideRail(900f, 557f))
        assertTrue(UiLayoutPolicy.useSideRail(1280f, 800f))
    }

    @Test fun compactHeightCoversFoldLandscapeAndShortPhones() {
        assertTrue(UiLayoutPolicy.isCompactHeight(557f))
        assertTrue(UiLayoutPolicy.isCompactHeight(637f))
        assertTrue(UiLayoutPolicy.isCompactHeight(669f))
        assertTrue(UiLayoutPolicy.isCompactHeight(679f))
        assertFalse(UiLayoutPolicy.isCompactHeight(680f))
        assertFalse(UiLayoutPolicy.isCompactHeight(900f))
    }

    @Test fun settingsStayTwoColumnsAtWideWidths() {
        assertEquals(1, UiLayoutPolicy.settingsColumns(445f))
        assertEquals(2, UiLayoutPolicy.settingsColumns(600f))
        assertEquals(2, UiLayoutPolicy.settingsColumns(900f))
    }
}
