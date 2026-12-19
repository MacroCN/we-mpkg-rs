package com.wempkg.app.ui

import kotlinx.coroutines.CancellationException

/**
 * 与 [runCatching] 类似，但不吞协程取消异常。
 *
 * Compose 的 rememberCoroutineScope / LaunchedEffect 在离开组合或 key 变化时会取消协程，
 * 取消异常的消息是 "The coroutine scope left the composition"。普通 runCatching 会把它
 * 当成网络失败，导致界面显示这句英文错误，甚至覆盖新一轮请求的状态。
 */
internal inline fun <T> runCatchingCancellable(block: () -> T): Result<T> =
    try {
        Result.success(block())
    } catch (c: CancellationException) {
        throw c
    } catch (t: Throwable) {
        Result.failure(t)
    }
