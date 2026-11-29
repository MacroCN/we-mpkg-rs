package com.wempkg.app.ui

import org.json.JSONObject
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import java.net.HttpURLConnection
import java.net.URL

/**
 * 订阅本机服务的 SSE（/api/events，由主服务转发下载中心的 /api/hub/events）。
 * 下载中心每 400ms 推一次快照，比轮询省电也更快；连接断了由上层重连。
 */
fun jobsEvents(): Flow<JSONObject> = callbackFlow {
    var conn: HttpURLConnection? = null
    val worker = Thread {
        try {
            conn = (URL(Api.base.trimEnd('/') + "/api/events").openConnection() as HttpURLConnection).apply {
                connectTimeout = 8000
                readTimeout = 0 // 长连接，不设读超时
                setRequestProperty("Accept", "text/event-stream")
            }
            val reader = conn!!.inputStream.bufferedReader()
            while (true) {
                val line = reader.readLine() ?: break
                if (line.startsWith("data:")) {
                    val raw = line.removePrefix("data:").trim()
                    if (raw.isNotEmpty()) {
                        runCatching { JSONObject(raw) }.getOrNull()?.let { trySend(it) }
                    }
                }
            }
        } catch (_: Throwable) {
            // 连接失败/被取消都当作流结束，上层会重连
        } finally {
            try { conn?.disconnect() } catch (_: Throwable) { }
            close()
        }
    }
    worker.isDaemon = true
    worker.start()
    awaitClose {
        try { conn?.disconnect() } catch (_: Throwable) { }
        worker.interrupt()
    }
}
