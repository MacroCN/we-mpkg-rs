package com.wempkg.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.json.JSONObject

/** 设置（只读起步）：输出目录、账号、代理、引擎、版本 */
@Composable
fun SettingsScreen() {
    var data by remember { mutableStateOf<JSONObject?>(null) }
    var error by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(Unit) {
        try {
            data = Api.get("/api/settings")
        } catch (e: Exception) {
            error = e.message ?: "设置读取失败"
        }
    }

    Column(Modifier.fillMaxSize()) {
        GlassHeader("设置", "3.1.0-beta · Compose 液态玻璃") {}
        val d = data
        if (d == null) {
            GlassHint(error ?: "读取中…", Modifier.padding(16.dp))
            return@Column
        }
        Column(
            Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 4.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
                SectionTitle("输出目录")
                InfoRow("当前位置", d.str("outputDir").ifEmpty { "未设置" })
                InfoRow("默认位置", d.str("defaultOutputDir"))
            }
            GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
                SectionTitle("Steam 账号")
                InfoRow("状态", if (d.optBoolean("hasToken", false)) "已登录" else "未登录")
                InfoRow("账号", d.str("accountName").ifEmpty { "—" })
            }
            GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
                SectionTitle("网络")
                InfoRow("代理", d.str("proxy").ifEmpty { "跟随系统" })
                InfoRow("系统代理", d.str("defaultProxy").ifEmpty { "—" })
            }
            GlassPanel(Modifier.fillMaxWidth(), padding = PaddingValues(16.dp)) {
                SectionTitle("运行环境")
                InfoRow("平台", d.str("platform"))
                InfoRow("打包引擎", d.str("engine").ifEmpty { "未就绪" })
                InfoRow("应用版本", com.wempkg.app.BuildConfig.VERSION_NAME)
            }
            Spacer(Modifier.height(8.dp))
        }
    }
}

@Composable
private fun SectionTitle(text: String) {
    Text(text, color = Glass.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
    Spacer(Modifier.height(8.dp))
}

@Composable
private fun InfoRow(label: String, value: String) {
    Row(Modifier.fillMaxWidth().padding(vertical = 3.dp), horizontalArrangement = Arrangement.SpaceBetween) {
        Text(label, color = Glass.InkFaint, fontSize = 12.sp)
        Text(value, color = Glass.InkDim, fontSize = 12.sp, maxLines = 1, modifier = Modifier.padding(start = 12.dp))
    }
}
