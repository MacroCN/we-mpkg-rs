package com.wempkg.app.ui

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue

/**
 * 界面语言：中/英。只影响这台设备的界面文案，不动后端与打包结果。
 * 用法：t("中文", "English")
 */
object Lang {
    var en by mutableStateOf(false)
        private set

    fun apply(enabled: Boolean) {
        if (en != enabled) en = enabled
    }
}

fun t(zh: String, en: String): String = if (Lang.en) en else zh
