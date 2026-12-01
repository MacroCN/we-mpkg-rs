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
            conn = (URL(Api.authedUrl("/api/events")).openConnection() as HttpURLConnection).apply {
                connectTimeout = 8000
                readTimeout = 0 // 长连接，不设读超时
                setRequestProperty("Accept", "text/event-stream")
            }
            val reader = conn!!.inputStream.bufferedReader()
            var eventName = ""
            while (true) {
                val line = reader.readLine() ?: break
                when {
                    // SSE 是「event: / data: / 空行」一组三条。后端用 event: error 报
                    // 「下载中心不可用」，不认这条会把 {"error":...} 当成任务快照推进 UI
                    line.startsWith("event:") -> eventName = line.removePrefix("event:").trim()
                    line.startsWith("data:") -> {
                        val raw = line.removePrefix("data:").trim()
                        if (raw.isNotEmpty()) {
                            val obj = runCatching { JSONObject(raw) }.getOrNull()
                            if (obj != null) {
                                if (eventName == "error") {
                                    close(IllegalStateException(obj.optString("error", "下载中心不可用")))
                                    break
                                }
                                trySend(obj)
                            }
                        }
                    }
                    line.isEmpty() -> eventName = ""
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
