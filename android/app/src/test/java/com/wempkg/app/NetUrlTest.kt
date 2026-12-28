package com.wempkg.app

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** 本机地址判定：只认回环，不能被相似域名或私网地址骗过。 */
class NetUrlTest {
    @Test fun loopbackHostsAccepted() {
        assertTrue(NetUrl.isLoopbackHost("localhost"))
        assertTrue(NetUrl.isLoopbackHost("LOCALHOST"))
        assertTrue(NetUrl.isLoopbackHost(" localhost "))
        assertTrue(NetUrl.isLoopbackHost("127.0.0.1"))
        assertTrue(NetUrl.isLoopbackHost("127.255.255.254"))
        assertTrue(NetUrl.isLoopbackHost("::1"))
        assertTrue(NetUrl.isLoopbackHost("[::1]"))
        assertTrue(NetUrl.isLoopbackHost("0:0:0:0:0:0:0:1"))
        assertTrue(NetUrl.isLoopbackHost("::ffff:127.0.0.1"))
        assertTrue(NetUrl.isLoopbackHost("::1%lo"))
    }

    @Test fun hostLookalikesRejected() {
        assertFalse(NetUrl.isLoopbackHost(""))
        assertFalse(NetUrl.isLoopbackHost(null))
        assertFalse(NetUrl.isLoopbackHost("localhost.evil.com"))
        assertFalse(NetUrl.isLoopbackHost("127.0.0.1.evil.com"))
        assertFalse(NetUrl.isLoopbackHost("128.0.0.1"))
        assertFalse(NetUrl.isLoopbackHost("127.0.0.256"))
        assertFalse(NetUrl.isLoopbackHost("127.0.0"))
        assertFalse(NetUrl.isLoopbackHost("10.0.0.1"))
        assertFalse(NetUrl.isLoopbackHost("example.com"))
        assertFalse(NetUrl.isLoopbackHost("::2"))
        assertFalse(NetUrl.isLoopbackHost("::ffff:10.0.0.1"))
    }

    @Test fun loopbackBaseRequiresWholeUrl() {
        assertTrue(NetUrl.isLoopbackBase("http://127.0.0.1:3092"))
        assertTrue(NetUrl.isLoopbackBase("http://localhost:3092/path"))
        assertTrue(NetUrl.isLoopbackBase("http://[::1]:3092"))
        assertFalse(NetUrl.isLoopbackBase("http://127.0.0.1.evil.com:3092"))
        assertFalse(NetUrl.isLoopbackBase("http://192.168.1.10:3092"))
        assertFalse(NetUrl.isLoopbackBase("not a url"))
        assertFalse(NetUrl.isLoopbackBase(""))
        assertFalse(NetUrl.isLoopbackBase("http://0.0.0.0:3092"))
    }

    @Test fun unspecifiedHostsAreSelfButNotLoopback() {
        assertTrue(NetUrl.isUnspecifiedHost("0.0.0.0"))
        assertTrue(NetUrl.isUnspecifiedHost("::"))
        assertTrue(NetUrl.isUnspecifiedHost("[::]"))
        assertTrue(NetUrl.isSelfBase("http://0.0.0.0:3092"))
        assertTrue(NetUrl.isSelfBase("http://[::]:3092"))
        assertTrue(NetUrl.isSelfBase("http://127.0.0.1:3092"))
        assertFalse(NetUrl.isSelfBase("http://192.168.1.10:3092"))
        assertFalse(NetUrl.isSelfBase("http://localhost.evil.com"))
        assertFalse(NetUrl.isLoopbackHost("0.0.0.0"))
        assertFalse(NetUrl.isLoopbackHost("::"))
    }
}
