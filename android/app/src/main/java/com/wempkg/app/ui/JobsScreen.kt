package com.wempkg.app.ui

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
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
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
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** 下载任务：订阅 /api/events 的 SSE 快照，展开可看日志、成品可直接导入壁纸引擎 */
@Composable
fun JobsScreen() {
    var jobs by remember { mutableStateOf<List<Job>>(emptyList()) }
    var connected by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var expanded by remember { mutableStateOf<Set<String>>(emptySet()) }
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    // SSE 断线就重连；首次连接前先用一次普通查询垫底，避免空白
    LaunchedEffect(Unit) {
        runCatchingCancellable {
            val arr = Api.get("/api/jobs").arrOf("jobs")
            jobs = if (arr == null) emptyList() else (0 until arr.length()).mapNotNull { arr.optJSONObject(it)?.toJob() }
        }
        while (true) {
            try {
                jobsEvents().collect { snap ->
                    connected = true
                    val err = snap.str("error")
                    if (err.isNotEmpty()) error = err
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

    Column(Modifier.fillMaxSize()) {
        val running = jobs.count { it.state == "downloading" || it.state == "packing" }
        val queued = jobs.count { it.state == "queued" }
        val done = jobs.count { it.state == "done" }
        GlassHeader(
            t("下载任务","Downloads"),
            if (!connected) t("连接下载中心…","Connecting to download center…")
            else t("进行中 $running · 排队 $queued · 已完成 $done","$running running · $queued queued · $done done"),
        ) {
            if (running + queued > 0) {
                GlassButton(t("全部暂停","Pause all")) {
                    scope.launch {
                        jobs.filter { it.state == "downloading" || it.state == "packing" || it.state == "queued" }
                            .forEach { runCatchingCancellable { Api.post("/api/jobs/${it.id}/pause") } }
                    }
                }
                Spacer(Modifier.width(8.dp))
            }
            GlassButton(t("清空","Clear")) {
                scope.launch {
                    jobs.filter { it.state == "done" || it.state == "failed" || it.state == "cancelled" }
                        .forEach { runCatchingCancellable { Api.post("/api/jobs/${it.id}/forget") } }
                }
            }
        }
        Box(Modifier.weight(1f)) {
            when {
                error != null && jobs.isEmpty() -> GlassHint(error!!, Modifier.padding(16.dp))
                jobs.isEmpty() -> GlassHint(t("还没有任务。去工坊挑一张壁纸吧。","No jobs yet — pick something in Workshop."), Modifier.padding(16.dp))
                else -> LazyColumn(
                    Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(
                        start = 16.dp,
                        end = 16.dp,
                        top = 4.dp,
                        bottom = if (GlassBridge.navVisible) 96.dp else 16.dp,
                    ),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    items(jobs, key = { it.id }) { job ->
                        JobCard(
                            job = job,
                            expanded = job.id in expanded,
                            onShare = { name -> GlassBridge.openNearSend(listOf(name)) },
                            onToggle = {
                                expanded = if (job.id in expanded) expanded - job.id else expanded + job.id
                            },
                            onOpenDetail = {
                                if (job.itemId.isBlank()) {
                                    Toast.makeText(context, t("该任务没有工坊 ID","This job has no Workshop ID"), Toast.LENGTH_SHORT).show()
                                } else {
                                    scope.launch {
                                        val res = runCatchingCancellable {
                                            Api.get("/api/item?id=${job.itemId}")
                                        }.getOrNull()
                                        val err = res?.str("error").orEmpty()
                                        val full = res?.takeIf { err.isEmpty() && it.str("id").isNotBlank() }?.toShopItem()
                                        if (full != null) {
                                            openShopDetail(
                                                full,
                                                cache = full.preview.isNotBlank() || full.description.isNotBlank(),
                                            )
                                        } else {
                                            // 详情页自己还会再拉一次；这里先用手里的标题秒开，别让点击看起来没反应
                                            val fallback = ShopItem(
                                                id = job.itemId,
                                                title = job.title,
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
                            },
                            onAction = { action ->
                                scope.launch {
                                    runCatchingCancellable { Api.post("/api/jobs/${job.id}/$action") }
                                        .onFailure { error = it.message }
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
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun JobCard(
    job: Job,
    expanded: Boolean,
    onShare: (String) -> Unit,
    onToggle: () -> Unit,
    onOpenDetail: () -> Unit,
    onAction: (String) -> Unit,
    onOpen: (String, String) -> Unit,
) {
    val context = LocalContext.current
    val clipboard = LocalClipboardManager.current
    Column(Modifier.fillMaxWidth().miuixCard(20.dp).padding(12.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(
                Modifier
                    .weight(1f)
                    .clip(RoundedCornerShape(10.dp))
                    .clickable(onClick = onOpenDetail),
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
                                .clickable {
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
        // 进度条/信息行本身就是日志入口：点击这里展开或收起日志；
        // 不再放「日志」文字，把整行宽度都留给进度条。
        Column(
            Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(12.dp))
                .clickable(onClick = onToggle)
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
            Text(job.error, color = Glass.Danger, fontSize = 11.sp, maxLines = 2)
        }

        when (job.state) {
            "done" -> {
                Spacer(Modifier.height(6.dp))
                if (job.outPath.isNotBlank()) {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
                        if (job.outPath.endsWith(".mpkg")) {
                            GlassButton(t("导入","Import"), primary = true) { onOpen("mpkg", job.outPath) }
                        }
                        GlassButton(t("打开","Open")) { onOpen("file", job.outPath) }
                        val outName = job.outPath.substringAfterLast('/').substringAfterLast('\\')
                        if (outName.isNotBlank()) {
                            GlassButton(t("附近分享","Share")) { onShare(outName) }
                        }
                        Spacer(Modifier.weight(1f))
                        GlassButton(t("移除","Remove"), danger = true) { onAction("forget") }
                    }
                } else {
                    Spacer(Modifier.height(6.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
                        Text(t("成品文件已被移走或尚未落盘","Output is missing or not on disk yet"), color = Glass.InkFaint, fontSize = 10.sp, modifier = Modifier.weight(1f))
                        GlassButton(t("移除","Remove"), danger = true) { onAction("forget") }
                    }
                }
            }
            "failed", "cancelled" -> {
                Spacer(Modifier.height(6.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
                    GlassButton(t("重试","Retry"), primary = true) { onAction("retry") }
                    Spacer(Modifier.weight(1f))
                    GlassButton(t("移除","Remove"), danger = true) { onAction("forget") }
                }
            }
            else -> {
                Spacer(Modifier.height(6.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
                    if (job.paused) GlassButton(t("继续","Resume"), primary = true) { onAction("resume") }
                    else GlassButton(t("暂停","Pause")) { onAction("pause") }
                    GlassButton(t("取消","Cancel")) { onAction("cancel") }
                    Spacer(Modifier.weight(1f))
                    GlassButton(t("移除","Remove"), danger = true) { onAction("forget") }
                }
            }
        }

        if (expanded) {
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
    "packing" -> t("打包中", "Packing") + if (job.detail.isNotBlank()) " · ${job.detail}" else ""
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
