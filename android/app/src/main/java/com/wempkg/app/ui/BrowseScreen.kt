package com.wempkg.app.ui

import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.widthIn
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
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil.compose.AsyncImage
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import android.content.Intent
import android.net.Uri
import java.net.URLEncoder

private fun sorts() = listOf("trend" to t("热门","Trending"), "recent" to t("最新","Newest"), "updated" to t("更新","Updated"), "top" to t("订阅最多","Most subscribed"))
private fun daysList() = listOf(7 to t("7 天","7 days"), 30 to t("30 天","30 days"), 90 to t("3 个月","3 months"), 0 to t("全部","All"))

/**
 * 工坊的「用户视角状态」放单例里：网页版切页签不丢筛选和勾选，
 * Compose 这边 key(serverUrl) 会在切 tab 时销毁重建，只能靠外面存。
 */
object BrowseStore {
    /** 最近一次拿到的登录态（详情/快捷下载用） */
    var needLogin by mutableStateOf(false)
    var text by mutableStateOf("")
    var query by mutableStateOf("")
    var sort by mutableStateOf("trend")
    var days by mutableStateOf(7)
    var page by mutableStateOf(1)
    var depth by mutableStateOf(1)
    var showFilters by mutableStateOf(false)
    var openGroups by mutableStateOf(setOf("Type", "Age Rating"))
    val picked = mutableStateMapOf<String, Set<String>>()
    val pickedItems = mutableStateMapOf<String, ShopItem>()
    var batchPreset by mutableStateOf("high")
}

/** 详情缓存：同一张卡第二次点开秒开 */
private val detailCache = HashMap<String, ShopItem>()

/** 工坊：大图双列卡片 + 排序 + 完整筛选（与网页版一致） */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun BrowseScreen() {
    var items by remember { mutableStateOf<List<ShopItem>>(emptyList()) }
    var loading by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf<String?>(null) }
    var groups by remember { mutableStateOf<List<FilterGroup>>(emptyList()) }
    val picked = BrowseStore.picked
    val pickedItems = BrowseStore.pickedItems
    var total by remember { mutableStateOf(0) }
    var needLogin by remember { mutableStateOf(false) }
    var batchBusy by remember { mutableStateOf(false) }
    var tick by remember { mutableStateOf(0) }
    val store = BrowseStore
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    LaunchedEffect(Unit) {
        runCatching {
            val res = Api.get("/api/filters")
            val labels = res.objOf("labels")
            val groupLabel = mutableMapOf<String, String>()
            val tagLabel = mutableMapOf<String, String>()
            labels?.objOf("groups")?.let { o ->
                val it = o.keys()
                while (it.hasNext()) {
                    val k = it.next()
                    val v = o.optString(k)
                    if (v.isNotEmpty()) groupLabel[k] = v
                }
            }
            labels?.objOf("tags")?.let { o ->
                val it = o.keys()
                while (it.hasNext()) {
                    val k = it.next()
                    val v = o.optString(k)
                    if (v.isNotEmpty()) tagLabel[k] = v
                }
            }
            val arr = res.arrOf("groups")
            groups = if (arr == null) emptyList() else (0 until arr.length()).mapNotNull { i ->
                val g = arr.optJSONObject(i) ?: return@mapNotNull null
                val name = g.str("name")
                val tags = g.arrOf("tags")?.let { a ->
                    (0 until a.length()).mapNotNull { j ->
                        val t = a.optJSONObject(j) ?: return@mapNotNull null
                        val raw = t.str("name")
                        if (raw.isBlank()) return@mapNotNull null
                        val zh = tagLabel[raw] ?: TAG_FALLBACK[raw] ?: raw
                        zh to raw
                    }
                } ?: emptyList()
                if (name.isBlank() || tags.isEmpty()) null
                else FilterGroup(name, groupLabel[name] ?: GROUP_FALLBACK[name] ?: name, tags)
            }
        }
    }

    LaunchedEffect(tick) {
        loading = true
        error = null
        // 登录态每次刷新都重算：设置页里登录/退出后回到工坊，横幅必须跟着变
        runCatching {
            val cfg = Api.get("/api/config")
            needLogin = !cfg.optBoolean("loggedIn", false)
        }
        runCatching { BrowseStore.needLogin = needLogin }
        try {
            val q = URLEncoder.encode(store.query, "UTF-8")
            val g = URLEncoder.encode(groupsJson(groups, picked), "UTF-8")
            val d = if (store.sort == "trend" && store.days > 0) store.days else 0
            val res = Api.get("/api/browse?search=$q&sort=${store.sort}&days=$d&groups=$g&page=${store.page}&perPage=30&pages=${store.depth}")
            total = res.intOf("total")
            val arr = res.arrOf("items")
            items = if (arr == null) emptyList() else (0 until arr.length()).mapNotNull { i ->
                arr.optJSONObject(i)?.toShopItem()
            }
            if (items.isEmpty()) {
                val e = res.str("error").ifEmpty { res.str("warning") }
                val h = res.str("hint")
                error = if (e.isEmpty()) null else if (h.isEmpty()) e else "$e\n\n$h"
            }
        } catch (e: Exception) {
            error = e.message ?: t("无法连接本地服务","Can't reach the local service")
        } finally {
            loading = false
        }
    }

    // 搜索防抖：停手 400ms 才真的请求，避免每敲一个字打一次创意工坊
    LaunchedEffect(store.text) {
        if (store.text == store.query) return@LaunchedEffect
        kotlinx.coroutines.delay(400)
        if (store.text != store.query) {
            store.query = store.text
            store.page = 1
            tick++
        }
    }

    val gridState = rememberLazyGridState()

    // 上滑隐藏底栏，下滑再出现
    LaunchedEffect(gridState) {
        var last = 0
        snapshotFlow { gridState.firstVisibleItemIndex * 1000 + gridState.firstVisibleItemScrollOffset }
            .collect { pos ->
                if (pos > last + 24) GlassBridge.navVisible = false
                else if (pos < last - 24) GlassBridge.navVisible = true
                last = pos
            }
    }
    val atEnd by remember { derivedStateOf { !gridState.canScrollForward } }
    val showTop by remember {
        derivedStateOf { gridState.firstVisibleItemIndex > 2 || gridState.firstVisibleItemScrollOffset > 240 }
    }

    Column(Modifier.fillMaxSize()) {
        Box(Modifier.weight(1f)) {
            PullToRefreshBox(
                isRefreshing = loading && items.isNotEmpty(),
                onRefresh = { store.page = 1; tick++ },
                modifier = Modifier.fillMaxSize(),
            ) {
                when {
                    loading && items.isEmpty() -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        Text(t("正在获取创意工坊…", "Loading Workshop…"), color = Glass.InkFaint, fontSize = 12.sp)
                    }
                    error != null && items.isEmpty() -> Box(Modifier.padding(16.dp)) {
                        GlassHint(error!!) { GlassButton(t("重试", "Retry"), primary = true) { tick++ } }
                    }
                    items.isEmpty() -> Box(Modifier.padding(16.dp)) {
                        GlassHint(t("没有符合条件的作品。可以减少筛选，或先开加速器再刷新。", "No matching items — try fewer filters, or turn on a VPN and refresh.")) {
                            GlassButton(t("重试", "Retry"), primary = true) { store.page = 1; tick++ }
                        }
                    }
                    else -> LazyVerticalGrid(
                        columns = GridCells.Fixed(2),
                        state = gridState,
                        modifier = Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(start = 14.dp, end = 14.dp, top = 0.dp, bottom = 92.dp),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        item(span = { GridItemSpan(maxLineSpan) }) {
                            Column(Modifier.fillMaxWidth()) {
                                GlassHeader(t("创意工坊", "Workshop"), "we-mpkg-rs") { }
                                if (needLogin) {
                                    Row(
                                        Modifier
                                            .fillMaxWidth()
                                            .padding(horizontal = 16.dp, vertical = 4.dp)
                                            .clip(RoundedCornerShape(16.dp))
                                            .background(Color(0x1F3482FF))
                                            .padding(horizontal = 12.dp, vertical = 8.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Text(
                                            t("未登录 Steam，工坊可能加载失败", "Not signed in — Workshop may fail to load"),
                                            color = Glass.InkDim,
                                            fontSize = 11.sp,
                                            modifier = Modifier.weight(1f),
                                        )
                                        Text(
                                            t("去登录", "Sign in"),
                                            color = Glass.Blue,
                                            fontSize = 11.sp,
                                            fontWeight = FontWeight.SemiBold,
                                            modifier = Modifier.clickable { GlassBridge.requestedTab = 3 },
                                        )
                                    }
                                }
                                // 输入只更新草稿，停手 400ms 或按搜索键才真的请求（网页版也是按按钮才搜）
                                SearchBar(
                                    value = store.text,
                                    onValueChange = { store.text = it },
                                    onSearch = {
                                        store.query = store.text
                                        store.page = 1
                                        tick++
                                    },
                                )
                                Row(
                                    Modifier
                                        .fillMaxWidth()
                                        .horizontalScroll(rememberScrollState())
                                        .padding(horizontal = 16.dp, vertical = 6.dp),
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    sorts().forEach { (k, label) ->
                                        GlassChoiceChip(label, store.sort == k) { store.sort = k; store.page = 1; tick++ }
                                    }
                                    Spacer(Modifier.width(2.dp))
                                    GlassChoiceChip(
                                        if (pickedCount(picked) > 0) t("筛选 ·${pickedCount(picked)} ▾", "Filters ·${pickedCount(picked)} ▾")
                                        else t("筛选 ▾", "Filters ▾"),
                                        store.showFilters,
                                    ) { store.showFilters = !store.showFilters }
                                    if (store.sort == "trend") {
                                        Spacer(Modifier.width(6.dp))
                                        daysList().forEach { (v, label) ->
                                            GlassChoiceChip(label, store.days == v) { store.days = v; store.page = 1; tick++ }
                                        }
                                    }
                                }
                                if (store.showFilters) {
                                    FilterPanel(
                                        groups = groups,
                                        picked = picked,
                                        openGroups = store.openGroups,
                                        onToggleOpen = { name ->
                                            store.openGroups = if (name in store.openGroups) store.openGroups - name else store.openGroups + name
                                        },
                                        onToggle = { g, t2 ->
                                            val set = picked[g] ?: emptySet()
                                            picked[g] = if (t2 in set) set - t2 else set + t2
                                            store.page = 1
                                            tick++
                                        },
                                        onClear = { picked.clear(); store.page = 1; tick++ },
                                    )
                                }
                                Spacer(Modifier.height(4.dp))
                            }
                        }
                        items(items, key = { it.id }) { item ->
                            ShopCard(
                                item = item,
                                picked = item.id in pickedItems,
                                onPick = {
                                    if (item.id in pickedItems) pickedItems.remove(item.id) else pickedItems[item.id] = item
                                },
                                onQuick = {
                                    if (BrowseStore.needLogin) {
                                        Toast.makeText(
                                            context,
                                            t("先登录 Steam 再下载","Sign in to Steam first"),
                                            Toast.LENGTH_SHORT,
                                        ).show()
                                        GlassBridge.requestedTab = 3
                                    } else {
                                        scope.launch {
                                            val err = queueJob(item, isWebItem(item), "high")
                                            Toast.makeText(
                                                context,
                                                if (err.isEmpty()) t("已加入下载队列：${item.title}", "Queued: ${item.title}")
                                                else t("提交失败：$err", "Failed: $err"),
                                                Toast.LENGTH_SHORT,
                                            ).show()
                                        }
                                    }
                                },
                                onClick = { GlassBridge.detailItem = item },
                            )
                        }
                    }
                }
            }

            // 回到顶部
            FloatIn(
                visible = showTop,
                modifier = Modifier
                    .align(Alignment.BottomEnd)
                    .padding(end = 16.dp, bottom = if (pickedItems.isEmpty()) 20.dp else 96.dp),
                enter = fadeIn() + scaleIn(),
                exit = fadeOut() + scaleOut(),
            ) {
                Box(
                    Modifier
                        .size(44.dp)
                        .shadow(10.dp, RoundedCornerShape(50), clip = false)
                        .clip(RoundedCornerShape(50))
                        .background(Glass.cardHigh)
                        .clickable {
                            scope.launch { gridState.animateScrollToItem(0) }
                        },
                    contentAlignment = Alignment.Center,
                ) {
                    Text("↑", color = Glass.Ink, fontSize = 17.sp)
                }
            }

            // 分页：滑到列表底部才浮出来
            FloatIn(
                visible = atEnd && !loading,
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .padding(bottom = if (pickedItems.isEmpty()) 14.dp else 96.dp),
                enter = fadeIn(),
                exit = fadeOut(),
            ) {
                Row(
                    Modifier
                        .clip(RoundedCornerShape(50))
                        .background(Glass.cardHigh)
                        .padding(horizontal = 8.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    PageBtn("‹", enabled = store.page > 1) {
                        store.page = (store.page - store.depth).coerceAtLeast(1)
                        tick++
                    }
                    Text(
                        if (total > 0) t("第 ${store.page} 页 · $total 条", "p${store.page} · $total items")
                        else t("第 ${store.page} 页", "page ${store.page}"),
                        color = Glass.InkFaint,
                        fontSize = 10.sp,
                        maxLines = 1,
                    )
                    listOf(1 to "1", 3 to "3", 5 to "5").forEach { (v, label) ->
                        GlassChoiceChip(label, store.depth == v) { store.depth = v; store.page = 1; tick++ }
                    }
                    PageBtn("›", enabled = items.size >= 30 * store.depth) {
                        store.page += store.depth
                        tick++
                    }
                }
            }

            if (pickedItems.isNotEmpty()) {
                Row(
                    Modifier
                        .align(Alignment.BottomCenter)
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 8.dp)
                        .shadow(16.dp, RoundedCornerShape(24.dp), clip = false)
                        .clip(RoundedCornerShape(24.dp))
                        .background(Glass.cardHigh)
                        .padding(horizontal = 14.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Column(Modifier.weight(1f)) {
                        Text(t("已选 ${pickedItems.size} 项", "${pickedItems.size} selected"), color = Glass.InkDim, fontSize = 12.sp)
                        Spacer(Modifier.height(6.dp))
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            listOf("smooth" to t("流畅", "Smooth"), "balanced" to t("均衡", "Balanced"), "high" to t("高画质", "High")).forEach { (k, label) ->
                                GlassChoiceChip(label, store.batchPreset == k) { store.batchPreset = k }
                            }
                        }
                    }
                    GlassButton(t("清空", "Clear")) { pickedItems.clear() }
                    GlassButton(
                        if (batchBusy) t("提交中…", "Submitting…") else t("打包下载", "Download"),
                        primary = true,
                        enabled = !batchBusy,
                    ) {
                        val list = pickedItems.values.toList()
                        batchBusy = true
                        scope.launch {
                            var ok = 0
                            var fail = 0
                            list.forEach { it2 ->
                                val err = queueJob(it2, isWebItem(it2), store.batchPreset)
                                if (err.isEmpty()) ok++ else fail++
                            }
                            batchBusy = false
                            pickedItems.clear()
                            Toast.makeText(
                                context,
                                if (fail == 0) t("已加入 $ok 个下载任务", "Queued $ok jobs")
                                else t("成功 $ok 个，失败 $fail 个", "$ok ok, $fail failed"),
                                Toast.LENGTH_SHORT,
                            ).show()
                        }
                    }
                }
            }
        }
    }

    GlassBridge.detailItem?.let { item ->
        ShopDetail(item) { GlassBridge.detailItem = null }
    }
}

private fun pickedCount(m: Map<String, Set<String>>): Int = m.values.sumOf { it.size }

private fun groupsJson(groups: List<FilterGroup>, picked: Map<String, Set<String>>): String {
    val out = JSONArray()
    groups.forEach { g ->
        val set = picked[g.name] ?: return@forEach
        if (set.isEmpty()) return@forEach
        val tags = JSONArray()
        set.forEach { name -> tags.put(JSONObject().put("name", name)) }
        out.put(JSONObject().put("name", g.name).put("tags", tags))
    }
    return if (out.length() == 0) "" else out.toString()
}

data class FilterGroup(val name: String, val label: String, val tags: List<Pair<String, String>>)

/** 官方中文对照拿不到时的兜底（分组名） */
private val GROUP_FALLBACK = mapOf(
    "Type" to "类型",
    "Age Rating" to "年龄分级",
    "Genre" to "题材",
    "Resolution" to "分辨率",
    "Feature" to "特性",
)

/** 兜底（标签名）：只覆盖最常见的那批 */
private val TAG_FALLBACK = mapOf(
    "Video" to "视频",
    "Scene" to "场景",
    "Web" to "网页",
    "Application" to "应用",
    "Everyone" to "所有年龄",
    "Questionable" to "成人内容",
    "Anime" to "动漫",
    "Game" to "游戏",
    "Wallpaper" to "壁纸",
    "Abstract" to "抽象",
    "Animal" to "动物",
    "Cartoon" to "卡通",
    "CGI" to "CG",
    "Cyberpunk" to "赛博朋克",
    "Fantasy" to "奇幻",
    "Futuristic" to "未来",
    "Girls" to "女性",
    "Guys" to "男性",
    "Landscape" to "风景",
    "Medieval" to "中世纪",
    "Memes" to "梗图",
    "Nature" to "自然",
    "Pixel art" to "像素",
    "Relaxing" to "放松",
    "Sci-fi" to "科幻",
    "Space" to "太空",
    "Sports" to "运动",
    "Technology" to "科技",
    "Vehicle" to "载具",
    "4K" to "4K",
)

@Composable
private fun SearchBar(value: String, onValueChange: (String) -> Unit, onSearch: () -> Unit) {
    val focus = LocalFocusManager.current
    Row(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 4.dp)
            .clip(RoundedCornerShape(16.dp))
            .background(Glass.field)
            .padding(horizontal = 14.dp, vertical = 11.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text("⌕", color = Glass.InkFaint, fontSize = 15.sp)
        Spacer(Modifier.width(8.dp))
        Box(Modifier.weight(1f)) {
            if (value.isEmpty()) Text(t("搜索名称 / 作者 / 关键词","Search title, author, keyword…"), color = Glass.InkFaint, fontSize = 13.sp)
            BasicTextField(
                value = value,
                onValueChange = onValueChange,
                singleLine = true,
                textStyle = TextStyle(color = Glass.Ink, fontSize = 13.sp),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                keyboardActions = KeyboardActions(onSearch = {
                    focus.clearFocus()
                    onSearch()
                }),
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun FilterPanel(
    groups: List<FilterGroup>,
    picked: Map<String, Set<String>>,
    openGroups: Set<String>,
    onToggleOpen: (String) -> Unit,
    onToggle: (String, String) -> Unit,
    onClear: () -> Unit,
) {
    Column(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 4.dp)
            .clip(RoundedCornerShape(22.dp))
            .background(Glass.card)
            .height(260.dp)
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 14.dp, vertical = 10.dp),
    ) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(if (groups.isEmpty()) t("筛选条件加载中…","Loading filters…") else t("筛选","Filters"), color = Glass.InkDim, fontSize = 11.sp)
            if (pickedCount(picked) > 0) {
                Text(t("清空","Clear"), color = Glass.InkDim, fontSize = 11.sp, modifier = Modifier.clickable { onClear() })
            }
        }
        groups.forEach { g ->
            val open = g.name in openGroups
            val n = picked[g.name]?.size ?: 0
            Spacer(Modifier.height(4.dp))
            Row(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(10.dp))
                    .clickable { onToggleOpen(g.name) }
                    .padding(vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(if (Lang.en) g.name else g.label, color = Glass.Ink, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                if (n > 0) {
                    Spacer(Modifier.width(6.dp))
                    Text("$n", color = Glass.Blue, fontSize = 11.sp, fontWeight = FontWeight.SemiBold)
                }
                Spacer(Modifier.weight(1f))
                Text(if (open) "▴" else "▾", color = Glass.InkFaint, fontSize = 11.sp)
            }
            if (open) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    g.tags.forEach { (label, name) ->
                        GlassChoiceChip(
                            if (Lang.en) name else label,
                            picked[g.name]?.contains(name) == true,
                            Modifier.widthIn(max = 150.dp),
                        ) { onToggle(g.name, name) }
                    }
                }
                Spacer(Modifier.height(6.dp))
            }
        }
    }
}

@Composable
private fun ShopCard(
    item: ShopItem,
    picked: Boolean,
    onPick: () -> Unit,
    onQuick: () -> Unit,
    onClick: () -> Unit,
) {
    Column(
        Modifier
            .fillMaxWidth()
            .miuixCard(22.dp)
            .clickable(onClick = onClick),
    ) {
        Box {
            AsyncImage(
                model = item.preview,
                contentDescription = null,
                contentScale = ContentScale.Crop,
                modifier = Modifier
                    .fillMaxWidth()
                    .aspectRatio(16f / 10f)
                    .background(Color(0xFF0B0C10)),
            )
            Box(
                Modifier
                    .align(Alignment.TopStart)
                    .padding(8.dp)
                    .clip(RoundedCornerShape(50))
                    .background(typeBadgeColor(item))
                    .padding(horizontal = 8.dp, vertical = 3.dp),
            ) {
                Text(typeLabel(item), color = Color(0xFFDDE1EA), fontSize = 9.sp)
            }
            if (picked) {
                Box(
                    Modifier
                        .align(Alignment.TopEnd)
                        .padding(8.dp)
                        .size(20.dp)
                        .clip(RoundedCornerShape(50))
                        .background(Glass.Blue),
                    contentAlignment = Alignment.Center,
                ) { Text("✓", color = Color.White, fontSize = 11.sp) }
            }
        }
        Column(Modifier.padding(10.dp)) {
            Text(
                item.title,
                color = Glass.Ink,
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            Spacer(Modifier.height(3.dp))
            Text(
                sizeText(item.fileSize) + if (item.subscriptions > 0) " · ${item.subscriptions}" else "",
                color = Glass.InkFaint,
                fontSize = 10.sp,
                maxLines = 1,
            )
            Spacer(Modifier.height(8.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                QuickBtn(if (picked) t("已选","Selected") else t("选择","Select"), picked, onPick)
                QuickBtn(t("下载","Get"), false, onQuick)
            }
        }
    }
}

@Composable
private fun PageBtn(text: String, enabled: Boolean, onClick: () -> Unit) {
    Box(
        Modifier
            .size(34.dp)
            .clip(RoundedCornerShape(50))
            .background(if (enabled) Glass.chip else Glass.chipSolid)
            .clickable(enabled = enabled, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Text(text, color = if (enabled) Glass.Ink else Glass.InkFaint, fontSize = 15.sp, maxLines = 1)
    }
}

@Composable
private fun QuickBtn(text: String, on: Boolean, onClick: () -> Unit) {
    Box(
        Modifier
            .clip(RoundedCornerShape(50))
            .background(if (on) Glass.Blue else Glass.chipSolid)
            .clickable(onClick = onClick)
            .padding(horizontal = 11.dp, vertical = 5.dp),
    ) {
        Text(
            text,
            color = if (on) Color.White else Glass.InkDim,
            fontSize = 10.sp,
            fontWeight = if (on) FontWeight.SemiBold else FontWeight.Normal,
        )
    }
}

private fun isWebItem(item: ShopItem): Boolean =
    item.tags.any { it.equals("web", true) || it.contains("网页") }

private fun typeBadgeColor(item: ShopItem): Color {
    val t = item.tags.map { it.lowercase() }
    return when {
        t.any { it == "web" || it.contains("网页") } -> Color(0xD91F6FE0)
        t.any { it == "video" || it.contains("视频") } -> Color(0xD9268C6E)
        t.any { it == "scene" || it.contains("场景") } -> Color(0xD9BF6A1E)
        t.any { it == "application" || it.contains("应用") } -> Color(0xD97A4FD1)
        else -> Color(0xA6000000)
    }
}

private fun typeLabel(item: ShopItem): String {
    val t = item.tags.map { it.lowercase() }
    return when {
        t.any { it == "web" || it.contains("网页") } -> t("网页", "Web")
        t.any { it == "video" || it.contains("视频") } -> t("视频", "Video")
        t.any { it == "scene" || it.contains("场景") } -> t("场景", "Scene")
        t.any { it == "application" || it.contains("应用") } -> t("应用", "App")
        else -> t("壁纸", "Wallpaper")
    }
}

/** 提交一条下载任务，成功返回空串 */
private suspend fun queueJob(item: ShopItem, raw: Boolean, preset: String): String {
    return try {
        val body = JSONObject()
            .put("id", item.id)
            .put("title", item.title)
            .put("raw", raw)
            .put("preset", preset)
            .put("preserveAudio", raw)
        val r = Api.post("/api/jobs", body)
        if (r.has("jobId")) "" else r.str("error").ifEmpty { t("提交失败","Submit failed") }
    } catch (e: Exception) {
        e.message ?: t("提交失败","Submit failed")
    }
}

/** 详情：先用列表数据秒开，再异步补描述；整屏不透明 */
@Composable
private fun ShopDetail(card: ShopItem, onClose: () -> Unit) {
    var item by remember(card.id) { mutableStateOf(detailCache[card.id] ?: card) }
    var busy by remember { mutableStateOf(false) }
    val isWeb = isWebItem(item)
    var preset by remember(card.id) { mutableStateOf("high") }
    // 网页壁纸在手机端没有 Web 引擎，只能导原始资源（网页版也是这么锁的）
    var raw by remember(card.id) { mutableStateOf(isWeb) }
    var queued by remember(card.id) { mutableStateOf<String?>(null) }
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    LaunchedEffect(card.id) {
        if (detailCache[card.id] != null) return@LaunchedEffect
        runCatching { Api.get("/api/item?id=${card.id}").toShopItem() }
            .onSuccess { detailCache[card.id] = it; item = it }
    }

    Box(Modifier.fillMaxSize().background(Glass.Bg0)) {
        Column(
            Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(bottom = 28.dp),
        ) {
            Box {
                AsyncImage(
                    model = item.preview,
                    contentDescription = null,
                    contentScale = ContentScale.Crop,
                    modifier = Modifier
                        .fillMaxWidth()
                        .aspectRatio(16f / 10f)
                        .background(Color(0xFF0B0C10)),
                )
                Box(Modifier.padding(12.dp)) { GlassButton(t("关闭","Close")) { onClose() } }
            }
            Column(Modifier.padding(horizontal = 18.dp, vertical = 14.dp)) {
                Text(item.title, color = Glass.Ink, fontSize = 20.sp, fontWeight = FontWeight.Bold)
                Spacer(Modifier.height(6.dp))
                Text(
                    t("订阅 ${item.subscriptions} · ${sizeText(item.fileSize)}","Subs ${item.subscriptions} · ${sizeText(item.fileSize)}") +
                        if (item.author.isNotBlank()) " · ${item.author}" else "",
                    color = Glass.InkFaint,
                    fontSize = 12.sp,
                )
                if (item.tags.isNotEmpty()) {
                    Spacer(Modifier.height(10.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        item.tags.take(4).forEach { tg -> GlassChip(tg) }
                    }
                }
                if (item.description.isNotBlank()) {
                    Spacer(Modifier.height(14.dp))
                    Text(item.description, color = Glass.InkDim, fontSize = 12.sp, lineHeight = 19.sp)
                }

                Spacer(Modifier.height(18.dp))
                if (isWeb) {
                    Text(
                        t("网页类型只能导出原始资源：手机端没有 Web 引擎，打包 mpkg 会黑屏。","Web wallpapers can only be exported as raw assets — no Web engine on Android."),
                        color = Glass.Warn,
                        fontSize = 11.sp,
                        lineHeight = 17.sp,
                    )
                } else {
                    Text(t("打包选项","Pack options"), color = Glass.InkFaint, fontSize = 11.sp)
                    Spacer(Modifier.height(8.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        listOf("smooth" to t("流畅","Smooth"), "balanced" to t("均衡","Balanced"), "high" to t("高画质","High")).forEach { (k, label) ->
                            GlassChoiceChip(label, !raw && preset == k) { raw = false; preset = k }
                        }
                    }
                    Spacer(Modifier.height(8.dp))
                    GlassChoiceChip(t("下载原始资源（zip）","Raw resources (zip)"), raw) { raw = true }
                }

                Spacer(Modifier.height(18.dp))
                GlassButton(
                    if (busy) t("提交中…","Submitting…")
                    else if (raw || isWeb) t("导出原始资源","Export raw") else t("打包下载","Download"),
                    primary = true,
                    enabled = !busy,
                ) {
                    if (BrowseStore.needLogin) {
                        Toast.makeText(context, t("先登录 Steam 再下载","Sign in to Steam first"), Toast.LENGTH_SHORT).show()
                        onClose()
                        GlassBridge.requestedTab = 3
                        return@GlassButton
                    }
                    busy = true
                    scope.launch {
                        try {
                            val body = JSONObject()
                                .put("id", item.id)
                                .put("title", item.title)
                                .put("raw", raw || isWeb)
                                .put("preset", preset)
                                .put("preserveAudio", raw || isWeb)
                            val r = Api.post("/api/jobs", body)
                            if (r.has("jobId")) {
                                queued = r.str("jobId")
                                Toast.makeText(context, t("已加入下载队列","Queued"), Toast.LENGTH_SHORT).show()
                            } else {
                                Toast.makeText(
                                    context,
                                    r.str("error").ifEmpty { t("提交失败","Submit failed") },
                                    Toast.LENGTH_SHORT,
                                ).show()
                            }
                        } catch (e: Exception) {
                            Toast.makeText(context, e.message ?: t("提交失败","Submit failed"), Toast.LENGTH_SHORT).show()
                        } finally {
                            busy = false
                        }
                    }
                }

                Spacer(Modifier.height(10.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    GlassButton(t("Steam 页面","Steam page")) {
                        runCatching {
                            context.startActivity(
                                Intent(
                                    Intent.ACTION_VIEW,
                                    Uri.parse("https://steamcommunity.com/sharedfiles/filedetails/?id=${item.id}"),
                                ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                            )
                        }
                    }
                    if (queued != null) {
                        GlassButton(t("查看任务","View job")) {
                            onClose()
                            GlassBridge.requestedTab = 1
                        }
                    }
                }
            }
        }
    }
}

private fun sizeText(bytes: Long): String = when {
    bytes <= 0 -> t("未知大小","Unknown size")
    bytes < 1024 * 1024 -> String.format("%.0f KB", bytes / 1024.0)
    bytes < 1024L * 1024 * 1024 -> String.format("%.1f MB", bytes / 1024.0 / 1024.0)
    else -> String.format("%.2f GB", bytes / 1024.0 / 1024.0 / 1024.0)
}

/** 顶层封装，避开 ColumnScope.AnimatedVisibility 的接收者歧义 */
@Composable
private fun FloatIn(
    visible: Boolean,
    modifier: Modifier = Modifier,
    enter: EnterTransition = fadeIn(),
    exit: ExitTransition = fadeOut(),
    content: @Composable () -> Unit,
) {
    AnimatedVisibility(visible = visible, modifier = modifier, enter = enter, exit = exit) { content() }
}
