package com.wempkg.app.ui

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.wempkg.app.ApkProvider
import com.wempkg.app.KeepAliveService
import com.wempkg.app.Logx
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/**
 * 应用内更新包的下载。
 *
 * 之前这段逻辑写在设置页的 `rememberCoroutineScope()` 里：一离开设置页组合就被撤销，
 * 下载连同进度一起没了，用户看到的就是「切个页面进度归零」。现在挪到这个单例里，
 * 生命周期跟着进程走，页面只是观察者——切走再切回来，进度条还在原地继续涨。
 *
 * 顺带做了两件必须做的事：
 *  • 断点续传：`.part` 不删，下次带 `Range: bytes=N-` 接着下（GitHub 的 release 资产是 302
 *    到对象存储，两边都支持 Range）。服务端不认 Range 返回 200 时自动退回从头下。
 *  • 完成通知：下完发一条可点击的通知，点一下直接进系统安装器，不用再回设置页找按钮。
 */
/** 检查到的待装更新包：版本、APK 直链、发布页、官方 sha256（空串不进入待装状态，服务端会标 unverified） */
data class Upd(
    val ver: String,
    val url: String,
    val page: String,
    val sha256: String,
    /** 加速地址优先、GitHub 直链兜底；旧服务端没有该字段时只留 url */
    val urls: List<String> = emptyList(),
)

object UpdateDownloader {

    /** 下载状态。percent < 0 表示总大小未知（服务端没给 Content-Length） */
    data class State(
        val running: Boolean = false,
        val percent: Int = -1,
        val done: Long = 0L,
        val total: Long = 0L,
        val version: String = "",
        val fileName: String = "",
        /** 这次是从 .part 接着下的（界面据此提示「已续传」） */
        val resumedFrom: Long = 0L,
        val file: File? = null,
        val error: String? = null,
    ) {
        val mbText: String
            get() = if (total > 0) "%.1f/%.1f MB".format(done / 1048576.0, total / 1048576.0)
            else "%.1f MB".format(done / 1048576.0)
    }

    private const val CHANNEL_ID = "wempkg-update"
    private const val NOTIFY_ID = 2001
    private const val NOTIFY_DONE_ID = 2002
    private const val CONNECT_TIMEOUT = 20000
    private const val MIRROR_CONNECT_TIMEOUT = 8000
    private const val READ_TIMEOUT = 20000
    // 更新包大小硬上限：正常 APK 40MB 左右；异常/恶意镜像无限吐流时别把存储写满
    private const val MAX_APK_BYTES = 256L * 1024 * 1024
    // 加速节点下载速度过低时的换节点阈值：连续采样窗口内均速低于阈值就断开换下一台；
    // .part 保留，下一台带 Range 从断点续传。最后一个候选不启用慢速切换，慢也得把它跑完，
    // 避免所有节点都触发阈值后一个也下不完。
    private const val SLOW_SAMPLE_MS = 6000L
    private const val SLOW_MIN_BYTES_PER_SEC = 150L * 1024L

    private class SlowMirrorException(val speedBps: Long, message: String) : Exception(message)
    private data class SlowCandidate(val url: String, val speedBps: Long)

    /** 进程级作用域：页面来去都不影响它 */
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val lock = Any()
    private var job: Job? = null
    /** 当前可能还在阻塞读写/收尾的协程；取消后再次 start 必须先等它真正退出 */
    private var inFlight: Job? = null
    @Volatile private var activeConn: HttpURLConnection? = null
    /** 每次 start/cancel 自增；旧任务用它判断自己是否已过期，过期后不得再写 .part / state / 通知 */
    @Volatile private var generation = 0L
    /** 本次下载持有的保活租约；取消/完成/失败都要释放，空闲期不能一直占着唤醒锁 */
    private var activeLease: String? = null

    /** Compose 可观察状态，设置页直接读 */
    var state by mutableStateOf(State())
        private set

    /**
     * 最近一次「检查更新」得到的待装包。以前放在设置页的 remember 里，切到别的页签再回来就丢了，
     * 更新卡和下载进度条跟着一起消失；提升到单例后，页面只是观察者，切走再切回状态仍在。
     */
    var pending by mutableStateOf<Upd?>(null)

    /** 版本号只保留安全字符并限制长度，避免服务端返回的异常版本号把更新包写到目录外。 */
    private fun safeVersion(raw: String): String {
        val cleaned = raw.trim().take(64)
            .replace(Regex("[^0-9A-Za-z._+-]"), "_")
            .replace(Regex("\\.{2,}"), ".")
            .trim('.')
        return cleaned.ifEmpty { "unknown" }
    }

    fun apkFileName(abi: String, version: String): String {
        val safeAbi = if (abi == "armv7") "armv7" else "arm64"
        return "we-mpkg-rs-android-$safeAbi-${safeVersion(version)}.apk"
    }

    fun legacyApkFileName(version: String): String = "we-mpkg-rs-android-${safeVersion(version)}.apk"

    /** 落地前的最后一道保险：文件名不能带路径分隔符或 ..，且必须是 .apk */
    private fun safeApkFileName(raw: String): String {
        val base = raw.substringAfterLast('/').substringAfterLast('\\')
        var cleaned = base.replace(Regex("[^0-9A-Za-z._+-]"), "_")
        cleaned = cleaned.replace(Regex("\\.{2,}"), ".")
        if (!cleaned.endsWith(".apk", ignoreCase = true)) cleaned += ".apk"
        if (cleaned == ".apk" || cleaned.startsWith(".")) cleaned = "update" + cleaned
        if (cleaned.length > 96) {
            // 截断文件名时保留 .apk 后缀，否则安装器/后续续传认不出来
            val stem = cleaned.substring(0, cleaned.length - 4).take(92).trimEnd('.')
            cleaned = (if (stem.isEmpty()) "update" else stem) + ".apk"
        }
        return cleaned
    }

    /** 已有同一版本的完整包（上次下完没装）：不必重下。给了 sha256 就顺手核一遍，坏文件当场删掉 */
    fun existing(context: Context, fileName: String, sha256: String? = null): File? {
        val f = File(ApkProvider.updateDir(context), safeApkFileName(fileName))
        if (!(f.isFile && f.length() > 1024 * 1024)) return null
        if (!sha256.isNullOrBlank() && !matches(f, sha256)) {
            runCatching { f.delete() }
            return null
        }
        return f
    }

    /**
     * 3.2.6 之前的包名不带 ABI（we-mpkg-rs-android-<ver>.apk）。
     * 老用户下完没装的话，新名字查不到会白下 38MB —— 认一个旧文件，顺手改成新名字。
     * 给得出 sha256 时同样先核内容：字节数对、内容坏的老包不能顺手带进安装器。
     */
    fun adoptLegacy(context: Context, legacyName: String, fileName: String, sha256: String? = null): File? {
        val dir = ApkProvider.updateDir(context)
        val legacy = File(dir, safeApkFileName(legacyName))
        if (!(legacy.isFile && legacy.length() > 1024 * 1024)) return null
        if (!sha256.isNullOrBlank() && !matches(legacy, sha256)) {
            runCatching { legacy.delete() }
            return null
        }
        val dest = File(dir, safeApkFileName(fileName))
        return if (legacy.renameTo(dest)) dest else legacy
    }

    /** 文件内容的 sha256 是否等于期望值（期望值可带 "sha256:" 前缀，大小写不敏感） */
    fun matches(file: File, expected: String): Boolean {
        val want = expected.trim().lowercase().removePrefix("sha256:").trim()
        if (!Regex("^[0-9a-f]{64}$").matches(want)) return false
        return runCatching {
            val md = java.security.MessageDigest.getInstance("SHA-256")
            file.inputStream().use { input ->
                val buf = ByteArray(256 * 1024)
                while (true) {
                    val n = input.read(buf)
                    if (n <= 0) break
                    md.update(buf, 0, n)
                }
            }
            md.digest().joinToString("") { "%02x".format(it) } == want
        }.getOrDefault(false)
    }

    fun start(context: Context, url: String, fileName: String, version: String, sha256: String? = null) {
        start(context, listOf(url), fileName, version, sha256)
    }

    /**
     * @param urls 下载候选：先是 GitHub 加速地址，最后是直链。任何一个失败或持续过慢会自动换下一个，
     *             `.part` 保留，换地址后从已下载字节继续。全部试完仍无结果时，会回退到测到的较快的慢节点续传。
     */
    fun start(context: Context, urls: List<String>, fileName: String, version: String, sha256: String? = null) {
        if (state.running) return
        // 只认 https：安装包是这条链路上唯一能直接落地成「可执行文件」的东西，
        // 加速器一旦是明文 http，同一个 Wi-Fi 下谁都能把它换成自己的 APK。
        // （sha256 空着的旧服务端更是只靠这一层兜底，不能放行明文。）
        val candidates = urls.map { it.trim() }
            .filter { it.isNotEmpty() }
            .filter { it.startsWith("https://", ignoreCase = true) }
            .distinct()
        if (candidates.isEmpty()) {
            state = State(error = "下载地址必须是 HTTPS（明文 HTTP 的加速器会被拒绝）")
            return
        }
        val app = context.applicationContext
        val safeName = safeApkFileName(fileName)
        val part = File(ApkProvider.updateDir(app), "$safeName.part")
        val lease = KeepAliveService.hold(app, "update-download")
        synchronized(lock) {
            if (state.running) {
                KeepAliveService.release(lease)
                return
            }
            val gen = ++generation
            val resumeFrom = if (part.isFile) part.length() else 0L
            activeLease = lease
            state = State(running = true, percent = 0, version = version, fileName = safeName, resumedFrom = resumeFrom)
            val prev = inFlight
            val j = scope.launch(start = CoroutineStart.LAZY) {
                // 上一次下载即使刚被 cancel，也要等它的阻塞读/写线程彻底退出后再碰同一个 .part
                prev?.join()
                if (!isCurrent(gen)) return@launch
                try {
                    val file = fetch(app, candidates, safeName, version, sha256, gen)
                    // 完成状态与完成通知必须在同一把锁里检查 generation 后一起落地：
                    // 否则 cancel() 可能恰好挤在 fetch 返回与 updateState 之间，把已完成状态覆盖成「已取消」，
                    // 或者旧任务在取消后又把「下载完成」通知挂出来。
                    var completed = false
                    synchronized(lock) {
                        if (gen == generation) {
                            Logx.event("update", "APK 下载完成 v" + version + " " + (file.length() / 1048576) + "MB")
                            state = state.copy(
                                running = false, percent = 100, file = file,
                                done = file.length(), total = file.length(), error = null,
                            )
                            cancelProgress(app)
                            notifyDone(app, version, file)
                            completed = true
                        }
                    }
                    if (!completed) return@launch
                } catch (e: CancellationException) {
                    if (isCurrent(gen)) {
                        updateState(gen) { it.copy(running = false, error = "已取消") }
                        cancelProgress(app)
                    }
                    throw e
                } catch (e: Throwable) {
                    if (!isCurrent(gen)) return@launch
                    Logx.e("update", "APK 下载失败 v" + version + ": " + describe(e), e)
                    // 网络抖动/用户中途取消都保留 .part：下次点下载就是断点续传
                    val kept = if (part.isFile && part.length() > 0) part.length() else 0L
                    updateState(gen) { it.copy(running = false, error = describe(e), resumedFrom = kept) }
                    cancelProgress(app)
                } finally {
                    val self = coroutineContext[Job]
                    synchronized(lock) {
                        if (inFlight === self) inFlight = null
                        if (job === self) job = null
                        if (activeLease === lease) activeLease = null
                    }
                    KeepAliveService.release(lease)
                }
            }
            job = j
            inFlight = j
            // 在锁内发首帧并启动：否则 cancel() 可能插在解锁与 start()/通知之间，
            // 取消后又被旧任务重新挂出进度通知
            notifyProgress(app, version, 0, 0, 0)
            j.start()
        }
    }

    fun cancel(context: Context) {
        var lease: String? = null
        var runningJob: Job? = null
        var conn: HttpURLConnection? = null
        synchronized(lock) {
            // 已完成/已取消/从未开始时点取消是空操作：不能再自增 generation 或改 state，
            // 否则会覆盖刚完成的「下载完成」状态，甚至误伤后续任务。
            if (!state.running) return
            generation++
            lease = activeLease
            activeLease = null
            runningJob = job
            job = null
            conn = activeConn
            activeConn = null
            state = state.copy(running = false, error = "已取消")
        }
        // 阻塞中的 HttpURLConnection.read 不会因为协程 cancel 自己醒来，必须从外部断掉连接
        try { conn?.disconnect() } catch (_: Throwable) { }
        runningJob?.cancel()
        // 先释放租约，别等阻塞中的读 socket 超时，让唤醒锁/前台服务尽快收尾
        if (lease != null) KeepAliveService.release(lease)
        cancelProgress(context.applicationContext)
    }

    private fun isCurrent(gen: Long): Boolean = synchronized(lock) { gen == generation }

    private fun updateState(gen: Long, transform: (State) -> State) {
        synchronized(lock) {
            if (gen == generation) state = transform(state)
        }
    }

    private fun bindConnection(gen: Long, c: HttpURLConnection): Boolean = synchronized(lock) {
        if (gen != generation) false else {
            activeConn = c
            true
        }
    }

    private fun clearConnection(c: HttpURLConnection) {
        synchronized(lock) { if (activeConn === c) activeConn = null }
    }

    private fun checkActive(gen: Long) {
        if (!isCurrent(gen)) throw CancellationException("已取消")
    }

    /** 通知栏更新与 cancel() 的取消通知互斥：过期任务不能再把进度通知挂回来 */
    private fun notifyProgressIfCurrent(gen: Long, context: Context, version: String, pct: Int, done: Long, total: Long) {
        synchronized(lock) {
            if (gen == generation) notifyProgress(context, version, pct, done, total)
        }
    }

    private fun fetch(app: Context, urls: List<String>, fileName: String, version: String, sha256: String?, gen: Long): File {
        var last: Throwable? = null
        val slowCandidates = ArrayList<SlowCandidate>()
        for ((index, url) in urls.withIndex()) {
            checkActive(gen)
            try {
                if (index > 0) Logx.event("update", "下载地址切换 #" + (index + 1) + " " + url)
                return fetchOne(app, url, fileName, version, sha256, gen, allowSlowSwitch = index < urls.lastIndex)
            } catch (e: CancellationException) {
                throw e
            } catch (e: SlowMirrorException) {
                // cancel() 主动 disconnect 也会让慢速判定前后的读抛错，先确认还是当前任务
                if (!isCurrent(gen)) throw CancellationException("已取消")
                last = e
                slowCandidates.add(SlowCandidate(url, e.speedBps))
                Logx.event("update", "节点速度过慢 #" + (index + 1) + " " + (e.speedBps / 1024) + "KB/s，切换下一个地址 " + url)
            } catch (e: Throwable) {
                // cancel() 主动 disconnect 会让阻塞读抛 IOException；此时不是镜像失败，别换下一个地址
                if (!isCurrent(gen)) throw CancellationException("已取消")
                last = e
                Logx.e("update", "下载地址失败 #" + (index + 1) + " " + url + ": " + describe(e), e)
            }
        }
        // 最后一个节点也失败时，至少回到测到的最快慢节点续传一次：
        // 用户整体网络就慢时不能因为每台都触发阈值而彻底下不了；这次不再限速切换。
        val fallback = slowCandidates.maxByOrNull { it.speedBps }
        if (fallback != null) {
            checkActive(gen)
            try {
                Logx.event("update", "回退到较快的慢节点 " + (fallback.speedBps / 1024) + "KB/s " + fallback.url)
                return fetchOne(app, fallback.url, fileName, version, sha256, gen, allowSlowSwitch = false)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Throwable) {
                if (!isCurrent(gen)) throw CancellationException("已取消")
                last = e
                Logx.e("update", "慢节点回退失败 " + fallback.url + ": " + describe(e), e)
            }
        }
        throw last ?: IllegalStateException("没有可用的下载地址")
    }

    private fun fetchOne(
        app: Context,
        url: String,
        fileName: String,
        version: String,
        sha256: String?,
        gen: Long,
        allowSlowSwitch: Boolean,
    ): File {
        val dir = ApkProvider.updateDir(app)
        if (!dir.exists()) dir.mkdirs()
        val dest = File(dir, fileName)
        val part = File(dir, "$fileName.part")
        val startAt = if (part.isFile) part.length() else 0L
        val conn = openFollowRedirects(url, startAt, gen)
        try {
            return downloadFromConn(app, conn, part, dest, startAt, version, sha256, gen, allowSlowSwitch)
        } finally {
            clearConnection(conn)
            try { conn.disconnect() } catch (_: Throwable) { }
        }
    }

    private fun downloadFromConn(
        app: Context,
        conn: HttpURLConnection,
        part: File,
        dest: File,
        startAt0: Long,
        version: String,
        sha256: String?,
        gen: Long,
        allowSlowSwitch: Boolean,
    ): File {
        var startAt = startAt0
        checkActive(gen)
        val code = conn.responseCode
        // 服务端不认 Range（返回 200 而不是 206）：这条连接是从头开始的，把 .part 清掉重下
        if (startAt > 0 && code == HttpURLConnection.HTTP_OK) {
            startAt = 0L
            if (part.exists()) part.delete()
        } else if (code == 416 && startAt > 0) {
            // 已经下全了（Range 越界）：先用完再核摘要，坏包同样不能留。
            // startAt==0 时我们没有发 Range，416 只能是服务端/代理报错，按普通 HTTP 错误处理。
            if (part.length() > MAX_APK_BYTES) {
                runCatching { part.delete() }
                throw IllegalStateException("缓存更新包过大，已删除，请重新下载")
            }
            if (part.length() <= 0) {
                runCatching { part.delete() }
                throw IllegalStateException("本地缓存为空却返回 416，请重新下载")
            }
            // 416 正常应带 Content-Range: bytes */完整长度；只凭「.part 非空」在无 sha256 时
            // 会把任意长度残留当成完整包，必须按服务端给出的总长度再核一次。
            val total416 = parseUnsatisfiedContentRangeTotal(conn.getHeaderField("Content-Range"))
            if (total416 > MAX_APK_BYTES) {
                runCatching { part.delete() }
                throw IllegalStateException("服务端返回的更新包过大，已删除，请重新下载")
            }
            if (total416 > 0) {
                if (part.length() != total416) {
                    runCatching { part.delete() }
                    throw IllegalStateException("本地缓存长度与服务端不一致（${part.length()}/$total416），已删除，请重新下载")
                }
            } else if (sha256.isNullOrBlank()) {
                runCatching { part.delete() }
                throw IllegalStateException("服务端未给出完整包长度，无法确认缓存完整，已删除，请重新下载")
            }
            if (!sha256.isNullOrBlank() && !matches(part, sha256)) {
                runCatching { part.delete() }
                throw IllegalStateException("校验失败（内容与官方 sha256 不符，已删除，请重新下载）")
            }
            checkActive(gen)
            if (part.renameTo(dest)) return dest
            part.copyTo(dest, overwrite = true); part.delete(); return dest
        }
        if (code != HttpURLConnection.HTTP_OK && code != HttpURLConnection.HTTP_PARTIAL) {
            throw IllegalStateException("HTTP $code")
        }

        // 206 必须确认服务端从我们请求的偏移开始返回；某些 CDN/代理会忽略 Range
        // 却仍回 206 + 整包（或错误区间），直接 append 会把 .part 写坏，最后只能得到
        // 一个长度看似正常、sha256 对不上的包。没有 Content-Range 也一律拒绝。
        var rangeTotal = -1L
        if (code == HttpURLConnection.HTTP_PARTIAL) {
            val cr = parseContentRange(conn.getHeaderField("Content-Range"))
            if (cr == null || cr.first != startAt) {
                throw IllegalStateException("服务端 Range 起点不符（请求 $startAt，返回 ${cr?.first ?: "无 Content-Range"}）")
            }
            rangeTotal = cr.third
        }
        val ctype = (conn.contentType ?: "").lowercase()
        if (ctype.contains("text/html") || ctype.contains("application/json")) {
            throw IllegalStateException("下载地址返回的是网页而不是 APK（HTTP $code）")
        }

        val bodyLen = conn.contentLengthLong
        // 全量下载时，正常的 APK 不可能只有几百 KB；加速节点的 200 错误页通常就这个量级
        if (startAt == 0L && bodyLen in 1L until 1_000_000L) {
            throw IllegalStateException("下载内容太小（$bodyLen 字节，可能不是 APK）")
        }
        if (bodyLen > MAX_APK_BYTES || (bodyLen > 0 && startAt > 0 && startAt + bodyLen > MAX_APK_BYTES)) {
            throw IllegalStateException("更新包超过大小上限（$MAX_APK_BYTES 字节）")
        }
        val total = when {
            rangeTotal > 0 -> rangeTotal
            bodyLen > 0 -> startAt + bodyLen
            else -> -1L
        }
        if (total > MAX_APK_BYTES) throw IllegalStateException("更新包超过大小上限（$MAX_APK_BYTES 字节）")
        var done = startAt
        updateState(gen) { it.copy(done = done, total = total, resumedFrom = startAt) }
        notifyProgressIfCurrent(gen, app, version, if (total > 0) ((done * 100) / total).toInt() else -1, done, total)

        var lastNotify = 0L
        var lastPct = -2
        // 慢速切节点的采样窗口：从拿到响应头开始计，每 SLOW_SAMPLE_MS 看一次窗口均速。
        // 只对还有下一台候选的地址启用；窗口内已经下完整个包时不做慢速判定，避免误杀刚下完的节点。
        var speedWindowAt = System.currentTimeMillis()
        var speedWindowBytes = 0L
        conn.inputStream.use { input ->
            java.io.FileOutputStream(part, startAt > 0).use { out ->
                val buf = ByteArray(64 * 1024)
                while (true) {
                    checkActive(gen)
                    val n = input.read(buf)
                    if (n <= 0) break
                    checkActive(gen)
                    out.write(buf, 0, n)
                    done += n
                    if (done > MAX_APK_BYTES) throw IllegalStateException("更新包超过大小上限（$MAX_APK_BYTES 字节）")
                    val pct = if (total > 0) ((done * 100) / total).toInt() else -1
                    updateState(gen) { it.copy(done = done, total = total, percent = pct) }
                    val now = System.currentTimeMillis()
                    if (allowSlowSwitch && (total <= 0 || done < total)) {
                        speedWindowBytes += n
                        val winMs = now - speedWindowAt
                        if (winMs >= SLOW_SAMPLE_MS) {
                            val bps = speedWindowBytes * 1000L / winMs
                            if (bps < SLOW_MIN_BYTES_PER_SEC) {
                                throw SlowMirrorException(bps, "节点速度过慢（${bps / 1024} KB/s），切换下一个地址")
                            }
                            speedWindowAt = now
                            speedWindowBytes = 0L
                        }
                    }
                    // 通知一秒最多刷一次，别把系统通知栏打爆
                    if (pct != lastPct && now - lastNotify > 1000) {
                        lastPct = pct
                        lastNotify = now
                        notifyProgressIfCurrent(gen, app, version, pct, done, total)
                    }
                }
            }
        }

        checkActive(gen)
        // 长度对不上 = 服务端提前断流：保留 .part 供续传，别把它当成功
        if (total > 0 && done != total) throw IllegalStateException("连接中断（$done/$total）")
        if (part.length() <= 0) throw IllegalStateException("下载为空")
        // 摘要校验：字节数对不代表内容对（CDN/代理改包、.part 被写坏都会是「长度正常、内容坏」）。
        // 不符就把整包和 .part 一起删掉 —— 留着「看起来下完了」的坏包，下次点安装只会白等一次失败
        if (!sha256.isNullOrBlank() && !matches(part, sha256)) {
            runCatching { part.delete() }
            runCatching { if (dest.exists()) dest.delete() }
            throw IllegalStateException("校验失败（内容与官方 sha256 不符，已删除，请重新下载）")
        }
        checkActive(gen)
        if (dest.exists()) dest.delete()
        if (!part.renameTo(dest)) {
            part.copyTo(dest, overwrite = true)
            part.delete()
        }
        return dest
    }

    /**
     * 解析 416 响应的 `Content-Range: bytes * /total`。
     * 返回服务端声明的完整包长度；缺失/`*`/格式不对返回 -1（调用方在无 sha256 时必须拒绝）。
     */
    private fun parseUnsatisfiedContentRangeTotal(value: String?): Long {
        val m = Regex("""bytes\s+\*/(\d+)""").find(value ?: return -1L) ?: return -1L
        return m.groupValues[1].toLongOrNull() ?: -1L
    }

    /**
     * 解析 `Content-Range: bytes start-end/total`；total 为 `*` 时返回 -1。
     * 返回 (start, end, total)；格式不对返回 null，调用方必须拒绝这次 206。
     */
    private fun parseContentRange(value: String?): Triple<Long, Long, Long>? {
        val m = Regex("""bytes\s+(\d+)-(\d+)/(\d+|\*)""").find(value ?: return null) ?: return null
        val start = m.groupValues[1].toLongOrNull() ?: return null
        val end = m.groupValues[2].toLongOrNull() ?: return null
        val total = if (m.groupValues[3] == "*") -1L else (m.groupValues[3].toLongOrNull() ?: return null)
        if (end < start) return null
        if (total >= 0 && end >= total) return null
        return Triple(start, end, total)
    }

    /** 加速节点只给短连接超时，避免第一个节点挂掉时下载按钮干等 20 秒 */
    private fun connectTimeoutFor(url: String): Int {
        return try {
            val host = URL(url).host.lowercase()
            if (host == "github.com" || host.endsWith(".github.com") || host.endsWith(".githubusercontent.com")) {
                CONNECT_TIMEOUT
            } else {
                MIRROR_CONNECT_TIMEOUT
            }
        } catch (_: Exception) {
            MIRROR_CONNECT_TIMEOUT
        }
    }

    /** 自己跟 302（GitHub → 对象存储），并把 Range 一起带过去 */
    private fun openFollowRedirects(url: String, startAt: Long, gen: Long): HttpURLConnection {
        var target = url
        var hops = 0
        while (true) {
            checkActive(gen)
            val c = URL(target).openConnection() as HttpURLConnection
            c.instanceFollowRedirects = false
            c.connectTimeout = connectTimeoutFor(target)
            c.readTimeout = READ_TIMEOUT
            c.setRequestProperty("User-Agent", "we-mpkg-rs-updater")
            c.setRequestProperty("Accept", "application/octet-stream")
            if (startAt > 0) c.setRequestProperty("Range", "bytes=$startAt-")
            if (!bindConnection(gen, c)) {
                try { c.disconnect() } catch (_: Throwable) { }
                throw CancellationException("已取消")
            }
            try {
                c.connect()
                checkActive(gen)
                val code = c.responseCode
                if (code in 300..399) {
                    val loc = c.getHeaderField("Location")
                    clearConnection(c)
                    c.disconnect()
                    if (loc.isNullOrBlank() || ++hops > 5) throw IllegalStateException("重定向异常")
                    val nextUrl = URL(URL(target), loc)
                    // 不跟随降级跳转：GitHub 的 302 一律是 https 对象存储，
                    // 出现 http 目标只能是链路被改过，宁可直接报错。
                    if (!nextUrl.protocol.equals("https", ignoreCase = true)) {
                        throw IllegalStateException("重定向到非 HTTPS 地址，已拒绝（" + nextUrl.protocol + "）")
                    }
                    target = nextUrl.toString()
                    continue
                }
                return c
            } catch (e: Throwable) {
                clearConnection(c)
                try { c.disconnect() } catch (_: Throwable) { }
                throw e
            }
        }
    }

    private fun describe(e: Throwable): String = when (e) {
        is kotlinx.coroutines.CancellationException -> "已取消"
        is java.net.SocketTimeoutException -> "连接超时（已保留进度，可继续下载）"
        is java.net.UnknownHostException -> "无法连接 GitHub（检查网络/加速器）"
        else -> e.message ?: e.javaClass.simpleName
    }

    // ---- 通知 ----

    /** 通知在后台线程构造，直接读持久化的语言偏好，避免跨线程读 Compose 状态。 */
    private fun nText(context: Context, zh: String, en: String): String =
        if (UiPrefs.lang(context) == "en") en else zh

    private fun ensureChannel(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = context.getSystemService(NotificationManager::class.java) ?: return
        if (nm.getNotificationChannel(CHANNEL_ID) != null) return
        val ch = NotificationChannel(
            CHANNEL_ID,
            nText(context, "应用更新", "App updates"),
            NotificationManager.IMPORTANCE_LOW,
        )
        ch.setDescription(nText(context, "更新包下载进度与下载完成提示", "Update download progress and completion notice"))
        ch.setShowBadge(true)
        nm.createNotificationChannel(ch)
    }

    private fun builder(context: Context): Notification.Builder =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) Notification.Builder(context, CHANNEL_ID)
        else @Suppress("DEPRECATION") Notification.Builder(context)

    private fun notifyProgress(context: Context, version: String, pct: Int, done: Long, total: Long) {
        runCatching {
            ensureChannel(context)
            val text = if (total > 0) "%.1f/%.1f MB".format(done / 1048576.0, total / 1048576.0)
            else "%.1f MB".format(done / 1048576.0)
            val b = builder(context)
                .setSmallIcon(android.R.drawable.stat_sys_download)
                .setContentTitle(nText(context, "正在下载 $version", "Downloading $version"))
                .setContentText(text)
                .setOnlyAlertOnce(true)
                .setOngoing(true)
            if (pct >= 0) b.setProgress(100, pct, false) else b.setProgress(0, 0, true)
            context.getSystemService(NotificationManager::class.java)
                ?.notify(NOTIFY_ID, b.build())
        }
    }

    private fun cancelProgress(context: Context) {
        runCatching { context.getSystemService(NotificationManager::class.java)?.cancel(NOTIFY_ID) }
    }

    /** 下完发一条可点的通知：直接进系统安装器 */
    private fun notifyDone(context: Context, version: String, file: File) {
        runCatching {
            ensureChannel(context)
            val intent = installIntent(context, file)
            val pi = PendingIntent.getActivity(
                context, NOTIFY_DONE_ID, intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val b = builder(context)
                .setSmallIcon(android.R.drawable.stat_sys_download_done)
                .setContentTitle(nText(context, "$version 下载完成", "$version downloaded"))
                .setContentText(nText(context, "点这里安装；也可以在设置页点「安装」", "Tap to install, or tap Install in Settings"))
                .setAutoCancel(true)
                .setContentIntent(pi)
            context.getSystemService(NotificationManager::class.java)
                ?.notify(NOTIFY_DONE_ID, b.build())
        }
    }

    /** 没有「安装未知应用」权限时先跳到授权页，否则直接拉起安装器 */
    private fun installIntent(context: Context, file: File): Intent {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            && !context.packageManager.canRequestPackageInstalls()
        ) {
            return Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}"))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        return Intent(Intent.ACTION_VIEW)
            .setDataAndType(ApkProvider.uriFor(file), "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
    }
}
