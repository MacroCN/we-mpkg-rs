package com.wempkg.app.ui

import android.content.Intent
import android.net.Uri
import android.widget.Toast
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
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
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
import kotlinx.coroutines.launch
import org.json.JSONObject

/** 作者主页与作品列表（只读）：Steam 公开资料 + 该作者的创意工坊作品分页 */
@Composable
fun AuthorScreen(
    steamId: String,
    onClose: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var page by remember(steamId) { mutableStateOf(1) }
    var profile by remember(steamId) { mutableStateOf<JSONObject?>(null) }
    var items by remember(steamId) { mutableStateOf<List<ShopItem>>(emptyList()) }
    var total by remember(steamId) { mutableStateOf(0) }
    var hasMore by remember(steamId) { mutableStateOf(false) }
    var loading by remember(steamId) { mutableStateOf(true) }
    var error by remember(steamId) { mutableStateOf<String?>(null) }
    var reload by remember(steamId) { mutableStateOf(0) }
    // 作者作品详情在当前作者页内部弹出：关闭后仍停留在作者主页，保留已加载分页与滚动位置
    var selectedWork by remember(steamId) { mutableStateOf<ShopItem?>(null) }
    val listState = rememberLazyListState()

    LaunchedEffect(steamId, page, reload) {
        loading = true
        error = null
        try {
            val r = Api.get("/api/author?id=$steamId&page=$page")
            val err = r.str("error")
            if (err.isNotEmpty()) {
                error = err
            } else {
                profile = r.objOf("profile")
                val arr = parseJsonObjects(r.arrOf("items"))
                items = arr.mapNotNull { o ->
                    runCatching { o.toShopItem() }.getOrNull()?.takeIf { it.id.isNotBlank() }
                }
                total = r.intOf("total")
                hasMore = r.optBoolean("hasMore", false)
            }
        } catch (c: kotlinx.coroutines.CancellationException) {
            throw c
        } catch (e: Exception) {
            error = e.message ?: t("读取作者主页失败", "Failed to load author page")
        } finally {
            loading = false
        }
    }
    LaunchedEffect(page) { runCatching { listState.animateScrollToItem(0) } }

    Box(Modifier.fillMaxSize().background(Glass.Bg0)) {
        Column(Modifier.fillMaxSize()) {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 10.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                GlassButton(t("返回", "Back"), compact = true) { onClose() }
                Text(
                    t("作者主页", "Author"),
                    color = Glass.Ink,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.weight(1f),
                )
                GlassButton(t("刷新", "Refresh"), compact = true, enabled = !loading) { reload++ }
            }

            val p = profile
            Column(Modifier.fillMaxWidth().padding(horizontal = 14.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    val avatar = p?.str("avatar").orEmpty()
                    if (avatar.startsWith("http://") || avatar.startsWith("https://")) {
                        AsyncImage(
                            model = avatar,
                            contentDescription = null,
                            contentScale = ContentScale.Crop,
                            modifier = Modifier.size(44.dp).clip(CircleShape).background(Glass.cardHigh),
                        )
                    }
                    Spacer(Modifier.width(10.dp))
                    Column(Modifier.weight(1f)) {
                        Text(
                            p?.str("name").orEmpty().ifEmpty { t("Steam 用户 $steamId", "Steam user $steamId") },
                            color = Glass.Ink,
                            fontSize = 15.sp,
                            fontWeight = FontWeight.Bold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        val stateText = p?.str("onlineState").orEmpty()
                        Text(
                            (if (stateText.isNotBlank()) stateText + " · " else "") +
                                t("作品 $total 个 · 第 $page 页", "$total items · page $page"),
                            color = Glass.InkFaint,
                            fontSize = 11.sp,
                        )
                    }
                    GlassButton(t("Steam 主页", "Profile"), compact = true) {
                        val url = p?.str("profileUrl").orEmpty().ifEmpty { "https://steamcommunity.com/profiles/$steamId/" }
                        runCatching {
                            context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                        }
                    }
                }
                val summary = p?.str("summary").orEmpty()
                if (summary.isNotBlank()) {
                    Spacer(Modifier.height(6.dp))
                    Text(summary, color = Glass.InkDim, fontSize = 11.5.sp, lineHeight = 17.sp, maxLines = 4, overflow = TextOverflow.Ellipsis)
                }
                Spacer(Modifier.height(8.dp))
            }

            when {
                loading && items.isEmpty() -> GlassHint(t("读取中…", "Loading…"), Modifier.padding(16.dp))
                error != null && items.isEmpty() -> GlassHint(error!!, Modifier.padding(16.dp)) {
                    GlassButton(t("重试", "Retry"), primary = true) { reload++ }
                }
                items.isEmpty() -> GlassHint(t("该作者还没有公开作品", "No public items yet"), Modifier.padding(16.dp))
                else -> LazyColumn(
                    state = listState,
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(start = 14.dp, end = 14.dp, top = 4.dp, bottom = 20.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (error != null) {
                        item(key = "author-err") {
                            Text("✘ $error", color = Glass.Danger, fontSize = 11.5.sp)
                        }
                    }
                    items(items, key = { it.id }) { work ->
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(14.dp))
                                .background(Glass.card)
                                .clickable {
                                    selectedWork = if (work.creator.isBlank()) work.copy(creator = steamId) else work
                                }
                                .padding(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            AsyncImage(
                                model = rememberFeedImageModel(work.preview, 84),
                                contentDescription = null,
                                contentScale = ContentScale.Crop,
                                modifier = Modifier.size(width = 84.dp, height = 52.dp).clip(RoundedCornerShape(9.dp)).background(Glass.cardHigh),
                            )
                            Spacer(Modifier.width(10.dp))
                            Column(Modifier.weight(1f)) {
                                Text(
                                    work.title,
                                    color = Glass.Ink,
                                    fontSize = 12.5.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Spacer(Modifier.height(3.dp))
                                Text(
                                    t("订阅 ${work.subscriptions} · ${formatBytes(work.fileSize)}", "Subs ${work.subscriptions} · ${formatBytes(work.fileSize)}"),
                                    color = Glass.InkFaint,
                                    fontSize = 10.5.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                    item(key = "author-pager") {
                        Row(
                            Modifier.fillMaxWidth().padding(top = 6.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            GlassButton(t("上一页", "Prev"), compact = true, enabled = !loading && page > 1) { page -= 1 }
                            Text(
                                t("第 $page 页", "Page $page"),
                                color = Glass.InkFaint,
                                fontSize = 11.sp,
                                modifier = Modifier.weight(1f),
                            )
                            GlassButton(t("下一页", "Next"), compact = true, enabled = !loading && hasMore) { page += 1 }
                        }
                    }
                }
            }
        }
        selectedWork?.let { work ->
            DisposableEffect(work.id) {
                GlassBridge.localDetailBack = { selectedWork = null; true }
                onDispose {
                    if (GlassBridge.localDetailBack != null) GlassBridge.localDetailBack = null
                }
            }
            Box(Modifier.fillMaxSize().background(Glass.Bg0)) {
                ShopDetail(work) { selectedWork = null }
            }
        }
    }
}
