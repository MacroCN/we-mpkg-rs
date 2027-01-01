package com.wempkg.app.ui

import coil3.EventListener
import coil3.decode.DataSource
import coil3.request.ErrorResult
import coil3.request.ImageRequest
import coil3.request.SuccessResult
import java.util.concurrent.atomic.LongAdder

/**
 * 轻量图片加载计数：只服务诊断包里的 perf-summary.json，不上报、不参与业务判断。
 *
 * 通过 Coil 的 EventListener 统计请求数、内存/网络命中与失败取消数。
 * 热路径只有一次 LongAdder 自增，比 AtomicInteger 的 CAS 自旋在高并发下更省；计数是统计口径，不参与业务判断。
 * 注意 DataSource.DISK 同时覆盖磁盘缓存和本地磁盘/资源来源，无法从 EventListener 区分，
 * 因此 diskHits 是近似磁盘命中口径，导出摘要时会附带说明。
 */
object ImageCacheStats {
    private val requests = LongAdder()
    private val memoryHits = LongAdder()
    private val diskHits = LongAdder()
    private val networkHits = LongAdder()
    private val otherHits = LongAdder()
    private val errors = LongAdder()
    private val canceled = LongAdder()

    val listener: EventListener = object : EventListener() {
        override fun onStart(request: ImageRequest) {
            requests.increment()
        }

        override fun onSuccess(request: ImageRequest, result: SuccessResult) {
            when (result.dataSource) {
                DataSource.MEMORY_CACHE -> memoryHits.increment()
                DataSource.DISK -> diskHits.increment()
                DataSource.NETWORK -> networkHits.increment()
                DataSource.MEMORY -> otherHits.increment()
            }
        }

        override fun onError(request: ImageRequest, result: ErrorResult) {
            errors.increment()
        }

        override fun onCancel(request: ImageRequest) {
            canceled.increment()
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
        val req = requests.sum().toInt()
        val mem = memoryHits.sum().toInt()
        val disk = diskHits.sum().toInt()
        val net = networkHits.sum().toInt()
        val other = otherHits.sum().toInt()
        val ok = mem + disk + net + other
        return Snapshot(
            requests = req,
            memoryHits = mem,
            diskHits = disk,
            networkHits = net,
            otherHits = other,
            errors = errors.sum().toInt(),
            canceled = canceled.sum().toInt(),
            hitRate = if (ok > 0) (mem + disk).toDouble() / ok else 0.0,
        )
    }
}
