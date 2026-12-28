package com.wempkg.app

import android.app.Activity
import android.app.Application
import android.content.Context
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * 崩溃与「主线程卡死」现场留存。
 *
 * 崩溃：接管 Thread.setDefaultUncaughtExceptionHandler，先落盘再交给系统原处理器，
 *      不会吞掉系统崩溃弹窗/统计。
 * ANR：系统 ANR 没有公开钩子，这里用主线程心跳做近似——主线程 Handler 每 3s 打一拍，
 *      后台线程发现超过 15s 没打拍就 dump 主线程栈。
 *
 * 只在界面可见时跑心跳：退到后台立刻停掉主线程与后台线程的定时器，
 * 不跟系统抢休眠（后台本来也不会有「用户感知到的卡死」）。
 */
object CrashHandler {
    private const val BEAT_MS = 3000L
    private const val STALL_MS = 15000L
    private const val BG_TICK_MS = 10_000L

    private val stamp = SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US)
    /** 崩溃/ANR 文件各留最近 20 个：崩溃循环时不能把私有目录写满，反而丢掉现场 */
    private const val MAX_FILES_PER_KIND = 20

    private val installed = AtomicBoolean(false)
    private val foreground = AtomicBoolean(false)
    private val beat = AtomicLong(SystemClock.uptimeMillis())
    private val mainHandler by lazy { Handler(Looper.getMainLooper()) }

    private val ticker = object : Runnable {
        override fun run() {
            // 后台不续期：主线程不再被 3 秒一次的 postDelayed 唤醒
            if (!foreground.get()) return
            beat.set(SystemClock.uptimeMillis())
            mainHandler.postDelayed(this, BEAT_MS)
        }
    }

    fun install(ctx: Context) {
        if (installed.getAndSet(true)) return
        val app = ctx.applicationContext

        val prev = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { t, e ->
            runCatching { dump(app, "crash", t?.name ?: "?", e) }
            runCatching { Logx.e("crash", "未捕获异常，线程=" + (t?.name ?: "?"), e) }
            if (prev != null) prev.uncaughtException(t, e)
        }

        (app as? Application)?.registerActivityLifecycleCallbacks(object : Application.ActivityLifecycleCallbacks {
            override fun onActivityStarted(activity: Activity) {
                foreground.set(true)
                beat.set(SystemClock.uptimeMillis())
                mainHandler.removeCallbacks(ticker)
                mainHandler.postDelayed(ticker, BEAT_MS)
            }

            override fun onActivityStopped(activity: Activity) {
                foreground.set(false)
                mainHandler.removeCallbacks(ticker)
            }

            override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {}
            override fun onActivityResumed(activity: Activity) {}
            override fun onActivityPaused(activity: Activity) {}
            override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}
            override fun onActivityDestroyed(activity: Activity) {}
        })

        startWatchdog(app)
    }

    private fun startWatchdog(app: Context) {
        val worker = object : Thread("anr-watchdog") {
            override fun run() {
                var reportedFor = -1L
                while (!isInterrupted) {
                    try {
                        sleep(if (foreground.get()) BEAT_MS else BG_TICK_MS)
                        if (!foreground.get()) continue
                        val now = SystemClock.uptimeMillis()
                        val gap = now - beat.get()
                        if (gap > STALL_MS && now - reportedFor > 60_000L) {
                            reportedFor = now
                            runCatching { dump(app, "anr", "main", null, gap) }
                        }
                    } catch (_: InterruptedException) {
                        return
                    } catch (_: Throwable) {
                        // watchdog 自己不能挂
                    }
                }
            }
        }
        worker.isDaemon = true
        worker.start()
    }

    private fun dump(app: Context, kind: String, threadName: String, err: Throwable?, stallMs: Long? = null) {
        val dir = Logx.dir() ?: File(app.filesDir, "logs").apply { mkdirs() }
        val ts = stamp.format(Date())
        val f = File(dir, "$kind-$ts.txt")
        val sb = StringBuilder(8192)

        sb.append("== 时间 ==\n").append(Date().toString()).append('\n')
        if (stallMs != null) sb.append("主线程已 ").append(stallMs).append("ms 没有响应心跳\n")
        sb.append("\n== 版本 ==\n")
        sb.append("versionName=").append(runCatching { BuildConfig.VERSION_NAME }.getOrDefault("?"))
            .append(" versionCode=").append(runCatching { BuildConfig.VERSION_CODE }.getOrDefault(0))
            .append(" debug=").append(runCatching { BuildConfig.DEBUG }.getOrDefault(false)).append('\n')
        sb.append("\n== 设备 ==\n")
        sb.append(Build.MANUFACTURER).append(' ').append(Build.MODEL)
            .append(" / Android ").append(Build.VERSION.RELEASE)
            .append(" (SDK ").append(Build.VERSION.SDK_INT).append(")")
            .append(" / abi=").append(Build.SUPPORTED_ABIS.joinToString(",")).append('\n')
        sb.append("\n== 线程 ==\n").append(threadName).append('\n')

        if (err != null) {
            sb.append("\n== 异常 ==\n")
            sb.append(err.javaClass.name).append(": ").append(err.message).append('\n')
            sb.append(android.util.Log.getStackTraceString(err)).append('\n')
        }

        if (stallMs != null) {
            sb.append("\n== 主线程栈 ==\n")
            val st = Looper.getMainLooper().thread.stackTrace
            if (st.isEmpty()) sb.append("(拿不到，可能线程已退出或正被挂起)\n")
            else for (e in st) sb.append("  at ").append(e.toString()).append('\n')
        }

        sb.append("\n== 启动时间线 ==\n").append(BootTrace.dump()).append('\n')
        // 落盘前必须脱敏：node.log 是 Node 的原始 stdout/stderr，
        // 万一哪天有人打了带 token/cookie 的调试输出，不能明文躺在设备上
        sb.append("\n== 内存日志（最近 200 条，含未落盘的 info） ==\n")
            .append(DiagExport.redact(Logx.ringDump())).append('\n')
        sb.append("\n== app.log 尾部 ==\n").append(DiagExport.redact(Logx.tail(200))).append('\n')

        val nodeLog = File(app.filesDir, "node.log")
        if (nodeLog.exists()) {
            sb.append("\n== node.log 尾部 ==\n")
                .append(DiagExport.redact(tailFile(nodeLog, 64 * 1024))).append('\n')
        }

        f.writeText(sb.toString())
        Logx.e(kind, "现场已保存 " + f.name)
        pruneCrashFiles(dir, kind)
    }

    private fun pruneCrashFiles(dir: File, kind: String) {
        runCatching {
            val files = dir.listFiles { f -> f.name.startsWith("$kind-") && f.name.endsWith(".txt") }
                ?: return@runCatching
            if (files.size <= MAX_FILES_PER_KIND) return@runCatching
            files.sortedBy { it.lastModified() }
                .take(files.size - MAX_FILES_PER_KIND)
                .forEach { it.delete() }
        }
    }

    private fun tailFile(f: File, maxBytes: Int): String = runCatching {
        val len = f.length()
        val start = if (len > maxBytes) len - maxBytes else 0L
        java.io.RandomAccessFile(f, "r").use { raf ->
            raf.seek(start)
            val buf = ByteArray((len - start).toInt())
            raf.readFully(buf)
            String(buf, Charsets.UTF_8)
        }
    }.getOrDefault("")
}
