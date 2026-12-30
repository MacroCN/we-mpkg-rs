package com.wempkg.app.ui

import android.widget.Toast
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

data class LibraryItem(
    val itemId: String,
    val title: String,
    val type: String,
    val author: String,
    val preset: String,
    val bytes: Long,
    val completedAt: Long,
)

/**
 * 下载库：已下载完成的原始素材列表，独立于转换队列。
 * 可单选/多选后批量重转（走独立转换队列，直接复用本地原始资源，不重新下载），也可删除释放空间。
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun LibraryScreen(
    embedded: Boolean = false,
    onClose: (() -> Unit)? = null,
    // 嵌入弹窗时，打开详情前先收起弹窗，避免详情浮层被 Dialog 窗口盖住
    onBeforeOpenDetail: (() -> Unit)? = null,
) {
    var items by remember { mutableStateOf<List<LibraryItem>>(emptyList()) }
    var selected by remember { mutableStateOf<Set<String>>(emptySet()) }
    var loading by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var convertTarget by remember { mutableStateOf<List<LibraryItem>?>(null) }
    var deleteTarget by remember { mutableStateOf<List<LibraryItem>?>(null) }
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val gridState = rememberLazyGridState()
    if (!embedded) {
        TopBarScrollHider(gridState)
        LaunchedEffect(GlassBridge.scrollTopTick) { runCatching { gridState.animateScrollToItem(0) } }
    }

    suspend fun load() {
        try {
            val r = Api.getOk("/api/library")
            val arr = r.arrOf("items")
            items = if (arr == null) emptyList() else (0 until arr.length()).mapNotNull { i ->
                val o = arr.optJSONObject(i) ?: return@mapNotNull null
                val id = o.str("itemId")
                if (id.isBlank()) return@mapNotNull null
                LibraryItem(
                    itemId = id,
                    title = o.str("title").ifEmpty { "壁纸 $id" },
                    type = o.str("type"),
                    author = o.str("author"),
                    preset = o.str("preset"),
                    bytes = o.optLong("bytes", 0L),
                    completedAt = o.optLong("completedAt", 0L),
                )
            }
            selected = selected.filter { s -> items.any { it.itemId == s } }.toSet()
            error = null
        } catch (c: CancellationException) {
            throw c
        } catch (e: Exception) {
            error = e.message ?: t("读取下载库失败", "Failed to load library")
        } finally {
            loading = false
        }
    }

    LaunchedEffect(Unit) { load() }
    LaunchedEffect(GlassBridge.libraryRefreshTick) { if (GlassBridge.libraryRefreshTick > 0) load() }

    fun openDetail(it: LibraryItem) {
        scope.launch {
            val res = runCatchingCancellable { Api.get("/api/item?id=${it.itemId}") }.getOrNull()
            val full = res?.takeIf { r -> r.str("error").isEmpty() && r.str("id").isNotBlank() }?.toShopItem()
            // 先拿到详情再收起弹窗并打开详情浮层，避免弹窗关闭导致当前协程被取消
            onBeforeOpenDetail?.invoke()
            if (full != null) {
                openShopDetail(full, cache = full.preview.isNotBlank() || full.description.isNotBlank())
            } else {
                openShopDetail(
                    ShopItem(it.itemId, it.title, "", it.author, "", 0, 0L, emptyList(), it.author),
                    cache = false,
                )
            }
        }
    }

    fun doConvert(targets: List<LibraryItem>, preset: String, videoPreset: String, preserveAudio: Boolean, videoMagic: String) {
        if (busy || targets.isEmpty()) return
        busy = true
        scope.launch {
            try {
                val arr = JSONArray()
                targets.forEach { arr.put(it.itemId) }
                val body = JSONObject()
                    .put("items", arr)
                    .put("preset", preset)
                    .put("videoPreset", videoPreset)
                    .put("preserveAudio", preserveAudio)
                    .put("videoMagic", videoMagic)
                val r = Api.postOk("/api/library/convert", body)
                val okCount = r.optInt("queued", 0)
                val failed = r.arrOf("failed")?.length() ?: 0
                Toast.makeText(
                    context,
                    if (failed > 0) t("已加入转换队列 $okCount 项，$failed 项失败", "Queued $okCount, failed $failed")
                    else t("已加入转换队列 $okCount 项", "Queued $okCount conversion(s)"),
                    Toast.LENGTH_SHORT,
                ).show()
                selected = emptySet()
                convertTarget = null
                load()
                if (okCount > 0) GlassBridge.requestedTab = 2
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                Toast.makeText(context, e.message ?: t("提交重转失败", "Convert failed"), Toast.LENGTH_SHORT).show()
            } finally {
                busy = false
            }
        }
    }

    fun doDelete(targets: List<LibraryItem>) {
        if (busy || targets.isEmpty()) return
        busy = true
        scope.launch {
            var failed = 0
            var firstErr = ""
            for (it in targets) {
                try {
                    Api.postOk("/api/library/remove", JSONObject().put("itemId", it.itemId))
                    items = items.filter { x -> x.itemId != it.itemId }
                    selected = selected - it.itemId
                } catch (c: CancellationException) {
                    throw c
                } catch (e: Exception) {
                    failed++
                    if (firstErr.isEmpty()) firstErr = e.message ?: ""
                }
            }
            if (failed > 0) {
                Toast.makeText(
                    context,
                    t("有 $failed 项删除失败：$firstErr", "Failed to delete $failed: $firstErr"),
                    Toast.LENGTH_SHORT,
                ).show()
            }
            deleteTarget = null
            busy = false
            load()
        }
    }

    Column(Modifier.fillMaxSize()) {
        if (embedded) {
            Row(
                Modifier.fillMaxWidth().padding(start = 18.dp, end = 14.dp, top = 14.dp, bottom = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f)) {
                    Text(t("下载库", "Downloads"), color = Glass.Ink, fontSize = 20.sp, fontWeight = FontWeight.Bold)
                    Text(
                        t("${items.size} 项 · ${formatBytes(items.sumOf { it.bytes })}",
                          "${items.size} items · ${formatBytes(items.sumOf { it.bytes })}"),
                        color = Glass.InkFaint, fontSize = 11.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    )
                }
                if (items.isNotEmpty()) {
                    GlassButton(
                        if (selected.size == items.size) t("取消全选", "Clear") else t("全选", "All"),
                        compact = true,
                    ) {
                        selected = if (selected.size == items.size) emptySet() else items.map { it.itemId }.toSet()
                    }
                    Spacer(Modifier.width(6.dp))
                }
                GlassButton(t("刷新", "Refresh"), compact = true, enabled = !busy && !loading) {
                    loading = true
                    scope.launch { load() }
                }
                if (onClose != null) {
                    Spacer(Modifier.width(6.dp))
                    GlassButton(t("关闭", "Close"), compact = true) { onClose() }
                }
            }
        } else {
            CollapsingTopBar(GlassBridge.topBarVisible) {
                GlassHeader(
                    t("下载库", "Downloads"),
                    t("${items.size} 项 · ${formatBytes(items.sumOf { it.bytes })}",
                      "${items.size} items · ${formatBytes(items.sumOf { it.bytes })}"),
                ) {
                    if (items.isNotEmpty()) {
                        GlassButton(
                            if (selected.size == items.size) t("取消全选", "Clear") else t("全选", "All"),
                            compact = true,
                        ) {
                            selected = if (selected.size == items.size) emptySet() else items.map { it.itemId }.toSet()
                        }
                        Spacer(Modifier.width(6.dp))
                    }
                    GlassButton(t("刷新", "Refresh"), compact = true, enabled = !busy && !loading) {
                        loading = true
                        scope.launch { load() }
                    }
                }
            }
        }
        Box(Modifier.weight(1f)) {
            when {
                loading && items.isEmpty() -> GlassHint(t("正在读取下载库…", "Loading downloads…"), Modifier.padding(16.dp))
                error != null && items.isEmpty() -> GlassHint(error!!, Modifier.padding(16.dp)) {
                    GlassButton(t("重试", "Retry"), primary = true, compact = true) { loading = true; scope.launch { load() } }
                }
                items.isEmpty() -> GlassHint(
                    t("下载库还没有内容。完成一次工坊下载后，原始资源会自动保留在这里，可随时批量重新转换而无需重新下载。",
                      "Nothing downloaded yet. Completed Workshop downloads keep their raw assets here so you can reconvert them in batch without downloading again."),
                    Modifier.padding(16.dp),
                )
                else -> BoxWithConstraints(Modifier.fillMaxSize()) {
                    val fold = LocalFoldInfo.current
                    val columns = UiLayoutPolicy.listGridColumns(maxWidth.value, fold.hasVerticalHinge)
                    val gridGap = UiLayoutPolicy.gridGapDp(10.0f, fold.hasVerticalHinge, fold.hingeWidthDp).dp
                    LazyVerticalGrid(
                        columns = GridCells.Fixed(columns),
                        modifier = Modifier.fillMaxSize(),
                        state = gridState,
                        contentPadding = PaddingValues(
                            start = 16.dp, end = 16.dp, top = 4.dp,
                            bottom = if (embedded) {
                                if (selected.isNotEmpty()) 86.dp else 14.dp
                            } else if (selected.isNotEmpty()) 150.dp else if (GlassBridge.navVisible) 96.dp else 16.dp,
                        ),
                        horizontalArrangement = Arrangement.spacedBy(gridGap),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        items(items, key = { it.itemId }) { it ->
                            val isSel = it.itemId in selected
                            LibraryCard(
                                item = it,
                                selected = isSel,
                                busy = busy,
                                onToggleSelect = {
                                    selected = if (isSel) selected - it.itemId else selected + it.itemId
                                },
                                onOpen = { openDetail(it) },
                                onConvert = { convertTarget = listOf(it) },
                                onDelete = { deleteTarget = listOf(it) },
                            )
                        }
                    }
                }
            }
        }
    }

    // 多选操作条：悬浮在内容底部（导航栏上方）
    if (selected.isNotEmpty() && items.isNotEmpty()) {
        Box(
            Modifier
                .fillMaxSize()
                .padding(start = 16.dp, end = 16.dp, bottom = if (!embedded && GlassBridge.navVisible) 92.dp else 14.dp),
            contentAlignment = Alignment.BottomCenter,
        ) {
            Row(
                Modifier.fillMaxWidth().miuixCard(20.dp).padding(10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    t("已选 ${selected.size} 项", "${selected.size} selected"),
                    color = Glass.InkDim, fontSize = 12.sp, fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.weight(1f),
                )
                GlassButton(t("批量重转", "Reconvert"), primary = true, compact = true, enabled = !busy) {
                    convertTarget = items.filter { it.itemId in selected }
                }
                GlassButton(t("删除", "Delete"), danger = true, compact = true, enabled = !busy) {
                    deleteTarget = items.filter { it.itemId in selected }
                }
            }
        }
    }

    convertTarget?.let { targets ->
        val first = targets.firstOrNull()
        LibraryConvertDialog(
            title = if (targets.size > 1) t("批量重转 ${targets.size} 项", "Reconvert ${targets.size} items")
            else t("重新转换", "Reconvert") + " · " + (first?.title ?: ""),
            initialPreset = first?.preset?.takeIf { it in listOf("high", "balanced", "smooth", "original") } ?: "high",
            busy = busy,
            onDismiss = { if (!busy) convertTarget = null },
            onConfirm = { preset, videoPreset, preserveAudio, videoMagic ->
                doConvert(targets, preset, videoPreset, preserveAudio, videoMagic)
            },
        )
    }

    deleteTarget?.let { targets ->
        AlertDialog(
            onDismissRequest = { if (!busy) deleteTarget = null },
            containerColor = Glass.cardHigh,
            title = { Text(t("从下载库删除？", "Delete from downloads?"), color = Glass.Ink) },
            text = {
                Text(
                    if (targets.size == 1) t("将删除「${targets.first().title}」的原始资源和缓存，之后需要重新下载才能再次转换。成品 mpkg 不受影响。",
                        "The raw assets and cache for \"${targets.first().title}\" will be removed; you'll need to download again to reconvert. Existing mpkg outputs are untouched.")
                    else t("将删除选中的 ${targets.size} 条下载库记录及其原始资源，之后需要重新下载。成品 mpkg 不受影响。",
                        "Selected ${targets.size} entries and their raw assets will be removed. Existing mpkg outputs are untouched."),
                    color = Glass.InkDim,
                )
            },
            confirmButton = {
                TextButton(enabled = !busy, onClick = { doDelete(targets) }) {
                    Text(if (busy) t("删除中…", "Deleting…") else t("删除", "Delete"), color = Glass.Danger)
                }
            },
            dismissButton = {
                TextButton(enabled = !busy, onClick = { deleteTarget = null }) { Text(t("取消", "Cancel"), color = Glass.InkDim) }
            },
        )
    }
}

@Composable
private fun LibraryCard(
    item: LibraryItem,
    selected: Boolean,
    busy: Boolean,
    onToggleSelect: () -> Unit,
    onOpen: () -> Unit,
    onConvert: () -> Unit,
    onDelete: () -> Unit,
) {
    Column(Modifier.fillMaxWidth().miuixCard(20.dp).padding(12.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(
                Modifier
                    .size(22.dp)
                    .clip(RoundedCornerShape(7.dp))
                    .background(if (selected) Glass.Blue else Glass.chipSolid)
                    .clickable(enabled = !busy, onClick = onToggleSelect),
                contentAlignment = Alignment.Center,
            ) {
                if (selected) Text("✓", color = Glass.OnAccent, fontSize = 14.sp, fontWeight = FontWeight.Bold)
            }
            Spacer(Modifier.width(8.dp))
            Column(Modifier.weight(1f).clickable(onClick = onOpen)) {
                Text(
                    item.title,
                    color = Glass.Ink, fontSize = 14.sp, fontWeight = FontWeight.SemiBold,
                    maxLines = 2, overflow = TextOverflow.Ellipsis,
                )
                Spacer(Modifier.height(3.dp))
                Text(
                    buildString {
                        append("ID ").append(item.itemId)
                        if (item.type.isNotBlank()) append(" · ").append(item.type)
                        if (item.author.isNotBlank()) append(" · ").append(item.author)
                        append(" · ").append(formatBytes(item.bytes))
                    },
                    color = Glass.InkFaint, fontSize = 10.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
                )
                if (item.completedAt > 0) {
                    Spacer(Modifier.height(2.dp))
                    Text(
                        t("下载于 ", "Downloaded ") + SimpleDateFormat("MM-dd HH:mm", Locale.US).format(Date(item.completedAt)),
                        color = Glass.InkFaint, fontSize = 10.sp, maxLines = 1,
                    )
                }
            }
        }
        Spacer(Modifier.height(8.dp))
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            GlassButton(t("重新转换", "Reconvert"), primary = true, compact = true, enabled = !busy) { onConvert() }
            Spacer(Modifier.weight(1f))
            GlassButton(t("删除", "Delete"), danger = true, compact = true, enabled = !busy) { onDelete() }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun LibraryConvertDialog(
    title: String,
    initialPreset: String,
    busy: Boolean,
    onDismiss: () -> Unit,
    onConfirm: (String, String, Boolean, String) -> Unit,
) {
    var preset by remember { mutableStateOf(initialPreset) }
    var videoPreset by remember { mutableStateOf("") }
    var preserveAudio by remember { mutableStateOf(false) }
    var videoMagic by remember { mutableStateOf("0020") }
    AlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        containerColor = Glass.cardHigh,
        title = { Text(title, color = Glass.Ink, maxLines = 2, overflow = TextOverflow.Ellipsis) },
        text = {
            Column {
                Text(t("画质档位", "Quality"), color = Glass.InkFaint, fontSize = 11.sp)
                Spacer(Modifier.height(6.dp))
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    listOf("smooth" to t("流畅", "Smooth"), "balanced" to t("均衡", "Balanced"), "high" to t("高画质", "High"), "original" to t("原始", "Original")).forEach { (k, label) ->
                        GlassChoiceChip(label, preset == k, dense = true) { preset = k }
                    }
                }
                Spacer(Modifier.height(10.dp))
                Text(t("视频画质", "Video quality"), color = Glass.InkFaint, fontSize = 11.sp)
                Spacer(Modifier.height(6.dp))
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    listOf("" to t("跟随屏幕", "Auto"), "smooth" to "1080p", "balanced" to "1440p", "high" to "2160p").forEach { (k, label) ->
                        GlassChoiceChip(label, videoPreset == k, dense = true) { videoPreset = k }
                    }
                }
                Spacer(Modifier.height(10.dp))
                Text(t("壁纸音频", "Audio"), color = Glass.InkFaint, fontSize = 11.sp)
                Spacer(Modifier.height(6.dp))
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    GlassChoiceChip(t("剥离音频", "Strip"), !preserveAudio, dense = true) { preserveAudio = false }
                    GlassChoiceChip(t("保留音频", "Keep"), preserveAudio, dense = true) { preserveAudio = true }
                }
                Spacer(Modifier.height(10.dp))
                Text(t("视频兼容模式", "Video compat"), color = Glass.InkFaint, fontSize = 11.sp)
                Spacer(Modifier.height(6.dp))
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    GlassChoiceChip("v0020", videoMagic == "0020", dense = true) { videoMagic = "0020" }
                    GlassChoiceChip("v0014", videoMagic == "0014", dense = true) { videoMagic = "0014" }
                }
                Spacer(Modifier.height(6.dp))
                Text(
                    t("重转直接复用下载库里的原始资源，不会重新下载。", "Reconversion reuses the downloaded raw assets — no re-download."),
                    color = Glass.InkFaint, fontSize = 10.5.sp, lineHeight = 15.sp,
                )
            }
        },
        confirmButton = {
            TextButton(enabled = !busy, onClick = { onConfirm(preset, videoPreset, preserveAudio, videoMagic) }) {
                Text(if (busy) t("提交中…", "Submitting…") else t("开始转换", "Convert"), color = Glass.Blue)
            }
        },
        dismissButton = {
            TextButton(enabled = !busy, onClick = onDismiss) { Text(t("取消", "Cancel"), color = Glass.InkDim) }
        },
    )
}
