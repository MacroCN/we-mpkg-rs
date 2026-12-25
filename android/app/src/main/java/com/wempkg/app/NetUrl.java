package com.wempkg.app;

import java.net.InetAddress;
import java.net.URI;

/**
 * 本机地址判定工具。
 *
 * 远程电脑模式移除后，界面只连接手机自己的 Node（127.0.0.1:AppPorts.WEB）。
 * 这里只保留 Host/base 是否指向本机的判断，供启动探测、SSE 与播放器地址拼接使用。
 */
public final class NetUrl {

    private NetUrl() {}

    private static String trim(String s) {
        return s == null ? "" : s.trim();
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
            if (bytes.length == 4) return (bytes[0] & 0xff) == 127;
            if (bytes.length != 16) return false;
            boolean onlyLastOne = true;
            for (int i = 0; i < 15; i++) {
                if (bytes[i] != 0) { onlyLastOne = false; break; }
            }
            if (onlyLastOne && bytes[15] == 1) return true;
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
     * 必须是完整 host：127.0.0.1.evil.com、localhost.evil.com 都不能算本机。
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
            return isLoopbackHost(new URI(t).getHost());
        } catch (Exception e) {
            return false;
        }
    }

    /** base URL 是否指向本机（回环，或 0.0.0.0 / :: 这种占位写法） */
    public static boolean isSelfBase(String input) {
        String t = trim(input);
        if (t.isEmpty()) return false;
        try {
            String host = new URI(t).getHost();
            return isLoopbackHost(host) || isUnspecifiedHost(host);
        } catch (Exception e) {
            return false;
        }
    }
}
