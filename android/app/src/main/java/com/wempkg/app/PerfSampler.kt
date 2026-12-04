package com.wempkg.app

import android.app.ActivityManager
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.view.Choreographer
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * 轻量性能采样：帧率/掉帧、Java 堆、系统可用内存、Node 是否在跑。
 *
 * 只采样「启动后的前 10 秒」：卡顿、首屏慢、Node 起来了没有，全在这段里；
 * 之后立刻停掉 Choreographer 回调，长时间挂机不再有任何采样开销。
 * 每 5 秒输出一行，一个窗口两行，够看出趋势又不制造日志噪音。
 * 只在诊断模式启用，正式版永不开启。
 */
object PerfSampler {
    /** 一个采样窗口 10 秒，每 5 秒出一行 */
    private const val SAMPLE_MS = 10_000L
    private const val BUCKET_MS = 5_000L
    private const val KEEP_DAYS = 7

    @Volatile
    private var running = false

    private var lastNs = 0L
    private var frames = 0L
    private var jank = 0L
    private var maxGapMs = 0L
    private var buckets = 0

    private val fmt = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US)
    private val dayFmt = SimpleDateFormat("yyyyMMdd", Locale.US)
    private var handler: Handler? = null
    private var appCtx: Context? = null

    private val frameCb = object : Choreographer.FrameCallback {
        override fun doFrame(frameTimeNanos: Long) {
            if (!running) return
            if (lastNs > 0L) {
                val gapMs = (frameTimeNanos - lastNs) / 1_000_000L
                frames++
                if (gapMs > 34L) jank++          // 掉 2 帧及以上
                if (gapMs > maxGapMs) maxGapMs = gapMs
            }
            lastNs = frameTimeNanos
            Choreographer.getInstance().postFrameCallback(this)
        }
    }

    fun start(ctx: Context) {
        val app = ctx.applicationContext
        appCtx = app
        if (running) return
        running = true
        val h = handler ?: Handler(Looper.getMainLooper()).also { handler = it }
        h.post {
            lastNs = 0L
            frames = 0L
            jank = 0L
            maxGapMs = 0L
            buckets = 0
            Choreographer.getInstance().postFrameCallback(frameCb)
            h.postDelayed(flush, BUCKET_MS)
        }
        Logx.i("perf", "性能采样已开启（10s 窗口）")
    }

    fun stop() {
        if (!running) return
        running = false
        handler?.removeCallbacksAndMessages(null)
        Logx.i("perf", "性能采样已停止")
    }

    val isRunning: Boolean get() = running

    private val flush = object : Runnable {
        override fun run() {
            if (!running) return
            writeLine()
            buckets++
            frames = 0L
            jank = 0L
            maxGapMs = 0L
            lastNs = 0L
            if (buckets * BUCKET_MS < SAMPLE_MS) {
                handler?.postDelayed(this, BUCKET_MS)
            } else {
                stop()   // 窗口结束就收手，绝不留常驻定时器
            }
        }
    }

    private fun writeLine() {
        val dir = Logx.dir() ?: return
        if (frames <= 0L) return
        val sb = StringBuilder(256)
        val heap = Runtime.getRuntime()
        val heapMb = (heap.totalMemory() - heap.freeMemory()) / (1024 * 1024)
        var availMb = -1L
        runCatching {
            val am = appCtx?.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
            val mi = ActivityManager.MemoryInfo()
            am?.getMemoryInfo(mi)
            availMb = mi.availMem / (1024 * 1024)
        }
        val fps = frames.toDouble() * 1000.0 / BUCKET_MS
        sb.append("{\"t\":\"").append(fmt.format(Date())).append("\"")
        sb.append(",\"frames\":").append(frames)
        sb.append(",\"fps\":").append(String.format(Locale.US, "%.1f", fps))
        sb.append(",\"jank\":").append(jank)
        sb.append(",\"maxFrameMs\":").append(maxGapMs)
        sb.append(",\"heapMb\":").append(heapMb)
        sb.append(",\"sysAvailMb\":").append(availMb)
        sb.append(",\"node\":").append(NodeRunner.isStarted())
        sb.append("}\n")
        runCatching {
            File(dir, "perf-" + dayFmt.format(Date()) + ".log").appendText(sb.toString())
            prune(dir)
        }
    }

    private fun prune(dir: File) {
        val cutoff = System.currentTimeMillis() - KEEP_DAYS * 24L * 3600_000L
        val old = dir.listFiles { f -> f.name.startsWith("perf-") && f.lastModified() < cutoff } ?: return
        for (f in old) f.delete()
    }
}
