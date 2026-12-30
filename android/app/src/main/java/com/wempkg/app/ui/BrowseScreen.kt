package com.wempkg.app.ui

import android.content.pm.PackageManager
import android.graphics.drawable.Animatable
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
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
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.expandVertically
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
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
import com.wempkg.app.BootTrace
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil3.asDrawable
import coil3.compose.AsyncImage
import coil3.compose.AsyncImagePainter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.isActive
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import android.content.Intent
import android.net.Uri
import java.net.URLEncoder

private fun sorts() = listOf("trend" to t("热门","Trending"), "recent" to t("最新","Newest"), "updated" to t("更新","Updated"), "top" to t("订阅最多","Most subscribed"))

/**
 * 续页上限：无限下拉最多攒 150 条，到顶就停，剩下的必须用翻页条走。
 * 每条卡片都挂着一张网络图 + 一整套 Compose 节点，几百条之后内存和重组都开始拖，
 * 首页会明显发涩；150 条刚好是「5 页 × 30 条」，也是翻页条最大档的整页量。
 */
private const val LoadMoreCap = 150
private const val MaxSearchLength = 200
private fun daysList() = listOf(7 to t("7 天","7 days"), 30 to t("30 天","30 days"), 90 to t("3 个月","3 months"), 0 to t("全部","All"))

/** 顶部悬浮搜索/筛选层让出的高度：列表从它下面穿过去，不再和它挤在同一层 */
private val FloatBarSpace = 170.dp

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
    /** 搜索框下方的历史面板是否展开（顶栏和列表不在同一层，状态得共享） */
    var historyOpen by mutableStateOf(false)
    var openGroups by mutableStateOf(setOf("Type", "Age Rating"))
    /**
     * 已勾选的筛选。key 是官方分组英文名，value 是官方 tag 英文名（requiredtags[] 只认这个名字），
     * 界面上显示的中文一律靠 g.tags 的映射查，两边共用同一份数据。
     *
     * 默认只勾年龄分级的 Everyone：不传这个条件时 Steam 会把成人级作品一起混进来，
     * 新用户第一次进工坊看到的应该是干净的列表。用户点「清空」后本会话不再自动补回。
     */
    val picked = mutableStateMapOf<String, Set<String>>(
        AGE_GROUP to setOf(AGE_DEFAULT),
    )
    val pickedItems = mutableStateMapOf<String, ShopItem>()
    /**
     * 首屏列表是否来自磁盘缓存（还没被本次请求刷新过）。
     * 切页签回来靠 items != null 跳过重抓的判定必须排除它，否则冷启动那一次就永远不刷新了。
     */
    var itemsFromDisk by mutableStateOf(false)
    /**
     * 用户手动改过筛选的次数。分组缓存先上屏、网络版随后回来时，用它判断这期间用户有没有动过：
     * 动过就只更新分组列表，不重跑默认勾选搬运，免得把刚点的选择覆盖掉。
     */
    var pickedTouch by mutableStateOf(0)
    var batchPreset by mutableStateOf("high")
    /**
     * 筛选分组。悬浮搜索/筛选层画在整页内容层之上（玻璃要折射内容层，不能画在层里），
     * 它拿不到工坊页的局部 state，所以分组放这里共享。
     */
    var groups by mutableStateOf<List<FilterGroup>>(emptyList())
    /**
     * 上次 /api/filters 的原始响应和拿到它的时间、所属服务地址。
     *
     * 工坊页在 HorizontalPager 里，切到别的页签再切回来会销毁重建；不记这一份的话，
     * 每次回来都要重读 prefs、重打一次 /api/filters、再写一次盘，日志里就是成对的
     * 「filters 命中本地缓存，首屏放行／filters 网络刷新完成」。TTL 内直接复用内存这份。
     * 地址单独存：本地和远程模式的分组结构可能不同，换了服务端必须重拿。
     */
    var filtersJson by mutableStateOf<JSONObject?>(null)
    var filtersAt by mutableStateOf(0L)
    var filtersBase by mutableStateOf("")
    /** 有一次 /api/filters 正在飞：这期间页面重建不再叠一次同样的请求，等它回来自然就更新了 */
    var filtersLoading by mutableStateOf(false)
    /** 悬浮层改过条件后自增：工坊页收到就重拉列表 */
    var changedTick by mutableStateOf(0)
    /** 列表缓存：从任务/成品页切回来时直接复用，不重新请求（要新数据就下拉刷新） */
    var items by mutableStateOf<List<ShopItem>?>(null)
    var total by mutableStateOf(0)
    var scrollIndex by mutableStateOf(0)
    /**
     * 冷启动打点只打一次。
     *
     * 放 remember 里会被「切页签重建 Compose」清掉，于是同一进程进两次工坊就打两条「首屏就绪」，
     * 诊断包里两行时间差好几秒，看的人根本分不清哪条是真的。放单例里，一个进程只留一条。
     */
    var bootListMarked by mutableStateOf(false)
    var bootNetMarked by mutableStateOf(false)
}

/** 详情缓存：同一张卡第二次点开秒开 */
private val detailCache = HashMap<String, ShopItem>()

/** 打开详情浮层；不切页签，关掉后回到当前页（任务页进来就回下载页）。 */
fun openShopDetail(item: ShopItem, cache: Boolean = false) {
    if (item.id.isBlank()) return
    if (cache) detailCache[item.id] = item
    BrowseStore.historyOpen = false
    GlassBridge.detailItem = item
}

/** 年龄分级的官方分组名 / 默认勾选的官方 tag 名（/api/filters 返回的英文原名） */
private const val AGE_GROUP = "Age Rating"
private const val AGE_DEFAULT = "Everyone"
/**
 * 进程内分组多久算过期，和服务端 src/workshop.js 的 FILTERS_TTL 对齐：
 * 过期了才重新请求一次，免得每次切回工坊都白打一遍接口。
 */
private const val FiltersTTL = 30L * 60 * 1000

/**
 * 磁盘里那份首屏列表多久算「还新鲜」。
 *
 * 冷启动的 /api/browse 要跨境打一次 Steam，实测 6~12 秒；而界面 77ms 就把磁盘那份铺上了。
 * 十分钟内列表几乎不会变，干脆不再打这一枪：省掉一整轮跨境请求和随之而来的列表跳动。
 * 下拉刷新、改筛选、翻页都会走 tick++ 绕开这里，用户想立刻要新的随时能给。
 */
private const val BrowseFreshMs = 10L * 60 * 1000

/**
 * 首屏列表磁盘缓存。
 *
 * 冷启动时 /api/browse 要跨境打一次 Steam（实测 1.5 秒），启动页到界面就绪只要 400ms 左右，
 * 所以「先看上次的列表、后台再刷新」比「干等一次跨境请求」体感好得多。
 *
 * 只缓存第一页、且只缓存默认筛选（只有 Everyone 一条）的结果：
 * 用户自己勾过筛选的话，缓存下来的列表和下次冷启动的默认筛选对不上，铺上去会跳一下，不如不铺。
 */
private fun browseCacheFile(context: android.content.Context) =
    java.io.File(context.filesDir, "browse-cache.json")

/**
 * 缓存键只放同步可得的条件；分组结构放到值里，恢复时不再比对。
 * 服务地址必须进 key：本地模式和远程模式看到的是两份列表，串着铺会张冠李戴。
 */
private fun pickedKey(picked: Map<String, Set<String>>): String =
    picked.keys.sorted().joinToString("|") { k ->
        "$k=" + picked[k].orEmpty().sorted().joinToString(",")
    }

private fun browseCacheKey(picked: Map<String, Set<String>>): String =
    "${Api.base}|${BrowseStore.query}|${BrowseStore.sort}|${BrowseStore.days}|${pickedKey(picked)}"

private fun isDefaultPicked(p: Map<String, Set<String>>): Boolean {
    if (p.size != 1) return false
    val selected = p.values.first()
    return selected.size == 1 && selected.contains(AGE_DEFAULT)
}

/**
 * 本地服务端口还没起监听时的连接错误。
 *
 * 冷启动 200ms 内一定会撞上（诊断包里 filters 在 86ms 就发出了，Node 346ms 才可连），
 * 这不是「失败」，只是还没好。
 */
private fun isPortClosed(e: Throwable): Boolean {
    val m = (e.message ?: "") + " " + (e.cause?.message ?: "")
    return m.contains("Failed to connect", true) || m.contains("ECONNREFUSED", true) ||
        m.contains("Connection refused", true) || m.contains("refused", true) ||
        m.contains("无法连接", true)
}

/**
 * 遇到「端口没开」就退避重试，其它错误原样抛出。
 *
 * 之前这里只有列表侧有 warming 兜底，filters 撞上冷启动就直接被 runCatching 吞掉，
 * 结果首刷分组要等到下一次重组（诊断包里等了 20 秒）才重发。
 */
private suspend fun <T> retryWhileNodeStarting(
    what: String,
    tries: Int = 15,
    gapMs: Long = 400L,
    block: suspend () -> T,
): T {
    var attempt = 0
    while (true) {
        try {
            return block()
        } catch (c: kotlinx.coroutines.CancellationException) {
            throw c
        } catch (e: Exception) {
            if (!isPortClosed(e) || attempt >= tries) throw e
            attempt++
            if (attempt == 1 || attempt == tries) {
                BootTrace.mark("$what 撞上 Node 未就绪（第 $attempt 次重试）")
            }
            delay(gapMs)
        }
    }
}

private suspend fun saveBrowseCache(
    context: android.content.Context,
    key: String,
    total: Int,
    list: List<ShopItem>,
) = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
    runCatching {
        val arr = JSONArray()
        list.forEach { it ->
            arr.put(JSONObject().apply {
                put("id", it.id)
                put("title", it.title)
                put("preview", it.preview)
                put("author", it.author)
                put("creator", it.creator)
                put("description", it.description)
                put("subscriptions", it.subscriptions)
                put("fileSize", it.fileSize)
                put("tags", JSONArray(it.tags))
            })
        }
        val root = JSONObject().apply {
            put("at", System.currentTimeMillis())
            put("key", key)
            put("total", total)
            put("items", arr)
        }
        browseCacheFile(context).writeText(root.toString())
    }
}

/** 磁盘那份首屏列表有多旧（毫秒）；文件不存在就当作无穷旧，让调用方照常刷新 */
private fun browseCacheAgeMs(context: android.content.Context): Long {
    val f = browseCacheFile(context)
    if (!f.exists()) return Long.MAX_VALUE
    return System.currentTimeMillis() - f.lastModified()
}

private fun loadBrowseCache(context: android.content.Context, key: String): Pair<Int, List<ShopItem>>? {
    return runCatching {
        val f = browseCacheFile(context)
        if (!f.exists()) return null
        // 超过一天就不铺了：壁纸列表变化快，铺太旧的反而误导
        if (System.currentTimeMillis() - f.lastModified() > 24 * 60 * 60 * 1000L) return null
        val root = JSONObject(f.readText())
        if (root.optString("key") != key) return null
        val arr = root.optJSONArray("items") ?: return null
        val list = (0 until arr.length()).mapNotNull { i -> arr.optJSONObject(i)?.toShopItem() }
        if (list.isEmpty()) return null
        root.optInt("total", list.size) to list
    }.getOrNull()
}

/**
 * 缓存没命中时给一行原因，别再让诊断包里只剩「没有那条日志」。
 * 只覆盖五种：没文件 / 超一天 / key 不符 / 空列表 / 读坏了。
 */
private fun browseCacheMissReason(context: android.content.Context, key: String): String {
    val f = browseCacheFile(context)
    if (!f.exists()) return "文件不存在"
    if (System.currentTimeMillis() - f.lastModified() > 24 * 60 * 60 * 1000L) return "超过一天"
    val root = runCatching { JSONObject(f.readText()) }.getOrNull() ?: return "解析失败"
    val saved = root.optString("key")
    if (saved != key) return "key 不符（缓存 $saved，本次 $key）"
    val arr = root.optJSONArray("items")
    if (arr == null || arr.length() == 0) return "空列表"
    return "内容不可用"
}

/** 工坊：大图双列卡片 + 排序 + 完整筛选（与网页版一致） */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun BrowseScreen() {
    var items by remember { mutableStateOf(BrowseStore.items ?: emptyList()) }
    var loading by remember { mutableStateOf(BrowseStore.items == null) }
    var error by remember { mutableStateOf<String?>(null) }
    // 冷启动时本地 Node 还没起来：这不算错误，是「正在初始化」，等后端就绪自动刷新一次
    var warming by remember { mutableStateOf(false) }
    // 分组在单例里：悬浮筛选层画在内容层之上，需要共用同一份
    val groups = BrowseStore.groups
    val picked = BrowseStore.picked
    val pickedItems = BrowseStore.pickedItems
    var total by remember { mutableStateOf(BrowseStore.total) }
    var needLogin by remember { mutableStateOf(false) }
    var batchBusy by remember { mutableStateOf(false) }
    var tick by remember { mutableStateOf(0) }
    var warning by remember { mutableStateOf<String?>(null) }
    // 无限下拉：拉到底继续上拉就续一页；endReached 说明后端已经给不出新条目，
    // limitReached 说明是自己这边的条数上限了（两者提示文案不同）
    var loadingMore by remember { mutableStateOf(false) }
    var endReached by remember { mutableStateOf(false) }
    var limitReached by remember { mutableStateOf(false) }
    val store = BrowseStore
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    // 每次重新刷新第一页都递增代次并取消旧续页，防止旧续页把结果追加到新筛选/新列表上
    val loadGen = remember { java.util.concurrent.atomic.AtomicInteger(0) }
    val loadMoreJob = remember { java.util.concurrent.atomic.AtomicReference<Job?>(null) }

    // 解析逻辑单独拎出来：本地缓存与线上结果共用（缓存先上屏，冷启动不再干等网络）
    // moveDefaults=false 表示只换分组、不动 picked
    val applyFilters: (JSONObject, Boolean) -> Unit = { res, moveDefaults ->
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
        val nextGroups = if (arr == null) emptyList() else (0 until arr.length()).mapNotNull { i ->
            val g = arr.optJSONObject(i) ?: return@mapNotNull null
            val name = g.str("name")
            val tags = g.arrOf("tags")?.let { a ->
                (0 until a.length()).mapNotNull { j ->
                    val t = a.optJSONObject(j) ?: return@mapNotNull null
                    val raw = t.str("name")
                    if (raw.isBlank()) return@mapNotNull null
                    val zh = tagLabel[raw] ?: tagZh(raw)
                    zh to raw
                }
            } ?: emptyList()
            if (name.isBlank() || tags.isEmpty()) null
            else FilterGroup(name, groupLabel[name] ?: GROUP_ZH[name] ?: name, tags)
        }
        BrowseStore.groups = nextGroups
        // 默认勾选的「全年龄」在分组到位前是按官方英文名硬写的；万一官方改了分组名，
        // 勾选就会挂在没人认识的分组下——界面看不到已选，请求却还带着它。
        // 分组一到就按 tag 英文名做一次映射：找到真正包含 Everyone 的分组，把勾选挪过去。
        val ageGroup = if (!moveDefaults) null else nextGroups.firstOrNull { it.name == AGE_GROUP }
            ?: nextGroups.firstOrNull { gr -> gr.tags.any { it.second.equals(AGE_DEFAULT, true) } }
        if (ageGroup != null) {
            val raw = ageGroup.tags.firstOrNull { it.second.equals(AGE_DEFAULT, true) }?.second
            // 只有「分组名和硬写的对不上」时才搬运；fromHardcode 为 null 说明用户已经点过
            // 「清空」，这里绝不能再补回来，否则清空按钮看起来就没生效
            val fromHardcode = if (ageGroup.name != AGE_GROUP) picked.remove(AGE_GROUP) else null
            if (raw != null && fromHardcode != null) {
                picked[ageGroup.name] = picked[ageGroup.name].orEmpty() + raw
            }
        }
    }

    // 筛选分组是异步来的（先本地缓存、再网络）。默认「全年龄」要落到请求里，就得等分组到位：
    // 分组没到时 groupsJson 只认已加载的分组，会把它丢掉，首页就把成人内容一起拉进来了。
    // 进程里已经有分组（上次进过工坊），就直接放行：默认勾选早搬运好了，不用再等一次。
    var filtersReady by remember { mutableStateOf(BrowseStore.groups.isNotEmpty()) }

    LaunchedEffect(Unit) {
        val prefs = context.getSharedPreferences("ui_prefs", android.content.Context.MODE_PRIVATE)
        val now = System.currentTimeMillis()
        // 内存里这份还新鲜、服务端也没换：直接放行首屏，不再读盘、不再请求。
        // 不拦这一下的话，每次从别的页签切回工坊都会重打一次 /api/filters 再写一次盘。
        // 另外「上一次请求还在飞」时也别再发一次：等它回来会自己 applyFilters，
        // 否则弱网下首刷要 2~3 秒，这期间的页面重建会叠出第二、第三个同样的请求。
        if (BrowseStore.groups.isNotEmpty() && BrowseStore.filtersBase == Api.base &&
            (BrowseStore.filtersLoading || now - BrowseStore.filtersAt in 0 until FiltersTTL)
        ) {
            filtersReady = true
            return@LaunchedEffect
        }
        // 换了服务端（本地/远程切换）就不能用旧分组：两边的分组结构可能对不上，宁可重拿一次。
        // filtersBase 为空表示本次进程还没拿到过分组，盘里那份仍然可用。
        val sameBase = BrowseStore.filtersBase.isEmpty() || BrowseStore.filtersBase == Api.base
        val cached = (if (sameBase) BrowseStore.filtersJson else null) ?: runCatching {
            prefs.getString("filters_json", null)?.let { JSONObject(it) }
        }.getOrNull()
        if (cached != null) {
            // 有缓存就立刻放行首屏：网络那次请求只用来更新分组，不再挡列表。
            // 代价是官方改了分组名/新增分组时，这一屏仍按上次的结构发条件（本地缓存会随后被覆盖）。
            runCatching { applyFilters(cached, true) }
            filtersReady = true
            BootTrace.mark("filters 命中本地缓存，首屏放行")
            if (GlassBridge.dataSaverConfig.skipBrowseRefresh) {
                BrowseStore.filtersLoading = false
                return@LaunchedEffect
            }
        }
        BrowseStore.filtersLoading = true
        try {
            // 分组是全进程共用的，而 LaunchedEffect 在离开工坊页时会被取消：
            // 不用 NonCancellable 的话，切页签会把刚发出的请求连同结果一起丢掉，
            // 切回来又发一次——弱网下就是日志里那对「命中缓存 + 网络刷新完成」的来源。
            withContext(NonCancellable) {
                runCatching {
                    // 服务端有缓存时会先回上次的分组并标 stale=1，同时自己后台刷新。
                    // 这里在空闲时补拉两次：拿到新分组就覆盖，拿不到就继续用旧的，不挡界面。
                    var tries = 0
                    while (true) {
                        val touchAtRequest = BrowseStore.pickedTouch
                        val res = retryWhileNodeStarting("filters") { Api.get("/api/filters") }
                        // 请求在飞的这段时间用户可能点过筛选：动过就只换分组，不重跑默认勾选搬运
                        applyFilters(res, BrowseStore.pickedTouch == touchAtRequest)
                        val raw = res.toString()
                        // 内容没变就不写盘：切页签回来这条路径一天要走上百次，省掉重复的 IO
                        if (prefs.getString("filters_json", null) != raw) {
                            runCatching { prefs.edit().putString("filters_json", raw).apply() }
                        }
                        BrowseStore.filtersJson = res
                        BrowseStore.filtersAt = System.currentTimeMillis()
                        BrowseStore.filtersBase = Api.base
                        val stale = res.optBoolean("stale", false)
                        BootTrace.mark(
                            if (stale) "filters 返回缓存分组（后台刷新中，第 ${tries + 1} 次）"
                            else "filters 网络刷新完成（用户已交互=${BrowseStore.pickedTouch != touchAtRequest}）"
                        )
                        if (!stale || tries >= 2) break
                        tries++
                        delay(if (tries == 1) 6_000L else 20_000L)
                    }
                }.onFailure {
                    // 以前这里是静默的：首刷失败连一行日志都不留，诊断包里只能靠「20 秒后才重试」反推
                    BootTrace.mark("filters 刷新失败：" + (it.message ?: it::class.simpleName))
                }
            }
        } finally {
            BrowseStore.filtersLoading = false
        }
        // 没有缓存才让网络这次决定首屏；有缓存时这里已经是 true，重复赋值不会触发重组
        filtersReady = true
    }

    // 冷启动先把上次的第一页铺上，后台再刷新。放在列表请求那段之前，保证它先跑。
    LaunchedEffect(Unit) {
        if (BrowseStore.items != null || !isDefaultPicked(picked)) return@LaunchedEffect
        val key = browseCacheKey(picked)
        val hit = loadBrowseCache(context, key)
        if (hit == null) {
            // 没命中也要留一行：以前这里静默返回，诊断包里只看到「首屏慢」，分不清是没缓存还是缓存不能用
            BootTrace.mark("工坊首屏无缓存：${browseCacheMissReason(context, key)}")
            return@LaunchedEffect
        }
        items = hit.second
        total = hit.first
        BrowseStore.items = items
        BrowseStore.total = total
        BrowseStore.itemsFromDisk = true
        loading = false
        // 用户这时候已经能看见列表了，就绪就该记在这里；记到后面那次网络刷新上会凭空多出十几秒
        if (!BrowseStore.bootListMarked) {
            BrowseStore.bootListMarked = true
            BootTrace.mark("工坊首屏列表就绪（${items.size} 条，来自磁盘缓存）")
        }
    }

    // 悬浮层画在最外层（在玻璃源之上才折射得到背景），那边改条件后只推一个计数过来
    LaunchedEffect(BrowseStore.changedTick) {
        if (BrowseStore.changedTick > 0) tick++
    }

    LaunchedEffect(tick, filtersReady) {
        // 分组还没就位就先别发列表请求：等 filtersReady 翻转（缓存/网络任一到达）会重进这里，
        // 那时默认条件已经在 picked 里了，第一屏就是过滤后的结果，不会先闪一下成人内容。
        if (!filtersReady) return@LaunchedEffect
        // 只是切回了工坊（tick 还是 0）并且有内存里的列表：保持列表和滚动位置，不重抓。
        // 从磁盘恢复的那份必须放行（itemsFromDisk），否则冷启动这一次就永远不刷新了。
        if (tick == 0 && BrowseStore.items != null && !BrowseStore.itemsFromDisk) {
            loading = false
            return@LaunchedEffect
        }
        // 磁盘那份还在新鲜期内：这一轮不打网络。冷启动那 6~12 秒就是为「列表可能变了」付的，
        // 十分钟内不值得；下拉刷新 / 改条件 / 翻页都会 tick++，这里只挡冷启动这一次。
        if (tick == 0 && BrowseStore.itemsFromDisk && browseCacheAgeMs(context) < BrowseFreshMs) {
            BrowseStore.itemsFromDisk = false
            loading = false
            BootTrace.mark("工坊首屏列表仍在新鲜期内，跳过网络刷新")
            return@LaunchedEffect
        }
        // 省流模式「启动不自动刷新工坊」：已有列表（内存或磁盘缓存）时保持原样，手动下拉/改筛选仍会刷新
        if (tick == 0 && BrowseStore.items != null && GlassBridge.dataSaverConfig.skipBrowseRefresh) {
            BrowseStore.itemsFromDisk = false
            loading = false
            BootTrace.mark("省流模式：跳过工坊列表启动自动刷新")
            return@LaunchedEffect
        }
        val gen = loadGen.incrementAndGet()
        loadMoreJob.getAndSet(null)?.cancel()
        loading = true
        error = null
        // 重新拉第一页：续页状态一起归零，否则上一轮的「到底了」会把下拉续页锁死
        endReached = false
        limitReached = false
        loadingMore = false
        // 真正重新拉（下拉刷新/翻页/切筛选）就回顶部，别把旧位置恢复出来
        BrowseStore.scrollIndex = 0
        // 登录态每次刷新都重算：设置页里登录/退出后回到工坊，横幅必须跟着变
        runCatchingCancellable {
            val cfg = Api.get("/api/config")
            needLogin = !cfg.optBoolean("loggedIn", false)
        }
        runCatching { BrowseStore.needLogin = needLogin }
        try {
            val q = URLEncoder.encode(store.query, "UTF-8")
            val g = URLEncoder.encode(groupsJson(groups, picked), "UTF-8")
            val d = if (store.sort == "trend" && store.days > 0) store.days else 0
            val res = retryWhileNodeStarting("工坊列表") {
                Api.get("/api/browse?search=$q&sort=${store.sort}&days=$d&groups=$g&page=${store.page}&perPage=30&pages=${store.depth}")
            }
            // 等待期间如果又触发了新一轮刷新，这一轮的旧结果不能再覆盖新列表
            if (loadGen.get() != gen) return@LaunchedEffect
            val arr = res.arrOf("items")
            val fetched = if (arr == null) emptyList() else (0 until arr.length()).mapNotNull { i ->
                arr.optJSONObject(i)?.toShopItem()
            }
            val resError = res.str("error")
            // 504 是后端主动给的「工坊刷新超时」，不是列表真空了；此时必须保留旧列表。
            // 注意 Api 对非 2xx 不抛异常，而是回一个带 error/_code 的 JSON，不能只靠下面的 catch。
            val browseTimedOut = res.intOf("_code") == 504
            // 空数组不代表「列表真的变空了」：服务端解析不到条目时（风控/网络拦截）会回空列表 + warning。
            // 照单全收就会把界面清空、还把空列表写进磁盘缓存，下次冷启动连旧的都铺不出来。
            val keepOld = fetched.isEmpty() && items.isNotEmpty() &&
                ((resError.isEmpty() && isDefaultPicked(picked)) || browseTimedOut)
            if (keepOld) {
                warning = res.str("warning").ifEmpty {
                    if (browseTimedOut) resError
                    else t("本次没有取到内容，已保留上次结果", "Nothing fetched this time — kept the previous list")
                }
                BrowseStore.itemsFromDisk = false
                warming = false
                if (!BrowseStore.bootListMarked) {
                    BrowseStore.bootListMarked = true
                    BootTrace.mark("工坊列表返回空，保留上次 ${items.size} 条")
                }
            } else {
                items = fetched
                total = res.intOf("total")
                BrowseStore.items = fetched
                BrowseStore.total = total
                BrowseStore.itemsFromDisk = false
                warming = false
                // 只缓存默认筛选下的第一页：其它条件下次冷启动对不上，铺出来会跳。
                // 空列表也不落盘：写进去等于把上一份好缓存抹掉
                if (store.page == 1 && isDefaultPicked(picked) && fetched.isNotEmpty()) {
                    saveBrowseCache(context, browseCacheKey(picked), total, fetched)
                }
                if (!BrowseStore.bootListMarked) {
                    BrowseStore.bootListMarked = true
                    BootTrace.mark("工坊首屏列表就绪（${fetched.size} 条，来自网络）")
                } else if (!BrowseStore.bootNetMarked) {
                    // 缓存已经先铺过一屏，这条只说明「网络数据到了」，别和首屏就绪混在一起
                    BrowseStore.bootNetMarked = true
                    BootTrace.mark("工坊列表首次网络刷新完成（${fetched.size} 条）")
                }
                // warning 只是「这次抓取有点异常」，不能当致命错误弹大卡片（筛选无结果也会走到这里）
                warning = res.str("warning").ifEmpty { null }
            }
            if (!keepOld && fetched.isEmpty() && resError.isNotEmpty()) {
                val h = res.str("hint")
                error = if (h.isEmpty()) resError else "$resError\n\n$h"
            }
        } catch (c: CancellationException) {
            // 筛选就绪/刷新会重启这个 LaunchedEffect；取消不是网络错误，不能把取消文案显示到界面
            throw c
        } catch (e: Exception) {
            if (loadGen.get() != gen) return@LaunchedEffect
            val msg = e.message ?: t("无法连接本地服务","Can't reach the local service")
            // 手里已经有列表（磁盘缓存/上一轮结果）时不要把红字盖在页面上：能看的内容比报错重要
            if (items.isEmpty()) {
                error = msg
            } else {
                warning = t("刷新失败，显示的是上次结果：","Refresh failed — showing the previous list: ") + msg
            }
            // 端口都还没开：冷启动刚打开 App 就是这个样子，别把 connection refused 甩给用户
            warming = items.isEmpty() && isPortClosed(e)
        } finally {
            // 被新 effect 取消时 loading 已由新一轮接管，别把它的加载态清掉
            if (isActive) loading = false
        }
    }

    // 拉到底继续上拉：按当前「每页条数」再要一页，追加到已加载列表后面，不动滚动位置
    suspend fun loadMorePage() {
        if (loadingMore || loading || endReached || limitReached) return
        // 已经到上限就别再发了；不设上限的话，一路拉下去列表会无限长，首页越用越卡
        val room = LoadMoreCap - items.size
        if (room <= 0) { limitReached = true; return }
        val gen = loadGen.get()
        val self = kotlinx.coroutines.currentCoroutineContext()[Job]
        val nextPage = store.page + store.depth
        loadingMore = true
        loadMoreJob.set(self)
        try {
            val q = URLEncoder.encode(store.query, "UTF-8")
            val g = URLEncoder.encode(groupsJson(groups, picked), "UTF-8")
            val d = if (store.sort == "trend" && store.days > 0) store.days else 0
            val res = Api.get("/api/browse?search=$q&sort=${store.sort}&days=$d&groups=$g&page=$nextPage&perPage=30&pages=${store.depth}")
            if (loadGen.get() != gen) return
            val code = res.intOf("_code")
            val resError = res.str("error")
            // 续页接口非 2xx（504/500/401 等）时 Api.get 仍会返回错误 JSON：
            // 不能把它当成空列表推进页码并标 endReached，否则用户再也拉不出下一页
            if (code !in 200..299 || resError.isNotEmpty()) {
                warning = t("加载更多失败：","Failed to load more: ") + resError.ifEmpty { "HTTP $code" }
                return
            }
            val arr = res.arrOf("items")
            val more = if (arr == null) emptyList() else (0 until arr.length()).mapNotNull { i ->
                arr.optJSONObject(i)?.toShopItem()
            }
            // 分页期间后端有新条目插到前面会让相邻页重叠，按 id 去重，别让同一张卡片出现两次
            val seen = items.mapTo(HashSet()) { it.id }
            val fresh = more.filter { it.id !in seen }
            // 一页可能比剩余额度大（150 条/页时很常见）：只补到上限，不要一口气冲过头
            val added = fresh.take(room)
            val merged = if (added.isEmpty()) items else items + added
            items = merged
            BrowseStore.items = merged
            total = res.intOf("total")
            BrowseStore.total = total
            store.page = nextPage
            if (added.size < fresh.size || merged.size >= LoadMoreCap) limitReached = true
            if (fresh.isEmpty() || merged.size >= total) endReached = true
        } catch (c: CancellationException) {
            throw c
        } catch (e: Exception) {
            // 续页失败不弹错误卡片：已加载的内容照样能看，再滑一次还会重试
            if (loadGen.get() == gen) {
                warning = t("加载更多失败，稍后再试：","Failed to load more — try again: ") + (e.message ?: "")
            }
        } finally {
            if (loadGen.get() == gen) {
                loadingMore = false
                if (self != null) loadMoreJob.compareAndSet(self, null)
            }
        }
    }

    // 初始化态：每 400ms 探一次本地服务，通了就自动刷新一次列表（最多等 60 秒）
    LaunchedEffect(warming) {
        if (!warming) return@LaunchedEffect
        var tries = 0
        while (warming && tries < 150) {
            delay(400)
            tries++
            val up = runCatchingCancellable { Api.get("/api/config") }.isSuccess
            if (up) {
                warming = false
                store.page = 1
                tick++
                break
            }
        }
    }

    val gridState = rememberLazyGridState()
    // 可视区内的工坊条目 id：只有这些缩略图播放动图，滑出可视区（包括预取但未露出的项）暂停，
    // 避免玻璃背后一堆 GIF/WebP 持续动画导致每帧整屏重录。
    val visibleGridIds by remember(gridState) {
        derivedStateOf {
            gridState.layoutInfo.visibleItemsInfo.asSequence()
                .mapNotNull { it.key as? String }
                .toSet()
        }
    }
    // 省流「停止翻页预取」开启时，保持「拉到底再上拉」手动加载；否则接近底部提前预取下一页
    LaunchedEffect(gridState, items.size, GlassBridge.dataSaverConfig.disablePrefetch) {
        if (GlassBridge.dataSaverConfig.disablePrefetch || items.size < 10) return@LaunchedEffect
        snapshotFlow {
            val info = gridState.layoutInfo
            val last = info.visibleItemsInfo.lastOrNull()?.index ?: -1
            info.totalItemsCount > 0 && last >= info.totalItemsCount - 5
        }.collect { near ->
            if (near && !loadingMore && !loading && !endReached && !limitReached) {
                loadMorePage()
            }
        }
    }
    // 底栏双击本页：回到顶部
    // 这里 key 是自增计数：动画过程中 key 不会再变，Rolling 动画不会被重组打断
    LaunchedEffect(GlassBridge.scrollTopTick) {
        if (GlassBridge.scrollTopTick > 0) runCatchingCancellable { gridState.animateScrollToItem(0) }
    }

    // 上滑隐藏底栏，下滑再出现。
    // 只认「用户真的在滑」的位移（isScrollInProgress），并且到底后不再因为回弹显示底栏，
    // 否则快速滑到底的一次回弹就能把底栏弹出来盖住分页条。
    LaunchedEffect(gridState) {
        var last = 0
        // 同方向累计位移：逐帧的滚动量只有几像素，单帧永远够不到阈值
        var acc = 0
        snapshotFlow {
            if (gridState.isScrollInProgress) {
                Triple(gridState.firstVisibleItemIndex * 1000 + gridState.firstVisibleItemScrollOffset, true, gridState.canScrollForward)
            } else {
                Triple(0, false, false)
            }
        }.collect { (pos, scrolling, canFwd) ->
            if (!scrolling) {
                acc = 0
                return@collect
            }
            BrowseStore.historyOpen = false
            BrowseStore.scrollIndex = gridState.firstVisibleItemIndex
            val d = pos - last
            if ((acc > 0 && d < 0) || (acc < 0 && d > 0)) acc = 0
            acc += d
            // 上滑（手指往上推、列表内容跟着走）：收起顶栏和底栏
            if (acc > 24) {
                GlassBridge.navVisible = false
                GlassBridge.topBarVisible = false
            } else if (acc < -24 && canFwd) {
                // 下拉：先恢复顶部的搜索/筛选悬浮层，底栏一起回来
                GlassBridge.topBarVisible = true
                GlassBridge.navVisible = true
            }
            // 已经滚回最顶上：一定展开（否则顶部会留一段没有搜索框的空白）
            if (gridState.firstVisibleItemIndex == 0 && gridState.firstVisibleItemScrollOffset < 12) {
                GlassBridge.topBarVisible = true
            }
            if (kotlin.math.abs(acc) > 24) acc = 0
            last = pos
        }
    }
    // 切回来时回到上次的位置（列表缓存没有重建，scrollToItem 一次就够）
    var restored by remember { mutableStateOf(false) }
    LaunchedEffect(items.size) {
        if (!restored && items.isNotEmpty()) {
            restored = true
            if (BrowseStore.scrollIndex > 0) gridState.scrollToItem(BrowseStore.scrollIndex)
        }
    }

    // 底栏是 overlay，浮层要自己让开：批量栏 > 底栏 > 什么都没有
    val floatBottom = when {
        pickedItems.isNotEmpty() -> 104.dp
        GlassBridge.navVisible -> 84.dp
        else -> 14.dp
    }

    // 下拉刷新的指示器不在这一层画：这一层在悬浮搜索栏下面，拉出来的转圈会被它挡掉。
    // 这里只把「拉了多远 / 是否正在刷」同步到 GlassBridge，由最外层 overlay（比悬浮栏更晚画）去画。
    val refreshState = rememberPullToRefreshState()
    val refreshingNow = loading && items.isNotEmpty()
    LaunchedEffect(refreshState) {
        snapshotFlow { refreshState.distanceFraction }.collect { GlassBridge.refreshPull = it }
    }
    LaunchedEffect(refreshingNow) { GlassBridge.refreshActive = refreshingNow }

    Column(Modifier.fillMaxSize()) {
        Box(Modifier.weight(1f)) {
            PullToRefreshBox(
                isRefreshing = refreshingNow,
                onRefresh = { store.page = 1; tick++ },
                modifier = Modifier.fillMaxSize(),
                state = refreshState,
                // 自带指示器画在悬浮层下面，看不见：这里留空，改由 WorkshopRefreshBadge 画在最前面
                indicator = {},
            ) {
                when {
                    loading && items.isEmpty() -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        Text(t("正在初始化，请稍后…", "Starting up, hang on…"), color = Glass.InkFaint, fontSize = 12.sp)
                    }
                    error != null && items.isEmpty() -> Column(
                        Modifier.fillMaxSize().verticalScroll(rememberScrollState()),
                    ) {
                        Spacer(Modifier.height(FloatBarSpace))
                        BrowseHeader(needLogin)
                        GlassHint(
                            if (warming) t("正在初始化，请稍后…", "Starting up, hang on…") else error!!,
                            Modifier.padding(16.dp),
                        ) {
                            if (!warming) {
                                GlassButton(t("重试", "Retry"), primary = true) {
                                    // 连接失败多半是本地服务还没起来/刚重启：让 Java 侧再探一次端口
                                    runCatching { Native.get()?.startLocal() }
                                    store.page = 1
                                    tick++
                                }
                            }
                        }
                    }
                    items.isEmpty() -> Column(
                        Modifier.fillMaxSize().verticalScroll(rememberScrollState()),
                    ) {
                        Spacer(Modifier.height(FloatBarSpace))
                        BrowseHeader(needLogin)
                        GlassHint(
                            t("没有符合条件的作品。可以减少筛选，或先开加速器再刷新。", "No matching items — try fewer filters, or turn on a VPN and refresh.")
                                + (warning?.let { "\n\n$it" } ?: ""),
                            Modifier.padding(16.dp),
                        ) {
                            GlassButton(t("重试", "Retry"), primary = true) { store.page = 1; tick++ }
                        }
                    }
                    else -> LazyVerticalGrid(
                        // 宽度自适应：竖屏 2 列，横屏/平板自动 3~5 列
                        columns = GridCells.Adaptive(minSize = 172.dp),
                        state = gridState,
                        modifier = Modifier
                            .fillMaxSize()
                            // 续页只认「已经到底 + 再往上拉一把」：滚到底本身不加载。
                            // 用 Initial 通过只观察不消费，列表自己的滑动/回弹完全不受影响。
                            .pointerInput(Unit) {
                                val threshold = 76.dp.toPx()
                                awaitEachGesture {
                                    awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                                    var baseY = Float.NaN
                                    var fired = false
                                    while (true) {
                                        val ev = awaitPointerEvent(PointerEventPass.Initial)
                                        val ch = ev.changes.firstOrNull() ?: break
                                        if (!gridState.canScrollForward) {
                                            // 到底那一刻起算，手指继续上推超过阈值才算「拉了一把」
                                            if (baseY.isNaN()) baseY = ch.position.y
                                            if (!fired && !loadingMore && !endReached && !limitReached &&
                                                baseY - ch.position.y >= threshold
                                            ) {
                                                fired = true
                                                scope.launch { loadMorePage() }
                                            }
                                        } else {
                                            baseY = Float.NaN
                                        }
                                        if (!ch.pressed) break
                                    }
                                }
                            },
                        contentPadding = PaddingValues(
                            start = 14.dp,
                            end = 14.dp,
                            // 顶部让开悬浮的搜索/筛选层：列表从它下面穿过去，不再挤在内容流里
                            top = FloatBarSpace,
                            bottom = if (GlassBridge.navVisible) 98.dp else 26.dp,
                        ),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        item(span = { GridItemSpan(maxLineSpan) }) {
                            BrowseHeader(needLogin)
                        }
                        items(items, key = { it.id }) { item ->
                            ShopCard(
                                item = item,
                                animate = item.id in visibleGridIds,
                                picked = item.id in pickedItems,
                                // 有选中了就是多选态：单击卡片 = 勾选/取消，不再进详情
                                selectMode = pickedItems.isNotEmpty(),
                                onLongPress = {
                                    // 长按进多选并勾上这一张
                                    pickedItems[item.id] = item
                                },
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
                                        GlassBridge.requestedTab = 4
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
                                onClick = { openShopDetail(item) },
                            )
                        }
                        // 底部尾巴：只提示 + 显示加载状态，滚到这里不自动加载（由上面的手势判定触发）
                        item(span = { GridItemSpan(maxLineSpan) }) {
                            LoadMoreFooter(
                                loading = loadingMore,
                                end = endReached,
                                limit = limitReached,
                                empty = items.isEmpty(),
                            )
                        }
                    }
                }
            }

            if (pickedItems.isNotEmpty()) {
                Column(
                    Modifier
                        .align(Alignment.BottomCenter)
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 8.dp)
                        .shadow(16.dp, RoundedCornerShape(24.dp), clip = false)
                        .clip(RoundedCornerShape(24.dp))
                        .background(Glass.cardHigh)
                        .padding(horizontal = 14.dp, vertical = 10.dp),
                ) {
                    // 第一行：数量 + 两个图标键（清空 / 打包下载）
                    // 之前数量文字和画质胶囊挤同一行，文字被压成"已选 6 项"只剩一点点宽
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            t("已选 ${pickedItems.size} 项", "${pickedItems.size} selected"),
                            color = Glass.Ink,
                            fontSize = 13.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            modifier = Modifier.weight(1f),
                        )
                        Box(
                            Modifier
                                .size(34.dp)
                                .clip(RoundedCornerShape(50))
                                .background(Glass.chipSolid)
                                .border(1.dp, Glass.stroke, RoundedCornerShape(50))
                                .clickable { pickedItems.clear() },
                            contentAlignment = Alignment.Center,
                        ) { Text("✕", color = Glass.InkDim, fontSize = 13.sp) }
                        Spacer(Modifier.width(8.dp))
                        Box(
                            Modifier
                                .size(38.dp)
                                .clip(RoundedCornerShape(50))
                                .background(if (batchBusy) Glass.chipSolid else Glass.Blue)
                                .clickable(enabled = !batchBusy) {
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
                                },
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                if (batchBusy) "…" else "↓",
                                color = Color.White,
                                fontSize = 15.sp,
                                fontWeight = FontWeight.Bold,
                            )
                        }
                    }
                    Spacer(Modifier.height(8.dp))
                    // 第二行：画质档位独占一行，不再和文字抢宽度
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        listOf("smooth" to t("流畅", "Smooth"), "balanced" to t("均衡", "Balanced"), "high" to t("高画质", "High")).forEach { (k, label) ->
                            GlassChoiceChip(label, store.batchPreset == k) { store.batchPreset = k }
                        }
                    }
                }
            }
        }
    }

}

/** 工坊头部：只留未登录提示。标题已去掉（悬浮层上去之后这块只剩一段空白），没有提示时整块不占位 */
@Composable
private fun BrowseHeader(needLogin: Boolean) {
    if (!needLogin) return
    Column(Modifier.fillMaxWidth()) {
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
                modifier = Modifier.clickable { GlassBridge.requestedTab = 4 },
            )
        }
        Spacer(Modifier.height(4.dp))
    }
}

private fun pickedCount(m: Map<String, Set<String>>): Int = m.values.sumOf { it.size }

private fun groupsJson(groups: List<FilterGroup>, picked: Map<String, Set<String>>): String {
    val out = JSONArray()
    groups.forEach { g ->
        val set = picked[g.name] ?: return@forEach
        if (set.isEmpty()) return@forEach
        val tags = JSONArray()
        // 后端只认字符串数组（网页版就是 Array.from(set)），传对象会被读成 "[object Object]"
        set.forEach { name -> tags.put(name) }
        out.put(JSONObject().put("name", g.name).put("tags", tags))
    }
    // 分组一个都没拉到（首次启动又离线 / 接口挂了）时，默认的年龄分级还是要发出去：
    // 后端只按 tag 名过滤，分组名只是结构，官方英文名可以直接用，别让默认条件悄悄失效
    if (groups.isEmpty()) {
        val set = picked[AGE_GROUP].orEmpty()
        if (set.isNotEmpty()) {
            val tags = JSONArray()
            set.forEach { name -> tags.put(name) }
            out.put(JSONObject().put("name", AGE_GROUP).put("tags", tags))
        }
    }
    // 空数组代表「明确不加标签过滤」（用户清空筛选）；不能省成空串，否则服务端分不清
    // 是主动清空还是参数丢失。后端对缺失的 groups/tags 会直接 400。
    return out.toString()
}

data class FilterGroup(val name: String, val label: String, val tags: List<Pair<String, String>>)

/** 手绘放大镜：之前用 "⌕" 字形，换字体/换字号就糊，跟其它图标也不是一个风格 */
@Composable
fun GlassSearchIcon(tint: Color = Glass.InkDim, size: androidx.compose.ui.unit.Dp = 17.dp) {
    Canvas(Modifier.size(size)) {
        val sw = 1.7.dp.toPx()
        val r = this.size.minDimension * 0.33f
        val c = Offset(this.size.width * 0.42f, this.size.height * 0.42f)
        drawCircle(tint, radius = r, center = c, style = Stroke(sw))
        drawLine(
            tint,
            start = Offset(c.x + r * 0.70f, c.y + r * 0.70f),
            end = Offset(this.size.width - sw, this.size.height - sw),
            strokeWidth = sw,
            cap = StrokeCap.Round,
        )
    }
}

/** 手绘叉号：清空按钮用，字号可控、不会被字体渲染成一小坨 */
@Composable
fun GlassCloseIcon(tint: Color = Glass.InkFaint, size: androidx.compose.ui.unit.Dp = 13.dp) {
    Canvas(Modifier.size(size)) {
        val sw = 1.5.dp.toPx()
        val i = this.size.width * 0.28f
        drawLine(tint, Offset(i, i), Offset(this.size.width - i, this.size.height - i), sw, StrokeCap.Round)
        drawLine(tint, Offset(this.size.width - i, i), Offset(i, this.size.height - i), sw, StrokeCap.Round)
    }
}

/**
 * 工坊顶部悬浮层：搜索 + 排序 + 翻页 + 筛选，整块浮在列表之上（不参与列表测量，滚动时从它下面穿过去）。
 * 整层共用一片玻璃，材质和底栏同一套（同一组 blur / rim / refract 参数、同样的双层投影），
 * 不再是几颗各自带底、缝隙露白的散装胶囊：搜索、排序、翻页、筛选面板全部压在同一块磨砂板上。
 */
@Composable
internal fun WorkshopFloatBar() {
    val store = BrowseStore
    val groups = BrowseStore.groups
    val picked = BrowseStore.picked
    val onChange: () -> Unit = {
        BrowseStore.historyOpen = false
        BrowseStore.changedTick++
    }
    val context = LocalContext.current
    val density = LocalDensity.current
    // 手机横屏/矮屏展开筛选时才收起排序与翻页行，把纵向空间让给筛选列表；
    // 平板（sw600dp+）与车机屏幕更宽裕，保留排序/翻页行。筛选面板高度按当前可用高度动态计算，避免被底栏盖住。
    val config = LocalConfiguration.current
    val screenHeight = config.screenHeightDp.dp
    val automotive = remember(context) {
        context.packageManager.hasSystemFeature(PackageManager.FEATURE_AUTOMOTIVE)
    }
    val largeScreenDevice = automotive || config.smallestScreenWidthDp >= 600
    val compactScreen = config.screenHeightDp < 500 && !largeScreenDevice
    val compactFilters = compactScreen && store.showFilters
    val filterMaxHeight = if (compactScreen) {
        (screenHeight - 230.dp).coerceIn(96.dp, 260.dp)
    } else {
        (screenHeight - 300.dp).coerceIn(140.dp, 360.dp)
    }
    val fx = Glass.config.floatBar
    val scope = rememberCoroutineScope()
    val focus = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    var searchHistory by remember { mutableStateOf(BrowseHistory.searches(context)) }
    var viewedHistory by remember { mutableStateOf(BrowseHistory.viewed(context)) }
    var idSearchBusy by remember { mutableStateOf(false) }

    fun refreshHistory() {
        searchHistory = BrowseHistory.searches(context)
        viewedHistory = BrowseHistory.viewed(context)
    }

    fun submit(rawInput: String) {
        val raw = rawInput.trim()
        if (raw.isEmpty()) {
            BrowseStore.historyOpen = false
            store.query = ""
            store.page = 1
            onChange()
            return
        }
        val itemId = BrowseHistory.parseItemId(raw)
        val term = itemId ?: raw
        BrowseHistory.addSearch(context, term)
        searchHistory = BrowseHistory.searches(context)
        BrowseStore.historyOpen = false
        focus.clearFocus()
        keyboard?.hide()
        if (itemId == null) {
            store.text = raw
            store.query = raw
            store.page = 1
            onChange()
            return
        }
        // 纯数字 / 工坊链接：按 id 精确打开，不再走关键词检索
        store.text = itemId
        if (idSearchBusy) return
        idSearchBusy = true
        scope.launch {
            try {
                val res = runCatchingCancellable { Api.get("/api/item?id=$itemId&strict=1") }.getOrNull()
                val err = res?.str("error").orEmpty()
                val item = res?.takeIf { err.isEmpty() && it.str("id").isNotBlank() }?.toShopItem()
                if (item != null) {
                    openShopDetail(item, cache = true)
                } else if (res?.str("code") == "ITEM_LOOKUP_FAILED") {
                    // Steam 查询失败（常见于代理没连上）：先开占位详情，详情页会继续补
                    val fallback = ShopItem(
                        id = itemId,
                        title = "壁纸 $itemId",
                        preview = "",
                        author = "",
                        description = "",
                        subscriptions = 0,
                        fileSize = 0L,
                        tags = emptyList(),
                    )
                    openShopDetail(fallback, cache = false)
                    Toast.makeText(
                        context,
                        t("Steam 查询失败，已打开占位详情", "Steam lookup failed — opening a placeholder"),
                        Toast.LENGTH_SHORT,
                    ).show()
                } else {
                    Toast.makeText(
                        context,
                        err.ifEmpty { t("没有找到 ID $itemId", "No item found for ID $itemId") },
                        Toast.LENGTH_SHORT,
                    ).show()
                }
            } finally {
                if (isActive) idSearchBusy = false
            }
        }
    }

    LaunchedEffect(BrowseStore.historyOpen) {
        if (BrowseStore.historyOpen) refreshHistory()
    }
    BackHandler(enabled = BrowseStore.pickedItems.isNotEmpty()) {
        BrowseStore.pickedItems.clear()
    }
    BackHandler(enabled = BrowseStore.historyOpen) {
        BrowseStore.historyOpen = false
        keyboard?.hide()
    }

    // 玻璃板比底栏更实一档：底栏底下是卡片缩略图，透一点没关系；
    // 这里底下是标题和文件名，透上去字就叠成一团，所以 alpha 压高、blur 保持底栏那档
    LiquidGlass(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 6.dp),
        radius = FloatBarRadius,
        backdrop = if (fx.samplesBackdrop()) GlassBridge.contentBackdrop else null,
        blurPx = if (fx.blurEnabled) fx.blurRadiusPx else 0f,
        shadowDp = fx.shadowRadiusDp.dp,
        shadowLayers = fx.shadowLayers,
        depth = fx.shadowDepth,
        rimLayers = fx.rimLayers,
        rimAlpha = fx.rimAlpha,
        rimWidthDp = fx.rimWidthDp,
        rimWidthScale = fx.rimWidthScale,
        depthWidthScale = fx.depthWidthScale,
        tintLayers = fx.tintLayers,
        refract = if (fx.refractEnabled) with(density) { fx.refractShiftDp.dp.toPx() } else 0f,
        chroma = if (fx.refractEnabled) fx.chroma else 0f,
        refractBand = fx.refractBandDp.dp,
        tint = FloatBarTint,
        // 无 Backdrop（省电模板/首帧）时退回实底，避免筛选面板只剩一层很薄的透明底
        fallbackSurface = { drawRect(Glass.FloatPanelFallback) },
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = 10.dp, vertical = 10.dp),
        ) {
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                SearchField(
                    modifier = Modifier.weight(1f),
                    value = store.text,
                    onValueChange = { v ->
                        val limited = if (v.length > MaxSearchLength) v.take(MaxSearchLength) else v
                        store.text = limited
                        if (limited.isEmpty()) {
                            refreshHistory()
                            BrowseStore.historyOpen = true
                        } else {
                            BrowseStore.historyOpen = false
                        }
                    },
                    onOpenHistory = {
                        refreshHistory()
                        BrowseStore.historyOpen = true
                    },
                    onClear = {
                        store.text = ""
                        store.query = ""
                        store.page = 1
                        onChange()
                        refreshHistory()
                        BrowseStore.historyOpen = true
                    },
                    onSearch = { submit(store.text) },
                )
                // 筛选键：玻璃板里的一块浅内嵌底，展开时染蓝
                Row(
                    Modifier
                        .height(FloatFieldH)
                        .clip(RoundedCornerShape(50))
                        .background(if (store.showFilters) FloatInsetActive else FloatInset)
                        .clickable {
                            BrowseStore.historyOpen = false
                            store.showFilters = !store.showFilters
                        }
                        .padding(horizontal = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        if (pickedCount(picked) > 0) t("筛选 ·${pickedCount(picked)}", "Filters ·${pickedCount(picked)}")
                        else t("筛选", "Filters"),
                        color = if (store.showFilters) Glass.Blue else Glass.InkDim,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        softWrap = false,
                    )
                }
            }
            AnimatedVisibility(
                visible = BrowseStore.historyOpen,
                enter = expandVertically(
                    animationSpec = tween(durationMillis = 220, easing = FastOutSlowInEasing),
                    expandFrom = Alignment.Top,
                ) + fadeIn(tween(160)),
                exit = shrinkVertically(
                    animationSpec = tween(durationMillis = 180, easing = FastOutSlowInEasing),
                    shrinkTowards = Alignment.Top,
                ) + fadeOut(tween(120)),
            ) {
                SearchHistoryPanel(
                    searches = searchHistory,
                    viewed = viewedHistory,
                    onSearch = { s ->
                        store.text = s
                        submit(s)
                    },
                    onOpen = { v ->
                        focus.clearFocus()
                        keyboard?.hide()
                        openShopDetail(v.toShopItem())
                    },
                    onClear = {
                        BrowseHistory.clear(context)
                        searchHistory = emptyList()
                        viewedHistory = emptyList()
                        Toast.makeText(context, t("历史记录已清空", "History cleared"), Toast.LENGTH_SHORT).show()
                    },
                )
            }
            if (!compactFilters) {
                Spacer(Modifier.height(8.dp))
                Row(
                    Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    sorts().forEach { (k, label) ->
                        GlassChoiceChip(label, store.sort == k, dense = true, solid = true) { store.sort = k; store.page = 1; onChange() }
                    }
                    if (store.sort == "trend") {
                        daysList().forEach { (v, label) ->
                            GlassChoiceChip(label, store.days == v, dense = true, solid = true) { store.days = v; store.page = 1; onChange() }
                        }
                    }
                }
                Spacer(Modifier.height(8.dp))
                // 翻页条也挂在这一层：跟搜索/筛选一起收起、一起恢复
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.Center,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    PageBtn("‹", enabled = store.page > 1, size = 30) {
                        store.page = (store.page - store.depth).coerceAtLeast(1)
                        onChange()
                        GlassBridge.scrollTopTick++
                    }
                    Text(
                        t("第 ${store.page} 页", "p${store.page}"),
                        color = Glass.InkDim,
                        fontSize = 9.sp,
                        maxLines = 1,
                        modifier = Modifier.padding(horizontal = 6.dp),
                    )
                    listOf(1 to 30, 3 to 90, 5 to 150).forEach { (v, n) ->
                        MiniChip(t("$n 条", "$n"), store.depth == v) {
                            store.depth = v
                            store.page = 1
                            onChange()
                            GlassBridge.scrollTopTick++
                        }
                        Spacer(Modifier.width(4.dp))
                    }
                    PageBtn(
                        "›",
                        enabled = (BrowseStore.items?.size ?: 0) >= 30 * store.depth,
                        size = 30,
                    ) {
                        store.page += store.depth
                        onChange()
                        GlassBridge.scrollTopTick++
                    }
                }
            }
            AnimatedVisibility(
                visible = store.showFilters,
                enter = expandVertically(
                    animationSpec = tween(durationMillis = 240, easing = FastOutSlowInEasing),
                    expandFrom = Alignment.Top,
                ) + fadeIn(tween(180)),
                exit = shrinkVertically(
                    animationSpec = tween(durationMillis = 200, easing = FastOutSlowInEasing),
                    shrinkTowards = Alignment.Top,
                ) + fadeOut(tween(120)),
            ) {
                FilterPanel(
                    groups = groups,
                    picked = picked,
                    openGroups = store.openGroups,
                    onToggleOpen = { name ->
                        store.openGroups = if (name in store.openGroups) store.openGroups - name else store.openGroups + name
                    },
                    onToggle = { g, tag ->
                        val set = picked[g] ?: emptySet()
                        picked[g] = if (tag in set) set - tag else set + tag
                        BrowseStore.pickedTouch++
                        store.page = 1
                        onChange()
                    },
                    onClear = { picked.clear(); BrowseStore.pickedTouch++; store.page = 1; onChange() },
                    maxHeight = filterMaxHeight,
                )
            }
        }
    }
}

/** 悬浮层整片玻璃：扣着底栏那张配方（同样从薄到厚的白/黑渐变），只是整体再实半档，压在卡面上的字才立得住 */
private val FloatBarTint: Brush get() = Glass.FloatBarTint

/** 玻璃板里的内嵌浅底：输入框、筛选键共用一个凹陷层级 */
private val FloatInset: Color get() = Glass.FloatInset
private val FloatInsetActive: Color get() = Glass.FloatInsetActive

/** 玻璃板圆角与输入行高度：圆角直接取底栏的 30dp，输入行跟底栏图标格同高 */
private val FloatBarRadius = 30.dp
private val FloatFieldH = 44.dp

/** 搜索历史/最近浏览：直接长在玻璃板里，跟随搜索行展开 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SearchHistoryPanel(
    searches: List<String>,
    viewed: List<ViewedHistoryItem>,
    onSearch: (String) -> Unit,
    onOpen: (ViewedHistoryItem) -> Unit,
    onClear: () -> Unit,
) {
    val enabled = BrowseHistory.enabled(LocalContext.current)
    val empty = searches.isEmpty() && viewed.isEmpty()
    Column(
        Modifier
            .fillMaxWidth()
            .padding(top = 8.dp)
            .heightIn(max = 300.dp)
            .clip(RoundedCornerShape(16.dp))
            .background(FloatInset)
            .verticalScroll(rememberScrollState())
            .padding(12.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                t("搜索与浏览历史", "Search & view history"),
                color = Glass.Ink,
                fontSize = 12.sp,
                fontWeight = FontWeight.SemiBold,
                modifier = Modifier.weight(1f),
            )
            if (!empty && enabled) {
                Text(
                    t("清空", "Clear"),
                    color = Glass.Blue,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier
                        .clip(RoundedCornerShape(50))
                        .clickable(onClick = onClear)
                        .padding(horizontal = 8.dp, vertical = 4.dp),
                )
            }
        }
        if (!enabled) {
            Text(
                t("历史记录已关闭，可在「设置 → 隐私」中开启。", "History is off. Enable it in Settings → Privacy."),
                color = Glass.InkFaint,
                fontSize = 11.sp,
                modifier = Modifier.padding(top = 8.dp),
            )
        } else if (empty) {
            Text(
                t("搜索过的关键词、看过的壁纸会出现在这里", "Your recent searches and viewed wallpapers appear here"),
                color = Glass.InkFaint,
                fontSize = 11.sp,
                modifier = Modifier.padding(top = 8.dp),
            )
        } else {
            if (searches.isNotEmpty()) {
                Text(
                    t("最近搜索", "Recent searches"),
                    color = Glass.InkFaint,
                    fontSize = 10.sp,
                    modifier = Modifier.padding(top = 10.dp, bottom = 6.dp),
                )
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    searches.forEach { keyword ->
                        GlassChoiceChip(
                            keyword,
                            selected = false,
                            modifier = Modifier.widthIn(max = 190.dp),
                            dense = true,
                            solid = true,
                        ) { onSearch(keyword) }
                    }
                }
            }
            if (viewed.isNotEmpty()) {
                Text(
                    t("最近浏览", "Recently viewed"),
                    color = Glass.InkFaint,
                    fontSize = 10.sp,
                    modifier = Modifier.padding(top = 10.dp, bottom = 6.dp),
                )
                Row(
                    Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    viewed.forEach { v ->
                        Column(
                            Modifier
                                .width(84.dp)
                                .clip(RoundedCornerShape(12.dp))
                                .clickable { onOpen(v) },
                        ) {
                            Box(
                                Modifier
                                    .fillMaxWidth()
                                    .height(104.dp)
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(Glass.chipSolid),
                                contentAlignment = Alignment.Center,
                            ) {
                                if (v.preview.isNotBlank()) {
                                    AsyncImage(
                                        model = rememberFeedImageModel(v.preview, 84),
                                        contentDescription = v.title,
                                        contentScale = ContentScale.Crop,
                                        modifier = Modifier.fillMaxSize(),
                                    )
                                } else {
                                    Text("WE", color = Glass.InkFaint, fontSize = 11.sp)
                                }
                            }
                            Text(
                                v.title.ifBlank { t("未命名壁纸", "Untitled") },
                                color = Glass.InkDim,
                                fontSize = 10.sp,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.padding(top = 4.dp),
                            )
                        }
                    }
                }
            }
        }
    }
}

/** 搜索行：玻璃板上的一块内嵌输入条（外壳归整片玻璃，这里只画内容） */
@OptIn(androidx.compose.ui.ExperimentalComposeUiApi::class)
@Composable
private fun SearchField(
    modifier: Modifier = Modifier,
    value: String,
    onValueChange: (String) -> Unit,
    onOpenHistory: () -> Unit,
    onClear: () -> Unit,
    onSearch: () -> Unit,
) {
    val focus = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    Row(
        modifier
            .height(FloatFieldH)
            .clip(RoundedCornerShape(50))
            .background(FloatInset)
            .padding(start = 14.dp, end = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        GlassSearchIcon(tint = Glass.InkDim)
        Spacer(Modifier.width(10.dp))
        BasicTextField(
            value = value,
            onValueChange = onValueChange,
            singleLine = true,
            textStyle = TextStyle(color = Glass.Ink, fontSize = 13.5.sp),
            cursorBrush = SolidColor(Glass.Blue),
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
            keyboardActions = KeyboardActions(onSearch = {
                focus.clearFocus()
                keyboard?.hide()
                onSearch()
            }),
            // 提示文字画在输入框内部同一坐标系里：之前提示与光标各画一处，
            // 光标看起来永远偏左半个字，就是一上来就觉得"初始位置不对"
            decorationBox = { inner ->
                Box(Modifier.fillMaxWidth()) {
                    if (value.isEmpty()) {
                        Text(
                            t("搜索名称 / 作者 / ID", "Search title, author, ID"),
                            color = Glass.InkFaint,
                            fontSize = 13.5.sp,
                            maxLines = 1,
                            softWrap = false,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    inner()
                }
            },
            modifier = Modifier
                .weight(1f)
                .onFocusChanged { state ->
                    if (state.isFocused) onOpenHistory()
                },
        )
        if (value.isNotEmpty()) {
            Box(
                Modifier
                    .size(22.dp)
                    .clip(RoundedCornerShape(50))
                    .clickable {
                        onValueChange("")
                        onClear()
                    },
                contentAlignment = Alignment.Center,
            ) { GlassCloseIcon() }
            Spacer(Modifier.width(4.dp))
        } else {
            Spacer(Modifier.width(4.dp))
        }
        Box(
            Modifier
                .clip(RoundedCornerShape(50))
                .clickable {
                    focus.clearFocus()
                    keyboard?.hide()
                    onSearch()
                }
                .padding(horizontal = 12.dp, vertical = 7.dp),
        ) {
            Text(
                t("搜索", "Search"),
                color = Glass.Blue,
                fontSize = 12.5.sp,
                fontWeight = FontWeight.SemiBold,
            )
        }
    }
}

/**
 * 下拉刷新的指示器：画在最外层 overlay 里（比搜索悬浮栏更晚画），所以下拉时一定是它在最前面。
 * 没到阈值只画进度环，松手刷新时转圈；位置跟着手指往下走，收手回位。
 */
@Composable
internal fun WorkshopRefreshBadge(modifier: Modifier = Modifier) {
    val pull = GlassBridge.refreshPull.coerceIn(0f, 1f)
    val active = GlassBridge.refreshActive
    if (pull <= 0.01f && !active) return
    val shown = if (active) 1f else (pull * 1.8f).coerceIn(0f, 1f)
    val spin = rememberInfiniteTransition(label = "refresh")
    val angle by spin.animateFloat(
        initialValue = 0f,
        targetValue = 360f,
        animationSpec = infiniteRepeatable(tween(900, easing = LinearEasing)),
        label = "refreshAngle",
    )
    Box(
        modifier
            .offset(y = if (active) 16.dp else (2.dp + 62.dp * pull))
            .graphicsLayer {
                alpha = shown
                val s = 0.72f + 0.28f * shown
                scaleX = s
                scaleY = s
            }
            .size(38.dp)
            .shadow(if (active) 12.dp else 6.dp, CircleShape)
            .background(if (Glass.dark) Color(0xFF1C1E23) else Color.White, CircleShape),
        contentAlignment = Alignment.Center,
    ) {
        Canvas(Modifier.size(18.dp)) {
            val w = 2.4.dp.toPx()
            if (active) {
                drawArc(
                    color = Glass.Blue,
                    startAngle = angle,
                    sweepAngle = 280f,
                    useCenter = false,
                    style = Stroke(width = w, cap = StrokeCap.Round),
                )
            } else {
                drawArc(
                    color = if (Glass.dark) Color(0x33FFFFFF) else Color(0x1F000000),
                    startAngle = -90f,
                    sweepAngle = 360f,
                    useCenter = false,
                    style = Stroke(width = w, cap = StrokeCap.Round),
                )
                drawArc(
                    color = Glass.Blue,
                    startAngle = -90f,
                    sweepAngle = 360f * pull,
                    useCenter = false,
                    style = Stroke(width = w, cap = StrokeCap.Round),
                )
            }
        }
    }
}

/**
 * 列表底部的续页尾巴：滚到它就自动拉下一页。
 * 四种样子——正在续页转个小圈、到这个条数上限了、后端给完了、平时提示还能继续上拉。
 */
@Composable
private fun LoadMoreFooter(loading: Boolean, end: Boolean, limit: Boolean, empty: Boolean) {
    if (empty) return
    Box(
        Modifier
            .fillMaxWidth()
            .height(56.dp),
        contentAlignment = Alignment.Center,
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            if (loading) {
                CircularProgressIndicator(
                    modifier = Modifier.size(14.dp),
                    color = Glass.Blue,
                    strokeWidth = 1.8.dp,
                )
                Spacer(Modifier.width(8.dp))
            } else if (end || limit) {
                Box(
                    Modifier
                        .size(16.dp)
                        .clip(RoundedCornerShape(50))
                        .background(Glass.chip),
                )
                Spacer(Modifier.width(8.dp))
            }
            Text(
                when {
                    loading -> t("正在加载下一页…", "Loading more…")
                    limit -> t("已加载 $LoadMoreCap 条，请用上面的翻页条继续", "Loaded $LoadMoreCap items — use the pager above")
                    end -> t("已经到底了", "That's everything")
                    else -> t("继续上拉，加载下一页", "Pull up to load more")
                },
                color = Glass.InkFaint,
                fontSize = 11.sp,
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
    maxHeight: Dp,
) {
    // 面板是同一片玻璃的下半截：一条极细的分隔线分层，不再叠第二层玻璃（叠了会两层模糊、更花）
    Column(Modifier.fillMaxWidth().padding(top = 8.dp)) {
        Box(
            Modifier
                .fillMaxWidth()
                .height(1.dp)
                .background(Glass.line),
        )
        Column(
            Modifier
                .fillMaxWidth()
                .heightIn(max = maxHeight)
                .verticalScroll(rememberScrollState())
                .padding(top = 10.dp, bottom = 12.dp),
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
                    val sel = picked[g.name].orEmpty()
                    val names = g.tags.filter { it.second in sel }.map { if (Lang.en) it.second else it.first }
                    Text(
                        names.joinToString(" / "),
                        color = Glass.Blue,
                        fontSize = 10.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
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
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ShopCard(
    item: ShopItem,
    animate: Boolean,
    picked: Boolean,
    selectMode: Boolean,
    onLongPress: () -> Unit,
    onPick: () -> Unit,
    onQuick: () -> Unit,
    onClick: () -> Unit,
) {
    val feedModel = rememberFeedImageModel(item.preview, 260)
    val allowAnim = animate && GlassBridge.powerMode != PowerMode.SAVER.key
    Column(
        Modifier
            .fillMaxWidth()
            .miuixCard(22.dp)
            // 长按进入多选；多选态下单击卡片就是勾选，不再是打开详情
            .combinedClickable(
                onClick = { if (selectMode) onPick() else onClick() },
                onLongClick = { if (!picked) onLongPress() },
            ),
    ) {
        Box {
            val context = LocalContext.current
            var thumbState by remember(item.preview) {
                mutableStateOf<AsyncImagePainter.State>(AsyncImagePainter.State.Empty)
            }
            LaunchedEffect(allowAnim, thumbState) {
                val image = (thumbState as? AsyncImagePainter.State.Success)?.result?.image
                    ?: return@LaunchedEffect
                val animatable = image.asDrawable(context.resources) as? Animatable
                    ?: return@LaunchedEffect
                if (allowAnim) animatable.start() else animatable.stop()
            }
            AsyncImage(
                model = feedModel,
                contentDescription = null,
                contentScale = ContentScale.Crop,
                onLoading = { thumbState = it },
                onSuccess = { thumbState = it },
                onError = { thumbState = it },
                modifier = Modifier
                    .fillMaxWidth()
                    .aspectRatio(16f / 10f)
                    .background(Color(0xFF0B0C10)),
            )
            if (GlassBridge.dataSaverConfig.cachedOnlyPreviews && thumbState is AsyncImagePainter.State.Error) {
                Text(
                    t("省流模式：未缓存预览不自动加载", "Data saver: uncached preview skipped"),
                    color = Color(0xB3FFFFFF),
                    fontSize = 11.sp,
                    modifier = Modifier.align(Alignment.Center).padding(horizontal = 8.dp),
                )
            }
            // 多选态：左上角显示勾选框，类型徽标让位（两个都放左上会叠在一起）
            if (selectMode) {
                Box(
                    Modifier
                        .align(Alignment.TopStart)
                        .padding(8.dp)
                        .size(22.dp)
                        .clip(RoundedCornerShape(50))
                        .background(if (picked) Glass.Blue else Color(0x66000000))
                        .border(
                            1.dp,
                            if (picked) Color(0x33FFFFFF) else Color(0x66FFFFFF),
                            RoundedCornerShape(50),
                        ),
                    contentAlignment = Alignment.Center,
                ) {
                    if (picked) Text("✓", color = Color.White, fontSize = 12.sp)
                }
            } else {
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
            }
        }
        Column(Modifier.padding(horizontal = 10.dp, vertical = 9.dp)) {
            Text(
                item.title,
                color = Glass.Ink,
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
                minLines = 2,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            Spacer(Modifier.height(4.dp))
            // 大小 / 订阅数一行，右侧一个小圆形下载键：省掉原来"选择 / 下载"那一整行
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    sizeText(item.fileSize) + if (item.subscriptions > 0) " · ${item.subscriptions}" else "",
                    color = Glass.InkFaint,
                    fontSize = 10.sp,
                    maxLines = 1,
                    modifier = Modifier.weight(1f),
                )
                Box(
                    Modifier
                        .size(26.dp)
                        .clip(RoundedCornerShape(50))
                        .background(Glass.chipSolid)
                        .border(1.dp, Glass.stroke, RoundedCornerShape(50))
                        .clickable(onClick = onQuick),
                    contentAlignment = Alignment.Center,
                ) {
                    Text("↓", color = Glass.Ink, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                }
            }
        }
    }
}

@Composable
private fun PageBtn(text: String, enabled: Boolean, size: Int = 34, onClick: () -> Unit) {
    Box(
        Modifier
            .size(size.dp)
            .clip(RoundedCornerShape(50))
            .background(if (enabled) Glass.chip else Glass.chipSolid)
            .clickable(enabled = enabled, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Text(text, color = if (enabled) Glass.Ink else Glass.InkFaint, fontSize = 13.sp, maxLines = 1)
    }
}

/** 页码条里的小胶囊：比 GlassChoiceChip 更矮更窄，塞得下 3 个 */
@Composable
private fun MiniChip(text: String, on: Boolean, onClick: () -> Unit) {
    Box(
        Modifier
            .clip(RoundedCornerShape(50))
            .background(if (on) Glass.Blue else Glass.chipSolid)
            .clickable(onClick = onClick)
            .padding(horizontal = 7.dp, vertical = 3.dp),
    ) {
        Text(
            text,
            color = if (on) Color.White else Glass.InkDim,
            fontSize = 9.sp,
            maxLines = 1,
            fontWeight = if (on) FontWeight.SemiBold else FontWeight.Normal,
        )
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
    } catch (c: CancellationException) {
        throw c
    } catch (e: Exception) {
        e.message ?: t("提交失败","Submit failed")
    }
}

/** 详情：先用列表数据秒开，再异步补描述；整屏不透明 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ShopDetail(card: ShopItem, onClose: () -> Unit) {
    var item by remember(card.id) { mutableStateOf(detailCache[card.id] ?: card) }
    var busy by remember { mutableStateOf(false) }
    val isWeb = isWebItem(item)
    var preset by remember(card.id) { mutableStateOf("high") }
    // 网页壁纸在手机端没有 Web 引擎，只能导原始资源（网页版也是这么锁的）
    var raw by remember(card.id) { mutableStateOf(isWeb) }
    var jobId by remember(card.id) { mutableStateOf<String?>(null) }
    var job by remember(card.id) { mutableStateOf<DJob?>(null) }
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    // 作者主页（二级页，复用详情卡片区域）与只读评论翻页
    var authorId by remember(card.id) { mutableStateOf<String?>(null) }
    var comments by remember(card.id) { mutableStateOf<List<JSONObject>>(emptyList()) }
    var commentTotal by remember(card.id) { mutableStateOf(0) }
    var commentStart by remember(card.id) { mutableStateOf(0) }
    var commentNext by remember(card.id) { mutableStateOf(0) }
    var commentHasMore by remember(card.id) { mutableStateOf(false) }
    var commentHistory by remember(card.id) { mutableStateOf<List<Int>>(emptyList()) }
    var commentLoading by remember(card.id) { mutableStateOf(false) }
    var commentErr by remember(card.id) { mutableStateOf<String?>(null) }
    var commentTick by remember(card.id) { mutableStateOf(0) }
    // 本地订阅状态：只写入本机「订阅」页，不上传 Steam 账号
    var subbed by remember(card.id) { mutableStateOf(false) }
    var subBusy by remember(card.id) { mutableStateOf(false) }
    // 详情说明与评论区默认折叠，点击后再展开
    var descExpanded by remember(card.id) { mutableStateOf(false) }
    var commentsOpen by remember(card.id) { mutableStateOf(false) }
    // 下载前兼容性参考：优先用服务端按工坊标签/体积生成的预判，详情未返回时按本地标签临时兜底
    val compatPreview = remember(item.id, item.preDownload, item.tags, item.fileSize) {
        item.preDownload ?: fallbackCompatPreview(item)
    }

    fun loadComments(start: Int, back: Boolean, creator: String) {
        if (creator.isBlank() || commentLoading) return
        commentLoading = true
        commentErr = null
        scope.launch {
            try {
                val r = Api.get("/api/comments?id=${card.id}&creator=$creator&start=$start&count=20")
                val err = r.str("error")
                if (err.isNotEmpty()) {
                    commentErr = err
                } else {
                    if (back) commentHistory = commentHistory.dropLast(1)
                    else if (start > 0) commentHistory = (commentHistory + commentStart).distinct()
                    comments = parseJsonObjects(r.arrOf("comments"))
                    commentTotal = r.intOf("total")
                    commentStart = r.intOf("start")
                    commentNext = r.intOf("nextStart")
                    commentHasMore = r.optBoolean("hasMore", false)
                }
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (e: Exception) {
                commentErr = e.message ?: t("读取评论失败", "Failed to load comments")
            } finally {
                commentLoading = false
            }
        }
    }

    LaunchedEffect(card.id) {
        // 先用手里已有的摘要落一条浏览记录；后台补全详情后再更新一次预览/标题
        BrowseHistory.addViewed(context, card)
        if (detailCache[card.id] == null) {
            var attempt = 0
            while (detailCache[card.id] == null && attempt < 2) {
                val fetched = runCatchingCancellable { Api.get("/api/item?id=${card.id}") }
                    .getOrNull()
                    ?.takeIf { it.str("error").isEmpty() && it.str("id").isNotBlank() }
                    ?.toShopItem()
                if (fetched != null) {
                    // /api/item 在断网时会回一个「壁纸 <id>」占位；别用它盖掉列表/任务里已有的标题和预览
                    val merged = fetched.copy(
                        title = if (fetched.title == "壁纸 ${card.id}" && card.title.isNotBlank()) card.title else fetched.title,
                        preview = fetched.preview.ifBlank { card.preview },
                        author = fetched.author.ifBlank { card.author },
                        creator = fetched.creator.ifBlank { card.creator },
                    )
                    item = merged
                    // partial（详情页 HTML 还在后台取）不写本地缓存，避免这次会话一直缺描述/作者
                    if (!fetched.partial) {
                        detailCache[card.id] = merged
                        BrowseHistory.addViewed(context, merged)
                    }
                }
                attempt++
                if (detailCache[card.id] == null && fetched == null && attempt < 2) delay(600)
                else if (detailCache[card.id] == null && attempt < 2) delay(1800)
            }
        }
        // 关掉详情只是停轮询，任务还在跑：重开时按 itemId 把进度接回来（网页版 restoreItemJob）
        val arr = runCatchingCancellable { Api.get("/api/jobs").arrOf("jobs") }.getOrNull() ?: return@LaunchedEffect
        val mine = (0 until arr.length())
            .mapNotNull { arr.optJSONObject(it) }
            .filter { it.str("itemId") == card.id }
        if (mine.isEmpty()) return@LaunchedEffect
        // 后端 state 只有 queued/downloading/packing/done/failed/cancelled；
        // 「暂停」是布尔字段 paused，不是 state 值（这里曾写成 "paused" to 4，永远命中不到）
        val rank = mapOf("queued" to 5, "downloading" to 5, "packing" to 5, "failed" to 2, "cancelled" to 1, "done" to 0)
        val best = mine.maxByOrNull { rank[it.str("state")] ?: 0 } ?: return@LaunchedEffect
        job = best.toDJob()
        jobId = best.str("id").ifEmpty { null }
    }

    LaunchedEffect(card.id) {
        val r = runCatchingCancellable { Api.get("/api/subscriptions") }.getOrNull()
        val arr = r?.arrOf("items")
        subbed = arr != null && (0 until arr.length()).any { arr.optJSONObject(it)?.str("id") == card.id }
    }

    fun toggleLocalSub() {
        if (subBusy) return
        subBusy = true
        scope.launch {
            try {
                if (subbed) {
                    Api.postOk("/api/subscriptions/remove", JSONObject().put("ids", org.json.JSONArray().put(item.id)))
                    subbed = false
                    Toast.makeText(context, t("已取消本地订阅", "Removed from local subscriptions"), Toast.LENGTH_SHORT).show()
                } else {
                    val one = JSONObject()
                        .put("id", item.id)
                        .put("title", item.title)
                        .put("preview", item.preview)
                        .put("author", item.author)
                        .put("creator", item.creator)
                        .put("description", item.description)
                        .put("subscriptions", item.subscriptions)
                        .put("fileSize", item.fileSize)
                        .put("tags", org.json.JSONArray(item.tags))
                        .put("source", "local")
                    Api.postOk("/api/subscriptions/import", JSONObject().put("items", org.json.JSONArray().put(one)).put("mode", "merge"))
                    subbed = true
                    Toast.makeText(context, t("已加入本地订阅（不上传账号）", "Saved to local subscriptions (not uploaded)"), Toast.LENGTH_SHORT).show()
                }
                GlassBridge.subsRefreshTick++
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                Toast.makeText(context, e.message ?: t("订阅操作失败", "Subscription failed"), Toast.LENGTH_SHORT).show()
            } finally {
                subBusy = false
            }
        }
    }

    LaunchedEffect(card.id, item.creator) {
        comments = emptyList()
        commentHistory = emptyList()
        commentStart = 0
        commentNext = 0
        commentTotal = 0
        commentHasMore = false
        commentErr = null
        commentLoading = false
        commentsOpen = false
    }
    LaunchedEffect(card.id, item.creator, commentTick, commentsOpen) {
        if (commentsOpen && item.creator.isNotBlank() && comments.isEmpty() && !commentLoading) {
            loadComments(0, back = false, creator = item.creator)
        }
    }

    // 轮询当前任务：打包阶段 1s 一次，结束后自动停
    LaunchedEffect(jobId) {
        val id = jobId ?: return@LaunchedEffect
        while (true) {
            val r = runCatchingCancellable { Api.get("/api/jobs/$id") }.getOrNull()
            if (r != null && r.has("state")) {
                job = r.toDJob()
                val st = r.str("state")
                if (st == "done" || st == "failed" || st == "cancelled") break
            }
            delay(1000)
        }
    }

    Box(Modifier.fillMaxSize().background(Glass.Bg0)) {
        Column(
            Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(bottom = 28.dp),
        ) {
            val detailCachedOnly = GlassBridge.dataSaverConfig.cachedOnlyDetail
            var detailImgErr by remember(item.preview, detailCachedOnly) { mutableStateOf(false) }
            Box(
                Modifier
                    .fillMaxWidth()
                    .aspectRatio(16f / 10f)
                    .background(Color(0xFF0B0C10)),
                contentAlignment = Alignment.Center,
            ) {
                AsyncImage(
                    model = rememberDetailImageModel(item.preview),
                    contentDescription = null,
                    contentScale = ContentScale.Crop,
                    onSuccess = { detailImgErr = false },
                    onError = { detailImgErr = true },
                    modifier = Modifier.fillMaxSize(),
                )
                if (detailCachedOnly && detailImgErr) {
                    Text(
                        t("省流模式：详情预览仅使用缓存", "Data saver: detail image uses cache only"),
                        color = Color(0xB3FFFFFF),
                        fontSize = 11.sp,
                        modifier = Modifier.padding(horizontal = 12.dp),
                    )
                }
            }
            Column(Modifier.padding(horizontal = 18.dp, vertical = 14.dp)) {
                // 顶栏：关闭 + 预览壁纸放在图片下方的文字区，
                // 一是浅色主题下压在封面上那种半透明白字几乎看不见，二是样式和下面
                // 的画质档位/打包按钮统一成同一套胶囊按钮
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    GlassButton(t("关闭","Close"), compact = true) { onClose() }
                    // 网页类型没有可抽的 mp4，只有视频/场景类才有得播
                    if (!isWeb) {
                        GlassButton(t("预览壁纸","Preview wallpaper"), primary = true, compact = true) { GlassBridge.playingItem = item }
                    }
                    GlassButton(
                        if (subbed) t("已订阅（本地）", "Subscribed (local)") else t("本地订阅", "Subscribe locally"),
                        compact = true,
                        enabled = !subBusy,
                    ) { toggleLocalSub() }
                }
                Spacer(Modifier.height(14.dp))
                Text(item.title, color = Glass.Ink, fontSize = 20.sp, fontWeight = FontWeight.Bold)
                Spacer(Modifier.height(6.dp))
                Text(
                    t("订阅 ${item.subscriptions} · ${sizeText(item.fileSize)}","Subs ${item.subscriptions} · ${sizeText(item.fileSize)}"),
                    color = Glass.InkFaint,
                    fontSize = 12.sp,
                )
                if (item.author.isNotBlank()) {
                    Spacer(Modifier.height(4.dp))
                    Text(
                        t("作者：${item.author}", "By ${item.author}") + if (item.creator.isNotBlank()) " ›" else "",
                        color = if (item.creator.isNotBlank()) Glass.Blue else Glass.InkFaint,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .clickable(enabled = item.creator.isNotBlank()) {
                                if (item.creator.isNotBlank()) authorId = item.creator
                            }
                            .padding(vertical = 2.dp),
                    )
                }
                if (item.tags.isNotEmpty()) {
                    Spacer(Modifier.height(10.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        item.tags.take(4).forEach { tg -> GlassChip(if (Lang.en) tg else tagZh(tg)) }
                    }
                }
                Spacer(Modifier.height(12.dp))
                DownloadCompatCard(compatPreview)
                if (item.description.isNotBlank()) {
                    Spacer(Modifier.height(14.dp))
                    val descLong = item.description.length > 160 || item.description.count { it == '\n' } >= 4
                    val collapsed = descLong && !descExpanded
                    Text(
                        item.description,
                        color = Glass.InkDim,
                        fontSize = 12.sp,
                        lineHeight = 19.sp,
                        maxLines = if (collapsed) 5 else Int.MAX_VALUE,
                        overflow = if (collapsed) TextOverflow.Ellipsis else TextOverflow.Clip,
                    )
                    if (descLong) {
                        Text(
                            if (descExpanded) t("收起说明", "Show less")
                            else t("展开全部说明（共 ${item.description.length} 字）", "Show full description (${item.description.length} chars)"),
                            color = Glass.Blue,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier
                                .padding(top = 4.dp)
                                .clip(RoundedCornerShape(6.dp))
                                .clickable { descExpanded = !descExpanded }
                                .padding(vertical = 4.dp, horizontal = 2.dp),
                        )
                    }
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
                    // 画质档位和「下载原始资源」同一行、同一尺寸，放不下自动换行
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        listOf("smooth" to t("流畅","Smooth"), "balanced" to t("均衡","Balanced"), "high" to t("高画质","High")).forEach { (k, label) ->
                            GlassChoiceChip(label, !raw && preset == k) { raw = false; preset = k }
                        }
                        GlassChoiceChip(t("原始资源","Raw assets"), raw) { raw = true }
                    }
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
                        GlassBridge.requestedTab = 4
                    } else {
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
                                val id = r.str("jobId")
                                if (id.isNotEmpty()) {
                                    jobId = id
                                    job = null
                                    Toast.makeText(context, t("已加入下载队列","Queued"), Toast.LENGTH_SHORT).show()
                                } else {
                                    Toast.makeText(
                                        context,
                                        r.str("error").ifEmpty { t("提交失败","Submit failed") },
                                        Toast.LENGTH_SHORT,
                                    ).show()
                                }
                            } catch (c: CancellationException) {
                                throw c
                            } catch (e: Exception) {
                                Toast.makeText(context, e.message ?: t("提交失败","Submit failed"), Toast.LENGTH_SHORT).show()
                            } finally {
                                if (isActive) busy = false
                            }
                        }
                    }
                }

                val j = job
                if (j != null) {
                    Spacer(Modifier.height(16.dp))
                    DetailJobBlock(
                        job = j,
                        onCancel = {
                            scope.launch {
                                runCatchingCancellable { Api.postOk("/api/jobs/${j.id}/cancel") }
                                    .onFailure { Toast.makeText(context, it.message ?: t("操作失败", "Action failed"), Toast.LENGTH_SHORT).show() }
                            }
                        },
                        onOpen = { mode, path ->
                            val msg = if (mode == "mpkg") {
                                Native.get()?.openMpkg(path) ?: t("当前环境不支持导入","Not supported here")
                            } else {
                                Native.get()?.openFile(path) ?: t("当前环境不支持打开文件","Not supported here")
                            }
                            Toast.makeText(context, msg, Toast.LENGTH_SHORT).show()
                        },
                        onRetry = {
                            scope.launch {
                                runCatchingCancellable { Api.postOk("/api/jobs/${j.id}/retry") }
                                    .onFailure { Toast.makeText(context, it.message ?: t("操作失败", "Action failed"), Toast.LENGTH_SHORT).show() }
                            }
                        },
                        onResume = {
                            scope.launch {
                                runCatchingCancellable { Api.postOk("/api/jobs/${j.id}/resume") }
                                    .onFailure { Toast.makeText(context, it.message ?: t("操作失败", "Action failed"), Toast.LENGTH_SHORT).show() }
                            }
                        },
                    )
                }

                Spacer(Modifier.height(18.dp))
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(8.dp))
                        .clickable { commentsOpen = !commentsOpen }
                        .padding(vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        t("评论（只读）", "Comments (read-only)"),
                        color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.weight(1f),
                    )
                    if (commentsOpen && commentTotal > 0) {
                        Text(t("共 $commentTotal 条", "$commentTotal comments"), color = Glass.InkFaint, fontSize = 11.sp)
                        Spacer(Modifier.width(8.dp))
                    }
                    Text(
                        if (commentsOpen) t("收起", "Collapse") else t("展开", "Expand"),
                        color = Glass.Blue, fontSize = 11.5.sp, fontWeight = FontWeight.SemiBold,
                    )
                }
                if (commentsOpen) {
                Spacer(Modifier.height(6.dp))
                if (item.creator.isBlank()) {
                    Text(
                        t("缺少作者 ID，暂时无法读取评论", "Missing author ID; comments unavailable"),
                        color = Glass.InkFaint, fontSize = 11.sp,
                    )
                } else {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            if (commentTotal > 0) t("共 $commentTotal 条", "$commentTotal comments") else t("评论列表", "Comments"),
                            color = Glass.InkFaint, fontSize = 11.sp, modifier = Modifier.weight(1f),
                        )
                        if (commentLoading) {
                            Text(t("读取中…", "Loading…"), color = Glass.Blue, fontSize = 11.sp)
                        } else if (commentErr != null) {
                            GlassButton(t("重试", "Retry"), compact = true) {
                                loadComments(commentStart, back = false, creator = item.creator)
                            }
                        }
                    }
                    commentErr?.let {
                        Spacer(Modifier.height(4.dp))
                        Text("✘ $it", color = Glass.Danger, fontSize = 11.sp)
                    }
                    if (!commentLoading && commentErr == null && comments.isEmpty()) {
                        Spacer(Modifier.height(4.dp))
                        Text(t("还没有评论", "No comments yet"), color = Glass.InkFaint, fontSize = 11.sp)
                    }
                    comments.forEach { c ->
                        Column(
                            Modifier
                                .fillMaxWidth()
                                .padding(top = 8.dp)
                                .clip(RoundedCornerShape(10.dp))
                                .background(Glass.card)
                                .padding(horizontal = 10.dp, vertical = 8.dp),
                        ) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Text(
                                    c.str("author").ifEmpty { t("匿名", "Anonymous") },
                                    color = Glass.Ink,
                                    fontSize = 11.5.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f),
                                )
                                val ts = c.optLong("createdAt", 0L)
                                Text(
                                    if (ts > 0) java.text.SimpleDateFormat("yyyy-MM-dd", java.util.Locale.US).format(java.util.Date(ts)) else "",
                                    color = Glass.InkFaint, fontSize = 10.sp,
                                )
                            }
                            Spacer(Modifier.height(3.dp))
                            if (c.optBoolean("hidden", false)) {
                                Text(t("该评论已隐藏", "This comment was hidden"), color = Glass.InkFaint, fontSize = 11.sp)
                            } else {
                                Text(c.str("text"), color = Glass.InkDim, fontSize = 11.5.sp, lineHeight = 17.sp)
                            }
                            val up = c.intOf("upvotes")
                            if (up > 0) {
                                Spacer(Modifier.height(3.dp))
                                Text(t("赞 $up", "$up upvotes"), color = Glass.InkFaint, fontSize = 10.sp)
                            }
                        }
                    }
                    if (comments.isNotEmpty()) {
                        Spacer(Modifier.height(8.dp))
                        Row(
                            Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            GlassButton(t("上一页", "Prev"), compact = true, enabled = !commentLoading && commentHistory.isNotEmpty()) {
                                val prev = commentHistory.lastOrNull() ?: 0
                                loadComments(prev, back = true, creator = item.creator)
                            }
                            Text(
                                t("已显示 ${commentStart + comments.size} / $commentTotal", "Showing ${commentStart + comments.size} / $commentTotal"),
                                color = Glass.InkFaint, fontSize = 10.5.sp, modifier = Modifier.weight(1f),
                            )
                            GlassButton(t("下一页", "Next"), compact = true, enabled = !commentLoading && commentHasMore) {
                                loadComments(commentNext, back = false, creator = item.creator)
                            }
                        }
                    }
                }
                }

                Spacer(Modifier.height(14.dp))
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
                    if (job != null) {
                        GlassButton(t("下载中心","Downloads")) {
                            onClose()
                            GlassBridge.requestedTab = 2
                        }
                    }
                }
            }
        }
        authorId?.let { id ->
            AuthorScreen(
                steamId = id,
                onClose = { authorId = null },
            )
        }
    }
}

/** 详情里的任务视图（字段与 /api/jobs/:id 对齐） */
private data class DJob(
    val id: String,
    val state: String,
    val phase: String,
    val percent: Int,
    val dl: Int,
    val pack: Int,
    val detail: String,
    val error: String,
    val speed: Long,
    val eta: Int,
    val bytes: Long,
    val total: Long,
    val packDone: Int,
    val packTotal: Int,
    val paused: Boolean,
    val compat: JSONObject?,
    val outPath: String,
    val outFile: String,
    val rawExport: Boolean,
)

private fun JSONObject.toDJob(): DJob {
    val p = objOf("progress")
    val res = objOf("result")
    return DJob(
        id = str("id"),
        state = str("state", "queued"),
        phase = p?.str("phase").orEmpty(),
        percent = p?.intOf("percent") ?: 0,
        dl = p?.intOf("dlPercent") ?: 0,
        pack = p?.intOf("packPercent") ?: 0,
        detail = p?.str("detail").orEmpty(),
        error = str("error"),
        speed = p?.optLong("speed", 0L) ?: 0L,
        eta = p?.intOf("eta") ?: 0,
        bytes = p?.optLong("bytes", 0L) ?: 0L,
        total = p?.optLong("total", 0L) ?: 0L,
        packDone = p?.intOf("packDone") ?: 0,
        packTotal = p?.intOf("packTotal") ?: 0,
        paused = optBoolean("paused", false),
        compat = p?.objOf("compat") ?: res?.objOf("compat"),
        outPath = str("outPath").ifEmpty { res?.str("outPath").orEmpty() },
        outFile = str("outFile").ifEmpty { res?.str("outFile").orEmpty() },
        rawExport = res?.optBoolean("rawExport", false) == true,
    )
}

/** 进度 + 兼容性预检（对齐网页版 applyProgress / renderCompat） */
@Composable
private fun DetailJobBlock(
    job: DJob,
    onCancel: () -> Unit,
    onOpen: (String, String) -> Unit,
    onRetry: () -> Unit,
    onResume: () -> Unit,
) {
    val running = job.state == "queued" || job.state == "downloading" || job.state == "packing"
    val packing = job.state == "packing"
    Column(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(18.dp))
            .background(Glass.card)
            .padding(14.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                when (job.state) {
                    "queued" -> t("排队中","Queued")
                    "downloading" -> t("下载中","Downloading")
                    "packing" -> t("打包中","Packing")
                    "done" -> t("已完成","Done")
                    "failed" -> t("失败","Failed")
                    "cancelled" -> t("已取消","Cancelled")
                    else -> job.state
                },
                color = when (job.state) {
                    "done" -> Glass.Ok
                    "failed", "cancelled" -> Glass.Danger
                    else -> Glass.Ink
                },
                fontSize = 12.sp,
                fontWeight = FontWeight.SemiBold,
                modifier = Modifier.weight(1f),
            )
            Text("${job.percent}%", color = Glass.Ink, fontSize = 15.sp, fontWeight = FontWeight.Bold)
        }
        Spacer(Modifier.height(8.dp))
        Box(
            Modifier
                .fillMaxWidth()
                .height(6.dp)
                .clip(RoundedCornerShape(50))
                .background(Glass.chipSolid),
        ) {
            Box(
                Modifier
                    .fillMaxWidth((job.percent / 100f).coerceIn(0f, 1f))
                    .height(6.dp)
                    .clip(RoundedCornerShape(50))
                    .background(if (job.state == "failed" || job.state == "cancelled") Glass.Danger else Glass.Blue),
            )
        }
        // 打包层：下载已 100% 后单独显示打包进度，跟网页版的深色覆盖条一个意思
        if (packing || (job.state == "done" && job.pack > 0)) {
            Spacer(Modifier.height(5.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(t("打包 ","Pack "), color = Glass.InkFaint, fontSize = 10.sp)
                Box(
                    Modifier
                        .weight(1f)
                        .height(3.dp)
                        .clip(RoundedCornerShape(50))
                        .background(Glass.chipSolid),
                ) {
                    Box(
                        Modifier
                            .fillMaxWidth((job.pack / 100f).coerceIn(0f, 1f))
                            .height(3.dp)
                            .clip(RoundedCornerShape(50))
                            .background(Glass.BlueDeep),
                    )
                }
                Spacer(Modifier.width(6.dp))
                Text("${job.pack}%", color = Glass.InkFaint, fontSize = 10.sp)
            }
        }

        val line = buildString {
            if (phaseLabel(job.phase).isNotEmpty()) append(phaseLabel(job.phase))
            if (job.detail.isNotEmpty() && job.detail != phaseLabel(job.phase)) {
                if (isNotEmpty()) append(" · ")
                append(job.detail)
            }
        }
        if (line.isNotEmpty()) {
            Spacer(Modifier.height(6.dp))
            Text(line, color = Glass.InkFaint, fontSize = 10.sp, maxLines = 2)
        }
        if (job.total > 0) {
            Spacer(Modifier.height(3.dp))
            Text(
                sizeText(job.bytes) + " / " + sizeText(job.total) +
                    (if (running && job.speed > 0) " · " + sizeText(job.speed) + "/s" else "") +
                    (if (running && job.eta > 0) t(" · 剩 ${job.eta}s"," · ${job.eta}s left") else ""),
                color = Glass.InkFaint,
                fontSize = 10.sp,
            )
        }
        if (job.packTotal > 0) {
            Spacer(Modifier.height(3.dp))
            Text(t("纹理 ${job.packDone}/${job.packTotal} 张","Textures ${job.packDone}/${job.packTotal}"), color = Glass.InkFaint, fontSize = 10.sp)
        }
        if (job.error.isNotEmpty() && job.state != "done") {
            Spacer(Modifier.height(6.dp))
            Text(job.error, color = Glass.Danger, fontSize = 11.sp, maxLines = 3)
        }

        job.compat?.let {
            Spacer(Modifier.height(10.dp))
            CompatCard(it)
        }

        if (job.state == "done" && job.outPath.isNotEmpty()) {
            Spacer(Modifier.height(10.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (!job.rawExport) {
                    GlassButton(t("导入壁纸引擎","Import to WE"), primary = true) { onOpen("mpkg", job.outPath) }
                }
                GlassButton(t("打开文件","Open file")) { onOpen("file", job.outPath) }
            }
        }
        Spacer(Modifier.height(10.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            if (running && job.paused) {
                GlassButton(t("继续","Resume"), primary = true) { onResume() }
            }
            if (running) {
                GlassButton(t("取消任务","Cancel")) { onCancel() }
            }
            if (job.state == "failed" || job.state == "cancelled") {
                GlassButton(t("重新打包","Retry"), primary = true) { onRetry() }
            }
            if (job.outFile.isNotEmpty() && job.state == "done") {
                Text(job.outFile, color = Glass.InkFaint, fontSize = 10.sp, maxLines = 1)
            }
        }
    }
}

/** 兼容性预检卡片：打包一开始后端就会回一次 inspect 结果 */
@Composable
private fun CompatCard(c: JSONObject) {
    val level = c.str("level", "ok")
    val color = when (level) {
        "bad" -> Glass.Danger
        "warn" -> Glass.Warn
        else -> Glass.Ok
    }
    val head = when (level) {
        "bad" -> t("大概率黑屏","Likely black screen")
        "warn" -> t("需注意","Needs attention")
        else -> t("兼容性良好","Looks good")
    }
    val tex = c.objOf("textures")
    Column(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .background(Glass.field)
            .padding(11.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(7.dp).clip(RoundedCornerShape(50)).background(color))
            Spacer(Modifier.width(6.dp))
            Text(t("兼容性预检 · ","Pre-check · ") + head, color = color, fontSize = 11.sp, fontWeight = FontWeight.SemiBold)
        }
        Spacer(Modifier.height(4.dp))
        Text(
            (c.str("type").ifEmpty { "unknown" }) + t(" · 纹理 "," · textures ") + (tex?.intOf("files") ?: 0) + t(" 张（视频 "," (video ") +
                (tex?.intOf("video") ?: 0) + t("）· 预计显存 ",") · ~") + (tex?.intOf("estimatedRgbaMB") ?: 0) + t(" MB · "," MB · ") +
                c.str("totalText"),
            color = Glass.InkFaint,
            fontSize = 10.sp,
            lineHeight = 15.sp,
        )
        val warns = c.arrOf("warnings")
        if (warns != null && warns.length() > 0) {
            for (i in 0 until minOf(3, warns.length())) {
                Spacer(Modifier.height(3.dp))
                Text("⚠ " + warns.optString(i), color = color, fontSize = 10.sp, lineHeight = 15.sp)
            }
        }
        val notes = c.arrOf("notes")
        if (notes != null && notes.length() > 0) {
            for (i in 0 until minOf(2, notes.length())) {
                Spacer(Modifier.height(3.dp))
                Text("· " + notes.optString(i), color = Glass.InkFaint, fontSize = 10.sp, lineHeight = 15.sp)
            }
        }
    }
}

private fun phaseLabel(phase: String): String = when (phase) {
    "prepare" -> t("解包检查","Preparing")
    "download" -> t("下载","Download")
    "inspect" -> t("兼容性预检","Pre-check")
    "convert" -> t("纹理转换","Textures")
    "shader" -> t("着色器适配","Shaders")
    "reference" -> t("替换资源","Reference")
    "rawexport" -> t("导出资源","Export raw")
    "webexport" -> t("导出网页包","Export web")
    "write" -> t("写入 mpkg","Writing")
    "done" -> t("完成","Done")
    else -> ""
}

/** 详情接口尚未返回 preDownload 时的临时兜底：与后端 summarizeItem 保持相同判断口径 */
private fun fallbackCompatPreview(item: ShopItem): CompatPreview {
    // 只对类型标签做精确匹配，避免内容标签里的“程序/app”等字样被误判成应用类；类型冲突时交给下载后预检
    val tags = item.tags.map { it.trim().lowercase() }.toSet()
    val hits = mutableListOf<String>()
    if (listOf("application", "app", "应用", "应用程序", "程序").any { it in tags }) hits += "application"
    if (listOf("web", "网页").any { it in tags }) hits += "web"
    if (listOf("video", "视频").any { it in tags }) hits += "video"
    if (listOf("scene", "场景").any { it in tags }) hits += "scene"
    if (listOf("preset", "预设").any { it in tags }) hits += "preset"
    val ambiguous = hits.size > 1
    val type = if (ambiguous) "unknown" else hits.firstOrNull() ?: "unknown"
    val warnings = mutableListOf<String>()
    val notes = mutableListOf<String>()
    val level = when (type) {
        "application" -> {
            warnings += t("应用类壁纸依赖桌面端运行环境，手机端无法直接运行，通常只会黑屏", "Application wallpapers need a desktop runtime and usually show a black screen on Android")
            "bad"
        }
        "web" -> {
            warnings += t("网页类壁纸在手机端只能导出原始资源，不能直接打包成可播放的 MPKG", "Web wallpapers can only be exported as raw assets on Android")
            "warn"
        }
        "preset" -> {
            warnings += t("预设类通常没有独立的壁纸内容，不能单独使用", "Presets usually have no standalone wallpaper content")
            "warn"
        }
        "video" -> {
            notes += t("视频类兼容性通常较好，转换时会按所选视频画质档位处理", "Video wallpapers are usually compatible and follow the selected video quality")
            "ok"
        }
        "scene" -> {
            notes += t("场景类能否流畅运行取决于纹理分辨率与显存，下载后可在工具箱查看完整预检", "Scene performance depends on textures and memory; full pre-check is available in the toolbox after download")
            "ok"
        }
        else -> {
            notes += if (ambiguous) {
                t("标签同时包含多种类型（如场景与应用），下载后可在工具箱确认实际类型",
                  "Tags list multiple types (such as scene and application); confirm the actual type in the toolbox after download")
            } else {
                t("未能从标签判断壁纸类型，下载后可在工具箱做完整预检",
                  "Type could not be determined from tags; full pre-check is available after download")
            }
            "unknown"
        }
    }
    val summary = when (level) {
        "bad" -> t("可能不兼容：下载后大概率无法正常显示", "Likely incompatible: may not display properly after download")
        "warn" -> t("需注意：下载前先了解以下限制", "Caveats: check the limits below before downloading")
        "unknown" -> t("暂无法判断类型，下载后可做完整预检", "Type unknown: full pre-check is available after download")
        else -> t("通常可以正常转换", "Usually converts normally")
    }
    return CompatPreview(
        level = level,
        type = type,
        sizeBytes = item.fileSize,
        summary = summary,
        warnings = warnings,
        notes = notes,
    )
}

/** 下载前兼容性参考卡片：纯文本信息行，不用可点击样式的胶囊标签 */
@Composable
private fun DownloadCompatCard(p: CompatPreview) {
    val tint = when (p.level) {
        "bad" -> Glass.Danger
        "warn" -> Glass.Warn
        "unknown" -> Glass.InkDim
        else -> Glass.Ok
    }
    val levelText = when (p.level) {
        "bad" -> t("可能不兼容", "Likely incompatible")
        "warn" -> t("需注意", "Caveats")
        "unknown" -> t("暂无法判断", "Unknown")
        else -> t("通常兼容", "Usually compatible")
    }
    val typeText = when (p.type) {
        "video" -> t("视频", "Video")
        "scene" -> t("场景", "Scene")
        "web" -> t("网页", "Web")
        "application" -> t("应用", "App")
        "preset" -> t("预设", "Preset")
        else -> t("类型未知", "Unknown")
    }
    val meta = listOf(typeText, if (p.sizeBytes > 0) sizeText(p.sizeBytes) else "").filter { it.isNotBlank() }.joinToString(" · ")
    Box(Modifier.fillMaxWidth().miuixCard(16.dp).padding(horizontal = 12.dp, vertical = 10.dp)) {
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    t("下载前兼容性参考", "Pre-download compatibility"),
                    color = Glass.InkFaint, fontSize = 10.5.sp,
                    modifier = Modifier.weight(1f),
                )
                Text(levelText, color = tint, fontSize = 11.sp, fontWeight = FontWeight.SemiBold)
            }
            Text(meta, color = Glass.Ink, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
            p.warnings.forEach { w ->
                Text("• $w", color = tint, fontSize = 11.5.sp, lineHeight = 17.sp)
            }
            p.notes.forEach { n ->
                Text("· $n", color = Glass.InkDim, fontSize = 11.5.sp, lineHeight = 17.sp)
            }
            Text(
                t("基于工坊标签与体积预判，下载后可在工具箱查看完整预检", "Estimated from workshop tags and file size; full pre-check is in the toolbox after download"),
                color = Glass.InkFaint, fontSize = 10.sp, lineHeight = 14.sp,
            )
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
