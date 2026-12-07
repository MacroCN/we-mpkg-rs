package com.wempkg.app;

import java.net.InetAddress;
import java.net.URI;

/**
 * 远程/本地地址的解析口径，唯一实现。
 *
 * 之前补端口、取 token、「要不要提示没写端口」这三件事分散在三处各写一遍
 * （Api.apiBaseOf、MainActivity.startRemote、SettingsScreen 的 lacksPort），
 * 结果 beta.12 补成 3092、beta.13 改 3090 时三处只对齐了一部分，还留下 https
 * 被补端口、token 被二次编解码的问题。以后只改这里。
 *
 * 端口语义：
 * - 手机自己的 Node = AppPorts.WEB（3092），本地模式补它
 * - 电脑端 `npm start` = AppPorts.REMOTE（3090，见 src/config.js 的 PORT），远程模式补它
 * - https 不补：443 本来就是它的默认端口，补个别的只会连到一个关着的端口
 */
public final class NetUrl {

    private NetUrl() {}

    private static String trim(String s) {
        return s == null ? "" : s.trim();
    }

    /** 没写协议的按 http 补：地址栏里直接敲 192.168.1.5:3092 是最常见的输入 */
    private static String withScheme(String input) {
        String t = trim(input);
        return t.contains("://") ? t : "http://" + t;
    }

    /** RFC 3986 里可以直接出现在 URL 中的 ASCII 字符；其余一律百分号编码 */
    private static final String ALLOWED =
            "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~:/?#[]@!$&'()*+,;=%";

    /**
     * 把地址里不能直接出现的字符（空格、中文、全角符号…）按 UTF-8 百分号编码。
     *
     * java.net.URI 比 android.net.Uri 严格：`192.168.1.5:3090/a b` 这类输入原来会被
     * WebView 自己编掉，换成 URI 之后直接解析失败、被当成「地址格式不对」。
     * 合法的地址原样返回，一个字节都不动。
     */
    private static String sanitize(String raw) {
        StringBuilder sb = new StringBuilder(raw.length() + 8);
        int i = 0;
        while (i < raw.length()) {
            int cp = raw.codePointAt(i);
            int len = Character.charCount(cp);
            if (cp < 128 && ALLOWED.indexOf((char) cp) >= 0) {
                sb.append((char) cp);
            } else {
                try {
                    byte[] bytes = new String(Character.toChars(cp)).getBytes("UTF-8");
                    for (byte b : bytes) {
                        int v = b & 0xFF;
                        sb.append('%').append(Character.toUpperCase(Character.forDigit(v >> 4, 16)))
                                .append(Character.toUpperCase(Character.forDigit(v & 0x0F, 16)));
                    }
                } catch (Exception e) {
                    // getBytes("UTF-8") 不会失败；真失败了就当这个字符不存在
                }
            }
            i += len;
        }
        return sb.toString();
    }

    /**
     * 规范化成可直接交给 WebView / 拼 API 的地址：补协议、补默认端口、空路径补 "/"，
     * 保留原有 path / query / fragment。http(s) 以外、解析不出主机的返回 null。
     */
    public static String normalizeForWeb(String input, int defaultPort) {
        String t = trim(input);
        if (t.isEmpty()) return null;
        URI u;
        try {
            u = new URI(sanitize(withScheme(t)));
        } catch (Exception e) {
            return null;
        }
        String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase();
        if (!"http".equals(scheme) && !"https".equals(scheme)) return null;
        String host = u.getHost();
        if (host == null || host.isEmpty()) return null;

        StringBuilder sb = new StringBuilder();
        sb.append(scheme).append("://").append(host);
        if (u.getPort() > 0) {
            sb.append(':').append(u.getPort());
        } else if (!"https".equals(scheme)) {
            sb.append(':').append(defaultPort);
        }
        String path = u.getRawPath();
        sb.append(path == null || path.isEmpty() ? "/" : path);
        String query = u.getRawQuery();
        if (query != null && !query.isEmpty()) sb.append('?').append(query);
        String frag = u.getRawFragment();
        if (frag != null && !frag.isEmpty()) sb.append('#').append(frag);
        return sb.toString();
    }

    /**
     * 界面拼 /api/xxx 用的基址：scheme://host[:port] + 路径前缀（去掉尾斜杠）。
     *
     * 路径要留着：反代把服务挂在子路径（https://host/we/）时，接口也在 /we 下，
     * 以前只留 origin 会把前缀丢掉，请求直接 404。
     * 解析不了就退回「去空白、去尾斜杠」的原文，至少不炸。
     */
    public static String apiBase(String input, int defaultPort) {
        String full = normalizeForWeb(input, defaultPort);
        if (full == null) {
            String t = trim(input);
            while (t.endsWith("/")) t = t.substring(0, t.length() - 1);
            return t;
        }
        int cut = full.length();
        int hash = full.indexOf('#');
        if (hash >= 0 && hash < cut) cut = hash;
        int q = full.indexOf('?');
        if (q >= 0 && q < cut) cut = q;
        String s = full.substring(0, cut);
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        return s;
    }

    /**
     * 从地址的 query 里取 token（服务端 WE_MPKG_TOKEN）；没有就空串。
     *
     * 返回值是「逻辑值」，已按 urlencoded 规则解码一次：服务端读的是
     * `u.searchParams.get('token')`（也解一次），客户端发请求时 Api 会再 encode 一次，
     * 两边都只编/解一遍才不会变成 %252B。`+` 按空格解，和 URLSearchParams 一致。
     */
    public static String token(String input) {
        String t = trim(input);
        if (t.isEmpty()) return "";
        String raw = null;
        try {
            String q = new URI(withScheme(t)).getRawQuery();
            if (q != null && !q.isEmpty()) {
                for (String kv : q.split("&")) {
                    if (kv.startsWith("token=")) {
                        raw = kv.substring("token=".length());
                        break;
                    }
                }
            }
        } catch (Exception e) {
            return "";
        }
        if (raw == null) return "";
        try {
            return java.net.URLDecoder.decode(raw, "UTF-8");
        } catch (Exception e) {
            return raw;
        }
    }

    /**
     * 是否属于「没写端口、我们会补默认端口」的情形 —— 只有这种才该提示「将按 xxx 连接」。
     * https 无端口不算：那是 443，不补。
     */
    public static boolean lacksPort(String input) {
        String t = trim(input);
        if (t.isEmpty()) return false;
        try {
            URI u = new URI(withScheme(t));
            String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase();
            if ("https".equals(scheme)) return false;
            String host = u.getHost();
            return host != null && !host.isEmpty() && u.getPort() <= 0;
        } catch (Exception e) {
            return false;
        }
    }

    /** 去掉 IPv6 方括号、统一小写；只做字符串归一化，不做 DNS 解析 */
    private static String normalizeHost(String host) {
        String h = trim(host).toLowerCase();
        if (h.startsWith("[") && h.endsWith("]") && h.length() > 2) {
            h = h.substring(1, h.length() - 1);
        }
        return h;
    }

    private static boolean isIpv4Loopback(String host) {
        String[] parts = host.split("\\.", -1);
        if (parts.length != 4 || !"127".equals(parts[0])) return false;
        for (String part : parts) {
            if (part.isEmpty() || part.length() > 3) return false;
            for (int i = 0; i < part.length(); i++) {
                if (!Character.isDigit(part.charAt(i))) return false;
            }
            try {
                if (Integer.parseInt(part) > 255) return false;
            } catch (NumberFormatException e) {
                return false;
            }
        }
        return true;
    }

    private static boolean isIpv6Loopback(String host) {
        // 只接受 IPv6 字面量，绝不在这里做 DNS；%scope 是安卓/链路本地地址常见后缀
        int zone = host.indexOf('%');
        if (zone >= 0) host = host.substring(0, zone);
        if (!host.contains(":") || !host.matches("[0-9a-fA-F:.]+")) return false;
        try {
            byte[] bytes = InetAddress.getByName(host).getAddress();
            // Java 会把 ::ffff:7f00:1 归一成 4 字节的 127.0.0.1
            if (bytes.length == 4) return (bytes[0] & 0xff) == 127;
            if (bytes.length != 16) return false;
            // ::1（含 0:0:0:0:0:0:0:1）
            boolean onlyLastOne = true;
            for (int i = 0; i < 15; i++) {
                if (bytes[i] != 0) { onlyLastOne = false; break; }
            }
            if (onlyLastOne && bytes[15] == 1) return true;
            // IPv4-mapped 的十六进制形式：::ffff:7fxx:xxxx
            for (int i = 0; i < 10; i++) {
                if (bytes[i] != 0) return false;
            }
            return (bytes[10] & 0xff) == 0xff
                    && (bytes[11] & 0xff) == 0xff
                    && (bytes[12] & 0xff) == 127;
        } catch (Exception e) {
            return false;
        }
    }

    /**
     * hostname / Host 头是否是回环地址。
     *
     * 必须是完整 host：127.0.0.1.evil.com、localhost.evil.com 都不能算本机。
     * 这里只做字符串判定，不解析 DNS，避免把攻击者域名解析后误判。
     */
    public static boolean isLoopbackHost(String host) {
        String h = normalizeHost(host);
        if (h.isEmpty()) return false;
        if ("localhost".equals(h)) return true;
        if (isIpv4Loopback(h)) return true;
        return isIpv6Loopback(h);
    }

    /** 0.0.0.0 / :: 是「监听所有网卡」的占位地址，不是回环，但对界面来说都指向本机服务 */
    public static boolean isUnspecifiedHost(String host) {
        String h = normalizeHost(host);
        return "0.0.0.0".equals(h) || "::".equals(h);
    }

    /** 完整 base URL 是否指向回环；解析失败按「不是」处理 */
    public static boolean isLoopbackBase(String input) {
        String t = trim(input);
        if (t.isEmpty()) return false;
        try {
            return isLoopbackHost(new URI(withScheme(t)).getHost());
        } catch (Exception e) {
            return false;
        }
    }

    /** base URL 是否指向本机（回环，或 0.0.0.0 / :: 这种占位写法） */
    public static boolean isSelfBase(String input) {
        String t = trim(input);
        if (t.isEmpty()) return false;
        try {
            String host = new URI(withScheme(t)).getHost();
            return isLoopbackHost(host) || isUnspecifiedHost(host);
        } catch (Exception e) {
            return false;
        }
    }
}
