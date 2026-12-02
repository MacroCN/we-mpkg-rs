package com.wempkg.app;

import android.content.Context;
import android.os.SystemClock;
import android.util.Log;

import java.io.File;

/**
 * 冷启动计时。只打日志、不改行为，默认关闭（启动慢多半只在线上机型复现，
 * 平时不想让 release 包一路打日志）。
 *
 * 打开方式（任一）：
 *   - 测试版（BuildConfig.VERSION_NAME 含 "beta"）
 *   - debug 包
 *   - 应用私有目录放一个空文件 .boot-timing（files/.boot-timing）
 *
 * 看日志：
 *   adb logcat -s wempkg-boot
 *
 * 每条都带「距上一跳多少毫秒」和「距锚点多少毫秒」，不用自己对着时间戳做减法。
 * 锚点取 {@link SystemClock#elapsedRealtime()}，只在本进程内比较；
 * Node 侧的冷启动耗时单独由 server.js 打 process.uptime()，两边不做跨进程对时。
 */
public final class BootTrace {

    private static final String TAG = "wempkg-boot";
    private static boolean enabled = false;
    private static boolean checked = false;
    /** 锚点：init 那一刻 */
    private static long t0 = SystemClock.elapsedRealtime();
    private static long last = t0;

    private BootTrace() {}

    /** 在 onCreate 第一行调用一次 */
    public static void init(Context ctx) {
        if (checked) return;
        checked = true;
        boolean on = BuildConfig.DEBUG;
        try {
            on = on || BuildConfig.VERSION_NAME.toLowerCase().contains("beta");
        } catch (Throwable ignored) { }
        try {
            on = on || new File(ctx.getFilesDir(), ".boot-timing").exists();
        } catch (Throwable ignored) { }
        enabled = on;
        t0 = SystemClock.elapsedRealtime();
        last = t0;
        if (enabled) Log.i(TAG, "计时已开启（" + BuildConfig.VERSION_NAME + "）");
    }

    public static void mark(String what) {
        if (!enabled) return;
        long now = SystemClock.elapsedRealtime();
        Log.i(TAG, String.format("+%4dms  %5dms  %s", now - last, now - t0, what));
        last = now;
    }

    /** 不推进「上一跳」的旁注，用来记一些不该占时间轴的量 */
    public static void note(String what) {
        if (!enabled) return;
        long now = SystemClock.elapsedRealtime();
        Log.i(TAG, String.format("  ---       %5dms  %s", now - t0, what));
    }
}
