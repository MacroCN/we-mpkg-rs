package com.wempkg.app.ui

import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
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
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

private data class OutputFile(
    val name: String,
    val size: Long,
    val mtime: Long,
    val kind: String = "mpkg",
    /** 服务端识别的成品类型：video / scene / web / raw / application / preset / unknown */
    val type: String = "unknown",
    /** 关联的工坊条目 id，来源于任务结果或文件名里的 _<id>，用于打开详情 */
    val itemId: String = "",
    val fromNear: Boolean = false,
    /** 来源：workshop（工坊）/ near（附近设备）/ local（本机导入或转换） */
    val source: String = "",
)

/** 解析 /api/outputs 返回的文件清单（主加载与静默补齐共用，避免两处解析漂移） */
private fun parseOutputFiles(arr: JSONArray?): List<OutputFile> =
    if (arr == null) emptyList() else (0 until arr.length()).mapNotNull { i ->
        val o = arr.optJSONObject(i) ?: return@mapNotNull null
        OutputFile(
            name = o.str("name"),
            size = o.optLong("size", 0L),
            mtime = o.optLong("mtime", 0L),
            kind = o.str("kind", "mpkg").ifEmpty { "mpkg" },
            type = o.str("type", "unknown").ifEmpty { "unknown" },
            itemId = o.str("itemId"),
            fromNear = o.optBoolean("fromNear", false),
            source = o.str("source", "").ifEmpty {
                when {
                    o.optBoolean("fromNear", false) -> "near"
                    o.str("itemId").isNotBlank() -> "workshop"
                    else -> "local"
                }
            },
        )
    }

/** 成品库：列出输出目录下的 .mpkg / 离线网页 .zip，可导入/打开/附近分享，支持多选批量删除 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun OutputsScreen() {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var files by remember { mutableStateOf<List<OutputFile>>(emptyList()) }
    // 成品库排序：默认按修改时间降序（最新在前）
    var sortKey by remember { mutableStateOf("date") }
    var sortAsc by remember { mutableStateOf(false) }
    // 搜索与筛选：名称/工坊 ID 搜索，类型/来源筛选；筛选面板默认收起，避免撑高顶栏
    var query by remember { mutableStateOf("") }
    var typeFilter by remember { mutableStateOf("all") }
    var sourceFilter by remember { mutableStateOf("all") }
    var filterOpen by remember { mutableStateOf(false) }
    var dir by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var loading by remember { mutableStateOf(true) }
    var refreshing by remember { mutableStateOf(false) }
    var tick by remember { mutableStateOf(0) }
    var selectMode by remember { mutableStateOf(false) }
    var sel by remember { mutableStateOf<Set<String>>(emptySet()) }
    var confirmDelete by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    // 工具箱 / 存储清理底部弹层
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    var modal by remember { mutableStateOf<String?>(null) }
    var toolboxFile by remember { mutableStateOf<OutputFile?>(null) }
    var inspectData by remember { mutableStateOf<JSONObject?>(null) }
    var inspectLoading by remember { mutableStateOf(false) }
    var inspectErr by remember { mutableStateOf<String?>(null) }
    var inspectToken by remember { mutableStateOf(0) }
    var toolboxBusy by remember { mutableStateOf(false) }
    var toolboxMsg by remember { mutableStateOf<String?>(null) }
    var toolboxMsgErr by remember { mutableStateOf(false) }
    var decodedOpenPath by remember { mutableStateOf<String?>(null) }
    var entryPreview by remember { mutableStateOf<EntryTextPreview?>(null) }
    var storageData by remember { mutableStateOf<JSONObject?>(null) }
    var storageLoading by remember { mutableStateOf(false) }
    var storageErr by remember { mutableStateOf<String?>(null) }
    var storageBusy by remember { mutableStateOf(false) }
    var storageMsg by remember { mutableStateOf<String?>(null) }
    var storageMsgErr by remember { mutableStateOf(false) }
    var confirmCleanTarget by remember { mutableStateOf<String?>(null) }
    // 导入转换选项：桌面 .pkg / 原格式 .zip 走本地转换任务时生效；.mpkg 直接导入，不使用这些选项
    var importOptionsOpen by remember { mutableStateOf(false) }
    var importPreset by remember { mutableStateOf("high") }
    var importVideoPreset by remember { mutableStateOf("") } // 空 = 跟随设备屏幕推荐
    var importPreserveAudio by remember { mutableStateOf(false) }
    var importAudioTouched by remember { mutableStateOf(false) }
    val gridState = rememberLazyGridState()
    TopBarScrollHider(gridState)
    LaunchedEffect(GlassBridge.scrollTopTick) { runCatching { gridState.animateScrollToItem(0) } }

    LaunchedEffect(tick, GlassBridge.nearMode) {
        loading = true
        error = null
        var parsed: List<OutputFile> = emptyList()
        try {
            dir = Api.getOk("/api/settings").str("outputDir")
            val arr = Api.getOk("/api/outputs").arrOf("files")
            parsed = parseOutputFiles(arr)
            files = parsed
            sel = sel.filter { n -> parsed.any { it.name == n } }.toSet()
        } catch (c: kotlinx.coroutines.CancellationException) {
            throw c
        } catch (e: Exception) {
            error = e.message ?: t("成品目录读取失败","Failed to read the output folder")
        } finally {
            if (isActive) {
                loading = false
                refreshing = false
            }
        }
        // 静默补齐：新文件类型尚未识别时，等服务端后台识别写缓存后重拉一次，只 diff 更新类型，不闪骨架
        if (parsed.any { it.type == "unknown" }) {
            delay(1200)
            runCatching {
                val arr2 = Api.getOk("/api/outputs").arrOf("files")
                val refreshed = parseOutputFiles(arr2)
                if (isActive) {
                    files = refreshed
                    sel = sel.filter { n -> refreshed.any { it.name == n } }.toSet()
                }
            }
        }
    }

    fun refresh() {
        if (loading || refreshing) return
        refreshing = true
        tick++
    }

    fun openToolbox(f: OutputFile) {
        // 选择器/拷贝/导入进行中时不抢弹层并复位 toolboxBusy，避免后台回调回来覆盖当前工具箱状态
        if (toolboxBusy || storageBusy) return
        toolboxFile = f
        inspectData = null
        inspectErr = null
        toolboxMsg = null
        toolboxMsgErr = false
        decodedOpenPath = null
        entryPreview = null
        toolboxBusy = false
        inspectLoading = true
        modal = "toolbox"
        val token = ++inspectToken
        scope.launch {
            try {
                val r = Api.post("/api/outputs/inspect", JSONObject().put("name", f.name))
                if (token != inspectToken) return@launch
                val err = r.str("error")
                if (err.isNotEmpty()) {
                    inspectErr = err
                } else {
                    val ins = r.objOf("inspect")
                    inspectData = ins
                    if (ins != null) {
                        val itype = ins.str("type").ifEmpty { "unknown" }
                        val iid = ins.str("itemId")
                        if (itype != "unknown" || iid.isNotBlank()) {
                            toolboxFile = f.copy(type = if (itype != "unknown") itype else f.type, itemId = iid.ifEmpty { f.itemId })
                        }
                    }
                }
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (e: Exception) {
                if (token == inspectToken) inspectErr = e.message ?: t("预检失败","Inspection failed")
            } finally {
                if (token == inspectToken) inspectLoading = false
            }
        }
    }

    fun loadStorage() {
        storageLoading = true
        storageErr = null
        scope.launch {
            try {
                val r = Api.get("/api/storage")
                val err = r.str("error")
                if (err.isNotEmpty()) storageErr = err else storageData = r
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (e: Exception) {
                storageErr = e.message ?: t("存储信息读取失败","Failed to read storage info")
            } finally {
                storageLoading = false
            }
        }
    }

    fun openStorage() {
        if (toolboxBusy || storageBusy) return
        storageMsg = null
        storageMsgErr = false
        modal = "storage"
        loadStorage()
    }

    fun cleanStorage(target: String) {
        if (storageBusy) return
        storageBusy = true
        storageMsg = null
        storageMsgErr = false
        scope.launch {
            try {
                val body = JSONObject().put("targets", JSONArray().put(target))
                storageData?.let { if (target == "old") body.put("olderThanDays", it.optInt("olderThanDays", 30)) }
                val r = Api.post("/api/storage/clean", body).requireOk()
                val freed = r.optLong("bytesFreed", 0L)
                val head = when (target) {
                    "cache" -> t("已清理缓存", "Cache cleared")
                    "old" -> t("已删除 ${r.objOf("old")?.arrOf("deleted")?.length() ?: 0} 个旧成品", "Deleted ${r.objOf("old")?.arrOf("deleted")?.length() ?: 0} old file(s)")
                    else -> {
                        val n = r.objOf("duplicates")?.arrOf("deleted")?.length() ?: 0
                        t("已删除 $n 个重复成品", "Removed $n duplicate output(s)")
                    }
                }
                storageMsg = head + if (freed > 0) t("，释放 ${humanSize(freed)}", " · freed ${humanSize(freed)}") else ""
                tick++
                loadStorage()
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (e: Exception) {
                storageMsg = "✘ " + (e.message ?: t("清理失败", "Cleanup failed"))
                storageMsgErr = true
            } finally {
                storageBusy = false
            }
        }
    }

    fun runImportStaged(stagedPath: String) {
        toolboxBusy = true
        scope.launch {
            try {
                val body = JSONObject().put("path", stagedPath)
                // .mpkg 是成品直接导入；桌面 .pkg / 原格式 .zip 才需要把转换选项交给服务端建任务
                val lower = stagedPath.lowercase(Locale.ROOT)
                val videoExts = listOf(".mp4", ".webm", ".mkv", ".mov", ".m4v", ".avi", ".wmv")
                val isVideo = videoExts.any { lower.endsWith(it) }
                if (lower.endsWith(".pkg") || lower.endsWith(".zip") || isVideo) {
                    body.put("preset", importPreset)
                    if (importVideoPreset.isNotEmpty()) body.put("videoPreset", importVideoPreset)
                    // 本地视频默认保留原声（未手动切换音频选项时），其它导入沿用原默认（剥离音频）
                    body.put("preserveAudio", if (isVideo && !importAudioTouched) true else importPreserveAudio)
                }
                val r = Api.post("/api/outputs/import", body).requireOk()
                if (r.optBoolean("queued", false)) {
                    // 桌面 .pkg / 原格式 .zip：服务端已建好本地转换任务，直接切到任务页看解包/转换进度
                    val taskTitle = r.objOf("task")?.str("title").orEmpty()
                    val msg = r.str("message").ifEmpty {
                        if (taskTitle.isNotBlank()) t("已加入任务转换：$taskTitle", "Added to conversion: $taskTitle")
                        else t("已加入任务转换", "Added to conversion")
                    }
                    Toast.makeText(context, msg, Toast.LENGTH_LONG).show()
                    tick++
                    GlassBridge.requestedTab = 2
                    return@launch
                }
                val name = r.str("name")
                val ins = r.objOf("inspect")
                val nf = OutputFile(
                    name = name,
                    size = r.optLong("size", ins?.optLong("size", 0L) ?: 0L),
                    mtime = System.currentTimeMillis(),
                    kind = "mpkg",
                    type = ins?.str("type").orEmpty().ifEmpty { "unknown" },
                    itemId = ins?.str("itemId").orEmpty(),
                    fromNear = false,
                )
                tick++
                toolboxFile = nf
                inspectData = ins
                inspectErr = null
                inspectLoading = false
                inspectToken++
                toolboxMsg = r.str("message").ifEmpty { t("已导入 $name", "Imported $name") }
                toolboxMsgErr = false
                modal = "toolbox"
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (e: Exception) {
                toolboxMsg = "✘ " + (e.message ?: t("导入失败", "Import failed"))
                toolboxMsgErr = true
                Toast.makeText(context, toolboxMsg, Toast.LENGTH_LONG).show()
            } finally {
                toolboxBusy = false
            }
        }
    }

    fun runImportPicker(folder: Boolean = false) {
        val host = Native.get()
        if (host == null) {
            Toast.makeText(context, t("当前环境不支持系统文件选择", "System file picker is not available here"), Toast.LENGTH_SHORT).show()
            return
        }
        if (toolboxBusy || storageBusy) return
        toolboxBusy = true
        toolboxMsg = null
        if (folder) {
            Toast.makeText(context, t("正在打包所选文件夹…", "Packing the selected folder…"), Toast.LENGTH_SHORT).show()
            host.pickImportFolder()
        } else {
            host.pickMpkgFile()
        }
    }

    fun runReplaceStaged(entry: String, stagedPath: String) {
        val cur = toolboxFile
        if (cur == null) {
            toolboxBusy = false
            Toast.makeText(context, t("找不到要替换的成品，请重新打开工具箱", "Target output is gone, please reopen the toolbox"), Toast.LENGTH_LONG).show()
            return
        }
        toolboxBusy = true
        scope.launch {
            try {
                val r = Api.post(
                    "/api/outputs/replace",
                    JSONObject().put("name", cur.name).put("entry", entry).put("path", stagedPath),
                ).requireOk()
                val newName = r.str("name")
                val ins = r.objOf("inspect")
                val nf = OutputFile(
                    name = newName.ifEmpty { cur.name },
                    size = r.optLong("size", ins?.optLong("size", 0L) ?: 0L),
                    mtime = System.currentTimeMillis(),
                    kind = "mpkg",
                    type = ins?.str("type").orEmpty().ifEmpty { if (cur.type != "unknown") cur.type else "unknown" },
                    itemId = cur.itemId,
                    fromNear = false,
                )
                tick++
                toolboxFile = nf
                inspectData = ins
                inspectErr = null
                inspectLoading = false
                inspectToken++
                toolboxMsg = r.str("message").ifEmpty { t("已生成 $newName", "Created $newName") }
                toolboxMsgErr = false
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (e: Exception) {
                toolboxMsg = "✘ " + (e.message ?: t("替换失败", "Replace failed"))
                toolboxMsgErr = true
            } finally {
                toolboxBusy = false
            }
        }
    }

    fun repairCurrent() {
        val f = toolboxFile ?: return
        if (toolboxBusy) return
        toolboxBusy = true
        toolboxMsg = null
        toolboxMsgErr = false
        scope.launch {
            try {
                val r = Api.post("/api/outputs/repair", JSONObject().put("name", f.name)).requireOk()
                tick++
                val name = r.str("name")
                val ins = r.objOf("inspect")
                if (r.optBoolean("changed", true) && name.isNotBlank()) {
                    toolboxFile = OutputFile(
                        name = name,
                        size = ins?.optLong("size", 0L) ?: f.size,
                        mtime = System.currentTimeMillis(),
                        kind = "mpkg",
                        type = ins?.str("type").orEmpty().ifEmpty { f.type },
                        itemId = f.itemId,
                        fromNear = false,
                    )
                    inspectData = ins
                    inspectErr = null
                    inspectLoading = false
                    inspectToken++
                }
                toolboxMsg = r.str("message").ifEmpty { t("已修复", "Repaired") }
                toolboxMsgErr = false
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (e: Exception) {
                toolboxMsg = "✘ " + (e.message ?: t("修复失败", "Repair failed"))
                toolboxMsgErr = true
            } finally {
                toolboxBusy = false
            }
        }
    }

    fun extractCurrent(which: String, entry: String = "") {
        val f = toolboxFile ?: return
        if (toolboxBusy) return
        toolboxBusy = true
        toolboxMsg = null
        toolboxMsgErr = false
        scope.launch {
            try {
                val body = JSONObject().put("name", f.name)
                if (which.isNotEmpty()) body.put("which", which)
                if (entry.isNotEmpty()) body.put("entry", entry)
                val r = Api.post("/api/outputs/extract", body).requireOk()
                tick++
                toolboxMsg = r.str("message").ifEmpty { t("已提取", "Extracted") }
                toolboxMsgErr = false
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (e: Exception) {
                toolboxMsg = "✘ " + (e.message ?: t("提取失败", "Extract failed"))
                toolboxMsgErr = true
            } finally {
                toolboxBusy = false
            }
        }
    }

    fun decodeCurrent(entry: String = "") {
        val f = toolboxFile ?: return
        if (toolboxBusy) return
        toolboxBusy = true
        toolboxMsg = null
        toolboxMsgErr = false
        decodedOpenPath = null
        scope.launch {
            try {
                val body = JSONObject().put("name", f.name)
                if (entry.isNotEmpty()) body.put("entry", entry)
                val r = Api.post("/api/outputs/decode", body).requireOk()
                tick++
                toolboxMsg = r.str("message").ifEmpty { t("已解码", "Decoded") }
                toolboxMsgErr = false
                decodedOpenPath = r.str("openFile").takeIf { it.isNotBlank() }
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (e: Exception) {
                toolboxMsg = "✘ " + (e.message ?: t("解码失败", "Decode failed"))
                toolboxMsgErr = true
            } finally {
                toolboxBusy = false
            }
        }
    }

    fun openEntry(entry: String) {
        val f = toolboxFile ?: return
        if (toolboxBusy || entry.isBlank()) return
        toolboxBusy = true
        toolboxMsg = null
        toolboxMsgErr = false
        scope.launch {
            try {
                val body = JSONObject().put("name", f.name).put("entry", entry)
                val r = Api.post("/api/outputs/entry-view", body).requireOk()
                val kind = r.str("kind")
                val path = r.str("openFile")
                if (kind == "text") {
                    entryPreview = EntryTextPreview(
                        entry = entry,
                        text = r.str("text"),
                        lineCount = r.optInt("lineCount", 0),
                        truncated = r.optBoolean("truncated", false),
                        totalBytes = r.optLong("totalBytes", 0L),
                    )
                    toolboxMsg = t("已预览 $entry", "Previewing $entry")
                    toolboxMsgErr = false
                } else if (path.isNotBlank()) {
                    val msg = Native.get()?.openFile(path) ?: t("当前环境不支持打开", "Not supported here")
                    Toast.makeText(context, msg, Toast.LENGTH_SHORT).show()
                    toolboxMsg = msg
                    toolboxMsgErr = msg.startsWith("✘")
                } else {
                    throw IllegalStateException(t("服务端返回的预览数据不完整", "Incomplete preview response"))
                }
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (e: Exception) {
                val msg = "✘ " + (e.message ?: t("打开失败", "Open failed"))
                toolboxMsg = msg
                toolboxMsgErr = true
                Toast.makeText(context, msg, Toast.LENGTH_LONG).show()
            } finally {
                toolboxBusy = false
            }
        }
    }

    fun unpackCurrent() {
        val f = toolboxFile ?: return
        if (toolboxBusy) return
        toolboxBusy = true
        toolboxMsg = null
        toolboxMsgErr = false
        scope.launch {
            try {
                val r = Api.post("/api/outputs/unpack", JSONObject().put("name", f.name)).requireOk()
                tick++
                toolboxMsg = r.str("message").ifEmpty { t("已解包", "Unpacked") }
                toolboxMsgErr = false
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (e: Exception) {
                toolboxMsg = "✘ " + (e.message ?: t("解包失败", "Unpack failed"))
                toolboxMsgErr = true
            } finally {
                toolboxBusy = false
            }
        }
    }

    fun pickReplacement(entry: String) {
        if (toolboxBusy) return
        val host = Native.get()
        if (host == null) {
            Toast.makeText(context, t("当前环境不支持系统文件选择", "System file picker is not available here"), Toast.LENGTH_SHORT).show()
            return
        }
        toolboxBusy = true
        toolboxMsg = null
        toolboxMsgErr = false
        host.pickReplacementFile(entry)
    }

    // 系统文件选择器/安卓壳拷贝完成后回到这里：暂存路径交给 Node 导入或替换重打包
    DisposableEffect(Unit) {
        Native.onMpkgImportResult = { path, err ->
            if (err != null) {
                toolboxBusy = false
                toolboxMsg = "✘ $err"
                toolboxMsgErr = true
                Toast.makeText(context, "✘ $err", Toast.LENGTH_LONG).show()
            } else if (path == null) {
                toolboxBusy = false
            } else {
                runImportStaged(path)
            }
        }
        Native.onReplacePickResult = { entry, path, err ->
            if (err != null) {
                toolboxBusy = false
                toolboxMsg = "✘ $err"
                toolboxMsgErr = true
                Toast.makeText(context, "✘ $err", Toast.LENGTH_LONG).show()
            } else if (path == null) {
                toolboxBusy = false
            } else {
                runReplaceStaged(entry, path)
            }
        }
        onDispose {
            Native.onMpkgImportResult = null
            Native.onReplacePickResult = null
        }
    }

    // 和任务卡片一致：按工坊条目 id 打开条目详情；没有关联 id 的成品直接打开工具箱详情
    fun openDetail(f: OutputFile) {
        if (f.itemId.isBlank()) {
            openToolbox(f)
            return
        }
        scope.launch {
            val res = runCatchingCancellable { Api.get("/api/item?id=${f.itemId}") }.getOrNull()
            val err = res?.str("error").orEmpty()
            val full = res?.takeIf { err.isEmpty() && it.str("id").isNotBlank() }?.toShopItem()
            if (full != null) {
                openShopDetail(full, cache = full.preview.isNotBlank() || full.description.isNotBlank())
            } else {
                // 详情页会自己再拉一次；先用文件名兜底秒开，避免点击没反应
                val fallback = ShopItem(
                    id = f.itemId,
                    title = f.name.substringBeforeLast('.'),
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

    val q = query.trim().lowercase(Locale.ROOT)
    val filtering = q.isNotEmpty() || typeFilter != "all" || sourceFilter != "all"
    val sourceFilterCount = (if (typeFilter != "all") 1 else 0) + (if (sourceFilter != "all") 1 else 0)
    val sortedFiles = remember(files, sortKey, sortAsc, q, typeFilter, sourceFilter) {
        val base = files.filter { f ->
            val matchQ = q.isEmpty() || f.name.lowercase(Locale.ROOT).contains(q) || f.itemId.lowercase(Locale.ROOT).contains(q)
            val matchType = typeFilter == "all" || when (typeFilter) {
                "other" -> f.type !in setOf("video", "scene", "web", "raw")
                else -> f.type == typeFilter
            }
            val matchSource = sourceFilter == "all" || outputSource(f) == sourceFilter
            matchQ && matchType && matchSource
        }.let { list ->
            when (sortKey) {
                "name" -> list.sortedBy { it.name.lowercase(Locale.ROOT) }
                "size" -> list.sortedBy { it.size }
                else -> list.sortedBy { it.mtime }
            }
        }
        if (sortAsc) base else base.reversed()
    }
    fun toggleSort(key: String) {
        if (sortKey == key) {
            sortAsc = !sortAsc
        } else {
            sortKey = key
            sortAsc = key == "name"
        }
    }
    fun resetFilters() {
        query = ""
        typeFilter = "all"
        sourceFilter = "all"
        filterOpen = false
        sel = emptySet()
    }
    val allSelected = sortedFiles.isNotEmpty() && sortedFiles.all { it.name in sel } && sel.size == sortedFiles.size
    val batchBarOwner = remember { Any() }
    BindBatchBar(
        owner = batchBarOwner,
        page = 3,
        visible = selectMode && sel.isNotEmpty(),
        selectedCount = sel.size,
    ) {
        GlassButton(
            if (allSelected) t("取消全选","Clear") else t("全选","All"),
            compact = true,
            enabled = !busy,
        ) {
            sel = if (allSelected) emptySet() else sortedFiles.map { it.name }.toSet()
        }
        GlassButton(t("附近发送","Share"), primary = true, compact = true, enabled = !busy && sel.isNotEmpty()) {
            GlassBridge.openNearSend(sel.toList())
        }
        GlassButton(if (busy) t("删除中…","Deleting…") else t("删除","Delete"), danger = true, compact = true, enabled = !busy) {
            confirmDelete = true
        }
    }

    BindBatchBack(owner = batchBarOwner, page = 3, enabled = selectMode) {
        selectMode = false
        sel = emptySet()
    }

    BackHandler(enabled = selectMode) {
        selectMode = false
        sel = emptySet()
    }

    Column(Modifier.fillMaxSize()) {
        CollapsingTopBar(GlassBridge.topBarVisible) {
        GlassHeader(
            t("成品库","Library"),
            if (loading) t("读取中…","Loading…")
            else if (files.isEmpty()) t("0 个", "0 files")
            else t("${files.size} 个 · ${formatSizeText(files.sumOf { it.size })}", "${files.size} files · ${formatSizeText(files.sumOf { it.size })}"),
        ) {
            if (selectMode) {
                GlassButton(t("完成","Done"), compact = true) {
                    selectMode = false
                    sel = emptySet()
                }
            } else {
                GlassButton(t("导入","Import"), compact = true, enabled = !toolboxBusy && !storageBusy) {
                    if (!toolboxBusy && !storageBusy) {
                        importAudioTouched = false
                        importOptionsOpen = true
                    }
                }
                Spacer(Modifier.width(6.dp))
                GlassButton(t("配对","Pair"), primary = true, compact = true) { GlassBridge.openNearPair() }
            }
        }
        }

        // 只保留一行搜索 + 筛选入口；排序、类型、来源都收进可展开面板，避免顶部越堆越高
        if (!selectMode && (files.size > 1 || filtering)) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                GlassInput(
                    value = query,
                    onValueChange = { query = it; sel = emptySet() },
                    placeholder = t("搜索名称或工坊 ID", "Search name or ID"),
                    modifier = Modifier.weight(1f),
                    minHeight = 42.dp,
                )
                GlassChoiceChip(
                    if (sourceFilterCount > 0) t("筛选 $sourceFilterCount", "Filter $sourceFilterCount") else t("筛选", "Filter"),
                    selected = filterOpen || sourceFilterCount > 0,
                    dense = true,
                ) {
                    filterOpen = !filterOpen
                }
            }
            if (filterOpen) {
                Column(
                    Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 18.dp, vertical = 4.dp)
                        .miuixCard(18.dp)
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(t("类型", "Type"), color = Glass.InkFaint, fontSize = 10.5.sp)
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        listOf(
                            "all" to t("全部", "All"),
                            "video" to t("视频", "Video"),
                            "scene" to t("场景", "Scene"),
                            "web" to t("网页", "Web"),
                            "raw" to t("原格式", "Raw"),
                            "other" to t("其他", "Other"),
                        ).forEach { (k, label) ->
                            GlassChoiceChip(label, typeFilter == k, dense = true) {
                                typeFilter = k
                                sel = emptySet()
                            }
                        }
                    }
                    Text(t("来源", "Source"), color = Glass.InkFaint, fontSize = 10.5.sp)
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        listOf(
                            "all" to t("全部", "All"),
                            "workshop" to t("工坊", "Workshop"),
                            "near" to t("附近设备", "Nearby"),
                            "local" to t("本机", "Local"),
                        ).forEach { (k, label) ->
                            GlassChoiceChip(label, sourceFilter == k, dense = true) {
                                sourceFilter = k
                                sel = emptySet()
                            }
                        }
                    }
                    Text(t("排序", "Sort"), color = Glass.InkFaint, fontSize = 10.5.sp)
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        GlassChoiceChip(
                            if (sortKey == "date") {
                                if (sortAsc) t("日期 ↑", "Date ↑") else t("日期 ↓", "Date ↓")
                            } else t("日期", "Date"),
                            selected = sortKey == "date", dense = true,
                        ) { toggleSort("date") }
                        GlassChoiceChip(
                            if (sortKey == "name") {
                                if (sortAsc) t("名称 A→Z", "Name A→Z") else t("名称 Z→A", "Name Z→A")
                            } else t("名称", "Name"),
                            selected = sortKey == "name", dense = true,
                        ) { toggleSort("name") }
                        GlassChoiceChip(
                            if (sortKey == "size") {
                                if (sortAsc) t("大小 ↑", "Size ↑") else t("大小 ↓", "Size ↓")
                            } else t("大小", "Size"),
                            selected = sortKey == "size", dense = true,
                        ) { toggleSort("size") }
                    }
                    if (filtering) {
                        TextButton(onClick = { resetFilters() }, contentPadding = PaddingValues(horizontal = 4.dp, vertical = 2.dp)) {
                            Text(t("重置筛选", "Reset filters"), color = Glass.Blue, fontSize = 12.sp)
                        }
                    }
                }
            }
            if (filtering) {
                Text(
                    t("匹配 ${sortedFiles.size} / ${files.size} 个", "${sortedFiles.size} of ${files.size} match"),
                    color = Glass.InkFaint, fontSize = 10.5.sp,
                    modifier = Modifier.padding(horizontal = 20.dp),
                )
            }
        }
        if (toolboxBusy && modal == null) {
            Text(
                t("正在处理文件，请稍候…","Processing file, please wait…"),
                color = Glass.Blue, fontSize = 11.sp, fontWeight = FontWeight.SemiBold,
                modifier = Modifier.padding(horizontal = 18.dp, vertical = 2.dp),
            )
        }
        Spacer(Modifier.height(4.dp))

        AppPullToRefreshBox(
            page = 3,
            isRefreshing = refreshing,
            onRefresh = { refresh() },
            modifier = Modifier.weight(1f),
        ) {
            when {
                error != null && files.isEmpty() -> PullRefreshScrollColumn {
                    GlassHint(error!!, Modifier.padding(16.dp)) {
                        GlassButton(t("重试","Retry"), primary = true) { tick++ }
                    }
                }
                files.isEmpty() && !loading -> PullRefreshScrollColumn {
                    GlassHint(
                        t("还没有成品。任务跑完后 mpkg 会出现在这里","No files yet. mpkg output shows up here after a job finishes") +
                            if (dir.isNotBlank()) t("（$dir）", " ($dir)") else "",
                        Modifier.padding(16.dp),
                    )
                }
                files.isNotEmpty() && sortedFiles.isEmpty() && !loading -> PullRefreshScrollColumn {
                    GlassHint(
                        t("没有匹配当前搜索或筛选条件的成品", "No files match the current search or filters"),
                        Modifier.padding(16.dp),
                    ) {
                        GlassButton(t("清除筛选", "Clear filters"), primary = true) { resetFilters() }
                    }
                }
                else -> BoxWithConstraints(Modifier.fillMaxSize()) {
                    val fold = LocalFoldInfo.current
                    val columns = UiLayoutPolicy.listGridColumns(maxWidth.value, fold.hasVerticalHinge)
                    val gridGap = UiLayoutPolicy.gridGapDp(10.0f, fold.hasVerticalHinge, fold.hingeWidthDp).dp
                    LazyVerticalGrid(
                        columns = GridCells.Fixed(columns),
                        state = gridState,
                        modifier = Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(
                            start = 16.dp,
                            end = 16.dp,
                            top = 6.dp,
                            bottom = if (selectMode) 156.dp else if (GlassBridge.navVisible) 96.dp else 20.dp,
                        ),
                        horizontalArrangement = Arrangement.spacedBy(gridGap),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        if (error != null) {
                            // 已有本地数据时不要把整页替换成错误页：顶部提示 + 重试，下面的成品和历史仍可操作
                            item(key = "outputs-error", span = { GridItemSpan(maxLineSpan) }) {
                                GlassHint(error!!, Modifier.padding(horizontal = 0.dp)) {
                                    GlassButton(t("重试","Retry"), primary = true, compact = true) { tick++ }
                                }
                            }
                        }
                        items(sortedFiles, key = { it.name }) { f ->
                            OutputCard(
                                file = f,
                                selecting = selectMode,
                                selected = f.name in sel,
                                onSelectToggle = {
                                    sel = if (f.name in sel) sel - f.name else sel + f.name
                                },
                                onLongPress = {
                                    if (!selectMode) {
                                        selectMode = true
                                        sel = setOf(f.name)
                                    }
                                },
                                onImport = {
                                    val path = if (dir.isBlank()) f.name else dir.trimEnd('/') + "/" + f.name
                                    val msg = Native.get()?.openMpkg(path) ?: t("当前环境不支持导入","Not supported here")
                                    Toast.makeText(context, msg, Toast.LENGTH_SHORT).show()
                                },
                                onOpen = {
                                    val path = if (dir.isBlank()) f.name else dir.trimEnd('/') + "/" + f.name
                                    val msg = Native.get()?.openFile(path) ?: t("当前环境不支持打开","Not supported here")
                                    Toast.makeText(context, msg, Toast.LENGTH_SHORT).show()
                                },
                                onShare = { GlassBridge.openNearSend(listOf(f.name)) },
                                onToolbox = { openToolbox(f) },
                                onOpenDetail = { openDetail(f) },
                                onDelete = {
                                    sel = setOf(f.name)
                                    confirmDelete = true
                                },
                            )
                        }
                    }
                }
            }
        }

    }

    if (confirmDelete) {
        val names = sel.toList()
        AlertDialog(
            onDismissRequest = { if (!busy) confirmDelete = false },
            containerColor = Glass.cardHigh,
            title = { Text(t("删除 ${names.size} 个文件？","Delete ${names.size} file(s)?"), color = Glass.Ink) },
            text = {
                Text(
                    t("将从输出目录永久删除：","Permanently delete from the output folder: ") + names.take(3).joinToString(t("、", ", ")) +
                        if (names.size > 3) t(" 等 ${names.size} 个"," (${names.size} files in total)") else "",
                    color = Glass.InkDim,
                )
            },
            confirmButton = {
                TextButton(
                    enabled = !busy,
                    onClick = {
                        busy = true
                        scope.launch {
                            try {
                                val body = JSONObject().put("names", JSONArray(names))
                                val r = Api.post("/api/outputs/delete", body)
                                // 207 是部分成功（有失败项），要读 deleted/failed 展示数量；其它非 2xx 才报错
                                if (r.intOf("_code", 200) != 207) r.requireOk()
                                val ok = r.arrOf("deleted")?.length() ?: 0
                                val bad = r.arrOf("failed")?.length() ?: 0
                                Toast.makeText(
                                    context,
                                    if (bad == 0) t("已删除 $ok 个文件","Deleted $ok file(s)") else t("删除 $ok 个，失败 $bad 个","Deleted $ok, failed $bad"),
                                    Toast.LENGTH_SHORT,
                                ).show()
                                sel = emptySet()
                                selectMode = false
                                tick++
                            } catch (c: kotlinx.coroutines.CancellationException) {
                                throw c
                            } catch (e: Exception) {
                                Toast.makeText(context, e.message ?: t("删除失败","Delete failed"), Toast.LENGTH_SHORT).show()
                            } finally {
                                if (isActive) {
                                    busy = false
                                    confirmDelete = false
                                }
                            }
                        }
                    },
                ) { Text(if (busy) t("删除中…","Deleting…") else t("删除","Delete"), color = Glass.Danger) }
            },
            dismissButton = {
                TextButton(onClick = { confirmDelete = false }) { Text(t("取消", "Cancel"), color = Glass.InkDim) }
            },
        )
    }

    // 导入前弹出转换选项：选完选项再拉起系统文件选择器，避免先拷大文件再取消留下暂存
    if (importOptionsOpen) {
        AlertDialog(
            onDismissRequest = { importOptionsOpen = false },
            containerColor = Glass.cardHigh,
            title = { Text(t("导入转换选项", "Import options"), color = Glass.Ink) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(
                        t(
                            "选择 .mpkg 会直接导入成品库；选择桌面 .pkg、原格式 .zip 或本地视频（mp4/webm 等）时按以下选项转换为 MPKG。也可以选择已解包的场景/视频文件夹，自动压缩为原格式 zip 后按相同选项导入。",
                            ".mpkg files are imported directly; desktop .pkg, raw .zip or local videos (mp4/webm etc.) are converted with the options below. You can also pick an unpacked scene/video folder — it is zipped and imported with the same options.",
                        ),
                        color = Glass.InkDim, fontSize = 12.sp, lineHeight = 18.sp,
                    )
                    Text(t("画质档位", "Quality"), color = Glass.InkFaint, fontSize = 11.sp)
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        listOf("smooth" to t("流畅", "Smooth"), "balanced" to t("均衡", "Balanced"), "high" to t("高画质", "High")).forEach { (k, label) ->
                            GlassChoiceChip(label, importPreset == k, dense = true) { importPreset = k }
                        }
                    }
                    Text(t("视频画质", "Video quality"), color = Glass.InkFaint, fontSize = 11.sp)
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        listOf(
                            "" to t("跟随屏幕", "Auto"),
                            "smooth" to "1080p",
                            "balanced" to "1440p",
                            "high" to "2160p",
                        ).forEach { (k, label) ->
                            GlassChoiceChip(label, importVideoPreset == k, dense = true) { importVideoPreset = k }
                        }
                    }
                    Text(t("壁纸音频", "Wallpaper audio"), color = Glass.InkFaint, fontSize = 11.sp)
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        GlassChoiceChip(t("剥离音频", "Strip audio"), importAudioTouched && !importPreserveAudio, dense = true) {
                            importPreserveAudio = false
                            importAudioTouched = true
                        }
                        GlassChoiceChip(t("保留音频", "Keep audio"), importAudioTouched && importPreserveAudio, dense = true) {
                            importPreserveAudio = true
                            importAudioTouched = true
                        }
                    }
                    Text(
                        t(
                            "默认剥离音频以减小体积；音频响应类壁纸会自动保留音频。",
                            "Audio is stripped by default to save space; audio-reactive wallpapers keep it automatically.",
                        ),
                        color = Glass.InkFaint, fontSize = 10.5.sp, lineHeight = 15.sp,
                    )
                }
            },
            confirmButton = {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    TextButton(onClick = {
                        importOptionsOpen = false
                        runImportPicker(folder = true)
                    }) { Text(t("选择文件夹", "Choose folder"), color = Glass.Blue) }
                    TextButton(onClick = {
                        importOptionsOpen = false
                        runImportPicker()
                    }) { Text(t("选择文件", "Choose file"), color = Glass.Blue) }
                }
            },
            dismissButton = {
                TextButton(onClick = { importOptionsOpen = false }) { Text(t("取消", "Cancel"), color = Glass.InkDim) }
            },
        )
    }

    if (modal != null) {
        ModalBottomSheet(
            onDismissRequest = {
                if (!toolboxBusy && !storageBusy) {
                    modal = null
                    toolboxMsg = null
                    storageMsg = null
                    decodedOpenPath = null
                    entryPreview = null
                }
            },
            sheetState = sheetState,
            containerColor = Glass.cardHigh,
            contentColor = Glass.Ink,
        ) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(start = 20.dp, end = 20.dp, top = 4.dp, bottom = 28.dp),
            ) {
                when (modal) {
                    "toolbox" -> ToolboxSheet(
                        file = toolboxFile,
                        inspect = inspectData,
                        loading = inspectLoading,
                        error = inspectErr,
                        busy = toolboxBusy,
                        message = toolboxMsg,
                        messageErr = toolboxMsgErr,
                        onRetry = { toolboxFile?.let { openToolbox(it) } },
                        onRepair = { repairCurrent() },
                        onExtractMain = { which -> extractCurrent(which) },
                        onExtractEntry = { entry -> extractCurrent("", entry) },
                        onExtractZipEntry = { entry -> extractCurrent("zip-entry", entry) },
                        onDecode = { entry -> decodeCurrent(entry) },
                        entryPreview = entryPreview,
                        onOpenEntry = { entry -> openEntry(entry) },
                        onCloseEntryPreview = { entryPreview = null },
                        canOpenDecoded = decodedOpenPath != null,
                        onOpenDecoded = {
                            decodedOpenPath?.let { path ->
                                val msg = Native.get()?.openFile(path) ?: t("当前环境不支持打开", "Not supported here")
                                Toast.makeText(context, msg, Toast.LENGTH_SHORT).show()
                            }
                        },
                        onReplaceEntry = { entry -> pickReplacement(entry) },
                        onUnpack = { unpackCurrent() },
                        onClose = { modal = null; toolboxMsg = null; decodedOpenPath = null; entryPreview = null },
                    )
                }
            }
        }
    }
}

/** 成品来源：优先用服务端返回的 source，旧服务/缓存缺失时按附近标记与关联 ID 兜底 */
private fun outputSource(f: OutputFile): String {
    if (f.source == "workshop" || f.source == "near" || f.source == "local") return f.source
    return when {
        f.fromNear -> "near"
        f.itemId.isNotBlank() -> "workshop"
        else -> "local"
    }
}

/** 成品类型徽标：样式与工坊卡片一致，覆盖视频/场景/网页/原格式等所有类型 */
@Composable
private fun OutputTypeBadge(type: String) {
    val label = outputTypeLabel(type)
    val bg = when (type) {
        "video" -> Color(0xD9268C6E)
        "scene" -> Color(0xD9BF6A1E)
        "web" -> Color(0xD91F6FE0)
        "raw" -> Color(0xD9565F6B)
        "application", "preset" -> Color(0xD97A4FD1)
        else -> Color(0xA6000000)
    }
    Box(
        Modifier
            .padding(top = 1.dp)
            .clip(RoundedCornerShape(50))
            .background(bg)
            .padding(horizontal = 8.dp, vertical = 3.dp),
    ) {
        Text(label, color = Color(0xFFDDE1EA), fontSize = 9.sp, maxLines = 1)
    }
}

@OptIn(ExperimentalLayoutApi::class, ExperimentalFoundationApi::class)
@Composable
private fun OutputCard(
    file: OutputFile,
    selecting: Boolean,
    selected: Boolean,
    onSelectToggle: () -> Unit,
    onLongPress: () -> Unit,
    onImport: () -> Unit,
    onOpen: () -> Unit,
    onShare: () -> Unit,
    onToolbox: () -> Unit,
    onOpenDetail: () -> Unit,
    onDelete: () -> Unit,
) {
    val clipboard = LocalClipboardManager.current
    val context = LocalContext.current
    Row(
        Modifier
            .fillMaxWidth()
            .miuixCard(20.dp)
            .combinedClickable(
                onClick = { if (selecting) onSelectToggle() },
                onLongClick = { if (selecting) onSelectToggle() else onLongPress() },
            )
            .padding(14.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (selecting) {
            Box(
                Modifier
                    .size(22.dp)
                    .clip(CircleShape)
                    .background(if (selected) Glass.Blue else Color.Transparent)
                    .border(1.5.dp, if (selected) Glass.Blue else Color(0x59FFFFFF), CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                if (selected) Text("✓", color = Color.White, fontSize = 12.sp)
            }
            Spacer(Modifier.width(12.dp))
        }
        Column(Modifier.weight(1f)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top) {
                Row(
                    Modifier
                        .weight(1f)
                        .clip(RoundedCornerShape(8.dp))
                        .combinedClickable(
                            onClick = { if (selecting) onSelectToggle() else onOpenDetail() },
                            onLongClick = { if (selecting) onSelectToggle() else onLongPress() },
                        )
                        .padding(vertical = 1.dp),
                    verticalAlignment = Alignment.Top,
                ) {
                    Text(
                        file.name,
                        color = Glass.Ink,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    if (file.itemId.isNotBlank()) {
                        Spacer(Modifier.width(4.dp))
                        Text("›", color = Glass.Blue, fontSize = 16.sp, fontWeight = FontWeight.Bold)
                    }
                }
                Spacer(Modifier.width(8.dp))
                // 类型徽标固定在右上角，和工坊卡片同款（实底小胶囊 + 9sp 浅色字）；和文件名同一行排布，长文件名自动换行/省略
                OutputTypeBadge(file.type)
            }
            Spacer(Modifier.height(4.dp))
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    formatSizeText(file.size) + " · " + timeText(file.mtime),
                    color = Glass.InkFaint,
                    fontSize = 11.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (file.fromNear) {
                    Text(t("来自附近设备","From nearby"), color = Glass.InkFaint, fontSize = 10.sp, maxLines = 1)
                }
                if (file.itemId.isNotBlank()) {
                    Text(
                        "ID ${file.itemId}",
                        color = Glass.Blue,
                        fontSize = 9.5.sp,
                        maxLines = 1,
                        modifier = Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .clickable(enabled = !selecting) {
                                clipboard.setText(AnnotatedString(file.itemId))
                                Toast.makeText(context, t("已复制 ID","ID copied"), Toast.LENGTH_SHORT).show()
                            }
                            .padding(horizontal = 2.dp, vertical = 1.dp),
                    )
                }
            }
            if (!selecting) {
                Spacer(Modifier.height(10.dp))
                // 参考任务卡片：操作按钮同一行，删除按钮靠右对齐，不单独占一行拉高卡片
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (file.kind != "zip") {
                        GlassButton(t("导入","Import"), primary = true, compact = true, onClick = onImport)
                    }
                    GlassButton(t("工具","Tools"), compact = true, onClick = onToolbox)
                    GlassButton(t("打开","Open"), compact = true, onClick = onOpen)
                    GlassButton(t("分享","Share"), compact = true, onClick = onShare)
                    Spacer(Modifier.weight(1f))
                    GlassButton(t("删除","Delete"), danger = true, compact = true, onClick = onDelete)
                }
            }
        }
    }
}

private fun outputTypeLabel(type: String): String = when (type) {
    "video" -> t("视频", "Video")
    "scene" -> t("场景", "Scene")
    "web" -> t("网页", "Web")
    "raw" -> t("原格式", "Raw")
    "application" -> t("应用", "App")
    "preset" -> t("预设", "Preset")
    else -> t("壁纸", "Wallpaper")
}

private fun outputSourceLabel(source: String, fromNear: Boolean, itemId: String): String = when {
    source == "near" || fromNear -> t("附近分享", "Nearby share")
    source == "workshop" || itemId.isNotBlank() -> t("创意工坊", "Workshop")
    else -> t("本机", "Local")
}

private fun durationLabel(sec: Double): String {
    if (sec <= 0.0 || !sec.isFinite()) return "—"
    val total = sec.toLong().coerceAtLeast(0)
    val h = total / 3600
    val m = (total % 3600) / 60
    val s = total % 60
    return if (h > 0) String.format(Locale.US, "%d:%02d:%02d", h, m, s) else String.format(Locale.US, "%d:%02d", m, s)
}

private fun cacheGroupLabel(key: String, fallback: String): String = when (key) {
    "temp" -> t("打包临时文件", "Packing temp")
    "local" -> t("本机导入任务缓存", "Local import tasks")
    "plans" -> t("续转计划", "Resume plans")
    "shader" -> t("着色器缓存", "Shader cache")
    "preview" -> t("播放/预览缓存", "Play/preview cache")
    "manifests" -> t("清单缓存", "Manifest cache")
    "residue" -> t("成品目录临时残留", "Output temp residue")
    "toolbox" -> t("工具箱提取/解包", "Toolbox extract/unpack")
    "logs" -> t("日志", "Logs")
    "other" -> t("其他缓存", "Other cache")
    else -> fallback.ifBlank { t("其他缓存", "Other cache") }
}

@Composable
private fun ToolboxInfoRow(label: String, value: String) {
    Row(Modifier.fillMaxWidth().padding(vertical = 4.dp)) {
        Text(label, color = Glass.InkFaint, fontSize = 12.sp, modifier = Modifier.weight(0.36f))
        Text(
            value,
            color = Glass.InkDim,
            fontSize = 12.sp,
            textAlign = TextAlign.End,
            maxLines = 3,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(0.64f).padding(start = 12.dp),
        )
    }
}

private data class ToolboxEntry(
    val path: String,
    val size: Long,
    val kind: String,
    val media: String,
    val replaceable: Boolean,
    val decode: Boolean = false,
    val view: String = "",
)

private data class EntryTextPreview(
    val entry: String,
    val text: String,
    val lineCount: Int,
    val truncated: Boolean,
    val totalBytes: Long = 0L,
)

private data class ToolboxTreeNode(
    val name: String,
    val path: String,
    val entry: ToolboxEntry? = null,
    val children: MutableList<ToolboxTreeNode> = mutableListOf(),
)

private fun buildToolboxTree(entries: List<ToolboxEntry>): ToolboxTreeNode {
    val root = ToolboxTreeNode("", "")
    for (e in entries) {
        val parts = e.path.split('/').filter { it.isNotEmpty() }
        if (parts.isEmpty()) continue
        var cur = root
        var acc = ""
        for ((idx, part) in parts.withIndex()) {
            acc = if (acc.isEmpty()) part else "$acc/$part"
            if (idx == parts.lastIndex) {
                cur.children.add(ToolboxTreeNode(part, e.path, entry = e))
            } else {
                val existing = cur.children.firstOrNull { it.entry == null && it.name == part }
                val dir = existing ?: ToolboxTreeNode(part, acc).also { cur.children.add(it) }
                cur = dir
            }
        }
    }
    fun sortNode(n: ToolboxTreeNode) {
        n.children.sortWith(compareBy<ToolboxTreeNode> { it.entry != null }.thenBy { it.name.lowercase() })
        n.children.forEach(::sortNode)
    }
    sortNode(root)
    return root
}

private fun allToolboxDirs(node: ToolboxTreeNode, out: MutableSet<String>) {
    if (node.entry == null && node.path.isNotEmpty()) out.add(node.path)
    node.children.forEach { allToolboxDirs(it, out) }
}

private fun toolboxEntryMatches(e: ToolboxEntry, query: String, filter: String): Boolean {
    if (query.isNotEmpty() && !e.path.lowercase().contains(query)) return false
    return when (filter) {
        "" -> true
        "image" -> e.kind == "image" || e.kind == "preview"
        "video" -> e.kind == "video"
        "audio" -> e.kind == "audio"
        "texture" -> e.kind == "texture"
        else -> e.kind != "image" && e.kind != "preview" && e.kind != "video" && e.kind != "audio" && e.kind != "texture"
    }
}

private fun flattenToolboxTree(
    root: ToolboxTreeNode,
    expanded: Set<String>,
    query: String,
    filter: String,
    forceExpand: Boolean,
    out: MutableList<Pair<ToolboxTreeNode, Int>>,
) {
    fun collect(node: ToolboxTreeNode, depth: Int): Boolean {
        val e = node.entry
        if (e != null) {
            if (!toolboxEntryMatches(e, query, filter)) return false
            out.add(node to depth)
            return true
        }
        val before = out.size
        val open = forceExpand || expanded.contains(node.path)
        var any = false
        if (node.path.isEmpty() || open) {
            for (child in node.children) if (collect(child, depth + if (node.path.isEmpty()) 0 else 1)) any = true
        } else {
            fun hasMatch(n: ToolboxTreeNode): Boolean {
                val en = n.entry
                if (en != null) return toolboxEntryMatches(en, query, filter)
                return n.children.any { hasMatch(it) }
            }
            any = node.children.any(::hasMatch)
        }
        if (any && node.path.isNotEmpty()) {
            out.add(before, node to depth)
        }
        return any
    }
    for (child in root.children) collect(child, 0)
}

private fun toolboxKindLabel(kind: String): String = when (kind) {
    "preview" -> t("预览图", "Preview")
    "texture" -> t("纹理", "Texture")
    "image" -> t("图片", "Image")
    "video" -> t("视频", "Video")
    "audio" -> t("音频", "Audio")
    "scene" -> t("场景", "Scene")
    "web" -> t("网页", "Web")
    "shader" -> t("着色器", "Shader")
    "project" -> t("工程", "Project")
    "package" -> t("容器", "Package")
    else -> t("文件", "File")
}

/** 工具箱信息分组卡片：与主界面任务/成品卡片保持同一套圆角与留白 */
@Composable
private fun ToolboxCard(content: @Composable ColumnScope.() -> Unit) {
    Column(
        modifier = Modifier.fillMaxWidth().miuixCard(20.dp).padding(14.dp),
        content = content,
    )
}

/** 工具箱状态提示：圆点加文字，不使用胶囊底与描边，避免被误认为可点击控件 */
@Composable
private fun ToolboxStatus(text: String, color: Color) {
    Row(
        modifier = Modifier.padding(top = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.size(6.dp).clip(CircleShape).background(color))
        Spacer(Modifier.width(5.dp))
        Text(
            text, color = color, fontSize = 11.5.sp, fontWeight = FontWeight.SemiBold,
            maxLines = 1, overflow = TextOverflow.Ellipsis,
        )
    }
}

/** 成品详情与工具箱：概览、快捷操作、媒体快捷区与独立文件结构弹窗 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ToolboxSheet(
    file: OutputFile?,
    inspect: JSONObject?,
    loading: Boolean,
    error: String?,
    busy: Boolean,
    message: String?,
    messageErr: Boolean,
    onRetry: () -> Unit,
    onRepair: () -> Unit,
    onExtractMain: (String) -> Unit,
    onExtractEntry: (String) -> Unit,
    onExtractZipEntry: (String) -> Unit,
    onDecode: (String) -> Unit,
    entryPreview: EntryTextPreview?,
    onOpenEntry: (String) -> Unit,
    onCloseEntryPreview: () -> Unit,
    canOpenDecoded: Boolean,
    onOpenDecoded: () -> Unit,
    onReplaceEntry: (String) -> Unit,
    onUnpack: () -> Unit,
    onClose: () -> Unit,
) {
    val ins = inspect
    val kindText = if (ins != null) ins.str("kind").ifEmpty { file?.kind.orEmpty() } else file?.kind.orEmpty()
    val isZipHeader = kindText == "zip"
    val preIssues = if (ins != null) parseJsonObjects(ins.arrOf("issues")) else emptyList()
    val preErrors = ins?.optInt("errorCount", 0) ?: 0
    val preOk = ins?.optBoolean("ok", false) ?: false
    val (statusText, statusColor) = when {
        loading -> t("预检中", "Inspecting") to Glass.InkDim
        error != null -> t("读取失败", "Read failed") to Glass.Danger
        ins == null -> t("等待预检", "Pending") to Glass.InkDim
        isZipHeader -> t("只读 ZIP", "Read-only ZIP") to Glass.Blue
        preOk && preIssues.isEmpty() -> t("自检通过", "Checks passed") to Glass.Ok
        !preOk -> t("发现 $preErrors 项问题", "$preErrors issue(s)") to Glass.Danger
        else -> t("有警告", "Warnings") to Glass.Warn
    }

    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top) {
        Column(Modifier.weight(1f)) {
            Text(t("MPKG 工具箱", "MPKG tools"), color = Glass.Ink, fontSize = 18.sp, fontWeight = FontWeight.Bold)
            if (file != null) {
                Spacer(Modifier.height(3.dp))
                Text(
                    file.name, color = Glass.InkDim, fontSize = 12.sp, lineHeight = 17.sp,
                    maxLines = 2, overflow = TextOverflow.Ellipsis,
                )
            }
        }
        Spacer(Modifier.width(10.dp))
        ToolboxStatus(statusText, statusColor)
    }
    Spacer(Modifier.height(12.dp))

    if (file == null) {
        Text(t("请选择成品", "Choose an output file"), color = Glass.InkDim, fontSize = 13.sp)
        Spacer(Modifier.height(16.dp))
        GlassButton(t("完成", "Done"), modifier = Modifier.fillMaxWidth(), onClick = onClose)
        return
    }

    if (loading) {
        ToolboxCard {
            Text(t("正在预检容器并读取元数据…", "Inspecting container and reading metadata…"), color = Glass.InkDim, fontSize = 12.sp)
        }
    }
    error?.let {
        ToolboxCard {
            Text("✘ $it", color = Glass.Danger, fontSize = 12.sp, lineHeight = 18.sp)
            Spacer(Modifier.height(8.dp))
            GlassButton(t("重试", "Retry"), compact = true, enabled = !busy, onClick = onRetry)
        }
    }

    if (ins != null && !loading) {
        val isZip = ins.str("kind").ifEmpty { file.kind } == "zip" || file.kind == "zip"
        val ok = ins.optBoolean("ok", false)
        val errors = ins.optInt("errorCount", 0)
        val warns = ins.optInt("warnCount", 0)
        val magic = ins.str("magic")
        val magicCompatible = ins.optBoolean("magicCompatible", false)
        val itemId = ins.str("itemId").ifEmpty { file.itemId }
        val source = ins.str("source")
        val fromNear = ins.optBoolean("fromNear", file.fromNear)
        val title = ins.str("title")
        val width = ins.optInt("width", 0)
        val height = ins.optInt("height", 0)
        val duration = ins.optDouble("durationSec", 0.0)
        val hasAudio = ins.optBoolean("hasAudio", false)
        val video = ins.objOf("media")?.objOf("video")
        val preview = ins.objOf("preview")
        val entryCount = ins.optInt("entryCount", 0)
        val dataBytes = ins.optLong("dataBytes", 0L)
        val issues = parseJsonObjects(ins.arrOf("issues"))
        val rawEntries = parseJsonObjects(ins.arrOf("entriesPreview"))
        val entries = rawEntries.map { e ->
            ToolboxEntry(
                path = e.str("path"),
                size = e.optLong("size", 0L),
                kind = e.str("kind").ifEmpty { "other" },
                media = e.str("media"),
                replaceable = e.optBoolean("replaceable", false),
                decode = e.optBoolean("decode", false),
                view = e.str("view"),
            )
        }.filter { it.path.isNotEmpty() }
        val entriesTruncated = ins.optBoolean("entriesTruncated", false)

        val cutoff = 50L * 1024L
        val mediaEntries = entries.filter { it.media.isNotEmpty() }
        val decodableEntries = if (isZip) emptyList<ToolboxEntry>() else entries.filter { it.decode }
        var showSmall by remember(ins) { mutableStateOf(false) }
        var mediaExpanded by remember(ins) { mutableStateOf(false) }
        var treeOpen by remember(ins) { mutableStateOf(false) }
        var decodeOpen by remember(ins) { mutableStateOf(false) }

        // ---- 概览卡片：参数用纯文本信息行呈现，避免胶囊样式被误认为可点击 ----
        ToolboxCard {
            val facts = buildList {
                add(outputTypeLabel(ins.str("type").ifEmpty { file.type }) to Glass.Blue)
                add(formatSizeText(ins.optLong("size", file.size)) to Glass.InkDim)
                if (!isZip) {
                    if (width > 0 && height > 0) add("${width}×${height}" to Glass.InkDim)
                    if (duration > 0.0 || video != null) add(durationLabel(duration) to Glass.InkDim)
                    if (video != null || duration > 0.0) add((if (hasAudio) t("含音轨", "Audio") else t("无音轨", "No audio")) to Glass.InkDim)
                    if (magic.isNotBlank() && !magicCompatible) add(t("仅桌面端格式", "Desktop only") to Glass.Warn)
                    else if (magicCompatible) add(t("手机端兼容", "Mobile ready") to Glass.InkDim)
                    add(t("$entryCount 个条目", "$entryCount entries") to Glass.InkDim)
                    if (dataBytes > 0) add(t("数据 ${formatSizeText(dataBytes)}", "${formatSizeText(dataBytes)} data") to Glass.InkDim)
                } else {
                    add(t("$entryCount 个文件", "$entryCount files") to Glass.InkDim)
                    add(t("只读目录", "Read-only") to Glass.InkDim)
                }
            }
            Text(
                buildAnnotatedString {
                    facts.forEachIndexed { index, (label, color) ->
                        if (index > 0) {
                            withStyle(SpanStyle(color = Glass.InkFaint)) { append(" · ") }
                        }
                        withStyle(
                            SpanStyle(
                                color = color,
                                fontWeight = if (index == 0) FontWeight.SemiBold else FontWeight.Normal,
                            ),
                        ) { append(label) }
                    }
                },
                fontSize = 12.sp, lineHeight = 18.sp,
            )
            Spacer(Modifier.height(9.dp))
            val metaLine = buildList {
                add(t("来源：", "Source: ") + outputSourceLabel(source, fromNear, itemId))
                if (itemId.isNotBlank()) add("ID $itemId")
                if (title.isNotBlank() && title != file.name.substringBeforeLast('.')) add(t("标题：", "Title: ") + title)
            }.joinToString(" · ")
            Text(metaLine, color = Glass.InkDim, fontSize = 11.5.sp, lineHeight = 17.sp)
            if (isZip) {
                Spacer(Modifier.height(4.dp))
                Text(
                    t("可查看文件结构、导出媒体或提取单个文件；不支持修复/替换。", "Browse the tree, export media or extract a single file; repair/replace is not supported."),
                    color = Glass.InkFaint, fontSize = 11.sp, lineHeight = 16.sp,
                )
            }
        }

        if (issues.isNotEmpty()) {
            Spacer(Modifier.height(10.dp))
            ToolboxCard {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text(t("预检问题", "Precheck issues"), color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                    Text(
                        if (errors > 0) t("$errors 错误 · $warns 警告", "$errors errors · $warns warnings")
                        else t("$warns 项警告", "$warns warnings"),
                        color = if (errors > 0) Glass.Danger else Glass.Warn,
                        fontSize = 11.5.sp, fontWeight = FontWeight.SemiBold, maxLines = 1,
                    )
                }
                Spacer(Modifier.height(7.dp))
                issues.take(6).forEach { issue ->
                    val isErr = issue.str("level") == "error"
                    Row(Modifier.fillMaxWidth().padding(vertical = 3.dp), verticalAlignment = Alignment.Top) {
                        Box(
                            Modifier.padding(top = 5.dp).size(6.dp).clip(CircleShape)
                                .background(if (isErr) Glass.Danger else Glass.Warn),
                        )
                        Spacer(Modifier.width(8.dp))
                        Text(
                            issue.str("message"),
                            color = if (isErr) Glass.Danger else Glass.InkDim,
                            fontSize = 11.5.sp, lineHeight = 16.sp,
                        )
                    }
                }
                if (issues.size > 6) {
                    Spacer(Modifier.height(3.dp))
                    Text(t("另有 ${issues.size - 6} 条未显示", "${issues.size - 6} more"), color = Glass.InkFaint, fontSize = 10.5.sp)
                }
            }
        }

        // ---- 常用操作卡片：MPKG 与 ZIP 使用同一套胶囊按钮风格 ----
        Spacer(Modifier.height(10.dp))
        ToolboxCard {
            Text(t("常用操作", "Actions"), color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
            Spacer(Modifier.height(9.dp))
            FlowRow(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (!isZip) {
                    if (ins.optBoolean("repairable", false)) {
                        GlassButton(t("修复坏包", "Repair"), primary = true, enabled = !busy) { onRepair() }
                    }
                    if (preview != null) {
                        GlassButton(t("提取缩略图", "Extract thumbnail"), enabled = !busy) { onExtractMain("preview") }
                    }
                    val sceneType = ins.str("type").ifEmpty { file.type } == "scene" || entries.any { it.path == "scene.json" }
                    if (sceneType && entries.any { it.kind == "texture" }) {
                        GlassButton(t("提取场景主图", "Extract scene main image"), enabled = !busy) { onExtractMain("main") }
                    }
                    if (video != null) {
                        GlassButton(t("提取主视频", "Extract video"), enabled = !busy) { onExtractMain("video") }
                    }
                    GlassButton(t("全部解包", "Unpack all"), enabled = !busy) { onUnpack() }
                    GlassButton(t("解码工具", "Decode tool"), enabled = !busy && decodableEntries.isNotEmpty()) { decodeOpen = true }
                } else if (mediaEntries.isNotEmpty()) {
                    GlassButton(t("导出媒体/图片", "Export media/images"), enabled = !busy) { onExtractMain("zip-media") }
                }
                if (entries.isNotEmpty()) {
                    GlassButton(t("文件结构", "File structure"), enabled = !busy) { treeOpen = true }
                }
            }
            if (busy) {
                Spacer(Modifier.height(9.dp))
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Box(Modifier.size(6.dp).clip(CircleShape).background(Glass.Blue))
                    Spacer(Modifier.width(8.dp))
                    Text(t("正在处理，大文件可能需要几十秒…", "Working… large files may take a while"), color = Glass.Blue, fontSize = 11.5.sp)
                }
            }
            message?.let {
                Spacer(Modifier.height(9.dp))
                val mc = if (messageErr) Glass.Danger else Glass.Ok
                Box(
                    Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp))
                        .background(mc.copy(alpha = 0.10f)).padding(horizontal = 10.dp, vertical = 8.dp),
                ) {
                    Text(it, color = mc, fontSize = 11.5.sp, lineHeight = 16.sp)
                }
            }
            if (canOpenDecoded) {
                Spacer(Modifier.height(8.dp))
                GlassButton(t("打开解码文件", "Open decoded file"), compact = true, enabled = !busy, onClick = onOpenDecoded)
            }
        }

        // ---- 媒体快捷区：按大小降序，默认隐藏 <50KB，显示前 10 其余折叠 ----
        val smallHidden = mediaEntries.filter { it.size < cutoff }
        val sortedMedia = mediaEntries.filter { showSmall || it.size >= cutoff }.sortedByDescending { it.size }
        val visibleMedia = if (mediaExpanded) sortedMedia else sortedMedia.take(10)

        Spacer(Modifier.height(10.dp))
        ToolboxCard {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(t("媒体快捷区", "Media shortcuts"), color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                if (mediaEntries.isNotEmpty()) {
                    Text(t("按大小 ↓", "By size ↓"), color = Glass.InkFaint, fontSize = 10.5.sp)
                }
            }
            if (mediaEntries.isEmpty()) {
                Spacer(Modifier.height(6.dp))
                Text(t("没有可列出的媒体/图片条目", "No media or image entries"), color = Glass.InkFaint, fontSize = 11.5.sp)
            } else {
                if (smallHidden.isNotEmpty()) {
                    Spacer(Modifier.height(8.dp))
                    Row(
                        Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(Glass.field)
                            .padding(start = 10.dp, end = 6.dp, top = 5.dp, bottom = 5.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            if (showSmall) t("已显示 ${smallHidden.size} 个 <50KB 文件", "Showing ${smallHidden.size} files <50KB")
                            else t("已隐藏 ${smallHidden.size} 个 <50KB 文件", "Hidden ${smallHidden.size} files <50KB"),
                            color = Glass.InkDim, fontSize = 11.sp, modifier = Modifier.weight(1f),
                        )
                        GlassButton(if (showSmall) t("过滤", "Filter") else t("显示", "Show"), compact = true, enabled = !busy) { showSmall = !showSmall }
                    }
                }
                if (sortedMedia.isEmpty()) {
                    Spacer(Modifier.height(8.dp))
                    Text(t("符合条件的媒体文件为空", "No matching media files"), color = Glass.InkFaint, fontSize = 11.5.sp)
                } else {
                    Spacer(Modifier.height(4.dp))
                    visibleMedia.forEachIndexed { idx, e ->
                        if (idx > 0) Box(Modifier.fillMaxWidth().height(1.dp).background(Glass.line))
                        Row(
                            Modifier.fillMaxWidth().padding(vertical = 7.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(Modifier.weight(1f)) {
                                Text(e.path, color = Glass.Ink, fontSize = 12.5.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                Spacer(Modifier.height(2.dp))
                                Text("${formatSizeText(e.size)} · ${toolboxKindLabel(e.kind)}", color = Glass.InkFaint, fontSize = 10.5.sp)
                            }
                            Spacer(Modifier.width(8.dp))
                            GlassButton(t("提取", "Extract"), enabled = !busy) {
                                if (isZip) onExtractZipEntry(e.path) else onExtractEntry(e.path)
                            }
                            if (!isZip && e.replaceable) {
                                Spacer(Modifier.width(6.dp))
                                GlassButton(t("替换", "Replace"), enabled = !busy) { onReplaceEntry(e.path) }
                            }
                        }
                    }
                    if (sortedMedia.size > 10) {
                        Spacer(Modifier.height(6.dp))
                        GlassButton(
                            if (mediaExpanded) t("收起", "Collapse") else t("展开剩余 ${sortedMedia.size - 10} 项", "Show ${sortedMedia.size - 10} more"),
                            modifier = Modifier.fillMaxWidth(), enabled = !busy,
                        ) { mediaExpanded = !mediaExpanded }
                    }
                }
            }
        }

        if (treeOpen) {
            ToolboxTreeDialog(
                fileName = file.name,
                entries = entries,
                entriesTruncated = entriesTruncated,
                busy = busy,
                onOpenEntry = onOpenEntry,
                onDismiss = { treeOpen = false },
            )
            entryPreview?.let { preview ->
                EntryPreviewDialog(preview, onDismiss = onCloseEntryPreview)
            }
        }
        if (decodeOpen) {
            ToolboxDecodeDialog(
                fileName = file.name,
                entries = decodableEntries,
                busy = busy,
                onDecode = { entry ->
                    decodeOpen = false
                    onDecode(entry)
                },
                onDismiss = { decodeOpen = false },
            )
        }
    }

    Spacer(Modifier.height(14.dp))
    GlassButton(t("完成", "Done"), modifier = Modifier.fillMaxWidth(), enabled = !busy, onClick = onClose)
}

/** 解码工具弹窗：把包内 .tex 纹理解码成系统可读的图片/视频，保留相对目录结构 */
@Composable
private fun ToolboxDecodeDialog(
    fileName: String,
    entries: List<ToolboxEntry>,
    busy: Boolean,
    onDecode: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val sorted = remember(entries) { entries.sortedByDescending { it.size } }
    Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        BoxWithConstraints(
            Modifier.fillMaxSize().padding(horizontal = 16.dp, vertical = 16.dp),
            contentAlignment = Alignment.Center,
        ) {
            val listMax = (maxHeight - 260.dp).coerceIn(140.dp, 420.dp)
            GlassPanel(
                modifier = Modifier.widthIn(max = 640.dp).fillMaxWidth(),
                shape = RoundedCornerShape(26.dp),
                padding = PaddingValues(16.dp),
                elevated = true,
            ) {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top) {
                    Column(Modifier.weight(1f)) {
                        Text(t("解码工具", "Decode tool"), color = Glass.Ink, fontSize = 16.sp, fontWeight = FontWeight.Bold)
                        Spacer(Modifier.height(2.dp))
                        Text(fileName, color = Glass.InkDim, fontSize = 11.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    Spacer(Modifier.width(8.dp))
                    GlassButton(t("关闭", "Close"), compact = true, onClick = onDismiss)
                }
                Spacer(Modifier.height(8.dp))
                Text(
                    t(
                        "将包内纹理（.tex）解码为 PNG / JPG / GIF / MP4 / WebM 等系统可直接打开的格式，输出到 toolbox/<成品名>/decoded/ 目录。",
                        "Decode in-package textures (.tex) to PNG / JPG / GIF / MP4 / WebM files the system can open, saved under toolbox/<file>/decoded/.",
                    ),
                    color = Glass.InkFaint, fontSize = 11.5.sp, lineHeight = 16.sp,
                )
                Spacer(Modifier.height(10.dp))
                GlassButton(
                    t("全部解码（${entries.size}）", "Decode all (${entries.size})"),
                    modifier = Modifier.fillMaxWidth(),
                    primary = true,
                    enabled = !busy && entries.isNotEmpty(),
                ) { onDecode("") }
                Spacer(Modifier.height(8.dp))
                Box(
                    Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp))
                        .background(Glass.field).border(1.dp, Glass.stroke, RoundedCornerShape(16.dp)),
                ) {
                    LazyColumn(
                        Modifier.fillMaxWidth().heightIn(max = listMax),
                        contentPadding = PaddingValues(vertical = 4.dp),
                    ) {
                        if (sorted.isEmpty()) {
                            item {
                                Box(Modifier.fillMaxWidth().height(84.dp), contentAlignment = Alignment.Center) {
                                    Text(t("包内没有可解码的纹理文件", "No decodable texture files"), color = Glass.InkFaint, fontSize = 12.sp)
                                }
                            }
                        }
                        items(sorted, key = { it.path }) { e ->
                            Row(
                                Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 7.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Column(Modifier.weight(1f)) {
                                    Text(e.path, color = Glass.Ink, fontSize = 12.5.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                    Spacer(Modifier.height(1.dp))
                                    Text(
                                        "${formatSizeText(e.size)} · ${toolboxKindLabel(e.kind)}",
                                        color = Glass.InkFaint, fontSize = 10.5.sp,
                                    )
                                }
                                Spacer(Modifier.width(8.dp))
                                GlassButton(t("解码", "Decode"), compact = true, enabled = !busy) { onDecode(e.path) }
                            }
                        }
                    }
                }
            }
        }
    }
}

/** 文件结构弹窗：统一展示 MPKG / ZIP 的目录树，支持搜索、类型筛选与目录展开/收起 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ToolboxTreeDialog(
    fileName: String,
    entries: List<ToolboxEntry>,
    entriesTruncated: Boolean,
    busy: Boolean,
    onOpenEntry: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val tree = remember(entries) { buildToolboxTree(entries) }
    val allDirs = remember(entries) { mutableSetOf<String>().also { allToolboxDirs(tree, it) } }
    var expanded by remember(entries) {
        val initial = mutableSetOf<String>()
        // 只有一个顶层目录（常见的网页/工程根目录）时默认展开，方便直接看到内部结构
        val onlyTop = tree.children.singleOrNull()
        if (onlyTop != null && onlyTop.entry == null) initial.add(onlyTop.path)
        mutableStateOf(initial.toSet())
    }
    var query by remember(entries) { mutableStateOf("") }
    var kindFilter by remember(entries) { mutableStateOf("") }
    val q = query.trim().lowercase()
    val forceExpand = q.isNotEmpty() || kindFilter.isNotEmpty()
    val rows = remember(entries, expanded, q, kindFilter) {
        val list = mutableListOf<Pair<ToolboxTreeNode, Int>>()
        flattenToolboxTree(tree, expanded, q, kindFilter, forceExpand, list)
        list
    }
    Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        BoxWithConstraints(
            Modifier.fillMaxSize().padding(horizontal = 16.dp, vertical = 16.dp),
            contentAlignment = Alignment.Center,
        ) {
            val listMax = (maxHeight - 280.dp).coerceIn(120.dp, 440.dp)
            GlassPanel(
                modifier = Modifier.widthIn(max = 640.dp).fillMaxWidth(),
                shape = RoundedCornerShape(26.dp),
                padding = PaddingValues(16.dp),
                elevated = true,
            ) {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top) {
                    Column(Modifier.weight(1f)) {
                        Text(t("文件结构", "File structure"), color = Glass.Ink, fontSize = 16.sp, fontWeight = FontWeight.Bold)
                        Spacer(Modifier.height(2.dp))
                        Text(fileName, color = Glass.InkDim, fontSize = 11.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    Spacer(Modifier.width(8.dp))
                    GlassButton(t("关闭", "Close"), compact = true, onClick = onDismiss)
                }
                Spacer(Modifier.height(10.dp))
                GlassInput(
                    value = query,
                    onValueChange = { query = it },
                    placeholder = t("搜索文件名或路径", "Search file name or path"),
                    modifier = Modifier.fillMaxWidth(),
                    minHeight = 44.dp,
                )
                Spacer(Modifier.height(8.dp))
                val filters = listOf(
                    "" to t("全部", "All"),
                    "image" to t("图片", "Image"),
                    "video" to t("视频", "Video"),
                    "audio" to t("音频", "Audio"),
                    "texture" to t("纹理", "Texture"),
                    "other" to t("其他", "Other"),
                )
                FlowRow(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    filters.forEach { (key, label) ->
                        GlassChoiceChip(label, selected = kindFilter == key, dense = true) { kindFilter = key }
                    }
                }
                Spacer(Modifier.height(6.dp))
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        t("共 ${entries.size} 项", "${entries.size} items") +
                            if (entriesTruncated) t(" · 仅显示前 ${entries.size} 项", " · first ${entries.size}") else "",
                        color = Glass.InkFaint, fontSize = 11.sp, modifier = Modifier.weight(1f),
                    )
                    if (allDirs.isNotEmpty()) {
                        Box(
                            Modifier.clip(RoundedCornerShape(10.dp))
                                .clickable {
                                    expanded = if (expanded.size >= allDirs.size) emptySet() else allDirs.toSet()
                                }
                                .padding(horizontal = 8.dp, vertical = 6.dp),
                        ) {
                            Text(
                                if (expanded.size >= allDirs.size) t("全部收起", "Collapse all") else t("全部展开", "Expand all"),
                                color = Glass.Blue, fontSize = 11.5.sp, fontWeight = FontWeight.SemiBold,
                            )
                        }
                    }
                }
                Spacer(Modifier.height(4.dp))
                Box(
                    Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp))
                        .background(Glass.field).border(1.dp, Glass.stroke, RoundedCornerShape(16.dp)),
                ) {
                    LazyColumn(
                        Modifier.fillMaxWidth().heightIn(max = listMax),
                        contentPadding = PaddingValues(vertical = 4.dp),
                    ) {
                        if (rows.isEmpty()) {
                            item {
                                Box(Modifier.fillMaxWidth().height(88.dp), contentAlignment = Alignment.Center) {
                                    Text(t("没有匹配的文件", "No matching files"), color = Glass.InkFaint, fontSize = 12.sp)
                                }
                            }
                        }
                        items(rows, key = { it.first.path }) { (node, depth) ->
                            val isDir = node.entry == null
                            val entry = node.entry
                            val canOpen = entry != null && entry.view.isNotEmpty()
                            val indent = (depth * 16).coerceAtMost(96).dp
                            val rowClick = when {
                                isDir -> Modifier.clickable {
                                    expanded = if (expanded.contains(node.path)) expanded - node.path else expanded + node.path
                                }
                                canOpen -> Modifier.clickable(enabled = !busy) { onOpenEntry(entry!!.path) }
                                else -> Modifier
                            }
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(start = indent)
                                    .then(rowClick)
                                    .padding(horizontal = 10.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                if (isDir) {
                                    val open = forceExpand || expanded.contains(node.path)
                                    Text(if (open) "▾" else "▸", color = Glass.InkDim, fontSize = 12.sp, modifier = Modifier.width(18.dp))
                                    Text(
                                        node.name + "/",
                                        color = Glass.Ink, fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold,
                                        maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f),
                                    )
                                    Spacer(Modifier.width(6.dp))
                                    Text(t("${node.children.size} 项", "${node.children.size} items"), color = Glass.InkFaint, fontSize = 10.5.sp)
                                } else {
                                    val e = entry!!
                                    Column(Modifier.weight(1f)) {
                                        Text(
                                            node.name, color = Glass.Ink, fontSize = 12.5.sp,
                                            maxLines = 1, overflow = TextOverflow.Ellipsis,
                                        )
                                        Spacer(Modifier.height(1.dp))
                                        Text(
                                            "${formatSizeText(e.size)} · ${toolboxKindLabel(e.kind)}",
                                            color = Glass.InkFaint, fontSize = 10.5.sp,
                                        )
                                    }
                                    Spacer(Modifier.width(6.dp))
                                    Text(
                                        if (canOpen) t("打开", "Open") else t("不可预览", "No preview"),
                                        color = if (canOpen && !busy) Glass.Blue else Glass.InkFaint,
                                        fontSize = if (canOpen) 11.5.sp else 10.5.sp,
                                        fontWeight = if (canOpen) FontWeight.SemiBold else FontWeight.Normal,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

/** 文本/代码文件预览：等宽字体展示服务端截取的前 100 行，支持选中复制与双向滚动 */
@Composable
private fun EntryPreviewDialog(preview: EntryTextPreview, onDismiss: () -> Unit) {
    Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        BoxWithConstraints(
            Modifier.fillMaxSize().padding(horizontal = 16.dp, vertical = 16.dp),
            contentAlignment = Alignment.Center,
        ) {
            val textMax = (maxHeight - 250.dp).coerceIn(160.dp, 520.dp)
            GlassPanel(
                modifier = Modifier.widthIn(max = 720.dp).fillMaxWidth(),
                shape = RoundedCornerShape(26.dp),
                padding = PaddingValues(16.dp),
                elevated = true,
            ) {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top) {
                    Column(Modifier.weight(1f)) {
                        Text(t("文件预览", "File preview"), color = Glass.Ink, fontSize = 16.sp, fontWeight = FontWeight.Bold)
                        Spacer(Modifier.height(2.dp))
                        Text(preview.entry, color = Glass.InkDim, fontSize = 11.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    Spacer(Modifier.width(8.dp))
                    GlassButton(t("关闭", "Close"), compact = true, onClick = onDismiss)
                }
                Spacer(Modifier.height(8.dp))
                val meta = buildList {
                    add(t("${preview.lineCount} 行", "${preview.lineCount} lines"))
                    if (preview.truncated) add(t("仅预览前 ${preview.lineCount} 行", "First ${preview.lineCount} lines only"))
                    if (preview.totalBytes > 0) add(formatSizeText(preview.totalBytes))
                }.joinToString(" · ")
                Text(meta, color = Glass.InkFaint, fontSize = 11.sp)
                Spacer(Modifier.height(8.dp))
                Box(
                    Modifier.fillMaxWidth().heightIn(max = textMax).clip(RoundedCornerShape(16.dp))
                        .background(Glass.field).border(1.dp, Glass.stroke, RoundedCornerShape(16.dp))
                        .verticalScroll(rememberScrollState()).horizontalScroll(rememberScrollState())
                        .padding(12.dp),
                ) {
                    SelectionContainer {
                        Text(
                            text = preview.text.ifEmpty { t("（空文件）", "(empty file)") },
                            color = Glass.Ink,
                            fontSize = 11.5.sp,
                            lineHeight = 17.sp,
                            fontFamily = FontFamily.Monospace,
                            softWrap = false,
                        )
                    }
                }
                Spacer(Modifier.height(12.dp))
                GlassButton(t("关闭", "Close"), modifier = Modifier.fillMaxWidth(), onClick = onDismiss)
            }
        }
    }
}

/** 存储清理：缓存 / 旧成品 / 重复成品 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun StorageSheet(
    data: JSONObject?,
    loading: Boolean,
    error: String?,
    busy: Boolean,
    message: String?,
    messageErr: Boolean,
    onRefresh: () -> Unit,
    onClean: (String) -> Unit,
    onClose: () -> Unit,
) {
    Text(t("存储清理", "Storage cleanup"), color = Glass.Ink, fontSize = 18.sp, fontWeight = FontWeight.Bold)
    Spacer(Modifier.height(12.dp))
    if (loading && data == null) {
        Text(t("正在统计缓存与成品…", "Counting cache and outputs…"), color = Glass.InkDim, fontSize = 12.sp)
    }
    error?.let {
        Text("✘ $it", color = Glass.Danger, fontSize = 12.sp)
        Spacer(Modifier.height(8.dp))
    }
    data?.let { d ->
        val outCount = d.optInt("outputCount", 0)
        val outBytes = d.optLong("outputBytes", 0L)
        val free = d.optLong("freeBytes", -1L)
        val cacheBytes = d.optLong("cacheBytes", 0L)
        val cacheItems = parseJsonObjects(d.arrOf("cacheItems"))
        val oldDays = d.optInt("olderThanDays", 30)
        val oldFiles = d.arrOf("oldFiles")
        val oldCount = oldFiles?.length() ?: 0
        val oldBytes = d.optLong("oldBytes", 0L)
        val dupGroups = d.arrOf("duplicateGroups")
        val dupCount = dupGroups?.length() ?: 0
        val dupWasted = d.optLong("duplicateWastedBytes", 0L)
        val dupIncomplete = d.optBoolean("duplicateScanIncomplete", false)

        ToolboxInfoRow(t("成品库", "Outputs"), t("$outCount 个 · ${formatSizeText(outBytes)}", "$outCount files · ${formatSizeText(outBytes)}"))
        ToolboxInfoRow(t("剩余空间", "Free space"), if (free >= 0) formatSizeText(free) else "—")
        Spacer(Modifier.height(10.dp))

        Text(t("缓存", "Cache"), color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
        ToolboxInfoRow(t("合计", "Total"), formatSizeText(cacheBytes))
        cacheItems.forEach { item ->
            val n = item.optInt("count", 0)
            ToolboxInfoRow(cacheGroupLabel(item.str("key"), item.str("label")), formatSizeText(item.optLong("bytes", 0L)) + if (n > 1) t(" · $n 项", " · $n") else "")
        }
        if (cacheItems.isEmpty()) {
            Text(t("没有可清理的缓存", "No cache to clear"), color = Glass.InkFaint, fontSize = 11.sp, modifier = Modifier.padding(vertical = 4.dp))
        }
        Spacer(Modifier.height(6.dp))
        GlassButton(
            t("清理缓存", "Clear cache") + if (cacheBytes > 0) t("（${formatSizeText(cacheBytes)}）", " (${formatSizeText(cacheBytes)})") else "",
            modifier = Modifier.fillMaxWidth(),
            primary = true,
            enabled = !busy && cacheBytes > 0,
        ) { onClean("cache") }

        Spacer(Modifier.height(14.dp))
        Text(t("旧成品", "Old outputs"), color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
        ToolboxInfoRow(t("${oldDays} 天前", "Older than $oldDays days"), t("$oldCount 个 · ${formatSizeText(oldBytes)}", "$oldCount files · ${formatSizeText(oldBytes)}"))
        Spacer(Modifier.height(6.dp))
        GlassButton(
            t("清理旧成品", "Delete old outputs"),
            modifier = Modifier.fillMaxWidth(),
            enabled = !busy && oldCount > 0,
        ) { onClean("old") }

        Spacer(Modifier.height(14.dp))
        Text(t("重复成品", "Duplicate outputs"), color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
        ToolboxInfoRow(t("重复组", "Duplicate groups"), t("$dupCount 组 · 可释放 ${formatSizeText(dupWasted)}", "$dupCount groups · ${formatSizeText(dupWasted)} reclaimable"))
        if (dupIncomplete) {
            Text(t("部分大文件或过多分组未参与哈希比对，结果可能不完整", "Some large files or groups were skipped while hashing; results may be incomplete"), color = Glass.InkFaint, fontSize = 10.5.sp)
        }
        parseJsonObjects(dupGroups).take(5).forEach { g ->
            Column(Modifier.fillMaxWidth().padding(top = 6.dp)) {
                Text(t("保留 ", "Keep ") + g.str("keep"), color = Glass.InkDim, fontSize = 10.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                parseJsonObjects(g.arrOf("duplicates")).forEach { dup ->
                    Text(
                        t("删除 ", "Delete ") + dup.str("name"),
                        color = Glass.InkFaint, fontSize = 10.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
        if (dupCount > 5) {
            Text(t("仅显示前 5 组", "Showing first 5 groups"), color = Glass.InkFaint, fontSize = 10.sp, modifier = Modifier.padding(top = 2.dp))
        }
        Spacer(Modifier.height(6.dp))
        GlassButton(
            t("删除重复成品（每组保留最新）", "Delete duplicates (keep newest)"),
            modifier = Modifier.fillMaxWidth(),
            enabled = !busy && dupCount > 0,
        ) { onClean("duplicates") }
    }

    if (busy) {
        Spacer(Modifier.height(10.dp))
        Text(t("正在清理，请稍候…", "Cleaning, please wait…"), color = Glass.Blue, fontSize = 11.5.sp)
    }
    message?.let {
        Spacer(Modifier.height(10.dp))
        Text(it, color = if (messageErr) Glass.Danger else Glass.Ok, fontSize = 11.5.sp)
    }
    Spacer(Modifier.height(14.dp))
    GlassButton(t("刷新", "Refresh"), modifier = Modifier.fillMaxWidth(), enabled = !busy && !loading) { onRefresh() }
    Spacer(Modifier.height(8.dp))
    GlassButton(t("完成", "Done"), modifier = Modifier.fillMaxWidth(), enabled = !busy, onClick = onClose)
}


private fun timeText(ms: Long): String =
    if (ms <= 0) "—" else SimpleDateFormat("MM-dd HH:mm", Locale.US).format(Date(ms))
