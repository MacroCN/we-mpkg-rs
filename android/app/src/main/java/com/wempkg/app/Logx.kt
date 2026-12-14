package com.wempkg.app

import android.util.Log
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * 统一落盘日志。
 *
 * 分级策略（宁可少记，也不要让日志自己变成负担）：
 *   - 正式版：只写 warn/error（崩溃、任务失败、存储/网络异常），量极小，同步写盘不心疼
 *   - beta/debug/用户手动开诊断模式：额外写 info（Node 生命周期、启动打点、登录事件）
 *
 * 轮转：单文件 4MB，保留 3 份（app.log / .1 / .2 / .3），最旧的删掉。
 * Node 进程自己的 node.log 在 NodeRunner 启动前轮转，见 NodeRunner.rotateNodeLog。
 */
object Logx {
    private const val MAX_BYTES = 4L * 1024 * 1024
    private const val KEEP = 3
    private const val NAME = "app.log"

    @Volatile
    private var dirFile: File? = null

    /** info 级是否落盘；warn/error 永远落盘 */
    @Volatile
    var verbose: Boolean = false
        private set

    /**
     * 日志采集总开关（设置页可关）。关掉之后：
     *   - info / event（启动指纹、Node 生命周期）一律不写，也不进环形缓冲；
     *   - 只剩 error 与崩溃现场（e()、CrashHandler），也就是「只记录错误或者崩溃日志」。
     * 内存里的环形缓冲跟着一起停：它本来就是给崩溃补上下文的，不给「正常流程」留开销。
     */
    @Volatile
    var capture: Boolean = true
        private set

    private val lock = Any()
    private val fmt = SimpleDateFormat("MM-dd HH:mm:ss.SSS", Locale.US)

    /**
     * 内存里的最近 200 条（含被 verbose 过滤、不落盘的 info）。
     * 正式版平时只写 warn/error，崩溃现场常常「前后什么都没有」——这份环形缓冲
     * 零 IO 成本，崩溃/ANR/导出时补上上下文。
     */
    private val ring = ArrayDeque<String>()
    private const val RING_MAX = 200

    fun init(base: File, verboseOn: Boolean, captureOn: Boolean = true) {
        val d = File(base, "logs")
        runCatching { d.mkdirs() }
        dirFile = d
        capture = captureOn
        verbose = verboseOn && captureOn
        if (verboseOn) i("app", "日志已启动 verbose=true（" + BuildConfig.VERSION_NAME + "）")
    }

    fun setVerbose(on: Boolean) {
        verbose = on && capture
    }

    /** 切换日志采集；关掉时同时关掉 verbose（不然 info 还会往外写） */
    fun setCapture(on: Boolean) {
        capture = on
        if (!on) verbose = false
    }

    fun i(tag: String, msg: String) = write('I', tag, msg, null)

    /**
     * 低频关键事件：不管 verbose 都落盘（Node 生命周期、更新、启动指纹）。
     * 一次进程生命周期只有个位数条，写盘成本可以忽略，但少了它事后就是黑盒。
     */
    fun event(tag: String, msg: String) = write('W', "ev/" + tag, msg, null)

    fun w(tag: String, msg: String, tr: Throwable? = null) = write('W', tag, msg, tr)

    fun e(tag: String, msg: String, tr: Throwable? = null) = write('E', tag, msg, tr)

    fun dir(): File? = dirFile

    fun file(): File? = dirFile?.let { File(it, NAME) }

    /** 最近 200 条（含未落盘的 info），只给崩溃/ANR/导出用 */
    fun ringDump(): String = synchronized(lock) { ring.joinToString("") }

    private fun write(level: Char, tag: String, msg: String, tr: Throwable?) {
        // 采集关掉：只留 error。先判级别再动手 —— logcat 那几下 Log.x 也是真开销
        // （每条都要跨进程写日志缓冲区），关采集就该连它一起省掉
        if (!capture && level != 'E') return
        runCatching {
            when (level) {
                'I' -> Log.i(tag, msg)
                'W' -> Log.w(tag, msg)
                else -> Log.e(tag, msg, tr)
            }
        }
        val line = synchronized(lock) {
            buildString(96) {
                append(fmt.format(Date()))
                append(' ')
                append(level)
                append('/')
                append(tag)
                append(' ')
                append(msg)
                if (tr != null) {
                    append('\n')
                    append(runCatching { Log.getStackTraceString(tr) }.getOrDefault(""))
                }
                append('\n')
            }.also {
                ring.addLast(it)
                while (ring.size > RING_MAX) ring.removeFirst()
            }
        }
        // info 只在 verbose 下落盘；warn/error 永远落盘
        if (level == 'I' && !verbose) return
        val d = dirFile ?: return
        runCatching {
            synchronized(lock) {
                val f = File(d, NAME)
                if (f.length() + line.length > MAX_BYTES) rotate(d, NAME, KEEP)
                f.appendText(line)
            }
        }
    }

    /** name -> name.1 -> name.2 ...，超出 keep 的丢掉 */
    fun rotate(d: File, name: String, keep: Int) {
        runCatching {
            File(d, "$name.$keep").delete()
            for (i in keep - 1 downTo 1) {
                val from = File(d, "$name.$i")
                if (from.exists()) from.renameTo(File(d, "$name.${i + 1}"))
            }
            File(d, name).renameTo(File(d, "$name.1"))
        }
    }

    /** 读日志尾部（崩溃/ANR dump 用），最多 maxLines 行、maxBytes 字节 */
    fun tail(maxLines: Int = 200, maxBytes: Int = 128 * 1024): String {
        val f = file() ?: return ""
        if (!f.exists()) return ""
        return runCatching {
            val len = f.length()
            val start = if (len > maxBytes) len - maxBytes else 0L
            java.io.RandomAccessFile(f, "r").use { raf ->
                raf.seek(start)
                val buf = ByteArray((len - start).toInt())
                raf.readFully(buf)
                val lines = String(buf, Charsets.UTF_8).split('\n')
                lines.takeLast(maxLines).joinToString("\n")
            }
        }.getOrDefault("")
    }
}
