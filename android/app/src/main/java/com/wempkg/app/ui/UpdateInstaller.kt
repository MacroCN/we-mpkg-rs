package com.wempkg.app.ui

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import com.wempkg.app.ApkProvider
import com.wempkg.app.Logx
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/**
 * 应用内更新：自己下载，不走系统 DownloadManager。
 * 下载到应用外部私有目录（无需存储权限），完成后用 ApkProvider 以 content:// 交给系统安装器。
 */
object UpdateInstaller {

    /** 下载包；成功返回文件，失败返回 null。onProgress(百分比, 已下载, 总大小)，总大小未知时为 -1 */
    suspend fun download(
        context: Context,
        url: String,
        fileName: String,
        onProgress: (Int, Long, Long) -> Unit,
    ): File? = withContext(Dispatchers.IO) {
        val dir = ApkProvider.updateDir(context)
        val dest = File(dir, fileName)
        val tmp = File(dir, "$fileName.part")
        var conn: HttpURLConnection? = null
        try {
            // GitHub release 下载会 302 到对象存储，这里自己跟，避免不同实现的跳转策略差异
            var target = url
            var hops = 0
            while (true) {
                val c = URL(target).openConnection() as HttpURLConnection
                c.instanceFollowRedirects = false
                c.connectTimeout = 20000
                c.readTimeout = 20000
                c.setRequestProperty("User-Agent", "we-mpkg-rs-updater")
                c.setRequestProperty("Accept", "application/octet-stream")
                c.connect()
                val code = c.responseCode
                if (code in 300..399) {
                    val loc = c.getHeaderField("Location")
                    c.disconnect()
                    if (loc.isNullOrBlank()) return@withContext null
                    target = if (loc.startsWith("http")) loc else URL(URL(target), loc).toString()
                    hops++
                    if (hops > 5) return@withContext null
                    continue
                }
                if (code != 200 && code != 206) {
                    c.disconnect()
                    return@withContext null
                }
                conn = c
                break
            }
            val c = conn ?: return@withContext null
            val total = c.contentLengthLong
            var done = 0L
            c.inputStream.use { input ->
                tmp.outputStream().use { out ->
                    val buf = ByteArray(64 * 1024)
                    var lastPct = -2
                    while (true) {
                        val n = input.read(buf)
                        if (n <= 0) break
                        out.write(buf, 0, n)
                        done += n
                        val pct = if (total > 0) ((done * 100 / total).toInt()) else -1
                        if (pct != lastPct) {
                            lastPct = pct
                            withContext(Dispatchers.Main) { onProgress(pct, done, total) }
                        }
                    }
                }
            }
            // 服务端提前断开时 read 会正常返回 -1（不抛异常），这里必须核对字节数，
            // 否则半截 .part 会被 rename 成 .apk 交给安装器，表现就是「安装包解析失败」
            if (total > 0 && done != total) {
                tmp.delete()
                return@withContext null
            }
            if (dest.exists()) dest.delete()
            if (!tmp.renameTo(dest)) {
                tmp.copyTo(dest, overwrite = true)
                tmp.delete()
            }
            dest
        } catch (e: Exception) {
            tmp.delete()
            null
        } finally {
            conn?.disconnect()
        }
    }

    /**
     * 拉起系统安装器。
     * 返回 false 有两种：包没被系统接受，或者还没给「安装未知应用」权限（此时已经跳到设置页）。
     */
    fun install(context: Context, file: File): Boolean = runCatching {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            && !context.packageManager.canRequestPackageInstalls()
        ) {
            runCatching {
                context.startActivity(
                    Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}"))
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                )
            }
            return false
        }
        val uri = ApkProvider.uriFor(file)
        context.startActivity(
            Intent(Intent.ACTION_VIEW)
                .setDataAndType(uri, "application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK),
        )
        true
    }.onFailure { Logx.e("update", "拉起安装失败：" + file.name, it) }
        .getOrDefault(false)
}
