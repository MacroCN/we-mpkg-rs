package com.wempkg.app.ui

import org.json.JSONObject
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * 订阅本机服务的 SSE（/api/events，由主服务转发下载中心的 /api/hub/events）。
 * 下载中心每 400ms 推一次快照，比轮询省电也更快；连接断了由上层重连。
 */
fun jobsEvents(): Flow<JSONObject> = callbackFlow {
    val cancelled = AtomicBoolean(false)
    val connRef = AtomicReference<HttpURLConnection?>(null)
    val worker = Thread {
        try {
            val c = (URL(Api.authedUrl("/api/events")).openConnection() as HttpURLConnection).apply {
                connectTimeout = 8000
                readTimeout = 0 // 长连接，不设读超时
                setRequestProperty("Accept", "text/event-stream")
            }
            connRef.set(c)
            if (!cancelled.get()) {
                c.inputStream.bufferedReader().use { reader ->
                    var eventName = ""
                    while (!cancelled.get()) {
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
                }
            }
        } catch (_: Throwable) {
            // 连接失败/被取消都当作流结束，上层会重连
        } finally {
            try { connRef.getAndSet(null)?.disconnect() } catch (_: Throwable) { }
            close()
        }
    }
    worker.isDaemon = true
    worker.start()
    awaitClose {
        // 先置取消标记再断开：若 worker 还没把连接放进 connRef，它建连后会看到标记并主动断开，
        // 不会留下一个永远读 SSE 的线程/连接。
        cancelled.set(true)
        try { connRef.getAndSet(null)?.disconnect() } catch (_: Throwable) { }
        worker.interrupt()
    }
}
