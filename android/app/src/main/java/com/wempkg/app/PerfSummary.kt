package com.wempkg.app

import com.wempkg.app.ui.Api
import com.wempkg.app.ui.Glass
import com.wempkg.app.ui.GlassBridge
import com.wempkg.app.ui.ImageCacheStats
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.RandomAccessFile
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * 诊断包里的机器可读性能摘要：把分散在 boot/perf 日志、图片加载计数和 Node 指标里的
 * 关键数字汇总成一个 perf-summary.json，省去人工翻阅多份日志再对账。
 *
 * 只读本地状态，不做网络探测、不上报；Node 指标取 /api/diagnostics/performance。
 */
object PerfSummary {
    private val stamp = object : ThreadLocal<SimpleDateFormat>() {
        override fun initialValue() = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US)
    }

    fun build(): String {
        val root = JSONObject()
        root.put("generatedAt", stamp.get()!!.format(Date()))
        root.put("app", appSummary())
        root.put("startup", startupSummary())
        root.put("frames", framesSummary())
        root.put("imageCache", imageCacheSummary())
        root.put("node", nodeSummary())
        return root.toString(2)
    }

    private fun appSummary(): JSONObject = JSONObject()
        .put("version", runCatching { BuildConfig.VERSION_NAME }.getOrDefault("?"))
        .put("uiStyle", if (Glass.solid) "miuix" else "glass")
        .put("powerMode", GlassBridge.powerMode)
        .put("dataSaverEnabled", GlassBridge.dataSaverConfig.enabledCount)
        .put("nodeStarted", NodeRunner.isStarted())

    private fun startupSummary(): JSONObject {
        val out = JSONObject()
        val enabled = runCatching { BootTrace.isEnabled() }.getOrDefault(false)
        val lines = if (enabled) {
            runCatching { BootTrace.dump() }.getOrDefault("")
                .lines().map { it.trim() }.filter { it.isNotEmpty() }
        } else {
            emptyList()
        }
        val arr = JSONArray()
        lines.forEach { arr.put(it) }
        out.put("enabled", enabled)
        out.put("timeline", arr)
        if (!enabled) out.put("note", "启动计时未开启")
        return out
    }

    /** 只读文件尾部固定字节，避免诊断模式长期开启后把整份 perf 日志读进内存 */
    private fun readTailLines(file: File, maxBytes: Int = 64 * 1024): List<String> = runCatching {
        val len = file.length()
        if (len <= 0L) return@runCatching emptyList<String>()
        val start = maxOf(0L, len - maxBytes)
        val buf = ByteArray((len - start).toInt())
        RandomAccessFile(file, "r").use { raf ->
            raf.seek(start)
            raf.readFully(buf)
        }
        var text = String(buf, Charsets.UTF_8)
        if (start > 0) {
            val nl = text.indexOf('\n')
            text = if (nl >= 0) text.substring(nl + 1) else ""
        }
        text.lines().map { it.trim() }.filter { it.isNotEmpty() }.takeLast(30)
    }.getOrDefault(emptyList())

    private fun framesSummary(): JSONObject {
        val out = JSONObject()
        val dir = Logx.dir()
        val file = dir?.listFiles { f ->
            f.isFile && f.name.startsWith("perf-") && f.name.endsWith(".log")
        }?.maxByOrNull { it.lastModified() }
        if (file == null) {
            out.put("available", false)
            out.put("note", "尚未产生性能采样（仅诊断模式开启时采样）")
            return out
        }
        val buckets = JSONArray()
        val parsed = ArrayList<JSONObject>()
        readTailLines(file).forEach { line ->
            runCatching { JSONObject(line) }.getOrNull()?.let {
                parsed.add(it)
                buckets.put(it)
            }
        }
        // 最近窗口汇总：掉帧率、最大帧耗时、最新堆占用与系统可用内存
        var frames = 0L
        var jank = 0L
        var maxFrameMs = 0L
        var lastHeapMb = -1L
        var lastAvailMb = -1L
        for (b in parsed) {
            frames += b.optLong("frames", 0L)
            jank += b.optLong("jank", 0L)
            maxFrameMs = maxOf(maxFrameMs, b.optLong("maxFrameMs", 0L))
            lastHeapMb = b.optLong("heapMb", lastHeapMb)
            lastAvailMb = b.optLong("sysAvailMb", lastAvailMb)
        }
        out.put("available", parsed.isNotEmpty())
        out.put("file", file.name)
        out.put("buckets", buckets)
        out.put("recentFrames", frames)
        out.put("recentJankFrames", jank)
        out.put("recentJankRatePct", if (frames > 0) Math.round(jank * 1000.0 / frames) / 10.0 else 0.0)
        out.put("recentMaxFrameMs", maxFrameMs)
        out.put("heapMb", lastHeapMb)
        out.put("sysAvailMb", lastAvailMb)
        out.put("sampling", PerfSampler.isRunning)
        return out
    }

    private fun imageCacheSummary(): JSONObject {
        val s = ImageCacheStats.snapshot()
        return JSONObject()
            .put("scope", "process")
            .put("note", "计数为进程启动以来累计；diskHits 为 Coil DataSource.DISK，包含磁盘缓存与本地磁盘/资源来源")
            .put("requests", s.requests)
            .put("memoryHits", s.memoryHits)
            .put("diskHits", s.diskHits)
            .put("networkHits", s.networkHits)
            .put("otherHits", s.otherHits)
            .put("errors", s.errors)
            .put("canceled", s.canceled)
            .put("hitRatePct", Math.round(s.hitRate * 1000.0) / 10.0)
    }

    private fun nodeSummary(): JSONObject = try {
        runBlocking { Api.get("/api/diagnostics/performance") }
    } catch (_: Throwable) {
        JSONObject().put("error", "/api/diagnostics/performance unavailable")
    }
}
