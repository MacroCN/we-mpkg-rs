package com.wempkg.app.ui

import coil3.EventListener
import coil3.decode.DataSource
import coil3.request.ErrorResult
import coil3.request.ImageRequest
import coil3.request.SuccessResult
import java.util.concurrent.atomic.AtomicInteger

/**
 * 轻量图片加载计数：只服务诊断包里的 perf-summary.json，不上报、不参与业务判断。
 *
 * 通过 Coil 的 EventListener 统计请求数、内存/网络命中与失败取消数。
 * 热路径只有几个原子自增，常驻开销可以忽略；采样窗口之外也能看到累计值。
 * 注意 DataSource.DISK 同时覆盖磁盘缓存和本地磁盘/资源来源，无法从 EventListener 区分，
 * 因此 diskHits 是近似磁盘命中口径，导出摘要时会附带说明。
 */
object ImageCacheStats {
    private val requests = AtomicInteger()
    private val memoryHits = AtomicInteger()
    private val diskHits = AtomicInteger()
    private val networkHits = AtomicInteger()
    private val otherHits = AtomicInteger()
    private val errors = AtomicInteger()
    private val canceled = AtomicInteger()

    val listener: EventListener = object : EventListener() {
        override fun onStart(request: ImageRequest) {
            requests.incrementAndGet()
        }

        override fun onSuccess(request: ImageRequest, result: SuccessResult) {
            when (result.dataSource) {
                DataSource.MEMORY_CACHE -> memoryHits.incrementAndGet()
                DataSource.DISK -> diskHits.incrementAndGet()
                DataSource.NETWORK -> networkHits.incrementAndGet()
                DataSource.MEMORY -> otherHits.incrementAndGet()
            }
        }

        override fun onError(request: ImageRequest, result: ErrorResult) {
            errors.incrementAndGet()
        }

        override fun onCancel(request: ImageRequest) {
            canceled.incrementAndGet()
        }
    }

    data class Snapshot(
        val requests: Int,
        val memoryHits: Int,
        val diskHits: Int,
        val networkHits: Int,
        val otherHits: Int,
        val errors: Int,
        val canceled: Int,
        val hitRate: Double,
    )

    fun snapshot(): Snapshot {
        val req = requests.get()
        val mem = memoryHits.get()
        val disk = diskHits.get()
        val net = networkHits.get()
        val other = otherHits.get()
        val ok = mem + disk + net + other
        return Snapshot(
            requests = req,
            memoryHits = mem,
            diskHits = disk,
            networkHits = net,
            otherHits = other,
            errors = errors.get(),
            canceled = canceled.get(),
            hitRate = if (ok > 0) (mem + disk).toDouble() / ok else 0.0,
        )
    }
}
