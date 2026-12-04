package com.wempkg.app

import android.app.Application
import java.io.File

/**
 * 进程入口：把日志/崩溃收集装在最前面，后面 MainActivity 起步慢一点也能被记下来。
 *
 * 分级：
 *   - debug / beta / 用户开了诊断模式（files/.diag）→ 记 info、开性能采样
 *   - 正式版 → 只记 warn/error + 崩溃现场，不采样、不额外耗电
 */
class WempkgApp : Application() {

    override fun onCreate() {
        super.onCreate()

        expireDiag()
        val diag = runCatching { File(filesDir, ".diag").exists() }.getOrDefault(false)
        val verbose = diag || runCatching {
            BuildConfig.DEBUG || BuildConfig.VERSION_NAME.contains("beta")
        }.getOrDefault(false)

        Logx.init(filesDir, verbose)
        CrashHandler.install(this)
        BootTrace.init(this)
        if (verbose) PerfSampler.start(this)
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
