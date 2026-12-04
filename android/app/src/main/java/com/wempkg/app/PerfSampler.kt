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
 * 只在诊断模式下启用——Choreographer 每帧回调本身有开销，正式版常开会白白耗电。
 * 输出 logs/perf-YYYYMMDD.log，一分钟一行 JSON，读的时候直接按时间看趋势。
 */
object PerfSampler {
    private const val WINDOW_MS = 60_000L
    private const val KEEP_DAYS = 7

    @Volatile
    private var running = false

    private var lastNs = 0L
    private var frames = 0L
    private var jank = 0L
    private var maxGapMs = 0L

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
            Choreographer.getInstance().postFrameCallback(frameCb)
            h.postDelayed(flush, WINDOW_MS)
        }
        Logx.i("perf", "性能采样已开启")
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
            frames = 0L
            jank = 0L
            maxGapMs = 0L
            lastNs = 0L
            handler?.postDelayed(this, WINDOW_MS)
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
        val fps = frames.toDouble() * 1000.0 / WINDOW_MS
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
