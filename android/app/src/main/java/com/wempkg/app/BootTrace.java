package com.wempkg.app;

import android.os.SystemClock;
import android.util.Log;

/**
 * 冷启动计时。只打日志、不改行为：
 *
 *   adb logcat -s wempkg-boot
 *
 * 每条都带「距上一跳多少毫秒」和「距进程开始多少毫秒」，
 * 这样不用自己对着时间戳减法，也能直接看出是哪一段在吃时间。
 *
 * 进程开始时间取 {@link SystemClock#elapsedRealtime()} 与 {@link SystemClock#uptimeMillis()}
 * 的差值反推：Application 还没起来时先被谁碰都无所谓，第一条 mark 会把锚点定在类初始化那一刻，
 * 之后的读数是相对这一点的真实间隔。
 */
public final class BootTrace {

    private static final String TAG = "wempkg-boot";
    /** 锚点：第一次碰这个类的时间（主线程 onCreate 的第一行） */
    private static final long T0 = SystemClock.elapsedRealtime();
    private static long last = T0;

    private BootTrace() {}

    public static void mark(String what) {
        long now = SystemClock.elapsedRealtime();
        Log.i(TAG, String.format("+%4dms  %5dms  %s", now - last, now - T0, what));
        last = now;
    }

    /** 不推进「上一跳」的旁注，用来记一些不该占时间轴的量 */
    public static void note(String what) {
        long now = SystemClock.elapsedRealtime();
        Log.i(TAG, String.format("  ---       %5dms  %s", now - T0, what));
    }
}
