package com.wempkg.app

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LogCapturePolicyTest {
    @Test fun releaseDefaultsOff() {
        assertFalse(LogCapturePolicy.defaultOn("3.8.6", false))
    }

    @Test fun betaDefaultsOn() {
        assertTrue(LogCapturePolicy.defaultOn("3.8.6-beta.1", false))
    }

    @Test fun debugDefaultsOn() {
        assertTrue(LogCapturePolicy.defaultOn("3.8.6", true))
    }

    @Test fun missingVersionReleaseStaysOff() {
        assertFalse(LogCapturePolicy.defaultOn(null, false))
    }
}
