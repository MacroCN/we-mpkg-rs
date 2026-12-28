package com.wempkg.app.ui

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import com.wempkg.app.ApkProvider
import com.wempkg.app.Logx
import java.io.File

/**
 * 拉起系统安装器安装应用内更新包。
 * 下载与校验统一走 UpdateDownloader（HTTPS-only、大小与 sha256 校验、断点续传）。
 */
object UpdateInstaller {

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
