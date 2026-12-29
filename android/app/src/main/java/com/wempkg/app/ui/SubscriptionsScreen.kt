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
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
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
    var error by remember { mutableStateOf<String?>(null) }
    var syncBusy by remember { mutableStateOf(false) }
    var exportBusy by remember { mutableStateOf(false) }
    var removing by remember { mutableStateOf<String?>(null) }
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val listState = rememberLazyListState()
    TopBarScrollHider(listState)
    LaunchedEffect(GlassBridge.scrollTopTick) {
        runCatching { listState.animateScrollToItem(0) }
    }

    suspend fun load() {
        try {
            val r = Api.getOk("/api/subscriptions")
            val arr = r.arrOf("items")
            items = if (arr == null) emptyList() else (0 until arr.length()).mapNotNull { i ->
                arr.optJSONObject(i)?.takeIf { it.str("id").isNotBlank() }?.toShopItem()
            }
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

    fun downloadOne(item: ShopItem) {
        if (BrowseStore.needLogin) {
            Toast.makeText(context, t("先登录 Steam 再下载", "Sign in to Steam first"), Toast.LENGTH_SHORT).show()
            GlassBridge.requestedTab = 5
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

    Column(Modifier.fillMaxSize()) {
        AnimatedVisibility(
            visible = GlassBridge.topBarVisible,
            enter = fadeIn() + slideInVertically { -it },
            exit = fadeOut() + slideOutVertically { -it },
        ) {
            GlassHeader(
                t("订阅", "Subscriptions"),
                t("共 ${items.size} 项 · 仅保存在本机", "${items.size} saved locally"),
            ) {
                GlassButton(t("导入账号", "Import"), compact = true, enabled = !syncBusy) { syncAccount() }
                Spacer(Modifier.width(6.dp))
                GlassButton(t("导出 JSON", "Export JSON"), compact = true, enabled = !exportBusy && items.isNotEmpty()) { exportJson() }
            }
        }
        Box(Modifier.weight(1f)) {
            when {
                loading && items.isEmpty() -> GlassHint(t("正在读取本地订阅…", "Loading subscriptions…"), Modifier.padding(16.dp))
                error != null && items.isEmpty() -> GlassHint(error!!, Modifier.padding(16.dp)) {
                    GlassButton(t("重试", "Retry"), primary = true, compact = true) { loading = true; scope.launch { load() } }
                }
                items.isEmpty() -> GlassHint(
                    t("还没有本地订阅。登录账号后可点右上角「导入账号」读取账号里已订阅的工坊条目；订阅只保存在本机，不会上传。",
                      "No local subscriptions yet. Sign in and tap Import to copy your account's Workshop subscriptions here; they stay on this device."),
                    Modifier.padding(16.dp),
                ) {
                    GlassButton(t("导入账号订阅", "Import account subscriptions"), primary = true, compact = true, enabled = !syncBusy) { syncAccount() }
                }
                else -> LazyColumn(
                    Modifier.fillMaxSize(),
                    state = listState,
                    contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 4.dp, bottom = if (GlassBridge.navVisible) 96.dp else 16.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    items(items, key = { it.id }) { item ->
                        SubscriptionCard(
                            item = item,
                            removing = removing == item.id,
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

@Composable
private fun SubscriptionCard(
    item: ShopItem,
    removing: Boolean,
    onOpen: () -> Unit,
    onDownload: () -> Unit,
    onRemove: () -> Unit,
) {
    Column(Modifier.fillMaxWidth().miuixCard(20.dp).padding(10.dp)) {
        Row(Modifier.fillMaxWidth().clickable(onClick = onOpen), verticalAlignment = Alignment.CenterVertically) {
            Box(
                Modifier
                    .width(124.dp)
                    .height(78.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .background(Glass.chipSolid),
            ) {
                AsyncImage(
                    model = item.preview,
                    contentDescription = null,
                    contentScale = ContentScale.Crop,
                    modifier = Modifier.fillMaxSize(),
                )
            }
            Spacer(Modifier.width(10.dp))
            Column(Modifier.weight(1f)) {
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
                        if (item.author.isNotBlank()) append(item.author).append(" · ")
                        append(formatBytes(item.fileSize))
                        if (item.subscriptions > 0) append(" · ").append(t("订阅 ${item.subscriptions}", "subs ${item.subscriptions}"))
                    },
                    color = Glass.InkFaint,
                    fontSize = 11.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        Spacer(Modifier.height(8.dp))
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            GlassButton(t("下载", "Download"), primary = true, compact = true) { onDownload() }
            Spacer(Modifier.weight(1f))
            GlassButton(t("移除", "Remove"), danger = true, compact = true, enabled = !removing) { onRemove() }
        }
    }
}

