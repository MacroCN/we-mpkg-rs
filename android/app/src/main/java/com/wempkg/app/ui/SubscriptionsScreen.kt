package com.wempkg.app.ui

import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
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
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil3.compose.AsyncImage
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.json.JSONObject

/**
 * 我的订阅：只保存在本机（不上传 Steam 账号），支持从当前登录账号导入、本地移除与导出 JSON。
 * 列表条目与工坊详情共用 ShopItem / 详情浮层。
 */
@Composable
fun SubscriptionsScreen() {
    var items by remember { mutableStateOf<List<ShopItem>>(emptyList()) }
    var loading by remember { mutableStateOf(true) }
    var refreshing by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var syncBusy by remember { mutableStateOf(false) }
    var backupBusy by remember { mutableStateOf(false) }
    var exportBusy by remember { mutableStateOf(false) }
    var importDialogOpen by remember { mutableStateOf(false) }
    var accountName by remember { mutableStateOf("") }
    var hasAccountToken by remember { mutableStateOf<Boolean?>(null) }
    var removing by remember { mutableStateOf<String?>(null) }
    var selecting by remember { mutableStateOf(false) }
    var selected by remember { mutableStateOf<Set<String>>(emptySet()) }
    var batchBusy by remember { mutableStateOf(false) }
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val gridState = rememberLazyGridState()
    TopBarScrollHider(gridState)
    LaunchedEffect(GlassBridge.scrollTopTick) {
        runCatching { gridState.animateScrollToItem(0) }
    }

    suspend fun load() {
        try {
            val r = Api.getOk("/api/subscriptions")
            val arr = r.arrOf("items")
            items = if (arr == null) emptyList() else (0 until arr.length()).mapNotNull { i ->
                arr.optJSONObject(i)?.takeIf { it.str("id").isNotBlank() }?.toShopItem()
            }
            val alive = items.map { it.id }.toSet()
            selected = selected.filter { it in alive }.toSet()
            error = null
        } catch (c: CancellationException) {
            throw c
        } catch (e: Exception) {
            error = e.message ?: t("读取订阅失败", "Failed to load subscriptions")
        } finally {
            loading = false
        }
    }

    LaunchedEffect(Unit) { load() }
    LaunchedEffect(GlassBridge.subsRefreshTick) { if (GlassBridge.subsRefreshTick > 0) load() }

    fun refresh() {
        if (refreshing) return
        refreshing = true
        scope.launch {
            try {
                load()
                error?.let { if (items.isNotEmpty()) Toast.makeText(context, it, Toast.LENGTH_LONG).show() }
            } finally {
                refreshing = false
            }
        }
    }
    LaunchedEffect(importDialogOpen) {
        if (!importDialogOpen) return@LaunchedEffect
        val r = runCatchingCancellable { Api.get("/api/login/status") }.getOrNull()
        if (r != null) {
            hasAccountToken = r.optBoolean("hasToken", false)
            accountName = r.str("accountName")
        }
    }

    DisposableEffect(Unit) {
        Native.onSubsBackupPick = { path, err ->
            if (err != null) {
                backupBusy = false
                Toast.makeText(context, err, Toast.LENGTH_LONG).show()
            } else if (path == null) {
                backupBusy = false
            } else {
                scope.launch {
                    try {
                        val r = Api.postOk(
                            "/api/subscriptions/import-file",
                            JSONObject().put("path", path).put("mode", "merge"),
                        )
                        val fetched = r.optInt("backupItems", 0)
                        val added = r.optInt("added", 0)
                        val updated = r.optInt("updated", 0)
                        Toast.makeText(
                            context,
                            t("已从备份导入：读取 $fetched 条，新增 $added 条，更新 $updated 条",
                              "Imported backup: read $fetched, added $added, updated $updated"),
                            Toast.LENGTH_SHORT,
                        ).show()
                        load()
                    } catch (c: CancellationException) {
                        throw c
                    } catch (e: Exception) {
                        Toast.makeText(context, e.message ?: t("导入备份失败", "Backup import failed"), Toast.LENGTH_LONG).show()
                    } finally {
                        backupBusy = false
                    }
                }
            }
        }
        onDispose {
            Native.onSubsBackupPick = null
        }
    }

    fun pickBackupFile() {
        if (backupBusy || syncBusy) return
        val host = Native.get()
        if (host == null) {
            Toast.makeText(context, t("当前环境不支持系统文件选择", "System file picker is not available here"), Toast.LENGTH_SHORT).show()
            return
        }
        backupBusy = true
        host.pickSubsBackupFile()
    }

    fun syncAccount() {
        if (syncBusy) return
        syncBusy = true
        scope.launch {
            try {
                val r = Api.postOk("/api/subscriptions/sync", JSONObject().put("mode", "merge"))
                val added = r.optInt("added", 0)
                val fetched = r.optInt("fetched", 0)
                Toast.makeText(
                    context,
                    t("已从账号读取 $fetched 条，新增 $added 条", "Read $fetched from account, added $added"),
                    Toast.LENGTH_SHORT,
                ).show()
                load()
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                Toast.makeText(context, e.message ?: t("导入账号订阅失败", "Import failed"), Toast.LENGTH_SHORT).show()
            } finally {
                syncBusy = false
            }
        }
    }

    fun exportJson() {
        if (exportBusy) return
        exportBusy = true
        scope.launch {
            try {
                val r = Api.postOk("/api/subscriptions/export", JSONObject())
                val path = r.str("path")
                val name = r.str("name").ifEmpty { "subscriptions.json" }
                val opened = if (path.isNotBlank()) Native.get()?.openFile(path) else null
                Toast.makeText(
                    context,
                    opened?.takeIf { !it.startsWith("✘") } ?: t("已导出 $name", "Exported $name"),
                    Toast.LENGTH_SHORT,
                ).show()
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                Toast.makeText(context, e.message ?: t("导出失败", "Export failed"), Toast.LENGTH_SHORT).show()
            } finally {
                exportBusy = false
            }
        }
    }

    fun removeOne(item: ShopItem) {
        if (removing != null) return
        removing = item.id
        scope.launch {
            try {
                Api.postOk("/api/subscriptions/remove", JSONObject().put("ids", org.json.JSONArray().put(item.id)))
                items = items.filter { it.id != item.id }
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                Toast.makeText(context, e.message ?: t("移除失败", "Remove failed"), Toast.LENGTH_SHORT).show()
            } finally {
                removing = null
            }
        }
    }

    fun removeSelected() {
        if (selected.isEmpty() || batchBusy || removing != null) return
        val ids = selected.toList()
        batchBusy = true
        scope.launch {
            try {
                val arr = org.json.JSONArray()
                ids.forEach { arr.put(it) }
                val r = Api.postOk("/api/subscriptions/remove", JSONObject().put("ids", arr))
                val removed = r.optInt("removed", ids.size)
                val gone = ids.toSet()
                items = items.filter { it.id !in gone }
                selected = emptySet()
                selecting = false
                Toast.makeText(
                    context,
                    t("已取消订阅 $removed 项", "Unsubscribed $removed item(s)"),
                    Toast.LENGTH_SHORT,
                ).show()
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                Toast.makeText(context, e.message ?: t("批量取消失败", "Batch unsubscribe failed"), Toast.LENGTH_SHORT).show()
            } finally {
                batchBusy = false
            }
        }
    }

    fun downloadOne(item: ShopItem) {
        if (BrowseStore.needLogin) {
            Toast.makeText(context, t("先登录 Steam 再下载", "Sign in to Steam first"), Toast.LENGTH_SHORT).show()
            GlassBridge.requestedTab = 4
            return
        }
        scope.launch {
            try {
                val body = JSONObject()
                    .put("id", item.id)
                    .put("title", item.title)
                    .put("raw", false)
                    .put("preset", "high")
                    .put("preserveAudio", false)
                val r = Api.postOk("/api/jobs", body)
                if (r.str("jobId").isNotEmpty()) {
                    Toast.makeText(context, t("已加入下载队列", "Queued"), Toast.LENGTH_SHORT).show()
                }
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                Toast.makeText(context, e.message ?: t("提交失败", "Submit failed"), Toast.LENGTH_SHORT).show()
            }
        }
    }

    val batchBarOwner = remember { Any() }
    BindBatchBar(
        owner = batchBarOwner,
        page = 1,
        visible = selecting && items.isNotEmpty(),
        selectedCount = selected.size,
    ) {
        GlassButton(
            if (selected.size == items.size) t("取消全选", "Clear") else t("全选", "All"),
            compact = true,
            enabled = !batchBusy,
        ) {
            selected = if (selected.size == items.size) emptySet() else items.map { it.id }.toSet()
        }
        GlassButton(
            t("取消订阅", "Unsubscribe"),
            danger = true,
            compact = true,
            enabled = selected.isNotEmpty() && !batchBusy,
        ) { removeSelected() }
    }

    BindBatchBack(owner = batchBarOwner, page = 1, enabled = selecting) {
        selecting = false
        selected = emptySet()
    }

    BackHandler(enabled = selecting) {
        selecting = false
        selected = emptySet()
    }

    Box(Modifier.fillMaxSize()) {
    Column(Modifier.fillMaxSize()) {
        CollapsingTopBar(GlassBridge.topBarVisible) {
            GlassHeader(
                t("订阅", "Subscriptions"),
                t("${items.size} 项 · 仅本机", "${items.size} · local only"),
            ) {
                if (selecting) {
                    GlassButton(t("完成", "Done"), compact = true, enabled = !batchBusy) {
                        selecting = false
                        selected = emptySet()
                    }
                } else {
                    GlassButton(t("导入", "Import"), compact = true, enabled = !syncBusy && !backupBusy) { importDialogOpen = true }
                    Spacer(Modifier.width(6.dp))
                    GlassButton(t("导出", "Export"), compact = true, enabled = !exportBusy && items.isNotEmpty()) { exportJson() }
                }
            }
        }
        AppPullToRefreshBox(
            page = 1,
            isRefreshing = refreshing,
            onRefresh = { refresh() },
            modifier = Modifier.weight(1f),
        ) {
            when {
                loading && items.isEmpty() -> PullRefreshScrollColumn {
                    GlassHint(t("正在读取本地订阅…", "Loading subscriptions…"), Modifier.padding(16.dp))
                }
                error != null && items.isEmpty() -> PullRefreshScrollColumn {
                    GlassHint(error!!, Modifier.padding(16.dp)) {
                        GlassButton(t("重试", "Retry"), primary = true, compact = true) { loading = true; scope.launch { load() } }
                    }
                }
                items.isEmpty() -> PullRefreshScrollColumn {
                    GlassHint(
                        t("还没有本地订阅。点右上角「导入」可从 Steam 账号或 JSON 备份文件导入订阅；订阅只保存在本机，不会上传。",
                          "No local subscriptions yet. Tap Import to load subscriptions from your Steam account or a JSON backup; they stay on this device."),
                        Modifier.padding(16.dp),
                    ) {
                        GlassButton(t("导入订阅", "Import subscriptions"), primary = true, compact = true, enabled = !syncBusy && !backupBusy) { importDialogOpen = true }
                    }
                }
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
                            bottom = if (selecting) 156.dp else if (GlassBridge.navVisible) 96.dp else 16.dp,
                        ),
                        horizontalArrangement = Arrangement.spacedBy(gridGap),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        items(items, key = { it.id }) { item ->
                            SubscriptionCard(
                                item = item,
                                removing = removing == item.id,
                                selecting = selecting,
                                selected = item.id in selected,
                                onToggleSelect = {
                                    selected = if (item.id in selected) selected - item.id else selected + item.id
                                },
                                onLongPress = {
                                    if (!selecting) {
                                        selecting = true
                                        selected = setOf(item.id)
                                    } else {
                                        selected = if (item.id in selected) selected - item.id else selected + item.id
                                    }
                                },
                                onOpen = { openShopDetail(item, cache = false) },
                                onDownload = { downloadOne(item) },
                                onRemove = { removeOne(item) },
                            )
                        }
                    }
                }
            }
        }
    }
    }

    if (importDialogOpen) {
        AlertDialog(
            onDismissRequest = { if (!syncBusy && !backupBusy) importDialogOpen = false },
            containerColor = Glass.cardHigh,
            title = { Text(t("导入订阅", "Import subscriptions"), color = Glass.Ink) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(
                        t("选择导入来源，导入的订阅会按工坊 ID 去重合并到本机。",
                          "Choose a source. Imported subscriptions are merged by Workshop ID."),
                        color = Glass.InkDim, fontSize = 12.sp, lineHeight = 18.sp,
                    )
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .miuixCard(16.dp)
                            .clickable(enabled = !syncBusy && !backupBusy) {
                                importDialogOpen = false
                                if (hasAccountToken == false) {
                                    Toast.makeText(
                                        context,
                                        t("先登录 Steam 再导入订阅", "Sign in to Steam before importing subscriptions"),
                                        Toast.LENGTH_SHORT,
                                    ).show()
                                    GlassBridge.requestedTab = 4
                                } else {
                                    syncAccount()
                                }
                            }
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalArrangement = Arrangement.spacedBy(3.dp),
                    ) {
                        Text(t("从 Steam 账号导入", "From Steam account"), color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                        Text(
                            if (hasAccountToken == false) {
                                t("尚未登录 Steam，点击后前往设置页登录", "Not signed in; opens Settings to sign in")
                            } else if (accountName.isNotBlank()) {
                                t("读取账号 $accountName 已订阅的工坊条目", "Read Workshop subscriptions from $accountName")
                            } else {
                                t("读取当前登录账号已订阅的工坊条目", "Read Workshop subscriptions from the signed-in account")
                            },
                            color = Glass.InkFaint, fontSize = 11.sp, lineHeight = 16.sp,
                        )
                    }
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .miuixCard(16.dp)
                            .clickable(enabled = !syncBusy && !backupBusy) {
                                importDialogOpen = false
                                pickBackupFile()
                            }
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalArrangement = Arrangement.spacedBy(3.dp),
                    ) {
                        Text(t("从 JSON 备份文件导入", "From JSON backup file"), color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                        Text(
                            t("选择本应用导出的 subscriptions-*.json 备份文件", "Choose a subscriptions-*.json backup exported by this app"),
                            color = Glass.InkFaint, fontSize = 11.sp, lineHeight = 16.sp,
                        )
                    }
                }
            },
            confirmButton = {},
            dismissButton = {
                TextButton(
                    enabled = !syncBusy && !backupBusy,
                    onClick = { importDialogOpen = false },
                ) { Text(t("取消", "Cancel"), color = Glass.InkDim) }
            },
        )
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun SubscriptionCard(
    item: ShopItem,
    removing: Boolean,
    selecting: Boolean,
    selected: Boolean,
    onToggleSelect: () -> Unit,
    onLongPress: () -> Unit,
    onOpen: () -> Unit,
    onDownload: () -> Unit,
    onRemove: () -> Unit,
) {
    // 卡片固定高度保证列表整齐；缩略图跟随卡片高度；长按卡片进入批量选择
    Row(
        Modifier
            .fillMaxWidth()
            .height(132.dp)
            .miuixCard(20.dp)
            .combinedClickable(
                onClick = { if (selecting) onToggleSelect() else onOpen() },
                onLongClick = { if (selecting) onToggleSelect() else onLongPress() },
            )
            .padding(10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            Modifier
                .width(156.dp)
                .fillMaxHeight()
                .clip(RoundedCornerShape(12.dp))
                .background(Glass.chipSolid),
        ) {
            AsyncImage(
                model = rememberFeedImageModel(item.preview, 156),
                contentDescription = null,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize(),
            )
            if (selecting) {
                Box(
                    Modifier
                        .align(Alignment.TopStart)
                        .padding(6.dp)
                        .size(22.dp)
                        .clip(RoundedCornerShape(7.dp))
                        .background(if (selected) Glass.Blue else Glass.chipSolid),
                    contentAlignment = Alignment.Center,
                ) {
                    if (selected) Text("✓", color = Glass.OnAccent, fontSize = 14.sp, fontWeight = FontWeight.Bold)
                }
            }
        }
        Spacer(Modifier.width(10.dp))
        Column(
            Modifier.weight(1f).fillMaxHeight(),
            verticalArrangement = Arrangement.SpaceBetween,
        ) {
            Column(Modifier.fillMaxWidth()) {
                Text(
                    item.title,
                    color = Glass.Ink,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                Spacer(Modifier.height(4.dp))
                Text(
                    buildString {
                        append(formatBytes(item.fileSize))
                        if (item.subscriptions > 0) append(" · ").append(t("订阅 ${item.subscriptions}", "subs ${item.subscriptions}"))
                    },
                    color = Glass.InkFaint,
                    fontSize = 11.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (!selecting) {
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    GlassButton(t("下载", "Download"), primary = true, compact = true) { onDownload() }
                    Spacer(Modifier.weight(1f))
                    GlassButton(t("取消订阅", "Unsubscribe"), danger = true, compact = true, enabled = !removing) { onRemove() }
                }
            }
        }
    }
}
