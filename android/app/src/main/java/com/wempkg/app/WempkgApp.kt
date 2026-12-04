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

        val diag = runCatching { File(filesDir, ".diag").exists() }.getOrDefault(false)
        val verbose = diag || runCatching {
            BuildConfig.DEBUG || BuildConfig.VERSION_NAME.contains("beta")
        }.getOrDefault(false)

        Logx.init(filesDir, verbose)
        CrashHandler.install(this)
        BootTrace.init(this)
        if (verbose) PerfSampler.start(this)
    }
}
