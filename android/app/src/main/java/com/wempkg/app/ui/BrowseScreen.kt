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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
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
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil.compose.AsyncImage
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.net.URLEncoder

/** 工坊浏览：搜索 + 列表 + 详情浮层（数据全部走 /api/browse 与 /api/item） */
@Composable
fun BrowseScreen() {
    var items by remember { mutableStateOf<List<ShopItem>>(emptyList()) }
    var loading by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf<String?>(null) }
    var query by remember { mutableStateOf("") }
    var tick by remember { mutableStateOf(0) }

    LaunchedEffect(tick) {
        loading = true
        error = null
        try {
            val enc = URLEncoder.encode(query, "UTF-8")
            val res = Api.get("/api/browse?search=$enc&sort=trend&page=1&perPage=24")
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
        SearchBar(query) { query = it; tick++ }
        Box(Modifier.weight(1f)) {
            when {
                error != null -> GlassHint(error!!, Modifier.padding(16.dp)) {
                    GlassButton("重试", primary = true) { tick++ }
                }
                items.isEmpty() && !loading -> GlassHint("没有搜到结果", Modifier.padding(16.dp))
                else -> LazyColumn(
                    Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 16.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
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
            .clip(RoundedCornerShape(18.dp))
            .background(Brush.verticalGradient(listOf(Color(0x1FFFFFFF), Color(0x0AFFFFFF))))
            .border(1.dp, Glass.edge, RoundedCornerShape(18.dp))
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
private fun ShopCard(item: ShopItem, onClick: () -> Unit) {
    GlassPanel(Modifier.fillMaxWidth().clickable(onClick = onClick), padding = PaddingValues(10.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            AsyncImage(
                model = item.preview,
                contentDescription = null,
                contentScale = ContentScale.Crop,
                modifier = Modifier
                    .size(104.dp)
                    .clip(RoundedCornerShape(20.dp))
                    .background(Color(0x14FFFFFF)),
            )
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f)) {
                Text(item.title, color = Glass.Ink, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 2)
                Spacer(Modifier.height(6.dp))
                Text(
                    "订阅 ${item.subscriptions} · ${sizeText(item.fileSize)}" + if (item.author.isNotBlank()) " · ${item.author}" else "",
                    color = Glass.InkFaint,
                    fontSize = 11.sp,
                    maxLines = 1,
                )
                if (item.tags.isNotEmpty()) {
                    Spacer(Modifier.height(8.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        item.tags.take(3).forEach { GlassChip(it) }
                    }
                }
            }
        }
    }
}

/** 详情浮层：整屏玻璃面板，底部主按钮直接下单 */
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

    Box(
        Modifier
            .fillMaxSize()
            .background(Color(0xCC05070C))
            .clickable(onClick = onClose)
            .padding(18.dp),
        contentAlignment = Alignment.Center,
    ) {
        GlassPanel(Modifier.fillMaxWidth().clickable { }, padding = PaddingValues(18.dp), elevated = true) {
            val it = item
            if (it == null) {
                Text(error ?: "加载中…", color = Glass.InkDim, fontSize = 13.sp)
            } else {
                AsyncImage(
                    model = it.preview,
                    contentDescription = null,
                    contentScale = ContentScale.Crop,
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(200.dp)
                        .clip(RoundedCornerShape(18.dp))
                        .background(Color(0x14FFFFFF)),
                )
                Spacer(Modifier.height(14.dp))
                Text(it.title, color = Glass.Ink, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                Spacer(Modifier.height(6.dp))
                Text(
                    "订阅 ${it.subscriptions} · ${sizeText(it.fileSize)}" + if (it.author.isNotBlank()) " · ${it.author}" else "",
                    color = Glass.InkFaint, fontSize = 12.sp,
                )
                if (it.description.isNotBlank()) {
                    Spacer(Modifier.height(10.dp))
                    Text(it.description, color = Glass.InkDim, fontSize = 12.sp, maxLines = 6)
                }
                if (it.tags.isNotEmpty()) {
                    Spacer(Modifier.height(10.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        it.tags.take(4).forEach { t -> GlassChip(t) }
                    }
                }
                Spacer(Modifier.height(14.dp))
                Text("打包选项", color = Glass.InkFaint, fontSize = 11.sp)
                Spacer(Modifier.height(8.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf("smooth" to "流畅", "balanced" to "均衡", "high" to "高画质").forEach { (k, label) ->
                        GlassChoiceChip(label, !raw && preset == k) { raw = false; preset = k }
                    }
                }
                Spacer(Modifier.height(8.dp))
                GlassChoiceChip("下载原始资源（zip）", raw) { raw = true }
                Spacer(Modifier.height(16.dp))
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
