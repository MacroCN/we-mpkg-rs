package com.wempkg.app.ui

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/**
 * 工坊的本地历史：搜索关键词 + 最近打开过的壁纸详情。
 *
 * 只存在本机 SharedPreferences 里，不上传服务端；独立文件是为了「清空历史」时
 * 不会误删主题/语言等 ui_prefs。条目都做过去重，最新的排最前。
 */
data class ViewedHistoryItem(
    val id: String,
    val title: String,
    val preview: String,
    val author: String,
    val at: Long,
    val creator: String = "",
) {
    fun toShopItem(): ShopItem = ShopItem(
        id = id,
        title = title.ifBlank { "壁纸" },
        preview = preview,
        author = author,
        description = "",
        subscriptions = 0,
        fileSize = 0L,
        tags = emptyList(),
        creator = creator,
    )
}

object BrowseHistory {
    private const val PREFS = "browse_history"
    private const val KEY_SEARCH = "search"
    private const val KEY_VIEWED = "viewed"
    private const val KEY_ENABLED = "enabled"
    private const val MAX_SEARCH = 10
    private const val MAX_VIEWED = 10

    // Steam 工坊 id 一般是 9~10 位数字；纯数字输入至少 8 位才当 id，
    // 否则「2024」这种正常关键词会被误判成条目 id。
    private val NUMERIC_ID = Regex("""^\d{8,20}$""")
    private val URL_ID = Regex("""(?:[?&]id=|/filedetails/?\?id=)(\d{1,20})""")

    /** 纯数字 id 或 Steam 创意工坊链接里的 id；普通关键词返回 null。 */
    fun parseItemId(raw: String): String? {
        val text = raw.trim()
        if (NUMERIC_ID.matches(text)) return text
        return URL_ID.find(text)?.groupValues?.getOrNull(1)
    }

    /** 是否记录搜索和浏览历史；关闭时不读旧数据，并清空已有记录。 */
    fun enabled(context: Context): Boolean = runCatching {
        prefs(context).getBoolean(KEY_ENABLED, true)
    }.getOrDefault(true)

    fun setEnabled(context: Context, enabled: Boolean) {
        runCatching {
            prefs(context).edit().putBoolean(KEY_ENABLED, enabled).apply()
            if (!enabled) clear(context)
        }
    }

    fun searches(context: Context): List<String> {
        if (!enabled(context)) return emptyList()
        return runCatching {
            val raw = prefs(context).getString(KEY_SEARCH, null) ?: return@runCatching emptyList()
            val arr = JSONArray(raw)
            (0 until arr.length()).mapNotNull { i ->
                arr.optString(i).trim().takeIf { it.isNotEmpty() }
            }.distinctBy { it.lowercase() }.take(MAX_SEARCH)
        }.getOrDefault(emptyList())
    }

    fun viewed(context: Context): List<ViewedHistoryItem> {
        if (!enabled(context)) return emptyList()
        return runCatching {
            val raw = prefs(context).getString(KEY_VIEWED, null) ?: return@runCatching emptyList()
            val arr = JSONArray(raw)
            (0 until arr.length()).mapNotNull { i ->
                val o = arr.optJSONObject(i) ?: return@mapNotNull null
                val id = o.str("id")
                if (id.isBlank()) return@mapNotNull null
                ViewedHistoryItem(
                    id = id,
                    title = o.str("title"),
                    preview = o.str("preview"),
                    author = o.str("author"),
                    at = o.optLong("at", 0L),
                    creator = o.str("creator"),
                )
            }.distinctBy { it.id }.take(MAX_VIEWED)
        }.getOrDefault(emptyList())
    }

    fun addSearch(context: Context, raw: String) {
        if (!enabled(context)) return
        val text = raw.trim()
        if (text.isEmpty()) return
        val list = searches(context).toMutableList()
        list.removeAll { it.equals(text, ignoreCase = true) }
        list.add(0, text)
        saveSearches(context, list.take(MAX_SEARCH))
    }

    fun addViewed(context: Context, item: ShopItem) {
        if (!enabled(context) || item.id.isBlank()) return
        val list = viewed(context).toMutableList()
        list.removeAll { it.id == item.id }
        list.add(
            0,
            ViewedHistoryItem(
                id = item.id,
                title = item.title,
                preview = item.preview,
                author = item.author,
                at = System.currentTimeMillis(),
                creator = item.creator,
            ),
        )
        saveViewed(context, list.take(MAX_VIEWED))
    }

    fun clear(context: Context) {
        runCatching {
            prefs(context).edit().remove(KEY_SEARCH).remove(KEY_VIEWED).apply()
        }
    }

    private fun prefs(context: Context) =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    private fun saveSearches(context: Context, list: List<String>) {
        runCatching {
            val arr = JSONArray()
            list.forEach { arr.put(it) }
            prefs(context).edit().putString(KEY_SEARCH, arr.toString()).apply()
        }
    }

    private fun saveViewed(context: Context, list: List<ViewedHistoryItem>) {
        runCatching {
            val arr = JSONArray()
            list.forEach { v ->
                arr.put(
                    JSONObject()
                        .put("id", v.id)
                        .put("title", v.title)
                        .put("preview", v.preview)
                        .put("author", v.author)
                        .put("creator", v.creator)
                        .put("at", v.at),
                )
            }
            prefs(context).edit().putString(KEY_VIEWED, arr.toString()).apply()
        }
    }
}
