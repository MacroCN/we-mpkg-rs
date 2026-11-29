package com.wempkg.app.ui

import androidx.compose.foundation.background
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
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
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
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** 下载任务：1.5 秒轮询 /api/jobs，进度条用液态玻璃的流光条 */
@Composable
fun JobsScreen() {
    var jobs by remember { mutableStateOf<List<Job>>(emptyList()) }
    var error by remember { mutableStateOf<String?>(null) }
    var tick by remember { mutableStateOf(0) }
    val scope = rememberCoroutineScope()

    LaunchedEffect(tick) {
        while (true) {
            try {
                val res = Api.get("/api/jobs")
                val arr = res.arrOf("jobs")
                jobs = if (arr == null) emptyList() else (0 until arr.length()).mapNotNull { i ->
                    arr.optJSONObject(i)?.toJob()
                }
                error = null
            } catch (e: Exception) {
                error = e.message ?: "下载中心不可用"
            }
            delay(1500)
        }
    }

    Column(Modifier.fillMaxSize()) {
        GlassHeader("下载任务", "进度与日志由下载中心推送") {
            GlassButton("刷新") { tick++ }
        }
        Box(Modifier.weight(1f)) {
            when {
                error != null -> GlassHint(error!!, Modifier.padding(16.dp)) {
                    GlassButton("重试", primary = true) { tick++ }
                }
                jobs.isEmpty() -> GlassHint("还没有任务。去工坊挑一张壁纸吧。", Modifier.padding(16.dp))
                else -> LazyColumn(
                    Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 16.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    items(jobs, key = { it.id }) { job ->
                        JobCard(job) { action ->
                            scope.launch {
                                try {
                                    val r = Api.post("/api/jobs/${job.id}/$action")
                                    if (r.str("error").isNotEmpty()) {
                                        // 错误直接挂在任务卡上由 error 状态体现，这里只刷新
                                    }
                                    tick++
                                } catch (e: Exception) {
                                    error = e.message
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun JobCard(job: Job, onAction: (String) -> Unit) {
    GlassPanel(Modifier.fillMaxWidth()) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(job.title, color = Glass.Ink, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
                Spacer(Modifier.height(4.dp))
                Text(stateText(job), color = stateColor(job), fontSize = 11.sp, maxLines = 1)
            }
            Text("${job.percent}%", color = Glass.Ink, fontSize = 16.sp, fontWeight = FontWeight.Bold)
        }
        Spacer(Modifier.height(10.dp))
        ProgressBar(job.percent)
        if (job.error.isNotBlank()) {
            Spacer(Modifier.height(8.dp))
            Text(job.error, color = Glass.Danger, fontSize = 11.sp, maxLines = 2)
        }
        when (job.state) {
            "done" -> {
                Spacer(Modifier.height(8.dp))
                Text(job.outFile.ifEmpty { "成品已导出" }, color = Glass.Ok, fontSize = 11.sp, maxLines = 1)
            }
            "failed", "cancelled" -> {
                Spacer(Modifier.height(10.dp))
                GlassButton("重试") { onAction("retry") }
            }
            else -> {
                Spacer(Modifier.height(10.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (job.paused) GlassButton("继续") { onAction("resume") }
                    else GlassButton("暂停") { onAction("pause") }
                    GlassButton("取消") { onAction("cancel") }
                }
            }
        }
    }
}

@Composable
private fun ProgressBar(percent: Int) {
    Box(
        Modifier
            .fillMaxWidth()
            .height(8.dp)
            .clip(RoundedCornerShape(50))
            .background(Color(0x1AFFFFFF)),
    ) {
        Box(
            Modifier
                .fillMaxWidth(percent / 100f.coerceAtLeast(0.02f))
                .height(8.dp)
                .clip(RoundedCornerShape(50))
                .background(Brush.horizontalGradient(listOf(Glass.Cyan, Glass.Violet, Glass.Pink))),
        )
    }
}

private fun stateText(job: Job): String = when (job.state) {
    "queued" -> "排队中 · ${job.detail}"
    "downloading" -> "下载中 · ${job.detail}"
    "packing" -> "打包中 · ${job.detail}"
    "done" -> "已完成"
    "failed" -> "失败" + if (job.error.isNotBlank()) " · ${job.error}" else ""
    "cancelled" -> "已取消"
    else -> job.state + " · ${job.detail}"
}

private fun stateColor(job: Job): Color = when (job.state) {
    "done" -> Glass.Ok
    "failed", "cancelled" -> Glass.Danger
    else -> Glass.InkDim
}
