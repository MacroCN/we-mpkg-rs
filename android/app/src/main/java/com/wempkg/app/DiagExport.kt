package com.wempkg.app

import android.content.Context
import android.os.Build
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileOutputStream
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

/**
 * 诊断包：把「事后无法复现」的现场材料打成一个 zip，用户直接分享出来即可。
 *
 * 内容：设备/版本、脱敏后的设置、App 日志、崩溃与 ANR 现场、启动时间线、Node 日志。
 * 不打包：凭据文件、缓存目录里的壁纸源文件、任何请求正文/响应正文。
 *
 * 所有文本在写入 zip 前统一过一遍 redact()，防止日志里偶然带出的 token/Cookie 泄露。
 */
object DiagExport {
    private const val MAX_FILE_BYTES = 2 * 1024 * 1024
    private const val MAX_TOTAL_BYTES = 12L * 1024 * 1024
    private const val KEEP_ZIPS = 3
    private const val DIAG_MAX_AGE_MS = 7L * 24 * 60 * 60 * 1000
    private const val DIAG_TOTAL_BYTES = 24L * 1024 * 1024

    /**
     * 诊断包文件名带毫秒；本对象在进程内串行构建（@Synchronized），
     * 同时每次使用新的 SimpleDateFormat（它不是线程安全的，minSdk 24 不能用 java.time）。
     */
    private fun stampName(): String = SimpleDateFormat("yyyyMMdd-HHmmss-SSS", Locale.US).format(Date())

    fun dir(ctx: Context): File = File(ctx.cacheDir, "diag").apply { mkdirs() }

    /**
     * 诊断包生命周期：超过 7 天自动过期，同时限制份数与总字节数。
     * 只处理自己生成的 diag-*.zip，不影响 cache 目录里的其它文件；单个文件删除失败不影响其余清理。
     */
    @Synchronized
    @JvmOverloads
    fun prune(ctx: Context, keep: Int = KEEP_ZIPS) {
        val dir = dir(ctx)
        val maxKeep = keep.coerceAtLeast(1)
        val now = System.currentTimeMillis()
        var kept = 0
        var keptBytes = 0L
        dir.listFiles { f -> f.isFile && f.name.startsWith("diag-") && f.name.endsWith(".zip") }
            ?.sortedByDescending { it.lastModified() }
            ?.forEach { f ->
                val expired = now - f.lastModified() > DIAG_MAX_AGE_MS
                val overCount = kept >= maxKeep
                val overBytes = keptBytes + f.length() > DIAG_TOTAL_BYTES
                if (expired || overCount || overBytes) {
                    runCatching { f.delete() }
                } else {
                    kept++
                    keptBytes += f.length()
                }
            }
    }

    @Synchronized
    fun build(ctx: Context): File {
        val dir = dir(ctx)
        // 旧包只留最近几个（生成中的新包还要占 1 个名额），并按天过期/总量封顶
        prune(ctx, KEEP_ZIPS - 1)

        val baseName = "diag-" + stampName()
        var out = File(dir, "$baseName.zip")
        var suffix = 1
        while (out.exists()) {
            out = File(dir, "$baseName-${suffix++}.zip")
        }
        var written = 0L
        ZipOutputStream(BufferedOutputStream(FileOutputStream(out))).use { zos ->
            written += put(zos, "README.txt", readme(ctx))

            written += put(zos, "device.json", deviceJson(ctx))

            written += put(zos, "runtime.json", redact(runtimeJson()))

            written += put(zos, "perf-summary.json", redact(PerfSummary.build()))

            val settings = File(NodeRunner.projectDir(ctx), ".cache/settings.json")
            if (settings.exists() && settings.length() < MAX_FILE_BYTES) {
                written += put(zos, "settings.json", redact(settings.readText()))
            }

            // App 侧日志（含崩溃/ANR/性能/启动时间线）
            Logx.dir()?.listFiles()?.sortedBy { it.name }?.forEach { f ->
                if (written > MAX_TOTAL_BYTES) return@forEach
                if (f.isFile && (f.name.endsWith(".log") || f.name.endsWith(".txt"))) {
                    written += put(zos, "logs/" + f.name, redact(tailText(f)))
                }
            }

            // Node 侧日志。node.log 本身不能被「清空日志」删掉（Node 还握着 fd），
            // 清空只记一个字节偏移，这里从偏移之后开始取。
            val filesDir = ctx.filesDir
            val since = nodeLogSince(ctx)
            filesDir.listFiles { f -> f.isFile && f.name.startsWith("node.log") && !f.name.endsWith(".since") }
                ?.sortedBy { it.name }?.forEach { f ->
                    if (written > MAX_TOTAL_BYTES) return@forEach
                    val skip = if (f.name == "node.log") since else 0L
                    written += put(zos, "node/" + f.name, redact(tailText(f, skip)))
                }
        }
        Logx.w("diag", "诊断包已生成 " + out.name + " (" + out.length() / 1024 + "KB)")
        return out
    }

    fun clearLogs(ctx: Context) {
        Logx.dir()?.listFiles()?.forEach { runCatching { it.delete() } }
        val filesDir = ctx.filesDir
        val live = File(filesDir, "node.log")
        val mark = File(filesDir, "node.log.since")
        // node.log 由 Node 侧持有 fd（shim 里 fopen(lp, "a")，即 O_APPEND）：
        // 直接删只是 unlink，之后每一行都写进已经消失的 inode，磁盘一点没省。
        // 在 O_APPEND 下把长度截成 0 是安全的——下一次写由内核取新的 EOF 作为偏移。
        val truncated = runCatching {
            if (live.exists()) java.io.RandomAccessFile(live, "rw").use { it.setLength(0L) }
            true
        }.getOrDefault(false)
        runCatching {
            when {
                truncated -> mark.delete()                      // 真的清了，清空点没用了
                live.exists() -> mark.writeText(live.length().toString()) // 截不动（被锁）就退化成偏移法
                else -> mark.delete()
            }
        }
        // 轮转出来的历史文件没人持 fd，可以直接删
        filesDir.listFiles { f -> NODE_ROTATED.matches(f.name) }?.forEach { runCatching { it.delete() } }
        Logx.w("diag", if (truncated) "日志已清空" else "日志已清空（node.log 被占用，仅记录清空点）")
    }

    /**
     * 「日志占用」里 node.log 该算多少：只算清空点之后的字节。
     * 真截断成功时清空点已删除，这里就是整份长度；截不动时至少让界面上的数字跟着清零，
     * 否则用户点了「清空日志」看到体积还停在那儿，会以为没生效。
     */
    fun nodeLogBytes(ctx: Context): Long {
        val live = File(ctx.filesDir, "node.log")
        if (!live.exists()) return 0L
        val len = live.length()
        val since = nodeLogSince(ctx)
        return if (since in 1 until len) len - since else if (since == len) 0L else len
    }

    private val NODE_ROTATED = Regex("node\\.log\\.\\d+")

    /** 最近一次清空时 node.log 的字节数；文件比它短说明 Node 已经重启过，偏移作废 */
    private fun nodeLogSince(ctx: Context): Long = runCatching {
        File(ctx.filesDir, "node.log.since").readText().trim().toLong()
    }.getOrDefault(0L)

    private fun put(zos: ZipOutputStream, name: String, text: String): Long {
        val bytes = text.toByteArray(Charsets.UTF_8)
        zos.putNextEntry(ZipEntry(name))
        zos.write(bytes)
        zos.closeEntry()
        return bytes.size.toLong()
    }

    private fun readme(ctx: Context): String = """
        we-mpkg-rs 诊断包
        生成时间：${Date()}
        版本：${runCatching { BuildConfig.VERSION_NAME }.getOrDefault("?")} (${runCatching { BuildConfig.VERSION_CODE }.getOrDefault(0)})

        内容说明
        - device.json    机型、系统版本、ABI、版本号
        - runtime.json   Node / Rust 引擎 / assets buildId（/api/version 原样导出）
        - perf-summary.json 启动时间线、帧率/掉帧汇总、图片缓存命中、Node/队列/附近分享计数
        - settings.json  应用设置（代理账号密码等已脱敏）
        - logs/          App 日志：app.log 常规日志、crash-* 崩溃现场、anr-* 主线程卡死现场、
                         perf-* 性能采样（仅诊断模式）、boot-* 启动时间线
        - node/          Node 服务日志 node.log（含轮转的 .1/.2/.3）
        - README.txt     本文件

        不包含：账号凭据、Cookie、请求/响应正文、下载的壁纸文件。

        排查顺序建议
        1. 崩溃/卡死：先看 logs/crash-*.txt、logs/anr-*.txt，里面带设备信息 + 最近 200 行日志
        2. 启动慢：logs/boot-*.log，每行有「距上一跳 / 距进程启动」毫秒数
        3. 卡顿：先看 perf-summary.json 的 frames/imageCache/node 汇总，再看 logs/perf-*.log 趋势
        4. 网络/下载失败：node/node.log 里搜「超时」「HTTP」「proxy」
    """.trimIndent()

    private fun deviceJson(ctx: Context): String {
        val sb = StringBuilder(512)
        sb.append("{\n")
        sb.append("  \"app\": \"").append(esc(runCatching { BuildConfig.VERSION_NAME }.getOrDefault("?"))).append("\",\n")
        sb.append("  \"versionCode\": ").append(runCatching { BuildConfig.VERSION_CODE }.getOrDefault(0)).append(",\n")
        sb.append("  \"debug\": ").append(runCatching { BuildConfig.DEBUG }.getOrDefault(false)).append(",\n")
        sb.append("  \"manufacturer\": \"").append(esc(Build.MANUFACTURER)).append("\",\n")
        sb.append("  \"model\": \"").append(esc(Build.MODEL)).append("\",\n")
        sb.append("  \"android\": \"").append(esc(Build.VERSION.RELEASE)).append("\",\n")
        sb.append("  \"sdk\": ").append(Build.VERSION.SDK_INT).append(",\n")
        sb.append("  \"abis\": \"").append(esc(Build.SUPPORTED_ABIS.joinToString(","))).append("\",\n")
        sb.append("  \"verbose\": ").append(Logx.verbose).append(",\n")
        sb.append("  \"nodeStarted\": ").append(NodeRunner.isStarted()).append("\n")
        sb.append("}\n")
        return sb.toString()
    }

    /** 运行时版本快照：Node 还没起来或口令失效时给一个可读的占位，不影响整包导出 */
    private fun runtimeJson(): String = try {
        val v = kotlinx.coroutines.runBlocking { com.wempkg.app.ui.Api.get("/api/version") }
        v.toString(2)
    } catch (_: Throwable) {
        "{\"error\":\"/api/version unavailable\"}\n"
    }

    private fun esc(s: String): String {
        val sb = StringBuilder(s.length + 8)
        for (c in s) {
            when (c) {
                '\\' -> sb.append("\\\\")
                '"' -> sb.append("\\\"")
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                else -> if (c < ' ') sb.append(String.format("\\u%04x", c.code)) else sb.append(c)
            }
        }
        return sb.toString()
    }

    private fun tailText(f: File, from: Long = 0L): String = runCatching {
        val len = f.length()
        // 清空日志时记下的就是当前长度：之后没有新日志时 len == from。
        // 这时必须导出空内容，不能回退到 0 把清空前的日志又带进诊断包。
        if (from > 0 && from == len) return@runCatching ""
        var start = if (from in 1 until len) from else 0L
        if (len - start > MAX_FILE_BYTES) start = len - MAX_FILE_BYTES
        java.io.RandomAccessFile(f, "r").use { raf ->
            raf.seek(start)
            val buf = ByteArray((len - start).toInt())
            raf.readFully(buf)
            var text = String(buf, Charsets.UTF_8)
            // 从中间起读会切到半行，丢掉开头那半行
            if (start > 0) {
                val nl = text.indexOf('\n')
                if (nl >= 0) text = text.substring(nl + 1)
            }
            text
        }
    }.getOrDefault("")

    private val RULES = listOf(
        // JWT / 很长的 base64 串（Steam token 也长这样）
        Regex("eyJ[A-Za-z0-9_\\-]{10,}\\.[A-Za-z0-9_\\-]{10,}\\.[A-Za-z0-9_\\-]{5,}"),
        Regex("[A-Za-z0-9_\\-+/=]{90,}"),
        // key=value / "key": "value" 形式的敏感字段
        Regex("(?i)(\"?(?:refresh_?token|access_?token|token|password|passwd|pwd|secret|steamLoginSecure|sessionid|authorization|cookie|x-wempkg-ui|x_wempkg_ui)\"?\\s*[:=]\\s*\"?)([^\"\\s,;&}]{6,})"),
        // 代理 URL 里的账号密码
        Regex("(https?://)[^:/@\\s]+:[^@/\\s]+@"),
        // SteamID64
        Regex("\\b7656119\\d{10}\\b"),
    )

    // 账号类信息：Node 侧新日志已经打码，这里再兜一层，历史日志也能被盖掉
    private val ACCOUNT_RULES = listOf(
        Regex("(社区站登录态就绪：)[^（\\r\\n]+") to "\$1<account>",
        Regex("(已启用社区站登录态（)[^）\\r\\n]+") to "\$1<account>",
        Regex("(已登录[:：]\\s*)[^\\r\\n]+") to "\$1<account>",
        Regex("(已保存凭据[:：]\\s*)[^\\s]+") to "\$1<account>",
        Regex("(账号密码登录[:：]\\s*)[^\\r\\n]+") to "\$1<account>",
        Regex("(账号[:：]\\s*)[^\\s\\r\\n]+") to "\$1<account>",
        Regex("\\[U:1:\\d+]") to "<steamid3>",
    )

    fun redact(text: String): String {
        var s = text
        s = RULES[0].replace(s, "<jwt>")
        s = RULES[1].replace(s, "<blob>")
        s = RULES[2].replace(s) { m -> m.groupValues[1] + "<redacted>" }
        s = RULES[3].replace(s, "$1<redacted>@")
        s = RULES[4].replace(s, "<steamid>")
        for ((re, to) in ACCOUNT_RULES) s = re.replace(s, to)
        return s
    }
}
