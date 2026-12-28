package com.wempkg.app.ui

import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import java.util.Locale

/** Api.kt 纯逻辑：URL/鉴权、超时分组、保活路由与 JSON 错误处理。 */
class ApiTest {
    private var oldBase = ""
    private var oldToken = ""
    private var oldLocale: Locale = Locale.getDefault()

    @Before fun setUp() {
        oldBase = Api.base
        oldToken = Api.uiToken
        oldLocale = Locale.getDefault()
        Locale.setDefault(Locale.US)
        Api.base = "http://127.0.0.1:3092/"
        Api.uiToken = ""
    }

    @After fun tearDown() {
        Api.base = oldBase
        Api.uiToken = oldToken
        Locale.setDefault(oldLocale)
    }

    @Test fun authedUrlAddsQueryTokenAndKeepsExistingQuery() {
        Api.uiToken = "a b+c"
        assertEquals("http://127.0.0.1:3092/api/events?token=a+b%2Bc", Api.authedUrl("/api/events"))
        assertEquals("http://127.0.0.1:3092/api/play/meta?id=1&token=a+b%2Bc",
            Api.authedUrl("/api/play/meta?id=1"))
    }

    @Test fun authedUrlWithoutTokenOrBaseSlash() {
        Api.uiToken = ""
        assertEquals("http://127.0.0.1:3092/api/events", Api.authedUrl("/api/events"))
        Api.base = "http://127.0.0.1:3092///"
        assertEquals("http://127.0.0.1:3092/api/events", Api.authedUrl("/api/events"))
    }

    @Test fun readTimeoutGroupsMatchBackendBudget() {
        assertEquals(600000, Api.readTimeoutFor("/api/outputs/import"))
        assertEquals(600000, Api.readTimeoutFor("/api/outputs/repair"))
        assertEquals(600000, Api.readTimeoutFor("/api/outputs/extract?x=1"))
        assertEquals(600000, Api.readTimeoutFor("/api/outputs/unpack"))
        assertEquals(600000, Api.readTimeoutFor("/api/outputs/replace"))
        assertEquals(600000, Api.readTimeoutFor("/api/storage/clean"))
        assertEquals(30000, Api.readTimeoutFor("/api/browse?page=1"))
        assertEquals(120000, Api.readTimeoutFor("/api/play/meta?id=1"))
        assertEquals(120000, Api.readTimeoutFor("/api/item?id=1"))
        assertEquals(120000, Api.readTimeoutFor("/api/outputs?x=1"))
        assertEquals(120000, Api.readTimeoutFor("/api/storage"))
        assertEquals(120000, Api.readTimeoutFor("/api/near/history"))
        assertEquals(25000, Api.readTimeoutFor("/api/settings"))
        assertEquals(25000, Api.readTimeoutFor("/api/version?x=1"))
    }

    @Test fun jobStartAndWorkPathsMatchKeepAlivePolicy() {
        assertTrue(Api.isJobStartPath("POST", "/api/jobs"))
        assertTrue(Api.isJobStartPath("POST", "/api/jobs?x=1"))
        assertTrue(Api.isJobStartPath("POST", "/api/jobs/abc/resume"))
        assertTrue(Api.isJobStartPath("POST", "/api/jobs/abc/retry?x=1"))
        assertTrue(Api.isJobStartPath("POST", "/api/outputs/import"))
        assertTrue(Api.isJobStartPath("POST", "/api/storage/clean"))
        assertFalse(Api.isJobStartPath("GET", "/api/jobs"))
        assertFalse(Api.isJobStartPath("POST", "/api/jobs/abc/pause"))
        assertFalse(Api.isJobStartPath("POST", "/api/settings"))

        assertTrue(Api.isNodeWorkPath("/api/jobs"))
        assertTrue(Api.isNodeWorkPath("/api/cdn/test"))
        assertTrue(Api.isNodeWorkPath("/api/outputs/import"))
        assertTrue(Api.isNodeWorkPath("/api/storage/clean"))
        assertTrue(Api.isNodeWorkPath("/api/jobs/abc/pause"))
        assertTrue(Api.isNodeWorkPath("/api/jobs/abc/resume?x=1"))
        assertTrue(Api.isNodeWorkPath("/api/jobs/abc/retry"))
        assertTrue(Api.isNodeWorkPath("/api/jobs/abc/cancel"))
        assertTrue(Api.isNodeWorkPath("/api/jobs/abc/forget"))
        assertFalse(Api.isNodeWorkPath("/api/settings"))
        assertFalse(Api.isNodeWorkPath("/api/jobs/abc/other"))
    }

    @Test fun requireOkThrowsApiExceptionWithServerError() {
        val bad = JSONObject().put("_code", 403).put("error", "口令无效")
        try {
            bad.requireOk()
            fail("403 应抛 ApiException")
        } catch (e: ApiException) {
            assertEquals(403, e.status)
            assertEquals("口令无效", e.message)
        }
        val noMsg = JSONObject().put("_code", 502)
        try {
            noMsg.requireOk()
            fail("502 应抛 ApiException")
        } catch (e: ApiException) {
            assertEquals(502, e.status)
            assertEquals("HTTP 502", e.message)
        }
        val ok = JSONObject().put("_code", 200).put("ok", true)
        assertEquals(ok, ok.requireOk())
        val legacy = JSONObject().put("ok", true)
        assertEquals(legacy, legacy.requireOk())
    }

    @Test fun nullableJsonStringsAndFieldsAreNormalized() {
        val o = JSONObject()
            .put("a", JSONObject.NULL)
            .put("b", "undefined")
            .put("c", "ok")
            .put("blank", "  ")
        assertEquals("", o.str("a"))
        assertEquals("", o.str("b"))
        assertEquals("ok", o.str("c"))
        assertEquals("  ", o.str("blank"))
        assertEquals("fallback", o.str("missing", "fallback"))
        assertEquals("fallback", o.str("a", "fallback"))
        assertEquals(1.5, o.dbl("nope", 1.5), 0.0)
        assertEquals(2, o.intOf("nope", 2))
        assertTrue(o.objOf("nope") == null)
        assertTrue(o.arrOf("nope") == null)
    }

    @Test fun shopItemParsingUsesDefaultsAndCreatorFallback() {
        val raw = JSONObject()
            .put("id", 12345678)
            .put("title", "")
            .put("preview", JSONObject.NULL)
            .put("creator", "Alice")
            .put("subscriptions", "42")
            .put("fileSize", 2048)
            .put("tags", org.json.JSONArray().put("Video").put("HDR"))
        val item = raw.toShopItem()
        assertEquals("12345678", item.id)
        assertEquals("壁纸", item.title)
        assertEquals("", item.preview)
        assertEquals("Alice", item.author)
        assertEquals(42, item.subscriptions)
        assertEquals(2048L, item.fileSize)
        assertEquals(listOf("Video", "HDR"), item.tags)
    }

    @Test fun humanSizeFormatsAllRanges() {
        assertEquals("—", humanSize(0))
        assertEquals("—", humanSize(-1))
        assertEquals("1 KB", humanSize(1024))
        assertEquals("2.0 MB", humanSize(2L * 1024 * 1024))
        assertEquals("1.50 GB", humanSize(1536L * 1024 * 1024))
    }
}
