package com.wempkg.app.ui

import android.widget.Toast
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

private data class OutputFile(val name: String, val size: Long, val mtime: Long)

/** 成品库：列出输出目录下的 .mpkg，可直接导入壁纸引擎或交给系统打开 */
@Composable
fun OutputsScreen() {
    val context = LocalContext.current
    var files by remember { mutableStateOf<List<OutputFile>>(emptyList()) }
    var dir by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var loading by remember { mutableStateOf(true) }
    var tick by remember { mutableStateOf(0) }

    LaunchedEffect(tick) {
        loading = true
        error = null
        try {
            dir = Api.get("/api/settings").str("outputDir")
            val arr = Api.get("/api/outputs").arrOf("files")
            files = if (arr == null) emptyList() else (0 until arr.length()).mapNotNull { i ->
                val o = arr.optJSONObject(i) ?: return@mapNotNull null
                OutputFile(o.str("name"), o.optLong("size", 0L), o.optLong("mtime", 0L))
            }
        } catch (e: Exception) {
            error = e.message ?: "成品目录读取失败"
        } finally {
            loading = false
        }
    }

    Column(Modifier.fillMaxSize()) {
        GlassHeader("成品库", if (loading) "读取中…" else "共 ${files.size} 个 mpkg") {
            GlassButton("刷新") { tick++ }
        }
        Box(Modifier.weight(1f)) {
            when {
                error != null -> GlassHint(error!!, Modifier.padding(16.dp)) {
                    GlassButton("重试", primary = true) { tick++ }
                }
                files.isEmpty() && !loading -> GlassHint("还没有成品。任务跑完后 mpkg 会出现在这里（$dir）。", Modifier.padding(16.dp))
                else -> LazyColumn(
                    Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 16.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    items(files, key = { it.name }) { f ->
                        GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(14.dp)) {
                            Text(f.name, color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 2)
                            Spacer(Modifier.height(4.dp))
                            Text(
                                sizeText(f.size) + " · " + timeText(f.mtime),
                                color = Glass.InkFaint,
                                fontSize = 11.sp,
                            )
                            Spacer(Modifier.height(10.dp))
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                GlassButton("导入壁纸引擎", primary = true) {
                                    val msg = Native.get()?.openMpkg("$dir/${f.name}") ?: "当前环境不支持导入"
                                    Toast.makeText(context, msg, Toast.LENGTH_SHORT).show()
                                }
                                GlassButton("打开") {
                                    val msg = Native.get()?.openFile("$dir/${f.name}") ?: "当前环境不支持打开"
                                    Toast.makeText(context, msg, Toast.LENGTH_SHORT).show()
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

private fun sizeText(bytes: Long): String = when {
    bytes <= 0 -> "未知大小"
    bytes < 1024 * 1024 -> String.format(Locale.US, "%.0f KB", bytes / 1024.0)
    bytes < 1024L * 1024 * 1024 -> String.format(Locale.US, "%.1f MB", bytes / 1024.0 / 1024.0)
    else -> String.format(Locale.US, "%.2f GB", bytes / 1024.0 / 1024.0 / 1024.0)
}

private fun timeText(ms: Long): String =
    if (ms <= 0) "—" else SimpleDateFormat("MM-dd HH:mm", Locale.US).format(Date(ms))
