package com.wempkg.app.ui

import android.graphics.drawable.Animatable
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil3.asDrawable
import coil3.compose.AsyncImage
import coil3.compose.AsyncImagePainter

@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun ShopCard(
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
            LaunchedEffect(animate, thumbState) {
                val image = (thumbState as? AsyncImagePainter.State.Success)?.result?.image
                    ?: return@LaunchedEffect
                val animatable = image.asDrawable(context.resources) as? Animatable
                    ?: return@LaunchedEffect
                if (animate) animatable.start() else animatable.stop()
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
                    browseCardSizeText(item.fileSize) + if (item.subscriptions > 0) " · ${item.subscriptions}" else "",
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
internal fun PageBtn(text: String, enabled: Boolean, size: Int = 34, onClick: () -> Unit) {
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
internal fun MiniChip(text: String, on: Boolean, onClick: () -> Unit) {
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
internal fun QuickBtn(text: String, on: Boolean, onClick: () -> Unit) {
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

internal fun isWebItem(item: ShopItem): Boolean =
    item.tags.any { it.equals("web", true) || it.contains("网页") }

internal fun typeBadgeColor(item: ShopItem): Color {
    val t = item.tags.map { it.lowercase() }
    return when {
        t.any { it == "web" || it.contains("网页") } -> Color(0xD91F6FE0)
        t.any { it == "video" || it.contains("视频") } -> Color(0xD9268C6E)
        t.any { it == "scene" || it.contains("场景") } -> Color(0xD9BF6A1E)
        t.any { it == "application" || it.contains("应用") } -> Color(0xD97A4FD1)
        else -> Color(0xA6000000)
    }
}

internal fun typeLabel(item: ShopItem): String {
    val t = item.tags.map { it.lowercase() }
    return when {
        t.any { it == "web" || it.contains("网页") } -> t("网页", "Web")
        t.any { it == "video" || it.contains("视频") } -> t("视频", "Video")
        t.any { it == "scene" || it.contains("场景") } -> t("场景", "Scene")
        t.any { it == "application" || it.contains("应用") } -> t("应用", "App")
        else -> t("壁纸", "Wallpaper")
    }
}

private fun browseCardSizeText(bytes: Long): String = when {
    bytes <= 0 -> t("未知大小","Unknown size")
    bytes < 1024 * 1024 -> String.format("%.0f KB", bytes / 1024.0)
    bytes < 1024L * 1024 * 1024 -> String.format("%.1f MB", bytes / 1024.0 / 1024.0)
    else -> String.format("%.2f GB", bytes / 1024.0 / 1024.0 / 1024.0)
}
