package com.wempkg.app.ui

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import androidx.compose.runtime.Immutable
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.Locale

/**
 * 直连本机 Node 服务的 JSON API（127.0.0.1:3092）。
 * 3.1.0 起界面不再依赖 WebView，所有数据都从这里取；Node 侧接口保持不变。
 */
object Api {
    @Volatile
    var base: String = "http://127.0.0.1:3092"

    /**
     * 本机界面与 Node 的共享口令（Node 侧 .cache/ui-token）。
     * 所有请求都是连本机回环服务，凭证走 X-Wempkg-Ui 头；SSE/播放器走 query token。
     */
    @Volatile
    var uiToken: String = ""

    /**
     * 重新读取 ui-token 的入口，由 GlassApp 注入（NodeRunner.uiToken 需要 Context）。
     * token 文件被重建/首次读取过早时，403 后靠它刷新一次再重试，避免整个界面卡死。
     */
    @Volatile
    var uiTokenProvider: (() -> String)? = null

    /** 应用 Context，由 GlassApp 注入：本机任务变化时用来按需拉起/释放保活服务 */
    @Volatile
    var appContext: android.content.Context? = null

    private fun isLoopback(b: String) = com.wempkg.app.NetUrl.isLoopbackBase(b)

    /** 当前 base 是否指向本机回环地址 */
    fun isLoopbackBase(b: String = base): Boolean = isLoopback(b)

    /** 指向本机的地址（0.0.0.0 / :: 是占位写法，实际连不上任何东西，也算本机） */
    fun isSelfAddress(b: String = base): Boolean = com.wempkg.app.NetUrl.isSelfBase(b)

    /**
     * 拼出带令牌的完整 URL。SSE / 播放器不能加自定义头，只能把本机 ui-token 放 query。
     */
    fun authedUrl(path: String): String {
        val b = base.trimEnd('/')
        var full = b + path
        if (uiToken.isNotEmpty()) {
            full += (if (path.contains('?')) "&" else "?") + "token=" + java.net.URLEncoder.encode(uiToken, "UTF-8")
        }
        return full
    }

    /** 普通 JSON 请求的地址：不带 query token，凭证走请求头，避免令牌进入访问日志。 */
    private fun jsonUrl(path: String): String = base.trimEnd('/') + path

    /** 本机走 X-Wempkg-Ui；与 server 的 requestToken 对应。 */
    private fun applyAuth(conn: HttpURLConnection) {
        if (uiToken.isNotEmpty()) conn.setRequestProperty("X-Wempkg-Ui", uiToken)
    }

    /**
     * 按路由给读超时：/api/play 与 /api/item 在后端要等下载中心建 Steam 会话
     * （/api/play/meta 后端给了 110s），统一 25s 会让前端先放弃、后端却继续跑。
     */
    internal fun readTimeoutFor(path: String): Int {
        val p = path.substringBefore('?')
        // 导入要拷贝大文件；工具箱写操作（修复/提取/解包/替换重打包）和存储清理要流式复制/扫描多 GB 文件，
        // 客户端 120s 先超时会让后端继续跑、界面却报失败并允许重复触发，统一放宽到 10 分钟。
        if (p == "/api/outputs/import" || p == "/api/outputs/repair" || p == "/api/outputs/extract" ||
            p == "/api/outputs/unpack" || p == "/api/outputs/replace" || p == "/api/storage/clean"
        ) return 600000
        if (p == "/api/subscriptions/sync") return 120000
        return when {
            // 工坊列表后端最多等 25s 再回 504；客户端留 5s 余量，避免先超时看不到后端提示
            path.startsWith("/api/browse") -> 30000
            p == "/api/author" || p == "/api/comments" -> 30000
            p.startsWith("/api/library") || p.startsWith("/api/subscriptions") -> 120000
            p.startsWith("/api/play/") || p.startsWith("/api/item") -> 120000
            // 成品库列表/预检/删除和存储统计仍按 120s
            p == "/api/outputs" || p.startsWith("/api/outputs/") || p.startsWith("/api/storage") -> 120000
            // 附近分享：发送端要先算大文件 SHA-256，探测/开始接收要连对端局域网 HTTPS，留足超时
            p.startsWith("/api/near/") -> 120000
            else -> 25000
        }
    }

    /**
     * 启动探测：只关心「能不能连上、是不是 200」，不读 body。
     * 超时单独压到 3 秒——地址填错时普通请求要等 connect 8s + read 25s，
     * 一轮就半分钟，界面会一直卡在启动画面。
     */
    suspend fun probe(timeoutMs: Int = 3000): Boolean = withContext(Dispatchers.IO) {
        if (probeOnce(timeoutMs)) return@withContext true
        // 首次组合时 token 可能还没读出来（或刚被重建）：重读一次再试，避免启动页误判连不上
        if (refreshUiToken()) probeOnce(timeoutMs) else false
    }

    private fun probeOnce(timeoutMs: Int): Boolean = runCatching {
        val conn = (URL(jsonUrl("/api/settings")).openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = timeoutMs
            readTimeout = timeoutMs
            setRequestProperty("Accept", "application/json")
            applyAuth(this)
        }
        try {
            conn.responseCode in 200..299
        } finally {
            conn.disconnect()
        }
    }.getOrDefault(false)

    /** 本机 token 失效时重读一次 */
    private fun refreshUiToken(): Boolean {
        val fresh = uiTokenProvider?.invoke().orEmpty()
        if (fresh.isEmpty() || fresh == uiToken) return false
        uiToken = fresh
        return true
    }

    suspend fun get(path: String): JSONObject = call("GET", path, null)

    suspend fun post(path: String, body: JSONObject? = null): JSONObject = call("POST", path, body)

    /** 只在调用方没有按 error 字段展示错误、仅凭非空响应判断成功的接口上使用。 */
    suspend fun getOk(path: String): JSONObject = get(path).requireOk()

    suspend fun postOk(path: String, body: JSONObject? = null): JSONObject = post(path, body).requireOk()

    /** 会新启动/恢复 Node 任务或触发耗时文件操作的请求：在调用线程（通常是界面主线程）先拿短租约拉起保活 */
    internal fun isJobStartPath(method: String, path: String): Boolean {
        if (method != "POST") return false
        val p = path.substringBefore('?')
        if (p == "/api/jobs") return true
        if (p == "/api/outputs/import" || p == "/api/outputs/repair" || p == "/api/outputs/extract" ||
            p == "/api/outputs/unpack" || p == "/api/outputs/replace" || p == "/api/storage/clean"
        ) return true
        if (p == "/api/library/convert" || p == "/api/subscriptions/sync") return true
        return p.startsWith("/api/jobs/") && (p.endsWith("/resume") || p.endsWith("/retry"))
    }

    /** 任务状态可能变化的接口：成功后让保活服务重新判断一次（暂停/取消后也能尽快释放） */
    internal fun isNodeWorkPath(path: String): Boolean {
        val p = path.substringBefore('?')
        if (p == "/api/jobs" || p == "/api/cdn/test") return true
        if (p.startsWith("/api/outputs") || p.startsWith("/api/storage")) return true
        if (p.startsWith("/api/library") || p.startsWith("/api/subscriptions")) return true
        return p.startsWith("/api/jobs/") &&
            (p.endsWith("/pause") || p.endsWith("/resume") || p.endsWith("/retry") ||
                p.endsWith("/cancel") || p.endsWith("/forget"))
    }

    private suspend fun call(method: String, path: String, body: JSONObject?): JSONObject {
        val app = appContext
        // 抢在请求发出前、界面还在前台时就拉起前台服务，避免响应回来时已切后台被 Android 12+ 拦住
        val launchLease = if (isJobStartPath(method, path) && app != null) {
            com.wempkg.app.KeepAliveService.hold(app, "job-launch")
        } else null
        try {
            return withContext(Dispatchers.IO) {
                val first = callOnce(method, path, body)
                // 本机 token 过期/重建：重读一次再试
                if (first.optInt("_code") == 401 && refreshUiToken()) {
                    callOnce(method, path, body)
                } else {
                    first
                }
            }
        } finally {
            if (launchLease != null) com.wempkg.app.KeepAliveService.release(launchLease)
        }
    }

    private fun callOnce(method: String, path: String, body: JSONObject?): JSONObject {
        // 普通 JSON 请求不走 query token，凭证走 X-Wempkg-Ui 头
        val url = URL(jsonUrl(path))
        val conn = (url.openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = 8000
            readTimeout = readTimeoutFor(path)
            setRequestProperty("Accept", "application/json")
            applyAuth(this)
        }
        try {
            if (body != null) {
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                conn.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            }
            val code = conn.responseCode
            val text = try {
                (if (code in 200..299) conn.inputStream else conn.errorStream)
                    ?.bufferedReader()?.use { it.readText() }.orEmpty()
            } catch (e: Exception) {
                ""
            }
            val obj = try {
                JSONObject(text)
            } catch (e: Exception) {
                JSONObject()
            }
            if (code !in 200..299 && !obj.has("error")) obj.put("error", "HTTP $code")
            obj.put("_code", code)
            // 本机任务状态有变化：确认还在跑就拉起保活，暂停/取消/空闲则让服务尽快停掉
            if (code in 200..299 && isNodeWorkPath(path)) {
                appContext?.let { com.wempkg.app.KeepAliveService.syncNode(it) }
            }
            return obj
        } finally {
            conn.disconnect()
        }
    }
}

/** 服务端明确返回非 2xx 时抛出；仅用于 requireOk / getOk / postOk。 */
class ApiException(val status: Int, message: String) : java.io.IOException(message)

/** 检查 HTTP 状态码，非 2xx 抛 ApiException（带服务端 error 文本）。200 + {ok:false} 的接口不在这里判 ok。 */
fun JSONObject.requireOk(): JSONObject {
    val code = optInt("_code", 200)
    if (code !in 200..299) {
        val msg = str("error").ifEmpty { "HTTP $code" }
        throw ApiException(code, msg)
    }
    return this
}

/**
 * JSON 的 null 会被 optString 读成字符串 "null"，直接显示出来就是卡片上的红字 null。
 * 这里统一按「没有值」处理。
 */
fun JSONObject.str(key: String, def: String = ""): String {
    val v = optString(key, def)
    return if (v == "null" || v == "undefined") def else v
}

/** 字节数转人话（任务页/成品页共用） */
internal fun humanSize(bytes: Long): String = when {
    bytes <= 0 -> "—"
    bytes < 1024 * 1024 -> String.format(Locale.US, "%.0f KB", bytes / 1024.0)
    bytes < 1024L * 1024 * 1024 -> String.format(Locale.US, "%.1f MB", bytes / 1024.0 / 1024.0)
    else -> String.format(Locale.US, "%.2f GB", bytes / 1024.0 / 1024.0 / 1024.0)
}

/** 带未知大小文案的字节格式化；工坊、成品库和工具箱共用，避免多处实现漂移 */
internal fun formatSizeText(bytes: Long): String = when {
    bytes <= 0 -> t("未知大小", "Unknown size")
    bytes < 1024 * 1024 -> String.format(Locale.US, "%.0f KB", bytes / 1024.0)
    bytes < 1024L * 1024 * 1024 -> String.format(Locale.US, "%.1f MB", bytes / 1024.0 / 1024.0)
    else -> String.format(Locale.US, "%.2f GB", bytes / 1024.0 / 1024.0 / 1024.0)
}
fun JSONObject.dbl(key: String, def: Double = 0.0): Double = optDouble(key, def)
fun JSONObject.intOf(key: String, def: Int = 0): Int = optInt(key, def)
fun JSONObject.objOf(key: String): JSONObject? = optJSONObject(key)
fun JSONObject.arrOf(key: String): JSONArray? = optJSONArray(key)

/** 工坊条目（/api/browse、/api/item 归一化后的字段） */
@Immutable
data class ShopItem(
    val id: String,
    val title: String,
    val preview: String,
    val author: String,
    val description: String,
    val subscriptions: Int,
    val fileSize: Long,
    val tags: List<String>,
    /** 作者 Steam ID（17 位），用于作者主页与详情评论 */
    val creator: String = "",
    /** 下载前兼容性摘要（/api/item 附带，只基于工坊元数据预判） */
    val preDownload: CompatPreview? = null,
    /** 详情页 HTML 尚未返回（服务端先给基础数据），客户端不该长期缓存 */
    val partial: Boolean = false,
)

@Immutable
data class CompatPreview(
    val level: String = "unknown",
    val type: String = "unknown",
    val sizeBytes: Long = 0L,
    val summary: String = "",
    val warnings: List<String> = emptyList(),
    val notes: List<String> = emptyList(),
)

fun JSONObject.toShopItem(): ShopItem = ShopItem(
    id = str("id"),
    title = str("title").ifEmpty { "壁纸" },
    preview = str("preview"),
    author = str("author").ifEmpty { str("creator") },
    description = str("description"),
    subscriptions = intOf("subscriptions"),
    fileSize = optLong("fileSize", 0L),
    tags = arrOf("tags")?.let { a -> (0 until a.length()).map { a.optString(it) } } ?: emptyList(),
    creator = str("creator"),
    partial = optBoolean("partial", false),
    preDownload = objOf("preDownload")?.let { c ->
        fun strList(key: String): List<String> {
            val a = c.arrOf(key) ?: return emptyList()
            return (0 until a.length()).mapNotNull { i -> a.optString(i).takeIf { it.isNotBlank() } }
        }
        CompatPreview(
            level = c.str("level", "unknown").ifEmpty { "unknown" },
            type = c.str("type", "unknown").ifEmpty { "unknown" },
            sizeBytes = c.optLong("sizeBytes", 0L),
            summary = c.str("summary"),
            warnings = strList("warnings"),
            notes = strList("notes"),
        )
    },
)

/** 下载任务（/api/jobs → jobs[]） */
data class Job(
    val id: String,
    val title: String,
    val state: String,
    val percent: Int,
    val detail: String,
    val error: String,
    val outFile: String,
    val outPath: String,
    val paused: Boolean,
    val hasResult: Boolean,
    val logs: List<String>,
    val phase: String = "",
    val speed: Long = 0,
    val eta: Int = 0,
    val bytes: Long = 0,
    val total: Long = 0,
    val packDone: Int = 0,
    val packTotal: Int = 0,
    /** 工坊条目 id；旧任务可能为空 */
    val itemId: String = "",
    /** 本机导入的桌面 pkg / 本地视频转换任务（不来自工坊、不需要 Steam 账号） */
    val local: Boolean = false,
    /** 只进入转换队列的任务（本机导入或下载库重转） */
    val convertOnly: Boolean = false,
    /** 下载库重转 */
    val fromLibrary: Boolean = false,
    /** 本地视频导入 */
    val localVideo: Boolean = false,
    /** 服务端失败分类：title/hint 可直接展示，category 用于图标/重试判断 */
    val errorInfo: ErrorInfo? = null,
)

data class ErrorInfo(
    val category: String = "",
    val title: String = "",
    val hint: String = "",
    val retryable: Boolean = false,
)

fun JSONObject.toJob(): Job {
    val p = objOf("progress")
    val percent = if (p != null && !p.isNull("percent")) p.intOf("percent") else 0
    return Job(
        id = str("id"),
        title = str("title").ifEmpty { "任务 " + str("id") },
        state = str("state", "queued"),
        percent = percent.coerceIn(0, 100),
        detail = p?.str("detail").orEmpty(),
        error = str("error"),
        outFile = str("outFile"),
        outPath = str("outPath"),
        paused = optBoolean("paused", false),
        hasResult = optBoolean("hasResult", false) || optJSONObject("result") != null,
        logs = arrOf("log")?.let { a -> (0 until a.length()).map { a.optString(it) } } ?: emptyList(),
        phase = p?.str("phase").orEmpty(),
        speed = p?.optLong("speed", 0L) ?: 0L,
        eta = p?.intOf("eta") ?: 0,
        bytes = p?.optLong("bytes", 0L) ?: 0L,
        total = p?.optLong("total", 0L) ?: 0L,
        packDone = p?.intOf("packDone") ?: 0,
        packTotal = p?.intOf("packTotal") ?: 0,
        itemId = str("itemId"),
        local = optBoolean("local", false),
        convertOnly = optBoolean("convertOnly", false),
        fromLibrary = optBoolean("fromLibrary", false),
        localVideo = optBoolean("localVideo", false),
        errorInfo = optJSONObject("errorInfo")?.let {
            ErrorInfo(
                category = it.str("category"),
                title = it.str("title"),
                hint = it.str("hint"),
                retryable = it.optBoolean("retryable", false),
            )
        },
    )
}
