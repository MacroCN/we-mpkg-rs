package com.wempkg.app.ui

import android.os.SystemClock
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.animateScrollBy
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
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
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.wempkg.app.KeepAliveService
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** 下载任务：订阅 /api/events 的 SSE 快照，展开可看日志、成品可直接导入壁纸引擎 */
@Composable
fun JobsScreen() {
    var jobs by remember { mutableStateOf<List<Job>>(emptyList()) }
    var connected by remember { mutableStateOf(false) }
    var refreshing by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var expanded by remember { mutableStateOf<Set<String>>(emptySet()) }
    var nearSend by remember { mutableStateOf<JSONObject?>(null) }
    var nearRecv by remember { mutableStateOf<JSONObject?>(null) }
    var dismissedRecvId by remember { mutableStateOf("") }
    var nearHistory by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var nearHistorySig by remember { mutableStateOf("") }
    var libraryOpen by remember { mutableStateOf(false) }
    var selecting by remember { mutableStateOf(false) }
    var selected by remember { mutableStateOf<Set<String>>(emptySet()) }
    var batchBusy by remember { mutableStateOf(false) }
    val context = LocalContext.current
    val density = LocalDensity.current
    val scope = rememberCoroutineScope()
    val gridState = rememberLazyGridState()
    TopBarScrollHider(gridState)
    LaunchedEffect(GlassBridge.scrollTopTick) { runCatching { gridState.animateScrollToItem(0) } }
    fun toastFailure(e: Throwable?) {
        Toast.makeText(context, e?.message ?: t("操作失败", "Action failed"), Toast.LENGTH_SHORT).show()
    }

    // 展开日志后把卡片底部滚到悬浮底栏上方，避免日志被底栏遮挡；索引与 LazyVerticalGrid 的条目顺序保持一致
    fun jobItemIndex(id: String): Int? {
        var idx = 0
        val hasNear = nearSend != null || nearRecv != null
        if (nearSend != null) idx++
        if (nearRecv != null) idx++
        if (nearHistory.isNotEmpty()) idx++
        if (jobs.isEmpty()) return null
        val downloadJobs = jobs.filter { !it.convertOnly }
        val convertJobs = jobs.filter { it.convertOnly }
        idx++ // 下载队列标题
        val di = downloadJobs.indexOfFirst { it.id == id }
        if (di >= 0) return idx + di
        idx += downloadJobs.size
        if (downloadJobs.isEmpty() && hasNear) idx++
        idx++ // 转换队列标题
        val ci = convertJobs.indexOfFirst { it.id == id }
        return if (ci >= 0) idx + ci else null
    }

    fun toggleExpanded(id: String) {
        val opening = id !in expanded
        expanded = if (opening) expanded + id else expanded - id
        if (!opening) return
        val idx = jobItemIndex(id) ?: return
        scope.launch {
            // 等一帧让展开后的日志完成布局，再按实际高度把卡片底部滚到底栏上方
            delay(120)
            val clearance = with(density) { 96.dp.toPx() }
            val viewportBottom = gridState.layoutInfo.viewportSize.height - clearance
            val info = gridState.layoutInfo.visibleItemsInfo.firstOrNull { it.key == id }
            if (info == null) {
                gridState.animateScrollToItem(idx)
                return@launch
            }
            val itemTop = info.offset.y
            val overflow = (itemTop + info.size.height).toFloat() - viewportBottom
            if (overflow > 0f) {
                val delta = overflow.coerceAtMost(itemTop.coerceAtLeast(0).toFloat())
                if (delta > 1f) gridState.animateScrollBy(delta)
            }
        }
    }

    // 附近传输（发送端/接收端）统一在任务页展示；关闭附近弹窗不影响这里轮询。
    // 启动后前 10 秒、打开附近弹窗或正在传输时保持 700ms 快速轮询，其余时间拉长到 5 秒省电。
    LaunchedEffect(Unit) {
        val appCtx = context.applicationContext
        var wasActive = false
        while (isActive) {
            val bootAt = GlassBridge.appStartElapsed
            val fast = bootAt == 0L || SystemClock.elapsedRealtime() - bootAt < 10_000L ||
                GlassBridge.nearMode != null || nearSend != null || nearRecv != null
            try {
                val r = Api.get("/api/near/active")
                val ss = r.objOf("sending")
                val sendSession = ss?.objOf("session")
                val nextSend = if (ss?.optBoolean("active", false) == true) sendSession else null
                val rs = r.objOf("receiving")
                val task = rs?.objOf("task")
                val state = task?.str("state").orEmpty()
                val keepRecv = task != null && task.str("id") != dismissedRecvId && (
                    rs?.optBoolean("active", false) == true ||
                        (task.optBoolean("hasFailed", false) && state != "cancelled")
                    )
                nearSend = nextSend
                nearRecv = if (keepRecv) task else null
                val activeNow = nextSend != null || keepRecv
                if (activeNow != wasActive) {
                    wasActive = activeNow
                    KeepAliveService.syncNode(appCtx)
                }
            } catch (_: Exception) { }
            delay(if (fast) 700L else 5_000L)
        }
    }

    // 附近传输记录已从成品库合并到任务页：快速阶段 1.5 秒，空闲后拉长到 10 秒
    LaunchedEffect(Unit) {
        while (isActive) {
            val bootAt = GlassBridge.appStartElapsed
            val fast = bootAt == 0L || SystemClock.elapsedRealtime() - bootAt < 10_000L ||
                GlassBridge.nearMode != null || nearSend != null || nearRecv != null
            try {
                val list = parseJsonObjects(Api.get("/api/near/history").arrOf("records"))
                val sig = list.joinToString("|") { it.str("id") + ":" + it.str("state") + ":" + it.optLong("finishedAt", 0L) }
                if (sig != nearHistorySig) {
                    nearHistorySig = sig
                    nearHistory = list
                }
            } catch (_: Exception) { }
            delay(if (fast) 1500L else 10_000L)
        }
    }

    // SSE 断线就重连；首次连接前先用一次普通查询垫底，避免空白
    LaunchedEffect(Unit) {
        runCatchingCancellable {
            val arr = Api.getOk("/api/jobs").arrOf("jobs")
            jobs = if (arr == null) emptyList() else (0 until arr.length()).mapNotNull { arr.optJSONObject(it)?.toJob() }
        }.onFailure { error = it.message }
        while (true) {
            try {
                jobsEvents().collect { snap ->
                    connected = true
                    val err = snap.str("error")
                    // 快照正常且没有错误时清掉历史错误，避免一次断线/动作失败后顶部提示一直挂着
                    error = if (err.isNotEmpty()) err else null
                    val arr = snap.arrOf("jobs")
                    if (arr != null) {
                        jobs = (0 until arr.length()).mapNotNull { arr.optJSONObject(it)?.toJob() }
                    }
                }
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (e: Exception) {
                error = e.message
            }
            connected = false
            delay(1500)
        }
    }

    fun refresh() {
        if (refreshing) return
        refreshing = true
        scope.launch {
            try {
                val arr = Api.getOk("/api/jobs").arrOf("jobs")
                jobs = if (arr == null) emptyList() else (0 until arr.length()).mapNotNull { arr.optJSONObject(it)?.toJob() }
                error = null
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (e: Exception) {
                error = e.message ?: t("刷新任务失败", "Failed to refresh jobs")
                if (jobs.isNotEmpty()) toastFailure(e)
            } finally {
                refreshing = false
            }
        }
    }

    fun toggleJob(id: String) {
        selected = if (id in selected) selected - id else selected + id
    }
    fun enterSelect(id: String) {
        if (!selecting) {
            selecting = true
            selected = setOf(id)
        } else {
            toggleJob(id)
        }
    }
    val selectedJobs = jobs.filter { it.id in selected }
    val batchBarOwner = remember { Any() }
    BindBatchBar(
        owner = batchBarOwner,
        page = 2,
        visible = selecting && jobs.isNotEmpty(),
        selectedCount = selectedJobs.size,
    ) {
        GlassButton(
            if (selectedJobs.size == jobs.size) t("取消全选", "Clear") else t("全选", "All"),
            compact = true,
            enabled = !batchBusy,
        ) {
            selected = if (selectedJobs.size == jobs.size) emptySet() else jobs.map { it.id }.toSet()
        }
        GlassButton(
            t("取消", "Cancel"),
            compact = true,
            enabled = !batchBusy && selectedJobs.any { it.state != "done" && it.state != "failed" && it.state != "cancelled" },
        ) {
            val targets = selectedJobs.filter { it.state != "done" && it.state != "failed" && it.state != "cancelled" }
            if (targets.isNotEmpty()) {
                batchBusy = true
                scope.launch {
                    var firstErr: Throwable? = null
                    for (j in targets) {
                        runCatchingCancellable { Api.postOk("/api/jobs/${j.id}/cancel") }
                            .onFailure { if (firstErr == null) firstErr = it }
                    }
                    batchBusy = false
                    if (firstErr != null) toastFailure(firstErr)
                    selected = emptySet()
                    selecting = false
                }
            }
        }
        GlassButton(
            t("移除", "Remove"),
            danger = true,
            compact = true,
            enabled = !batchBusy && selectedJobs.isNotEmpty(),
        ) {
            if (selectedJobs.isNotEmpty()) {
                batchBusy = true
                scope.launch {
                    var firstErr: Throwable? = null
                    for (j in selectedJobs) {
                        runCatchingCancellable { Api.postOk("/api/jobs/${j.id}/forget") }
                            .onFailure { if (firstErr == null) firstErr = it }
                    }
                    GlassBridge.libraryRefreshTick++
                    batchBusy = false
                    if (firstErr != null) toastFailure(firstErr)
                    selected = emptySet()
                    selecting = false
                }
            }
        }
    }

    BindBatchBack(owner = batchBarOwner, page = 2, enabled = selecting) {
        selecting = false
        selected = emptySet()
    }

    BackHandler(enabled = selecting) {
        selecting = false
        selected = emptySet()
    }

    Box(Modifier.fillMaxSize()) {
    Column(Modifier.fillMaxSize()) {
        val running = jobs.count { it.state == "downloading" || it.state == "packing" }
        val queued = jobs.count { it.state == "queued" }
        val finished = jobs.count { it.state == "done" || it.state == "failed" || it.state == "cancelled" }
        val nearCount = (if (nearSend != null) 1 else 0) + (if (nearRecv != null) 1 else 0)
        val summary = when {
            !connected -> t("连接下载中心…","Connecting to download center…")
            jobs.isEmpty() -> if (nearCount > 0) t("附近传输 $nearCount", "nearby $nearCount") else t("暂无任务", "No jobs")
            else -> buildList {
                add(t("下载 ${jobs.count { !it.convertOnly }} · 转换 ${jobs.count { it.convertOnly }}", "Down ${jobs.count { !it.convertOnly }} · Conv ${jobs.count { it.convertOnly }}"))
                if (running > 0) add(t("进行中 $running", "$running running"))
                if (queued > 0) add(t("排队 $queued", "$queued queued"))
                if (nearCount > 0) add(t("附近 $nearCount", "nearby $nearCount"))
            }.joinToString(" · ")
        }
        CollapsingTopBar(GlassBridge.topBarVisible) {
        GlassHeader(
            t("任务","Jobs"),
            summary,
        ) {
            if (selecting) {
                GlassButton(t("完成", "Done"), compact = true, enabled = !batchBusy) {
                    selected = emptySet()
                    selecting = false
                }
            } else {
                GlassButton(t("下载库","Downloads"), compact = true) { libraryOpen = true }
                Spacer(Modifier.width(6.dp))
                if (running + queued > 0) {
                    GlassButton(t("全部暂停","Pause all"), compact = true) {
                        scope.launch {
                            val targets = jobs.filter { it.state == "downloading" }
                            if (targets.isEmpty()) {
                                Toast.makeText(
                                    context,
                                    t("排队中或转换中的任务暂不支持暂停", "Queued or converting jobs can't be paused"),
                                    Toast.LENGTH_SHORT,
                                ).show()
                            } else {
                                var firstErr: Throwable? = null
                                for (j in targets) {
                                    runCatchingCancellable { Api.postOk("/api/jobs/${j.id}/pause") }
                                        .onFailure { if (firstErr == null) firstErr = it }
                                }
                                if (firstErr != null) toastFailure(firstErr)
                            }
                        }
                    }
                    Spacer(Modifier.width(6.dp))
                }
                if (finished > 0) {
                    GlassButton(t("清空","Clear"), compact = true) {
                        scope.launch {
                            var firstErr: Throwable? = null
                            for (j in jobs.filter { it.state == "done" || it.state == "failed" || it.state == "cancelled" }) {
                                runCatchingCancellable { Api.postOk("/api/jobs/${j.id}/forget") }
                                    .onFailure { if (firstErr == null) firstErr = it }
                            }
                            if (firstErr != null) toastFailure(firstErr)
                            GlassBridge.libraryRefreshTick++
                        }
                    }
                }
            }
        }
        }
        AppPullToRefreshBox(
            page = 2,
            isRefreshing = refreshing,
            onRefresh = { refresh() },
            modifier = Modifier.weight(1f),
        ) {
            val hasNear = nearSend != null || nearRecv != null
            val hasNearHistory = nearHistory.isNotEmpty()
            when {
                error != null && jobs.isEmpty() && !hasNear && !hasNearHistory -> PullRefreshScrollColumn {
                    GlassHint(error!!, Modifier.padding(16.dp))
                }
                jobs.isEmpty() && !hasNear && !hasNearHistory -> PullRefreshScrollColumn {
                    GlassHint(t("还没有任务。去工坊挑一张壁纸吧。","No jobs yet — pick something in Workshop."), Modifier.padding(16.dp))
                }
                else -> BoxWithConstraints(Modifier.fillMaxSize()) {
                    val fold = LocalFoldInfo.current
                    val columns = UiLayoutPolicy.listGridColumns(maxWidth.value, fold.hasVerticalHinge)
                    val gridGap = UiLayoutPolicy.gridGapDp(12.0f, fold.hasVerticalHinge, fold.hingeWidthDp).dp
                    val downloadJobs = jobs.filter { !it.convertOnly }
                    val convertJobs = jobs.filter { it.convertOnly }
                    LazyVerticalGrid(
                        columns = GridCells.Fixed(columns),
                        state = gridState,
                        modifier = Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(
                            start = 16.dp,
                            end = 16.dp,
                            top = 4.dp,
                            bottom = if (selecting) 156.dp else if (GlassBridge.navVisible) 96.dp else 16.dp,
                        ),
                        horizontalArrangement = Arrangement.spacedBy(gridGap),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        nearSend?.let { session ->
                            item(key = "near-send", span = { GridItemSpan(maxLineSpan) }) {
                                NearSendCard(
                                    session = session,
                                    busy = false,
                                    onStop = {
                                        scope.launch {
                                            runCatchingCancellable { Api.postOk("/api/near/stop") }
                                                .onSuccess {
                                                    nearSend = null
                                                    KeepAliveService.syncNode(context.applicationContext)
                                                }
                                                .onFailure { toastFailure(it) }
                                        }
                                    },
                                )
                            }
                        }
                        nearRecv?.let { task ->
                            item(key = "near-recv", span = { GridItemSpan(maxLineSpan) }) {
                                NearRecvCard(
                                    task = task,
                                    onAction = { action ->
                                        scope.launch {
                                            runCatchingCancellable { Api.postOk("/api/near/receive/$action") }
                                                .onSuccess { r ->
                                                    val next = r.objOf("task")
                                                    val keep = next != null && (
                                                        r.optBoolean("active", false) ||
                                                            (next.optBoolean("hasFailed", false) && next.str("state") != "cancelled")
                                                        )
                                                    nearRecv = if (keep) next else null
                                                    KeepAliveService.syncNode(context.applicationContext)
                                                }
                                                .onFailure { toastFailure(it) }
                                        }
                                    },
                                    onDismiss = {
                                        dismissedRecvId = task.str("id")
                                        nearRecv = null
                                        KeepAliveService.syncNode(context.applicationContext)
                                    },
                                )
                            }
                        }
                        if (nearHistory.isNotEmpty()) {
                            item(key = "near-history", span = { GridItemSpan(maxLineSpan) }) {
                                NearHistoryPanel(nearHistory) {
                                    scope.launch {
                                        runCatchingCancellable { Api.postOk("/api/near/history/clear") }
                                            .onSuccess {
                                                nearHistory = emptyList()
                                                nearHistorySig = ""
                                            }
                                            .onFailure { toastFailure(it) }
                                    }
                                }
                            }
                        }
                        if (jobs.isNotEmpty()) {
                            item(key = "queue-download", span = { GridItemSpan(maxLineSpan) }) {
                                QueueHeader(
                                    t("下载队列", "Download queue"),
                                    if (downloadJobs.isEmpty()) t("暂无下载任务", "No download jobs")
                                    else t("${downloadJobs.size} 条 · 下载完成后原始资源会保留到下载库", "${downloadJobs.size} · raw files are kept in Downloads"),
                                )
                            }
                            items(downloadJobs, key = { it.id }) { job ->
                                JobEntry(
                                    job = job,
                                    expanded = job.id in expanded,
                                    selecting = selecting,
                                    selected = job.id in selected,
                                    onToggle = { toggleExpanded(job.id) },
                                    onToggleSelect = { toggleJob(job.id) },
                                    onLongPress = { enterSelect(job.id) },
                                )
                            }
                            item(key = "queue-convert", span = { GridItemSpan(maxLineSpan) }) {
                                QueueHeader(
                                    t("转换队列", "Conversion queue"),
                                    if (convertJobs.isEmpty()) t("暂无转换任务", "No conversion jobs")
                                    else t("${convertJobs.size} 条 · 本机导入与下载库重转，独立并发队列", "${convertJobs.size} · local imports and library reconverts, separate queue"),
                                )
                            }
                            items(convertJobs, key = { it.id }) { job ->
                                JobEntry(
                                    job = job,
                                    expanded = job.id in expanded,
                                    selecting = selecting,
                                    selected = job.id in selected,
                                    onToggle = { toggleExpanded(job.id) },
                                    onToggleSelect = { toggleJob(job.id) },
                                    onLongPress = { enterSelect(job.id) },
                                )
                            }
                        }
                    }
                }
            }
        }
    }
    }

    if (libraryOpen) {
        Dialog(
            onDismissRequest = { libraryOpen = false },
            properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
        ) {
            Box(
                Modifier.fillMaxSize().padding(horizontal = 14.dp, vertical = 28.dp),
                contentAlignment = Alignment.Center,
            ) {
                Box(
                    Modifier
                        .fillMaxWidth()
                        .fillMaxHeight(0.88f)
                        .widthIn(max = 680.dp)
                        .clip(RoundedCornerShape(24.dp))
                        .background(Glass.cardHigh),
                ) {
                    LibraryScreen(
                        embedded = true,
                        onClose = { libraryOpen = false },
                        onBeforeOpenDetail = { libraryOpen = false },
                    )
                }
            }
        }
    }
}

@Composable
private fun QueueHeader(title: String, subtitle: String) {
    Column(Modifier.fillMaxWidth().padding(top = 2.dp, bottom = 2.dp)) {
        Text(title, color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
        Text(subtitle, color = Glass.InkFaint, fontSize = 10.5.sp, maxLines = 2)
    }
}

@Composable
private fun JobEntry(
    job: Job,
    expanded: Boolean,
    selecting: Boolean,
    selected: Boolean,
    onToggle: () -> Unit,
    onToggleSelect: () -> Unit,
    onLongPress: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    fun toastFailure(e: Throwable?) {
        Toast.makeText(context, e?.message ?: t("操作失败", "Action failed"), Toast.LENGTH_SHORT).show()
    }
    JobCard(
        job = job,
        expanded = expanded,
        selecting = selecting,
        selected = selected,
        onShare = { name -> GlassBridge.openNearSend(listOf(name)) },
        onToggle = onToggle,
        onToggleSelect = onToggleSelect,
        onLongPress = onLongPress,
        onOpenDetail = {
            if (job.itemId.isBlank()) {
                val msg = if (job.local) {
                    t("本机导入任务没有关联的工坊详情", "Local import jobs have no Workshop details")
                } else {
                    t("该任务没有工坊 ID", "This job has no Workshop ID")
                }
                Toast.makeText(context, msg, Toast.LENGTH_SHORT).show()
            } else {
                scope.launch {
                    val res = runCatchingCancellable { Api.get("/api/item?id=${job.itemId}") }.getOrNull()
                    val err = res?.str("error").orEmpty()
                    val full = res?.takeIf { err.isEmpty() && it.str("id").isNotBlank() }?.toShopItem()
                    if (full != null) {
                        openShopDetail(full, cache = full.preview.isNotBlank() || full.description.isNotBlank())
                    } else {
                        openShopDetail(
                            ShopItem(job.itemId, job.title, "", "", "", 0, 0L, emptyList()),
                            cache = false,
                        )
                    }
                }
            }
        },
        onAction = { action ->
            scope.launch {
                runCatchingCancellable { Api.postOk("/api/jobs/${job.id}/$action") }
                    .onSuccess {
                        if (action == "forget") GlassBridge.libraryRefreshTick++
                    }
                    .onFailure { toastFailure(it) }
            }
        },
        onOpen = { mode, path ->
            val msg = if (mode == "mpkg") {
                Native.get()?.openMpkg(path) ?: t("当前环境不支持导入", "Not supported here")
            } else {
                Native.get()?.openFile(path) ?: t("当前环境不支持打开文件", "Not supported here")
            }
            Toast.makeText(context, msg, Toast.LENGTH_SHORT).show()
        },
    )
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun JobCard(
    job: Job,
    expanded: Boolean,
    selecting: Boolean,
    selected: Boolean,
    onShare: (String) -> Unit,
    onToggle: () -> Unit,
    onToggleSelect: () -> Unit,
    onLongPress: () -> Unit,
    onOpenDetail: () -> Unit,
    onAction: (String) -> Unit,
    onOpen: (String, String) -> Unit,
) {
    val context = LocalContext.current
    val clipboard = LocalClipboardManager.current
    Column(
        Modifier
            .fillMaxWidth()
            .miuixCard(20.dp)
            .combinedClickable(
                onClick = { if (selecting) onToggleSelect() },
                onLongClick = { if (selecting) onToggleSelect() else onLongPress() },
            )
            .padding(12.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            if (selecting) {
                Box(
                    Modifier
                        .size(22.dp)
                        .clip(RoundedCornerShape(7.dp))
                        .background(if (selected) Glass.Blue else Glass.chipSolid),
                    contentAlignment = Alignment.Center,
                ) {
                    if (selected) Text("✓", color = Glass.OnAccent, fontSize = 13.sp, fontWeight = FontWeight.Bold)
                }
                Spacer(Modifier.width(8.dp))
            }
            Column(
                Modifier
                    .weight(1f)
                    .clip(RoundedCornerShape(10.dp))
                    .combinedClickable(
                        onClick = { if (selecting) onToggleSelect() else onOpenDetail() },
                        onLongClick = { if (selecting) onToggleSelect() else onLongPress() },
                    ),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        job.title,
                        color = Glass.Ink,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    if (job.itemId.isNotBlank()) {
                        Spacer(Modifier.width(4.dp))
                        Text("›", color = Glass.Blue, fontSize = 16.sp, fontWeight = FontWeight.Bold)
                    }
                }
                Spacer(Modifier.height(2.dp))
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        stateText(job),
                        color = stateColor(job),
                        fontSize = 11.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    if (job.itemId.isNotBlank()) {
                        Spacer(Modifier.width(8.dp))
                        Text(
                            "ID ${job.itemId}",
                            color = Glass.Blue,
                            fontSize = 9.5.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier
                                .clip(RoundedCornerShape(6.dp))
                                .clickable(enabled = !selecting) {
                                    clipboard.setText(AnnotatedString(job.itemId))
                                    Toast.makeText(context, t("已复制 ID","ID copied"), Toast.LENGTH_SHORT).show()
                                }
                                .padding(horizontal = 2.dp, vertical = 1.dp),
                        )
                    }
                }
            }
            Spacer(Modifier.width(8.dp))
            Text("${job.percent}%", color = Glass.Ink, fontSize = 16.sp, fontWeight = FontWeight.Bold)
        }
        Spacer(Modifier.height(8.dp))
        // 进度条/信息行只展示进度，日志改由操作区的“日志”胶囊按钮控制
        Column(
            Modifier
                .fillMaxWidth()
                .padding(vertical = 5.dp),
        ) {
            val info = buildList {
                if (job.total > 0) add(humanSize(job.bytes) + " / " + humanSize(job.total))
                if (job.state == "downloading" && job.speed > 0) add(humanSize(job.speed) + "/s")
                if (job.state == "downloading" && job.eta > 0) add(t("剩 ${job.eta}s", "${job.eta}s left"))
                if (job.packTotal > 0) add(t("纹理 ${job.packDone}/${job.packTotal}", "tex ${job.packDone}/${job.packTotal}"))
            }
            if (job.state == "downloading" || job.state == "packing") {
                ProgressBar(job.percent)
                if (info.isNotEmpty()) {
                    Spacer(Modifier.height(3.dp))
                    Text(info.joinToString(" · "), color = Glass.InkFaint, fontSize = 10.sp, maxLines = 1)
                }
            } else if (info.isNotEmpty()) {
                Text(info.joinToString(" · "), color = Glass.InkFaint, fontSize = 10.sp, maxLines = 1)
            }
        }

        if (job.error.isNotBlank() && job.state != "done") {
            Spacer(Modifier.height(6.dp))
            val ei = job.errorInfo
            val title = ei?.title.orEmpty().ifBlank { job.error }
            Text("✘ " + title, color = Glass.Danger, fontSize = 11.sp, maxLines = 2)
            if (ei != null && ei.hint.isNotBlank()) {
                Spacer(Modifier.height(2.dp))
                Text(ei.hint, color = Glass.InkDim, fontSize = 10.5.sp, maxLines = 3)
            }
            if (ei != null && ei.title.isNotBlank() && job.error.isNotBlank() && job.error != ei.title) {
                Spacer(Modifier.height(2.dp))
                Text(job.error, color = Glass.InkFaint, fontSize = 9.5.sp, maxLines = 2)
            }
        }

        if (!selecting) {
        when (job.state) {
            "done" -> {
                Spacer(Modifier.height(6.dp))
                if (job.outPath.isNotBlank()) {
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        if (job.outPath.endsWith(".mpkg")) {
                            GlassButton(t("导入","Import"), primary = true, compact = true) { onOpen("mpkg", job.outPath) }
                        }
                        // 日志胶囊放在导入与打开之间
                        GlassButton(t("日志","Log"), compact = true, primary = expanded) { onToggle() }
                        GlassButton(t("打开","Open"), compact = true) { onOpen("file", job.outPath) }
                        val outName = job.outPath.substringAfterLast('/').substringAfterLast('\\')
                        if (outName.isNotBlank()) {
                            GlassButton(t("分享","Share"), compact = true) { onShare(outName) }
                        }
                        Spacer(Modifier.weight(1f))
                        GlassButton(t("移除","Remove"), danger = true, compact = true) { onAction("forget") }
                    }
                } else {
                    Spacer(Modifier.height(6.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text(t("成品文件已被移走或尚未落盘","Output is missing or not on disk yet"), color = Glass.InkFaint, fontSize = 10.sp, modifier = Modifier.weight(1f))
                        GlassButton(t("日志","Log"), compact = true, primary = expanded) { onToggle() }
                        GlassButton(t("移除","Remove"), danger = true, compact = true) { onAction("forget") }
                    }
                }
            }
            "failed", "cancelled" -> {
                Spacer(Modifier.height(6.dp))
                val canRetry = job.errorInfo?.let { it.category == "cancelled" || it.retryable } ?: true
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    if (canRetry) {
                        GlassButton(t("重试","Retry"), primary = true, compact = true) { onAction("retry") }
                    }
                    GlassButton(t("日志","Log"), compact = true, primary = expanded) { onToggle() }
                    Spacer(Modifier.weight(1f))
                    GlassButton(t("移除","Remove"), danger = true, compact = true) { onAction("forget") }
                }
            }
            else -> {
                Spacer(Modifier.height(6.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    if (!job.local) {
                        if (job.paused) GlassButton(t("继续","Resume"), primary = true, compact = true) { onAction("resume") }
                        else GlassButton(t("暂停","Pause"), compact = true) { onAction("pause") }
                    }
                    GlassButton(t("取消","Cancel"), compact = true) { onAction("cancel") }
                    GlassButton(t("日志","Log"), compact = true, primary = expanded) { onToggle() }
                    Spacer(Modifier.weight(1f))
                    GlassButton(t("移除","Remove"), danger = true, compact = true) { onAction("forget") }
                }
            }
        }
        }

        if (expanded && !selecting) {
            Spacer(Modifier.height(10.dp))
            val logScroll = rememberScrollState()
            Row(
                Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(t("日志","Log"), color = Glass.InkFaint, fontSize = 11.sp)
                Text(
                    t("复制","Copy"),
                    color = Glass.Blue,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier
                        .clip(RoundedCornerShape(8.dp))
                        .clickable {
                            val all = job.logs.joinToString("\n")
                            if (all.isNotBlank()) {
                                clipboard.setText(AnnotatedString(all))
                                Toast.makeText(context, t("已复制日志","Log copied"), Toast.LENGTH_SHORT).show()
                            }
                        }
                        .padding(horizontal = 8.dp, vertical = 4.dp),
                )
            }
            Spacer(Modifier.height(6.dp))
            Box(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(14.dp))
                    .background(Color(0x33000000))
                    .padding(10.dp),
            ) {
                if (job.logs.isEmpty()) {
                    Text(t("（暂无日志）","(no log)"), color = Glass.InkDim, fontSize = 10.sp, fontFamily = FontFamily.Monospace)
                } else {
                    // 新日志到达就自动跟到底部；日志长时内部单独滚动，不把整张卡片顶长
                    LaunchedEffect(job.logs.size, logScroll.maxValue) {
                        if (logScroll.maxValue > 0) logScroll.scrollTo(logScroll.maxValue)
                    }
                    SelectionContainer {
                        Column(
                            Modifier
                                .fillMaxWidth()
                                .heightIn(max = 220.dp)
                                .verticalScroll(logScroll),
                        ) {
                            Text(
                                job.logs.joinToString("\n"),
                                color = Glass.InkDim,
                                fontSize = 10.sp,
                                fontFamily = FontFamily.Monospace,
                                lineHeight = 15.sp,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun NearSendCard(
    session: JSONObject,
    busy: Boolean,
    onStop: () -> Unit,
) {
    val target = session.objOf("target")
    val targetName = target?.str("name").orEmpty().ifBlank { t("已配对设备", "Paired device") }
    val files = session.arrOf("files")
    val transfers = session.arrOf("transfers")
    val completed = session.intOf("completed")
    val activeCount = transfers?.length() ?: 0
    val myName = session.str("deviceName")
    Column(Modifier.fillMaxWidth().miuixCard(20.dp).padding(12.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                t("附近发送", "Nearby send"),
                color = Glass.Ink, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f),
            )
            Text(
                if (activeCount > 0) t("发送中", "Sending") else if (completed > 0) t("已接收", "Received") else t("等待接收", "Waiting"),
                color = if (activeCount > 0) Glass.Blue else Glass.InkDim, fontSize = 11.sp,
            )
        }
        Spacer(Modifier.height(3.dp))
        Text(
            t("发送到：", "To: ") + targetName + (if (myName.isNotBlank()) " · $myName" else ""),
            color = Glass.InkFaint, fontSize = 11.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
        )
        Spacer(Modifier.height(8.dp))
        if (activeCount > 0) {
            for (i in 0 until transfers!!.length()) {
                val tr = transfers.optJSONObject(i) ?: continue
                val total = tr.optLong("total", 0L)
                val done = tr.optLong("done", 0L)
                val pct = if (total > 0) ((done * 100) / total).toInt().coerceIn(0, 100) else 0
                Text(tr.str("name"), color = Glass.Ink, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Spacer(Modifier.height(4.dp))
                ProgressBar(pct)
                Spacer(Modifier.height(3.dp))
                Text("${humanSize(done)} / ${humanSize(total)} · $pct%", color = Glass.InkFaint, fontSize = 10.sp)
                Spacer(Modifier.height(7.dp))
            }
        } else if (completed > 0) {
            Text(t("对方已完成接收（共 $completed 个文件）", "Receiver finished ($completed file(s))"), color = Glass.InkDim, fontSize = 12.sp)
        } else {
            Text(t("已通知对方，等待对方开始接收…", "Receiver notified — waiting for it to start…"), color = Glass.InkDim, fontSize = 12.sp)
            Spacer(Modifier.height(6.dp))
            if (files != null) {
                for (i in 0 until files.length()) {
                    val f = files.optJSONObject(i) ?: continue
                    Row(Modifier.fillMaxWidth().padding(vertical = 2.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text(f.str("name"), color = Glass.InkDim, fontSize = 11.sp, modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Spacer(Modifier.width(8.dp))
                        Text(humanSize(f.optLong("size", 0L)), color = Glass.InkFaint, fontSize = 10.sp)
                    }
                }
            }
        }
        Spacer(Modifier.height(9.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
            GlassButton(t("停止发送", "Stop sending"), danger = true, enabled = !busy, onClick = onStop)
        }
    }
}

@Composable
private fun NearRecvCard(
    task: JSONObject,
    onAction: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val state = task.str("state")
    val total = task.optLong("totalBytes", 0L)
    val done = task.optLong("doneBytes", 0L)
    val pct = task.intOf("percent").coerceIn(0, 100)
    val speed = task.optLong("speed", 0L)
    val eta = task.intOf("eta")
    val hasFailed = task.optBoolean("hasFailed", false)
    Column(Modifier.fillMaxWidth().miuixCard(20.dp).padding(12.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                when (state) {
                    "receiving" -> t("正在接收附近文件…", "Receiving nearby files…")
                    "paused" -> t("接收已暂停", "Receive paused")
                    "failed" -> t("接收失败", "Receive failed")
                    "done" -> if (hasFailed) t("部分文件接收失败", "Some files failed") else t("接收完成", "Receive complete")
                    else -> state
                },
                color = Glass.Ink, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f),
            )
            if (state == "receiving") Text("$pct%", color = Glass.Ink, fontSize = 14.sp, fontWeight = FontWeight.Bold)
        }
        Spacer(Modifier.height(3.dp))
        Text(
            t("来自：", "From: ") + task.str("senderName") + " · " + task.str("host") + ":" + task.intOf("port"),
            color = Glass.InkFaint, fontSize = 11.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
        )
        if (state == "receiving" || state == "paused") {
            Spacer(Modifier.height(9.dp))
            ProgressBar(pct)
            Spacer(Modifier.height(5.dp))
            val info = buildList {
                add("${humanSize(done)} / ${humanSize(total)} · $pct%")
                if (state == "receiving" && speed > 0) add(humanSize(speed) + "/s")
                if (state == "receiving" && eta > 0) add(t("剩 ${eta}s", "${eta}s left"))
            }.joinToString(" · ")
            Text(info, color = Glass.InkFaint, fontSize = 10.sp)
            Spacer(Modifier.height(8.dp))
        }
        if (task.str("error").isNotBlank()) {
            Spacer(Modifier.height(4.dp))
            Text("✘ " + task.str("error"), color = Glass.Danger, fontSize = 11.sp, maxLines = 2)
        }
        val files = task.arrOf("files")
        if (files != null) {
            Spacer(Modifier.height(4.dp))
            for (i in 0 until files.length()) {
                val f = files.optJSONObject(i) ?: continue
                val fs = f.str("status")
                val fTotal = f.optLong("total", 0L)
                val fDone = f.optLong("done", 0L)
                val fpct = if (fTotal > 0) ((fDone * 100) / fTotal).toInt().coerceIn(0, 100) else 0
                Column(Modifier.fillMaxWidth().padding(vertical = 3.dp)) {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text(f.str("name"), color = Glass.Ink, fontSize = 12.sp, modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Spacer(Modifier.width(8.dp))
                        Text(
                            when (fs) {
                                "done" -> t("已完成", "Done")
                                "skipped" -> t("已存在", "Exists")
                                "downloading" -> "$fpct%"
                                "paused" -> t("已暂停", "Paused")
                                "failed" -> t("失败", "Failed")
                                "cancelled" -> t("已取消", "Cancelled")
                                else -> t("等待中", "Waiting")
                            },
                            color = if (fs == "failed") Glass.Danger else Glass.InkFaint,
                            fontSize = 10.5.sp,
                        )
                    }
                    if (fs == "downloading" || fs == "paused") {
                        Spacer(Modifier.height(3.dp))
                        ProgressBar(fpct)
                    }
                    if (f.str("error").isNotBlank()) {
                        Spacer(Modifier.height(2.dp))
                        Text("✘ " + f.str("error"), color = Glass.Danger, fontSize = 10.sp, maxLines = 2)
                    }
                }
            }
        }
        Spacer(Modifier.height(9.dp))
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            when (state) {
                "receiving" -> {
                    GlassButton(t("暂停", "Pause"), modifier = Modifier.weight(1f)) { onAction("pause") }
                    GlassButton(t("取消", "Cancel"), modifier = Modifier.weight(1f), danger = true) { onAction("cancel") }
                }
                "paused" -> {
                    GlassButton(t("继续", "Resume"), modifier = Modifier.weight(1f), primary = true) { onAction("resume") }
                    GlassButton(t("取消", "Cancel"), modifier = Modifier.weight(1f), danger = true) { onAction("cancel") }
                }
                else -> {
                    if (hasFailed) {
                        GlassButton(t("重试失败项", "Retry failed"), modifier = Modifier.weight(1f), primary = true) { onAction("retry") }
                    }
                    GlassButton(t("忽略", "Dismiss"), modifier = Modifier.weight(1f)) { onDismiss() }
                }
            }
        }
    }
}

@Composable
private fun NearHistoryPanel(
    records: List<JSONObject>,
    onClear: () -> Unit,
) {
    Column(Modifier.fillMaxWidth().miuixCard(20.dp).padding(12.dp)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(
                t("附近传输记录", "Nearby transfers"),
                color = Glass.Ink, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f),
            )
            GlassButton(t("清空", "Clear"), compact = true, onClick = onClear)
        }
        Spacer(Modifier.height(4.dp))
        records.take(5).forEachIndexed { idx, r ->
            if (idx > 0) {
                Box(Modifier.fillMaxWidth().padding(vertical = 4.dp).height(1.dp).background(Glass.line))
            }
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
            val stateColor = when {
                state == "cancelled" -> Glass.InkDim
                state == "failed" || failed > 0 -> Glass.Danger
                else -> Glass.Ok
            }
            Row(Modifier.fillMaxWidth().padding(vertical = 8.dp), verticalAlignment = Alignment.Top) {
                Box(
                    Modifier.size(28.dp).clip(CircleShape)
                        .background((if (recv) Glass.Ok else Glass.Blue).copy(alpha = 0.14f)),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        if (recv) "↓" else "↑",
                        color = if (recv) Glass.Ok else Glass.Blue,
                        fontSize = 14.sp, fontWeight = FontWeight.Bold,
                    )
                }
                Spacer(Modifier.width(10.dp))
                Column(Modifier.weight(1f)) {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            (if (recv) t("来自 ", "From ") else t("发送至 ", "To ")) + peer,
                            color = Glass.Ink, fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold,
                            maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f),
                        )
                        Spacer(Modifier.width(8.dp))
                        Text(stateText, color = stateColor, fontSize = 10.5.sp, fontWeight = FontWeight.SemiBold)
                    }
                    if (summary.isNotBlank()) {
                        Spacer(Modifier.height(2.dp))
                        Text(summary, color = Glass.InkDim, fontSize = 11.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }
                    Spacer(Modifier.height(3.dp))
                    Text(
                        nearTimeText(r.optLong("finishedAt", 0L)) + " · " +
                            nearSizeText(r.optLong("doneBytes", 0L)) + " / " + nearSizeText(r.optLong("totalBytes", 0L)),
                        color = Glass.InkFaint, fontSize = 10.5.sp,
                    )
                }
            }
        }
        if (records.size > 5) {
            Text(
                t("仅显示最近 5 条", "Showing latest 5"),
                color = Glass.InkFaint, fontSize = 10.5.sp, modifier = Modifier.padding(top = 4.dp),
            )
        }
    }
}

private fun nearSizeText(bytes: Long): String = when {
    bytes <= 0 -> t("未知大小", "Unknown size")
    bytes < 1024 * 1024 -> String.format(Locale.US, "%.0f KB", bytes / 1024.0)
    bytes < 1024L * 1024 * 1024 -> String.format(Locale.US, "%.1f MB", bytes / 1024.0 / 1024.0)
    else -> String.format(Locale.US, "%.2f GB", bytes / 1024.0 / 1024.0 / 1024.0)
}

private fun nearTimeText(ms: Long): String =
    if (ms <= 0) "—" else SimpleDateFormat("MM-dd HH:mm", Locale.US).format(Date(ms))

@Composable
fun ProgressBar(percent: Int) {
    Box(
        Modifier
            .fillMaxWidth()
            .height(6.dp)
            .clip(RoundedCornerShape(50))
            .background(Color(0x1AFFFFFF)),
    ) {
        Box(
            Modifier
                .fillMaxWidth((percent / 100f).coerceIn(0f, 1f))
                .height(6.dp)
                .clip(RoundedCornerShape(50))
                .background(Glass.Blue),
        )
    }
}

private fun stateText(job: Job): String = when (job.state) {
    "queued" -> t("排队中", "Queued") + if (job.detail.isNotBlank()) " · ${job.detail}" else ""
    "downloading" -> t("下载中", "Downloading") + if (job.detail.isNotBlank()) " · ${job.detail}" else ""
    "packing" -> {
        val head = when {
            job.local && job.phase == "prepare" -> t("解包准备", "Unpacking")
            job.local && job.phase == "inspect" -> t("兼容性检查", "Inspecting")
            job.phase == "verify" -> t("校验成品", "Verifying")
            job.local -> t("转换中", "Converting")
            else -> t("打包中", "Packing")
        }
        head + if (job.detail.isNotBlank()) " · ${job.detail}" else ""
    }
    "done" -> t("已完成", "Done")
    "failed" -> t("失败", "Failed")
    "cancelled" -> t("已取消", "Cancelled")
    else -> job.state + if (job.detail.isNotBlank()) " · ${job.detail}" else ""
}

private fun stateColor(job: Job): Color = when (job.state) {
    "done" -> Glass.Ok
    "failed", "cancelled" -> Glass.Danger
    else -> Glass.InkDim
}
