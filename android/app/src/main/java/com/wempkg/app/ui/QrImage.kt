package com.wempkg.app.ui

import android.graphics.Bitmap
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter

/** 通用二维码展示：登录二维码与附近分享二维码共用 */
@Composable
fun QrImage(
    content: String,
    modifier: Modifier = Modifier,
    size: Dp = 200.dp,
    description: String = t("二维码", "QR code"),
) {
    val bitmap = remember(content, size) { runCatching { qrBitmap(content, 512) }.getOrNull() }
    if (bitmap == null) {
        Text(t("二维码生成失败，请重试", "QR generation failed, try again"), color = Glass.Danger, fontSize = 12.sp)
        return
    }
    Box(modifier.clip(RoundedCornerShape(18.dp)).background(Color.White).padding(10.dp)) {
        Image(bitmap.asImageBitmap(), contentDescription = description, modifier = Modifier.size(size))
    }
}

private fun qrBitmap(content: String, size: Int): Bitmap {
    val matrix = QRCodeWriter().encode(content, BarcodeFormat.QR_CODE, size, size)
    val pixels = IntArray(size * size)
    for (y in 0 until size) {
        for (x in 0 until size) {
            pixels[y * size + x] = if (matrix.get(x, y)) 0xFF05070C.toInt() else 0xFFFFFFFF.toInt()
        }
    }
    return Bitmap.createBitmap(pixels, size, size, Bitmap.Config.ARGB_8888)
}
