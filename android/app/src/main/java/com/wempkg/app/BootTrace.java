package com.wempkg.app;

import android.content.Context;
import android.os.SystemClock;
import android.util.Log;

import java.io.File;
import java.io.FileOutputStream;
import java.text.SimpleDateFormat;
import java.util.ArrayDeque;
import java.util.Date;
import java.util.Locale;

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
    /** 最近若干条打点：崩溃/诊断包要能看到「卡在哪一步」，logcat 是拿不到的 */
    private static final ArrayDeque<String> MARKS = new ArrayDeque<>();
    private static final int MARKS_MAX = 60;
    private static File traceFile = null;
    private static final SimpleDateFormat STAMP = new SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US);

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
        try {
            // 诊断模式也要有启动时间线（线上启动慢基本靠这个定位）
            on = on || new File(ctx.getFilesDir(), ".diag").exists();
        } catch (Throwable ignored) { }
        enabled = on;
        t0 = SystemClock.elapsedRealtime();
        last = t0;
        if (enabled) {
            Log.i(TAG, "计时已开启（" + BuildConfig.VERSION_NAME + "）");
            openTraceFile(ctx);
        }
    }

    public static void mark(String what) {
        if (!enabled) return;
        long now = SystemClock.elapsedRealtime();
        String line = String.format("+%4dms  %5dms  %s", now - last, now - t0, what);
        Log.i(TAG, line);
        record(line);
        last = now;
    }

    /** 不推进「上一跳」的旁注，用来记一些不该占时间轴的量 */
    public static void note(String what) {
        if (!enabled) return;
        long now = SystemClock.elapsedRealtime();
        String line = String.format("  ---       %5dms  %s", now - t0, what);
        Log.i(TAG, line);
        record(line);
    }

    /** 距进程计时锚点的毫秒数，不受 enabled 影响（正式版也要记一行启动耗时） */
    public static long elapsed() {
        return SystemClock.elapsedRealtime() - t0;
    }

    /** 启动计时是否开启；诊断摘要用它区分「没有打点」与「计时未开启」 */
    public static boolean isEnabled() {
        return enabled;
    }

    /** 崩溃/ANR/诊断包取启动时间线用；关闭计时时返回空串 */
    public static String dump() {
        if (!enabled) return "(启动计时未开启)";
        StringBuilder sb = new StringBuilder();
        synchronized (MARKS) {
            for (String s : MARKS) sb.append(s).append('\n');
        }
        return sb.toString();
    }

    private static void record(String line) {
        synchronized (MARKS) {
            MARKS.addLast(line);
            while (MARKS.size() > MARKS_MAX) MARKS.removeFirst();
        }
        File f = traceFile;
        if (f == null) return;
        try (FileOutputStream out = new FileOutputStream(f, true)) {
            out.write((line + "\n").getBytes("UTF-8"));
        } catch (Throwable ignored) { }
    }

    /** 每次进程启动一个文件，只留最近 10 次 */
    private static void openTraceFile(Context ctx) {
        try {
            File dir = new File(ctx.getFilesDir(), "logs");
            if (!dir.exists()) dir.mkdirs();
            File[] old = dir.listFiles((d, name) -> name.startsWith("boot-") && name.endsWith(".log"));
            if (old != null && old.length > 10) {
                java.util.Arrays.sort(old, (a, b) -> Long.compare(a.lastModified(), b.lastModified()));
                for (int i = 0; i < old.length - 10; i++) old[i].delete();
            }
            traceFile = new File(dir, "boot-" + STAMP.format(new Date()) + ".log");
            record("boot start " + BuildConfig.VERSION_NAME + " @" + new Date());
        } catch (Throwable ignored) { }
    }
}
