package com.wempkg.app.ui

import android.content.Context
import org.json.JSONObject

/** 省流模式的细项配置：每一项独立开关，不再统一全开或全关 */
data class DataSaverConfig(
    /** 列表预览仅使用已缓存图片，未缓存时不自动下载 */
    val cachedOnlyPreviews: Boolean = false,
    /** 停止工坊翻页预取 */
    val disablePrefetch: Boolean = false,
    /** 详情主图仅使用已缓存图片 */
    val cachedOnlyDetail: Boolean = false,
    /** 有本地缓存时，启动不自动刷新工坊列表与筛选分组 */
    val skipBrowseRefresh: Boolean = false,
) {
    val enabledCount: Int
        get() = listOf(cachedOnlyPreviews, disablePrefetch, cachedOnlyDetail, skipBrowseRefresh).count { it }

    val anyEnabled: Boolean get() = enabledCount > 0

    fun toJsonString(): String = JSONObject().apply {
        put("cachedOnlyPreviews", cachedOnlyPreviews)
        put("disablePrefetch", disablePrefetch)
        put("cachedOnlyDetail", cachedOnlyDetail)
        put("skipBrowseRefresh", skipBrowseRefresh)
    }.toString()

    companion object {
        fun fromJson(raw: String?): DataSaverConfig {
            if (raw.isNullOrBlank()) return DataSaverConfig()
            return runCatching {
                val o = JSONObject(raw)
                DataSaverConfig(
                    cachedOnlyPreviews = o.optBoolean("cachedOnlyPreviews", false),
                    disablePrefetch = o.optBoolean("disablePrefetch", false),
                    cachedOnlyDetail = o.optBoolean("cachedOnlyDetail", false),
                    skipBrowseRefresh = o.optBoolean("skipBrowseRefresh", false),
                )
            }.getOrDefault(DataSaverConfig())
        }
    }
}

object DataSaverStore {
    private const val PREFS = "ui_prefs"
    private const val KEY = "data_saver_config"
    private const val LEGACY_KEY = "data_saver"

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun load(context: Context): DataSaverConfig {
        val p = prefs(context)
        val raw = p.getString(KEY, null)
        if (raw != null) return DataSaverConfig.fromJson(raw)
        // 旧版本只有一个总开关：迁移为「列表预览仅用缓存 + 停止翻页预取」，其余细项保持关闭
        if (p.getBoolean(LEGACY_KEY, false)) {
            val migrated = DataSaverConfig(cachedOnlyPreviews = true, disablePrefetch = true)
            p.edit().putString(KEY, migrated.toJsonString()).remove(LEGACY_KEY).apply()
            return migrated
        }
        return DataSaverConfig()
    }

    fun save(context: Context, cfg: DataSaverConfig) {
        prefs(context).edit().putString(KEY, cfg.toJsonString()).remove(LEGACY_KEY).apply()
    }
}

/** 写入省流细项配置并立即更新全局状态（Compose 会跟着重组） */
fun applyDataSaverConfig(context: Context, cfg: DataSaverConfig) {
    DataSaverStore.save(context, cfg)
    GlassBridge.dataSaverConfig = cfg
}
