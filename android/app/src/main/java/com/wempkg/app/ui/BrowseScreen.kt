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
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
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
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil.compose.AsyncImage
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder

private val SORTS = listOf("trend" to "热门趋势", "recent" to "最新发布", "updated" to "最近更新", "top" to "订阅最多")

/** 工坊浏览：与网页版一致的信息层级——大图卡片、筛选（排序 + 标签）、搜索 */
@Composable
fun BrowseScreen() {
    var items by remember { mutableStateOf<List<ShopItem>>(emptyList()) }
    var loading by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf<String?>(null) }
    var query by remember { mutableStateOf("") }
    var sort by remember { mutableStateOf("trend") }
    var tags by remember { mutableStateOf<List<String>>(emptyList()) }
    var allTags by remember { mutableStateOf<List<String>>(emptyList()) }
    var showFilters by remember { mutableStateOf(false) }
    var tick by remember { mutableStateOf(0) }

    LaunchedEffect(Unit) {
        runCatching {
            val t = Api.get("/api/tags").opt("tags")
            allTags = when (t) {
                is JSONArray -> (0 until t.length()).map { t.optString(it) }.filter { it.isNotBlank() }
                else -> emptyList()
            }
        }
    }

    LaunchedEffect(tick) {
        loading = true
        error = null
        try {
            val enc = URLEncoder.encode(query, "UTF-8")
            val tagParam = URLEncoder.encode(tags.joinToString(","), "UTF-8")
            val res = Api.get("/api/browse?search=$enc&sort=$sort&tags=$tagParam&page=1&perPage=30")
            val arr = res.arrOf("items")
            items = if (arr == null) emptyList() else (0 until arr.length()).mapNotNull { i ->
                arr.optJSONObject(i)?.toShopItem()
            }
            if (items.isEmpty()) error = res.str("warning").ifEmpty { res.str("error") }
        } catch (e: Exception) {
            error = e.message ?: "无法连接本地服务"
        } finally {
            loading = false
        }
    }

    Column(Modifier.fillMaxSize()) {
        GlassHeader("创意工坊", "we-mpkg-rs · 液态玻璃") {
            GlassButton(if (loading) "加载中" else "刷新", enabled = !loading) { tick++ }
        }
        SearchBar(query, onValueChange = { query = it; tick++ })
        FilterRow(
            sort = sort,
            onSort = { sort = it; tick++ },
            expanded = showFilters,
            onToggle = { showFilters = !showFilters },
        )
        if (showFilters) {
            TagFilters(allTags, tags) { tag ->
                tags = if (tag in tags) tags - tag else tags + tag
                tick++
            }
        }
        Box(Modifier.weight(1f)) {
            when {
                error != null && items.isEmpty() -> GlassHint(error!!, Modifier.padding(16.dp)) {
                    GlassButton("重试", primary = true) { tick++ }
                }
                items.isEmpty() && !loading -> GlassHint("没有搜到结果", Modifier.padding(16.dp))
                else -> LazyVerticalGrid(
                    columns = GridCells.Fixed(2),
                    Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(start = 14.dp, end = 14.dp, top = 6.dp, bottom = 16.dp),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    items(items, key = { it.id }) { item ->
                        ShopCard(item) { GlassBridge.detailId = item.id }
                    }
                }
            }
        }
    }

    GlassBridge.detailId?.let { id ->
        ShopDetail(id) { GlassBridge.detailId = null }
    }
}

@Composable
private fun SearchBar(value: String, onValueChange: (String) -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 4.dp)
            .clip(RoundedCornerShape(16.dp))
            .background(Brush.verticalGradient(listOf(Color(0x12FFFFFF), Color(0x05FFFFFF)))
            )
            .border(0.8.dp, Color(0x26FFFFFF), RoundedCornerShape(16.dp))
            .padding(horizontal = 14.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text("⌕", color = Glass.InkFaint, fontSize = 16.sp)
        Spacer(Modifier.width(8.dp))
        Box(Modifier.weight(1f)) {
            if (value.isEmpty()) Text("搜索壁纸 / 标签 / 作者", color = Glass.InkFaint, fontSize = 13.sp)
            BasicTextField(
                value = value,
                onValueChange = onValueChange,
                singleLine = true,
                textStyle = TextStyle(color = Glass.Ink, fontSize = 13.sp),
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}

@Composable
private fun FilterRow(sort: String, onSort: (String) -> Unit, expanded: Boolean, onToggle: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        SORTS.take(3).forEach { (k, label) ->
            GlassChoiceChip(label, sort == k) { onSort(k) }
        }
        GlassChoiceChip(if (expanded) "筛选 ▴" else "筛选 ▾", false, onToggle)
    }
}

@Composable
private fun TagFilters(all: List<String>, selected: List<String>, onToggle: (String) -> Unit) {
    Column(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 4.dp)
            .clip(RoundedCornerShape(18.dp))
            .background(Color(0x0DFFFFFF))
            .padding(10.dp),
    ) {
        Text("标签", color = Glass.InkFaint, fontSize = 10.sp)
        Spacer(Modifier.height(6.dp))
        FlowRowSimple(all.take(18)) { tag ->
            GlassChoiceChip(tag, tag in selected) { onToggle(tag) }
        }
    }
}

/** 简单的两行内换行布局（避免引入实验性 FlowRow） */
@Composable
private fun FlowRowSimple(tags: List<String>, chip: @Composable (String) -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        tags.chunked(3).forEach { row ->
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                row.forEach { chip(it) }
            }
        }
    }
}

@Composable
private fun ShopCard(item: ShopItem, onClick: () -> Unit) {
    Column(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(22.dp))
            .background(Color(0xE6101116))
            .border(0.8.dp, Color(0x1FFFFFFF), RoundedCornerShape(22.dp))
            .clickable(onClick = onClick),
    ) {
        AsyncImage(
            model = item.preview,
            contentDescription = null,
            contentScale = ContentScale.Crop,
            modifier = Modifier
                .fillMaxWidth()
                .aspectRatio(16f / 10f)
                .background(Color(0xFF0B0C10)),
        )
        Column(Modifier.padding(10.dp)) {
            Text(
                item.title,
                color = Glass.Ink,
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            Spacer(Modifier.height(4.dp))
            Text(
                sizeText(item.fileSize) + if (item.subscriptions > 0) " · ${item.subscriptions}" else "",
                color = Glass.InkFaint,
                fontSize = 10.sp,
                maxLines = 1,
            )
        }
    }
}

/** 详情：不透明底 + 可读正文，避免列表透过来 */
@Composable
private fun ShopDetail(id: String, onClose: () -> Unit) {
    var item by remember { mutableStateOf<ShopItem?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var preset by remember { mutableStateOf("high") }
    var raw by remember { mutableStateOf(false) }
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    LaunchedEffect(id) {
        try {
            item = Api.get("/api/item?id=$id").toShopItem()
        } catch (e: Exception) {
            error = e.message ?: "详情加载失败"
        }
    }

    Box(Modifier.fillMaxSize().background(Color(0xF7050608))) {
        Column(
            Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(bottom = 24.dp),
        ) {
            val it = item
            if (it == null) {
                Column(Modifier.padding(24.dp)) {
                    Text(error ?: "加载中…", color = Glass.InkDim, fontSize = 13.sp)
                    Spacer(Modifier.height(10.dp))
                    GlassButton("关闭") { onClose() }
                }
                return@Column
            }
            AsyncImage(
                model = it.preview,
                contentDescription = null,
                contentScale = ContentScale.Crop,
                modifier = Modifier
                    .fillMaxWidth()
                    .aspectRatio(16f / 10f)
                    .background(Color(0xFF0B0C10)),
            )
            Column(Modifier.padding(horizontal = 18.dp, vertical = 14.dp)) {
                Text(it.title, color = Glass.Ink, fontSize = 20.sp, fontWeight = FontWeight.Bold)
                Spacer(Modifier.height(6.dp))
                Text(
                    "订阅 ${it.subscriptions} · ${sizeText(it.fileSize)}" + if (it.author.isNotBlank()) " · ${it.author}" else "",
                    color = Glass.InkFaint,
                    fontSize = 12.sp,
                )
                if (it.tags.isNotEmpty()) {
                    Spacer(Modifier.height(10.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        it.tags.take(4).forEach { t -> GlassChip(t) }
                    }
                }
                if (it.description.isNotBlank()) {
                    Spacer(Modifier.height(14.dp))
                    Text(it.description, color = Glass.InkDim, fontSize = 12.sp, lineHeight = 19.sp)
                }

                Spacer(Modifier.height(18.dp))
                Text("打包选项", color = Glass.InkFaint, fontSize = 11.sp)
                Spacer(Modifier.height(8.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf("smooth" to "流畅", "balanced" to "均衡", "high" to "高画质").forEach { (k, label) ->
                        GlassChoiceChip(label, !raw && preset == k) { raw = false; preset = k }
                    }
                }
                Spacer(Modifier.height(8.dp))
                GlassChoiceChip("下载原始资源（zip）", raw) { raw = true }

                Spacer(Modifier.height(18.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    GlassButton(if (busy) "提交中…" else if (raw) "导出原始资源" else "打包下载", primary = true, enabled = !busy) {
                        busy = true
                        scope.launch {
                            try {
                                val body = JSONObject()
                                    .put("id", it.id)
                                    .put("title", it.title)
                                    .put("raw", raw)
                                    .put("preset", preset)
                                    .put("preserveAudio", raw)
                                val r = Api.post("/api/jobs", body)
                                val msg = if (r.has("jobId")) "已加入下载队列" else (r.str("error").ifEmpty { "提交失败" })
                                Toast.makeText(context, msg, Toast.LENGTH_SHORT).show()
                            } catch (e: Exception) {
                                Toast.makeText(context, e.message ?: "提交失败", Toast.LENGTH_SHORT).show()
                            } finally {
                                busy = false
                            }
                        }
                    }
                    GlassButton("关闭") { onClose() }
                }
            }
        }
    }
}

private fun sizeText(bytes: Long): String = when {
    bytes <= 0 -> "未知大小"
    bytes < 1024 * 1024 -> String.format("%.0f KB", bytes / 1024.0)
    bytes < 1024L * 1024 * 1024 -> String.format("%.1f MB", bytes / 1024.0 / 1024.0)
    else -> String.format("%.2f GB", bytes / 1024.0 / 1024.0 / 1024.0)
}
