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

    suspend fun get(path: String): JSONObject = call("GET", path, null)

    suspend fun post(path: String, body: JSONObject? = null): JSONObject = call("POST", path, body)

    private suspend fun call(method: String, path: String, body: JSONObject?): JSONObject =
        withContext(Dispatchers.IO) {
            val url = URL(base.trimEnd('/') + path)
            val conn = (url.openConnection() as HttpURLConnection).apply {
                requestMethod = method
                connectTimeout = 8000
                readTimeout = 25000
                setRequestProperty("Accept", "application/json")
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

fun JSONObject.str(key: String, def: String = ""): String = optString(key, def)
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
    )
}
