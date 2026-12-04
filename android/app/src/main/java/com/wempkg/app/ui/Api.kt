package com.wempkg.app.ui

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/**
 * 直连本机 Node 服务的 JSON API（127.0.0.1:3092）。
 * 3.1.0 起界面不再依赖 WebView，所有数据都从这里取；Node 侧接口保持不变。
 */
object Api {
    @Volatile
    var base: String = "http://127.0.0.1:3092"

    /**
     * 远程模式的访问令牌（服务端 WE_MPKG_TOKEN）。
     * 网页版靠 cookie 记住它，Compose 没有 cookie，只能每次请求带 ?token=（服务端两种都认）。
     */
    @Volatile
    var token: String = ""

    /**
     * 本机模式下界面与 Node 的共享口令（Node 侧 .cache/ui-token）。
     * 只在回环地址上带：远程模式带的是本机口令，服务端也校验不过。
     */
    @Volatile
    var uiToken: String = ""

    /**
     * 把 "http://ip:3092/?token=abc" 拆成干净 origin（token 单独存）。
     *
     * defaultPort 必须按目标传：手机自己的 Node 是 3092（见 AppPorts.WEB），
     * 电脑端 `npm start` 是 3090（见 src/config.js 的 PORT）。补错端口比不补还糟——
     * 不补按 80 连，补错就按另一个关着的端口连，两种都是白等 connect timeout。
     */
    fun originOf(url: String, defaultPort: Int = 3092): String {
        // 没写协议的也认：地址栏里直接敲 192.168.1.5:3092 是最常见的输入
        val raw = url.trim().let { if (it.contains("://")) it else "http://$it" }
        val u = try {
            java.net.URI(raw)
        } catch (e: Exception) {
            return url.trim().trimEnd('/')
        }
        val host = u.host ?: return url.trim().trimEnd('/')
        val scheme = u.scheme ?: "http"
        // https 不补端口：443 才是它自己的默认端口，补个 3090 一定连不上。
        // 这条必须和 MainActivity.startRemote 的规则一致，否则同一份地址两处算出来不一样
        if (u.port <= 0 && scheme.equals("https", ignoreCase = true)) return "https://$host"
        // 没写端口就按目标默认端口补：不补的话浏览器栈按 80 去连，connect timeout 一次次白等
        // （诊断包里远程填 192.168.0.1 就白等了 38 秒 + 78 秒）
        val port = if (u.port > 0) ":${u.port}" else ":$defaultPort"
        return "$scheme://$host$port"
    }

    fun tokenOf(url: String): String = try {
        // 和 originOf 一样先补协议：不补的话 "192.168.1.5:3092/?token=abc" 连 URI 都解析不了，
        // token 会被静默吞掉（输入框里手敲地址最容易是这种形态）
        val raw = url.trim().let { if (it.contains("://")) it else "http://$it" }
        val q = java.net.URI(raw).rawQuery.orEmpty()
        q.split('&').firstOrNull { it.startsWith("token=") }?.substringAfter("token=").orEmpty()
    } catch (e: Exception) {
        ""
    }

    private fun isLoopback(b: String) = b.contains("127.0.0.1") || b.contains("localhost") || b.contains("[::1]")

    /** 给界面判断「本地模式还是远程模式」用 */
    fun isLoopbackBase(b: String = base): Boolean = isLoopback(b)

    /**
     * 当前是不是远程模式（由 GlassApp 按运行模式写入）。
     *
     * 界面判断「要不要按 Node 冷启动处理」只能看这个：远程模式下手机上的 Node 不启动，
     * 连不上就是连不上，按「还没就绪」重试纯属白等（beta.10 诊断包里白转 6 秒）。
     */
    @Volatile
    var remote: Boolean = false

    /** 指向本机的地址（0.0.0.0 是占位写法，实际连不上任何东西，也算本机） */
    fun isSelfAddress(b: String = base): Boolean = isLoopback(b) || b.contains("0.0.0.0")

    /**
     * 拼出带令牌的完整 URL。SSE 这类不走 call() 的长连接也必须用它，
     * 否则远程模式下会被服务端 401（而且返回的是 JSON，读流立刻 EOF → 无限重连）。
     */
    fun authedUrl(path: String): String {
        val b = base.trimEnd('/')
        var full = b + path
        if (token.isNotEmpty() && !isLoopback(b)) {
            full += (if (path.contains('?')) "&" else "?") + "token=" + java.net.URLEncoder.encode(token, "UTF-8")
        }
        return full
    }

    /**
     * 按路由给读超时：/api/play 与 /api/item 在后端要等下载中心建 Steam 会话
     * （/api/play/meta 后端给了 110s），统一 25s 会让前端先放弃、后端却继续跑。
     */
    private fun readTimeoutFor(path: String): Int =
        if (path.startsWith("/api/play/") || path.startsWith("/api/item")) 120000 else 25000

    /**
     * 启动探测：只关心「能不能连上、是不是 200」，不读 body。
     * 超时单独压到 3 秒——地址填错时普通请求要等 connect 8s + read 25s，
     * 一轮就半分钟，界面会一直卡在启动画面。
     */
    suspend fun probe(timeoutMs: Int = 3000): Boolean = withContext(Dispatchers.IO) {
        runCatching {
            val conn = (URL(authedUrl("/api/settings")).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = timeoutMs
                readTimeout = timeoutMs
                setRequestProperty("Accept", "application/json")
                if (uiToken.isNotEmpty() && isLoopback(base)) setRequestProperty("X-Wempkg-Ui", uiToken)
            }
            try {
                conn.responseCode in 200..299
            } finally {
                conn.disconnect()
            }
        }.getOrDefault(false)
    }

    suspend fun get(path: String): JSONObject = call("GET", path, null)

    suspend fun post(path: String, body: JSONObject? = null): JSONObject = call("POST", path, body)

    private suspend fun call(method: String, path: String, body: JSONObject?): JSONObject =
        withContext(Dispatchers.IO) {
            // 远程（非本机）请求必须带令牌，否则服务端直接 401
            val full = authedUrl(path)
            val url = URL(full)
            val conn = (url.openConnection() as HttpURLConnection).apply {
                requestMethod = method
                connectTimeout = 8000
                readTimeout = readTimeoutFor(path)
                setRequestProperty("Accept", "application/json")
                // 本机写操作的身份：Node 侧有 ui-token 时，改输出目录必须带它
                if (uiToken.isNotEmpty() && isLoopback(base)) {
                    setRequestProperty("X-Wempkg-Ui", uiToken)
                }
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
                obj
            } finally {
                conn.disconnect()
            }
        }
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
    bytes < 1024 * 1024 -> String.format("%.0f KB", bytes / 1024.0)
    bytes < 1024L * 1024 * 1024 -> String.format("%.1f MB", bytes / 1024.0 / 1024.0)
    else -> String.format("%.2f GB", bytes / 1024.0 / 1024.0 / 1024.0)
}
fun JSONObject.dbl(key: String, def: Double = 0.0): Double = optDouble(key, def)
fun JSONObject.intOf(key: String, def: Int = 0): Int = optInt(key, def)
fun JSONObject.objOf(key: String): JSONObject? = optJSONObject(key)
fun JSONObject.arrOf(key: String): JSONArray? = optJSONArray(key)

/** 工坊条目（/api/browse、/api/item 归一化后的字段） */
data class ShopItem(
    val id: String,
    val title: String,
    val preview: String,
    val author: String,
    val description: String,
    val subscriptions: Int,
    val fileSize: Long,
    val tags: List<String>,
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
    )
}
