package com.wempkg.app.ui

import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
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
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

private data class OutputFile(
    val name: String,
    val size: Long,
    val mtime: Long,
    val kind: String = "mpkg",
    /** 服务端识别的成品类型：video / scene / web / raw / application / preset / unknown */
    val type: String = "unknown",
    /** 关联的工坊条目 id，来源于任务结果或文件名里的 _<id>，用于打开详情 */
    val itemId: String = "",
    val fromNear: Boolean = false,
)

/** 成品库：列出输出目录下的 .mpkg / 离线网页 .zip，可导入/打开/附近分享，支持多选批量删除 */
@Composable
fun OutputsScreen() {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var files by remember { mutableStateOf<List<OutputFile>>(emptyList()) }
    var dir by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var loading by remember { mutableStateOf(true) }
    var tick by remember { mutableStateOf(0) }
    var selectMode by remember { mutableStateOf(false) }
    var sel by remember { mutableStateOf<Set<String>>(emptySet()) }
    var confirmDelete by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var history by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var historySig by remember { mutableStateOf("") }

    LaunchedEffect(tick, GlassBridge.nearMode) {
        loading = true
        error = null
        try {
            dir = Api.get("/api/settings").str("outputDir")
            val arr = Api.get("/api/outputs").arrOf("files")
            files = if (arr == null) emptyList() else (0 until arr.length()).mapNotNull { i ->
                val o = arr.optJSONObject(i) ?: return@mapNotNull null
                OutputFile(
                    name = o.str("name"),
                    size = o.optLong("size", 0L),
                    mtime = o.optLong("mtime", 0L),
                    kind = o.str("kind", "mpkg").ifEmpty { "mpkg" },
                    type = o.str("type", "unknown").ifEmpty { "unknown" },
                    itemId = o.str("itemId"),
                    fromNear = o.optBoolean("fromNear", false),
                )
            }
            val harr = Api.get("/api/near/history").arrOf("records")
            history = parseJsonObjects(harr)
            historySig = history.joinToString("|") { it.str("id") }
            sel = sel.filter { n -> files.any { it.name == n } }.toSet()
        } catch (c: kotlinx.coroutines.CancellationException) {
            throw c
        } catch (e: Exception) {
            error = e.message ?: t("成品目录读取失败","Failed to read the output folder")
        } finally {
            if (isActive) loading = false
        }
    }

    // 传输完成后自动刷新附近传输记录与成品列表（停在成品库页面也能看到新文件）
    LaunchedEffect(Unit) {
        while (isActive) {
            delay(1500)
            val list = try {
                parseJsonObjects(Api.get("/api/near/history").arrOf("records"))
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (_: Exception) {
                null
            }
            if (list == null) continue
            val sig = list.joinToString("|") { it.str("id") }
            if (sig != historySig) {
                val hadHistory = historySig.isNotEmpty()
                history = list
                historySig = sig
                if (hadHistory) tick++
            }
        }
    }

    // 和任务卡片一致：按工坊条目 id 打开条目详情；没有关联 id 的成品给出提示
    fun openDetail(f: OutputFile) {
        if (f.itemId.isBlank()) {
            Toast.makeText(context, t("该成品没有关联的工坊 ID","This output has no linked Workshop ID"), Toast.LENGTH_SHORT).show()
            return
        }
        scope.launch {
            val res = runCatchingCancellable { Api.get("/api/item?id=${f.itemId}") }.getOrNull()
            val err = res?.str("error").orEmpty()
            val full = res?.takeIf { err.isEmpty() && it.str("id").isNotBlank() }?.toShopItem()
            if (full != null) {
                openShopDetail(full, cache = full.preview.isNotBlank() || full.description.isNotBlank())
            } else {
                // 详情页会自己再拉一次；先用文件名兜底秒开，避免点击没反应
                val fallback = ShopItem(
                    id = f.itemId,
                    title = f.name.substringBeforeLast('.'),
                    preview = "",
                    author = "",
                    description = "",
                    subscriptions = 0,
                    fileSize = 0L,
                    tags = emptyList(),
                )
                openShopDetail(fallback, cache = false)
            }
        }
    }

    Column(Modifier.fillMaxSize()) {
        GlassHeader(
            t("成品库","Library"),
            if (loading) t("读取中…","Loading…") else t("共 ${files.size} 个 · 合计 ${sizeText(files.sumOf { it.size })}","${files.size} files · ${sizeText(files.sumOf { it.size })}"),
        ) {
            if (files.isNotEmpty()) {
                GlassButton(if (selectMode) t("完成","Done") else t("选择","Select")) {
                    selectMode = !selectMode
                    if (!selectMode) sel = emptySet()
                }
                Spacer(Modifier.width(8.dp))
            }
            GlassButton(t("刷新","Refresh"), enabled = !loading) { tick++ }
        }

        // 附近分享入口：配对/已配对设备放在顶部常驻，发送入口在选中成品后出现
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 2.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            GlassButton(t("扫码配对","Pair devices"), primary = true) { GlassBridge.openNearPair() }
            Text(
                t("车机等设备展示二维码，手机扫码配对后可从已配对列表直接发送","Scan the device's QR once to pair, then send from the paired list"),
                color = Glass.InkFaint, fontSize = 11.sp, modifier = Modifier.weight(1f),
            )
        }
        Spacer(Modifier.height(4.dp))

        if (selectMode) {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 2.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                GlassChoiceChip(
                    if (sel.size == files.size && files.isNotEmpty()) t("取消全选","Unselect all") else t("全选","Select all"),
                    false,
                ) {
                    sel = if (sel.size == files.size) emptySet() else files.map { it.name }.toSet()
                }
                Text(t("已选 ${sel.size} 项","${sel.size} selected"), color = Glass.InkFaint, fontSize = 11.sp)
            }
        }

        Box(Modifier.weight(1f)) {
            when {
                error != null -> GlassHint(error!!, Modifier.padding(16.dp)) {
                    GlassButton(t("重试","Retry"), primary = true) { tick++ }
                }
                files.isEmpty() && history.isEmpty() && !loading -> GlassHint(
                    t("还没有成品。任务跑完后 mpkg 会出现在这里","No files yet. mpkg output shows up here after a job finishes") +
                        if (dir.isNotBlank()) t("（$dir）", " ($dir)") else "",
                    Modifier.padding(16.dp),
                )
                else -> LazyColumn(
                    Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(
                        start = 16.dp,
                        end = 16.dp,
                        top = 6.dp,
                        bottom = if (GlassBridge.navVisible) 96.dp else 20.dp,
                    ),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    if (history.isNotEmpty()) {
                        item(key = "near-history") {
                            NearHistoryPanel(
                                records = history,
                                onClear = {
                                    scope.launch {
                                        runCatchingCancellable { Api.post("/api/near/history/clear") }
                                        history = emptyList()
                                        historySig = ""
                                    }
                                },
                            )
                        }
                    }
                    items(files, key = { it.name }) { f ->
                        OutputCard(
                            file = f,
                            selecting = selectMode,
                            selected = f.name in sel,
                            onSelectToggle = {
                                sel = if (f.name in sel) sel - f.name else sel + f.name
                            },
                            onImport = {
                                val path = if (dir.isBlank()) f.name else dir.trimEnd('/') + "/" + f.name
                                val msg = Native.get()?.openMpkg(path) ?: t("当前环境不支持导入","Not supported here")
                                Toast.makeText(context, msg, Toast.LENGTH_SHORT).show()
                            },
                            onOpen = {
                                val path = if (dir.isBlank()) f.name else dir.trimEnd('/') + "/" + f.name
                                val msg = Native.get()?.openFile(path) ?: t("当前环境不支持打开","Not supported here")
                                Toast.makeText(context, msg, Toast.LENGTH_SHORT).show()
                            },
                            onShare = { GlassBridge.openNearSend(listOf(f.name)) },
                            onOpenDetail = { openDetail(f) },
                            onDelete = {
                                sel = setOf(f.name)
                                confirmDelete = true
                            },
                        )
                    }
                }
            }
        }

        if (selectMode && sel.isNotEmpty()) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(
                        start = 16.dp,
                        end = 16.dp,
                        top = 6.dp,
                        bottom = if (GlassBridge.navVisible) 88.dp else 6.dp,
                    ),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(t("已选 ${sel.size} 项","${sel.size} selected"), color = Glass.InkDim, fontSize = 12.sp, modifier = Modifier.weight(1f))
                GlassButton(t("清空","Clear"), enabled = !busy) { sel = emptySet() }
                GlassButton(t("附近发送","Share"), primary = true, enabled = !busy && sel.isNotEmpty()) {
                    GlassBridge.openNearSend(sel.toList())
                }
                GlassButton(if (busy) t("删除中…","Deleting…") else t("删除","Delete"), danger = true, enabled = !busy) {
                    confirmDelete = true
                }
            }
        }
    }

    if (confirmDelete) {
        val names = sel.toList()
        AlertDialog(
            onDismissRequest = { if (!busy) confirmDelete = false },
            containerColor = Glass.cardHigh,
            title = { Text(t("删除 ${names.size} 个文件？","Delete ${names.size} file(s)?"), color = Glass.Ink) },
            text = {
                Text(
                    t("将从输出目录永久删除：","Permanently delete from the output folder: ") + names.take(3).joinToString(t("、", ", ")) +
                        if (names.size > 3) t(" 等 ${names.size} 个"," (${names.size} files in total)") else "",
                    color = Glass.InkDim,
                )
            },
            confirmButton = {
                TextButton(
                    enabled = !busy,
                    onClick = {
                        busy = true
                        scope.launch {
                            try {
                                val body = JSONObject().put("names", JSONArray(names))
                                val r = Api.post("/api/outputs/delete", body)
                                // 207 是部分成功（有失败项），要读 deleted/failed 展示数量；其它非 2xx 才报错
                                if (r.intOf("_code", 200) != 207) r.requireOk()
                                val ok = r.arrOf("deleted")?.length() ?: 0
                                val bad = r.arrOf("failed")?.length() ?: 0
                                Toast.makeText(
                                    context,
                                    if (bad == 0) t("已删除 $ok 个文件","Deleted $ok file(s)") else t("删除 $ok 个，失败 $bad 个","Deleted $ok, failed $bad"),
                                    Toast.LENGTH_SHORT,
                                ).show()
                                sel = emptySet()
                                selectMode = false
                                tick++
                            } catch (c: kotlinx.coroutines.CancellationException) {
                                throw c
                            } catch (e: Exception) {
                                Toast.makeText(context, e.message ?: t("删除失败","Delete failed"), Toast.LENGTH_SHORT).show()
                            } finally {
                                if (isActive) {
                                    busy = false
                                    confirmDelete = false
                                }
                            }
                        }
                    },
                ) { Text(if (busy) t("删除中…","Deleting…") else t("删除","Delete"), color = Glass.Danger) }
            },
            dismissButton = {
                TextButton(onClick = { confirmDelete = false }) { Text(t("取消", "Cancel"), color = Glass.InkDim) }
            },
        )
    }
}

@Composable
private fun NearHistoryPanel(
    records: List<JSONObject>,
    onClear: () -> Unit,
) {
    Column(Modifier.fillMaxWidth().miuixCard(20.dp).padding(14.dp)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(
                t("附近传输记录", "Nearby transfers"),
                color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f),
            )
            Text(
                t("清空", "Clear"),
                color = Glass.Blue, fontSize = 11.sp, fontWeight = FontWeight.SemiBold,
                modifier = Modifier
                    .clip(RoundedCornerShape(8.dp))
                    .clickable(onClick = onClear)
                    .padding(horizontal = 8.dp, vertical = 4.dp),
            )
        }
        Spacer(Modifier.height(6.dp))
        for (r in records.take(5)) {
            val recv = r.str("direction") == "receive"
            val peer = r.str("peerName").ifBlank { t("附近设备", "Nearby device") }
            val state = r.str("state")
            val files = parseJsonObjects(r.arrOf("files"))
            val failed = files.count { it.str("status") == "failed" }
            val names = files.map { it.str("name") }.filter { it.isNotBlank() }
            val summary = when {
                names.isEmpty() -> ""
                names.size <= 2 -> names.joinToString(t("、", ", "))
                else -> names.take(2).joinToString(t("、", ", ")) + t(" 等 ${names.size} 个", " +${names.size - 2} more")
            }
            val stateText = when {
                state == "cancelled" -> t("已取消", "Cancelled")
                state == "failed" || (failed > 0 && failed == files.size) -> t("失败", "Failed")
                failed > 0 -> t("部分失败", "Partially failed")
                else -> t("已完成", "Done")
            }
            Column(Modifier.fillMaxWidth().padding(vertical = 5.dp)) {
                Text(
                    (if (recv) t("↓ 收到自 ", "↓ From ") else t("↑ 发送给 ", "↑ To ")) + peer,
                    color = Glass.Ink, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, maxLines = 1,
                )
                if (summary.isNotBlank()) {
                    Spacer(Modifier.height(2.dp))
                    Text(summary, color = Glass.InkDim, fontSize = 10.5.sp, maxLines = 2)
                }
                Spacer(Modifier.height(2.dp))
                Text(
                    timeText(r.optLong("finishedAt", 0L)) + " · " +
                        sizeText(r.optLong("doneBytes", 0L)) + " / " + sizeText(r.optLong("totalBytes", 0L)) +
                        " · " + stateText,
                    color = if (failed > 0) Glass.Danger else Glass.InkFaint,
                    fontSize = 10.sp,
                )
            }
        }
        if (records.size > 5) {
            Text(
                t("仅显示最近 5 条", "Showing latest 5"),
                color = Glass.InkFaint, fontSize = 9.5.sp, modifier = Modifier.padding(top = 2.dp),
            )
        }
    }
}

/** 成品类型徽标：样式与工坊卡片一致，覆盖视频/场景/网页/原格式等所有类型 */
@Composable
private fun OutputTypeBadge(type: String) {
    val label = when (type) {
        "video" -> t("视频", "Video")
        "scene" -> t("场景", "Scene")
        "web" -> t("网页", "Web")
        "raw" -> t("原格式", "Raw")
        "application" -> t("应用", "App")
        "preset" -> t("预设", "Preset")
        else -> t("壁纸", "Wallpaper")
    }
    val bg = when (type) {
        "video" -> Color(0xD9268C6E)
        "scene" -> Color(0xD9BF6A1E)
        "web" -> Color(0xD91F6FE0)
        "raw" -> Color(0xD9565F6B)
        "application", "preset" -> Color(0xD97A4FD1)
        else -> Color(0xA6000000)
    }
    Box(
        Modifier
            .padding(top = 1.dp)
            .clip(RoundedCornerShape(50))
            .background(bg)
            .padding(horizontal = 8.dp, vertical = 3.dp),
    ) {
        Text(label, color = Color(0xFFDDE1EA), fontSize = 9.sp, maxLines = 1)
    }
}

@Composable
private fun OutputCard(
    file: OutputFile,
    selecting: Boolean,
    selected: Boolean,
    onSelectToggle: () -> Unit,
    onImport: () -> Unit,
    onOpen: () -> Unit,
    onShare: () -> Unit,
    onOpenDetail: () -> Unit,
    onDelete: () -> Unit,
) {
    val clipboard = LocalClipboardManager.current
    val context = LocalContext.current
    Row(
        Modifier
            .fillMaxWidth()
            .miuixCard(20.dp)
            .clickable(enabled = selecting, onClick = onSelectToggle)
            .padding(14.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (selecting) {
            Box(
                Modifier
                    .size(22.dp)
                    .clip(CircleShape)
                    .background(if (selected) Glass.Blue else Color.Transparent)
                    .border(1.5.dp, if (selected) Glass.Blue else Color(0x59FFFFFF), CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                if (selected) Text("✓", color = Color.White, fontSize = 12.sp)
            }
            Spacer(Modifier.width(12.dp))
        }
        Column(Modifier.weight(1f)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top) {
                Row(
                    Modifier
                        .weight(1f)
                        .clip(RoundedCornerShape(8.dp))
                        .clickable(enabled = !selecting, onClick = onOpenDetail)
                        .padding(vertical = 1.dp),
                    verticalAlignment = Alignment.Top,
                ) {
                    Text(
                        file.name,
                        color = Glass.Ink,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    if (file.itemId.isNotBlank()) {
                        Spacer(Modifier.width(4.dp))
                        Text("›", color = Glass.Blue, fontSize = 16.sp, fontWeight = FontWeight.Bold)
                    }
                }
                Spacer(Modifier.width(8.dp))
                // 类型徽标固定在右上角，和工坊卡片同款（实底小胶囊 + 9sp 浅色字）；和文件名同一行排布，长文件名自动换行/省略
                OutputTypeBadge(file.type)
            }
            Spacer(Modifier.height(4.dp))
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    sizeText(file.size) + " · " + timeText(file.mtime),
                    color = Glass.InkFaint,
                    fontSize = 11.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (file.fromNear) GlassChip(t("来自附近设备","From nearby"))
                if (file.itemId.isNotBlank()) {
                    Text(
                        "ID ${file.itemId}",
                        color = Glass.Blue,
                        fontSize = 9.5.sp,
                        maxLines = 1,
                        modifier = Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .clickable(enabled = !selecting) {
                                clipboard.setText(AnnotatedString(file.itemId))
                                Toast.makeText(context, t("已复制 ID","ID copied"), Toast.LENGTH_SHORT).show()
                            }
                            .padding(horizontal = 2.dp, vertical = 1.dp),
                    )
                }
            }
            if (!selecting) {
                Spacer(Modifier.height(10.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.fillMaxWidth()) {
                    if (file.kind != "zip") {
                        GlassButton(t("导入","Import"), primary = true, onClick = onImport)
                    }
                    GlassButton(t("打开","Open"), onClick = onOpen)
                    GlassButton(t("分享","Share"), onClick = onShare)
                    Spacer(Modifier.weight(1f))
                    GlassButton(t("删除","Delete"), danger = true, onClick = onDelete)
                }
            }
        }
    }
}

private fun sizeText(bytes: Long): String = when {
    bytes <= 0 -> t("未知大小","Unknown size")
    bytes < 1024 * 1024 -> String.format(Locale.US, "%.0f KB", bytes / 1024.0)
    bytes < 1024L * 1024 * 1024 -> String.format(Locale.US, "%.1f MB", bytes / 1024.0 / 1024.0)
    else -> String.format(Locale.US, "%.2f GB", bytes / 1024.0 / 1024.0 / 1024.0)
}

private fun timeText(ms: Long): String =
    if (ms <= 0) "—" else SimpleDateFormat("MM-dd HH:mm", Locale.US).format(Date(ms))
