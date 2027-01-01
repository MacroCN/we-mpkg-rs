package com.wempkg.app

/** 日志采集默认策略：debug / beta 构建默认开启，正式版默认关闭，用户手动选择始终优先。 */
object LogCapturePolicy {
    @JvmStatic
    fun defaultOn(versionName: String?, debug: Boolean): Boolean {
        if (debug) return true
        return versionName?.contains("beta", ignoreCase = true) == true
    }
}
