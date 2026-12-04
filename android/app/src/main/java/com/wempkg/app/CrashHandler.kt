package com.wempkg.app

import android.content.Context
import android.os.Build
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
 *      后台线程发现超过 15s 没打拍就 dump 主线程栈。只能抓住「一直卡住」的场景，
 *      但这类恰恰是用户描述不清、事后无法复现的部分。
 */
object CrashHandler {
    private const val BEAT_MS = 3000L
    private const val STALL_MS = 15000L
    private val stamp = SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US)
    private val watchdogOn = AtomicBoolean(false)

    fun install(ctx: Context) {
        if (watchdogOn.getAndSet(true)) return
        val app = ctx.applicationContext

        val prev = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { t, e ->
            runCatching { dump(app, "crash", t?.name ?: "?", e) }
            runCatching { Logx.e("crash", "未捕获异常，线程=" + (t?.name ?: "?"), e) }
            if (prev != null) prev.uncaughtException(t, e)
        }

        startWatchdog(app)
    }

    private fun startWatchdog(app: Context) {
        val main = Handler(Looper.getMainLooper())
        val beat = AtomicLong(SystemClock.uptimeMillis())
        val ticker = object : Runnable {
            override fun run() {
                beat.set(SystemClock.uptimeMillis())
                main.postDelayed(this, BEAT_MS)
            }
        }
        main.post(ticker)

        val worker = object : Thread("anr-watchdog") {
            override fun run() {
                var reportedFor = -1L
                while (!isInterrupted) {
                    try {
                        sleep(BEAT_MS)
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
        sb.append("\n== app.log 尾部 ==\n").append(Logx.tail(200)).append('\n')

        val nodeLog = File(app.filesDir, "node.log")
        if (nodeLog.exists()) {
            sb.append("\n== node.log 尾部 ==\n").append(tailFile(nodeLog, 64 * 1024)).append('\n')
        }

        f.writeText(sb.toString())
        Logx.e(kind, "现场已保存 " + f.name)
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
