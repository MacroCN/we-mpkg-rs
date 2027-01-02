package com.wempkg.app

import android.app.Application
import android.os.Build
import java.io.File

/**
 * 进程入口：把日志/崩溃收集装在最前面，后面 MainActivity 起步慢一点也能被记下来。
 *
 * 分级：
 *   - debug / beta / 用户开了诊断模式（files/.diag）→ 记 info、开性能采样
 *   - 正式版 → 只记 warn/error + 崩溃现场，不采样、不额外耗电
 */
class WempkgApp : Application() {
    companion object {
        const val PREFS = "diag_prefs"
        const val KEY_LOG_CAPTURE = "logCapture"
    }

    override fun onCreate() {
        super.onCreate()

        expireDiag()
        val diag = runCatching { File(filesDir, ".diag").exists() }.getOrDefault(false)
        val verbose = diag || runCatching {
            BuildConfig.DEBUG || BuildConfig.VERSION_NAME.contains("beta")
        }.getOrDefault(false)
        // 「日志采集」总开关：正式版默认关，beta/debug 默认开，用户在设置页选择后以偏好为准。
        // 首次启动把默认值写进偏好，NodeRunner 与设置页读到的状态保持一致。
        // 关掉后：info/event 不写、Node 侧普通输出丢弃，只留 error 与崩溃现场。
        val defaultCapture = LogCapturePolicy.defaultOn(BuildConfig.VERSION_NAME, BuildConfig.DEBUG)
        val prefs = runCatching { getSharedPreferences(PREFS, MODE_PRIVATE) }.getOrNull()
        if (prefs != null && !prefs.contains(KEY_LOG_CAPTURE)) {
            runCatching { prefs.edit().putBoolean(KEY_LOG_CAPTURE, defaultCapture).apply() }
        }
        val capture = runCatching {
            prefs?.getBoolean(KEY_LOG_CAPTURE, defaultCapture) ?: defaultCapture
        }.getOrDefault(defaultCapture)

        Logx.init(filesDir, verbose, capture)

        // 启动指纹：用户随便截个图或说一句「卡」，先能确认他跑的哪个包、什么机器
        Logx.event(
            "boot",
            "启动 v" + runCatching { BuildConfig.VERSION_NAME }.getOrDefault("?") +
                "(" + runCatching { BuildConfig.VERSION_CODE }.getOrDefault(0) + ")" +
                " " + Build.MANUFACTURER + " " + Build.MODEL +
                " Android " + Build.VERSION.RELEASE + "/" + Build.VERSION.SDK_INT +
                " abi=" + Build.SUPPORTED_ABIS.firstOrNull() +
                " verbose=" + verbose + " diag=" + diag + " capture=" + capture,
        )

        CrashHandler.install(this)
        BootTrace.init(this)
        // 采集关掉就别采样了：性能采样本身就是「非必要采集」
        if (verbose && capture) PerfSampler.start(this)
        // Node 侧的开关标记要在 Node 起来之前摆好（用户这次没进设置页也算数）
        NodeRunner.syncLogCapFlag(this)
    }

    /**
     * 诊断模式最长开 24 小时，到点自动关。
     * 用户排查完问题往往忘了关，留着就是白白记日志、白白采样。
     */
    private fun expireDiag() {
        runCatching {
            val flag = File(filesDir, ".diag")
            if (!flag.exists()) return@runCatching
            if (System.currentTimeMillis() - flag.lastModified() < 24L * 3600_000L) return@runCatching
            flag.delete()
            File(NodeRunner.projectDir(this), ".cache/diag-on").delete()
        }
    }
}
