package com.wempkg.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.net.wifi.WifiManager;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Log;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Iterator;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 任务级前台服务 + PARTIAL_WAKE_LOCK。
 *
 * 以前这个服务一启动就常驻通知，但既没有唤醒锁，空闲时也一直占着 dataSync 前台服务
 * （Android 15+ 还会累计 6 小时额度）。现在改成「有活才干、没活就退」：
 *
 *  • 界面发起下载/打包/继续/重试任务、CDN 测速、检查更新、导出诊断包、下载更新包时，
 *    会先通过 {@link #hold} 或 {@link #syncNode} 拉起本服务；
 *  • 服务运行期间每 2.5 秒轮询 /api/activity（Node 的排队/下载/打包/测速/检查更新状态，
 *    以及附近分享「已配对等待接收」状态）。下载类任务走 dataSync，附近分享待接收走 connectedDevice；
 *    真实传输/配对页发现期间，以及最近配对/传输后的 30 分钟限时待接收窗口内持有 PARTIAL_WAKE_LOCK
 *    与组播锁；窗口结束后只保留 connectedDevice 前台服务并释放两把锁，避免息屏永久耗电；
 *  • 任务暂停、完成、失败、取消，或租约全部释放后，连续确认空闲两次就撤通知、
 *    释放唤醒锁并 stopSelf()，不再耗电也不再占前台服务额度；
 *  • 进程被杀后不自动拉起（START_NOT_STICKY）；没有 Node 进程时保活没有意义。
 *
 * 通知上的「停止」仍是退出整个应用（关闭 Node 并结束进程），与界面里的「退出」一致。
 */
public class KeepAliveService extends Service {

    private static final String TAG = "wempkg";
    private static final String CHANNEL_ID = "wempkg-keepalive";
    private static final int NOTIFICATION_ID = 1001;
    private static final String ACTION_STOP = "com.wempkg.app.STOP_KEEPALIVE";
    private static final String EXTRA_FG_TYPE = "fg_type";
    private static final String EXTRA_HOLD_LOCKS = "hold_locks";
    private static final int TYPE_TASK = ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC;
    private static final int TYPE_CONNECTED = ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE;
    private static final int PORT = AppPorts.WEB;

    /** 活跃期间轮询 Node 状态的间隔 */
    private static final long POLL_ACTIVE_MS = 2500L;
    /** 限时待接收窗口结束后的已配对后台待接收（仅保留 connectedDevice 前台服务、不持锁）轮询间隔；息屏时由系统休眠自动暂停 */
    private static final long POLL_STANDBY_MS = 10000L;
    /** 首次看到空闲后的二次确认间隔（防止任务切换瞬间误停） */
    private static final long POLL_IDLE_MS = 800L;
    /** /api/activity 读超时（可能只是正忙）时再试的间隔 */
    private static final long POLL_UNKNOWN_MS = 4000L;
    /** 读超时后的宽限期：这段时间内不因「可能正忙」就放锁，避免打包高峰误停 */
    private static final long UNKNOWN_GRACE_MS = 60000L;
    private static final int IDLE_CONFIRM_POLLS = 2;
    /** 唤醒锁硬上限：避免任何异常路径导致永久持锁；正常停止都会主动释放 */
    private static final long WAKE_MAX_MS = 6 * 60 * 60 * 1000L;
    /** Java 侧租约默认上限（更新包下载等长任务）：防止调用方异常漏释放导致一直耗电 */
    private static final long LEASE_MAX_MS = 2 * 60 * 60 * 1000L;

    /** 当前前台服务实例；只有它存在时才说明系统里真有通知/唤醒锁 */
    private static volatile KeepAliveService INSTANCE;
    /** token -> 过期时刻（elapsedRealtime）。用独立 token 释放，避免旧任务收尾误释放新任务的锁 */
    private static final Map<String, Long> LEASES = new ConcurrentHashMap<String, Long>();

    private Handler handler;
    private ExecutorService queryExecutor;
    private boolean queryInFlight = false;
    private PowerManager.WakeLock wakeLock;
    private WifiManager.MulticastLock multicastLock;
    private String uiToken = "";
    private boolean foregroundStarted = false;
    private int foregroundType = 0;
    private int idlePolls = 0;
    private long unknownSince = 0L;

    private final Runnable pollRunnable = new Runnable() {
        @Override
        public void run() {
            evaluate();
        }
    };

    /**
     * 请求开始监听 Node 任务状态。调用方应确保此刻确实有活要干（或马上有），
     * 否则服务会在首次空闲确认后自行停止。
     */
    public static void start(Context ctx) {
        start(ctx, TYPE_TASK, true);
    }

    private static void start(Context ctx, int fgType, boolean holdLocks) {
        if (ctx == null) return;
        Context app = ctx.getApplicationContext();
        Intent i = new Intent(app, KeepAliveService.class);
        i.putExtra(EXTRA_FG_TYPE, fgType == TYPE_CONNECTED ? TYPE_CONNECTED : TYPE_TASK);
        i.putExtra(EXTRA_HOLD_LOCKS, holdLocks);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                app.startForegroundService(i);
            } else {
                app.startService(i);
            }
        } catch (Throwable t) {
            if (Build.VERSION.SDK_INT >= 31 && t instanceof android.app.ForegroundServiceStartNotAllowedException) {
                // App 已进后台时系统禁止再启动前台服务：不崩溃，等下次前台触达再拉起
                Log.w(TAG, "keepalive start blocked (app in background): " + t.getMessage());
            } else {
                Log.w(TAG, "keepalive start failed: " + t.getMessage());
            }
        }
    }

    /**
     * 给 Java 侧长任务（更新包下载、CDN 测速轮询、检查更新、诊断导出等）加一份保活租约。
     * 返回的 token 必须在 finally 里交给 {@link #release(String)}。
     */
    public static String hold(Context ctx, String tag) {
        String name = (tag == null || tag.trim().isEmpty()) ? "work" : tag.trim();
        String token = name + "#" + System.nanoTime();
        LEASES.put(token, SystemClock.elapsedRealtime() + LEASE_MAX_MS);
        start(ctx, TYPE_TASK, true);
        return token;
    }

    /** 释放一份租约；服务若正在运行会立即重新评估是否还有任务，没有就尽快停止。 */
    public static void release(String token) {
        if (token == null) return;
        LEASES.remove(token);
        KeepAliveService svc = INSTANCE;
        if (svc != null) svc.requestEvaluate();
    }

    /**
     * 任务接口调用后同步一次：服务已在运行就立刻重新评估；否则后台查一次 /api/activity，
     * 确认 Node 确实在下载/打包/测速/检查更新才启动前台服务。空闲打开任务页不会常驻通知。
     */
    public static void syncNode(final Context ctx) {
        if (ctx == null) return;
        final Context app = ctx.getApplicationContext();
        KeepAliveService svc = INSTANCE;
        if (svc != null) {
            svc.requestEvaluate();
            return;
        }
        Thread t = new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    String token = NodeRunner.uiToken(app);
                    int r = fetchActivity(app, token);
                    if (r == -2) {
                        String fresh = NodeRunner.uiToken(app);
                        if (fresh != null && !fresh.isEmpty() && !fresh.equals(token)) {
                            r = fetchActivity(app, fresh);
                        }
                    }
                    if (INSTANCE == null) {
                        if (r == 1) start(app, TYPE_TASK, true);
                        else if (r == 4) start(app, TYPE_CONNECTED, true);
                        else if (r == 5) start(app, TYPE_CONNECTED, false);
                    }
                } catch (Throwable ignored) { /* 检查失败就保持现状，下次任务触达再试 */ }
            }
        }, "wempkg-keepalive-sync");
        t.setDaemon(true);
        t.start();
    }

    @Override
    public void onCreate() {
        super.onCreate();
        INSTANCE = this;
        handler = new Handler(Looper.getMainLooper());
        queryExecutor = Executors.newSingleThreadExecutor();
        createChannel();
        uiToken = NodeRunner.uiToken(this);
    }

    private void ensureForegroundAndLock(int requestedType, boolean holdLocks) {
        int type = requestedType == TYPE_CONNECTED ? TYPE_CONNECTED : TYPE_TASK;
        if (!foregroundStarted) {
            Notification n = buildNotification(type);
            try {
                if (Build.VERSION.SDK_INT >= 29) {
                    startForeground(NOTIFICATION_ID, n, type);
                } else {
                    startForeground(NOTIFICATION_ID, n);
                }
                foregroundStarted = true;
                foregroundType = type;
            } catch (Throwable t) {
                Log.w(TAG, "startForeground failed: " + t.getMessage());
            }
        } else if (foregroundType != type) {
            try {
                if (Build.VERSION.SDK_INT >= 29) {
                    startForeground(NOTIFICATION_ID, buildNotification(type), type);
                } else {
                    startForeground(NOTIFICATION_ID, buildNotification(type));
                }
                foregroundType = type;
            } catch (Throwable t) {
                Log.w(TAG, "switch foreground type failed: " + t.getMessage());
            }
        }
        if (!foregroundStarted) return;
        if (!holdLocks) {
            // 仅已配对后台待接收：连接已由 connectedDevice 前台服务保活，不需要 CPU 常亮与组播锁。
            releaseMulticastLock();
            releaseWakeLock();
            return;
        }
        // 真实发送/接收或配对页发现期间才持有组播锁，让局域网 UDP 发现探测能被收到；切回普通任务立即释放。
        if (foregroundType == TYPE_CONNECTED) acquireMulticastLock();
        else releaseMulticastLock();
        try {
            if (wakeLock == null) {
                PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
                if (pm != null) {
                    wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "wempkg:task");
                    wakeLock.setReferenceCounted(false);
                }
            }
            if (wakeLock != null && !wakeLock.isHeld()) {
                wakeLock.acquire(WAKE_MAX_MS);
            }
        } catch (Throwable t) {
            Log.w(TAG, "wake lock acquire failed: " + t.getMessage());
        }
    }

    private void acquireMulticastLock() {
        try {
            if (multicastLock == null) {
                WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
                if (wm == null) return;
                multicastLock = wm.createMulticastLock("wempkg:near-discovery");
                multicastLock.setReferenceCounted(false);
            }
            if (!multicastLock.isHeld()) multicastLock.acquire();
        } catch (Throwable t) {
            Log.w(TAG, "multicast lock acquire failed: " + t.getMessage());
        }
    }

    private void releaseMulticastLock() {
        try {
            if (multicastLock != null && multicastLock.isHeld()) multicastLock.release();
        } catch (Throwable ignored) { }
    }

    private void releaseWakeLock() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        } catch (Throwable ignored) { }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            Log.i(TAG, "stop requested from notification");
            LEASES.clear();
            cancelPoll();
            releaseWakeLock();
            releaseMulticastLock();
            try {
                stopForeground(STOP_FOREGROUND_REMOVE);
            } catch (Throwable ignored) { }
            foregroundStarted = false;
            foregroundType = 0;
            NodeRunner.shutdownAndExit(getApplicationContext(), PORT);
            stopSelf();
            return START_NOT_STICKY;
        }
        int requestedType = intent != null ? intent.getIntExtra(EXTRA_FG_TYPE, TYPE_TASK) : TYPE_TASK;
        boolean holdLocks = intent == null || intent.getBooleanExtra(EXTRA_HOLD_LOCKS, true);
        ensureForegroundAndLock(requestedType, holdLocks);
        if (!foregroundStarted) {
            releaseWakeLock();
            releaseMulticastLock();
            stopSelf();
            return START_NOT_STICKY;
        }
        idlePolls = 0;
        unknownSince = 0L;
        cancelPoll();
        evaluate();
        return START_NOT_STICKY; // 进程被杀后不自动拉起：没有 Node 时服务没有意义
    }

    private void cancelPoll() {
        if (handler != null) handler.removeCallbacks(pollRunnable);
    }

    private void schedule(long delayMs) {
        if (handler == null) return;
        handler.removeCallbacks(pollRunnable);
        handler.postDelayed(pollRunnable, delayMs);
    }

    /** 由 hold/release/syncNode 触发：立刻重评一次（切回主线程） */
    private void requestEvaluate() {
        if (handler == null) return;
        handler.post(new Runnable() {
            @Override
            public void run() {
                if (!foregroundStarted) return;
                idlePolls = 0;
                unknownSince = 0L;
                cancelPoll();
                evaluate();
            }
        });
    }

    private boolean hasActiveLease() {
        long now = SystemClock.elapsedRealtime();
        boolean any = false;
        Iterator<Map.Entry<String, Long>> it = LEASES.entrySet().iterator();
        while (it.hasNext()) {
            Map.Entry<String, Long> e = it.next();
            if (e.getValue() == null || e.getValue() <= now) {
                it.remove();
            } else {
                any = true;
            }
        }
        return any;
    }

    /**
     * 查询 /api/activity。返回 1=下载/打包等任务活跃（dataSync + 锁）、
     * 4=附近分享真实传输/配对页发现或 30 分钟限时待接收窗口（connectedDevice + 锁）、
     * 5=窗口结束后的已配对后台待接收（仅 connectedDevice 前台服务，不持唤醒锁/组播锁）、
     * 0=空闲、-3=Node 已不在监听（连接被拒）、-1=读超时/其它（可能只是正忙，不能据此放锁）。
     */
    private int queryNodeActivity() {
        if (uiToken == null || uiToken.isEmpty()) uiToken = NodeRunner.uiToken(this);
        int r = fetchActivity(this, uiToken);
        if (r == -2) {
            String fresh = NodeRunner.uiToken(this);
            if (fresh != null && !fresh.isEmpty() && !fresh.equals(uiToken)) {
                uiToken = fresh;
                r = fetchActivity(this, uiToken);
            }
        }
        return r;
    }

    private void evaluate() {
        if (!foregroundStarted || handler == null) return;
        if (hasActiveLease()) {
            ensureForegroundAndLock(TYPE_TASK, true);
            idlePolls = 0;
            unknownSince = 0L;
            schedule(POLL_ACTIVE_MS);
            return;
        }
        if (queryInFlight) return;
        queryInFlight = true;
        try {
            queryExecutor.execute(new Runnable() {
                @Override
                public void run() {
                    final int active = queryNodeActivity();
                    Handler h = handler;
                    if (h != null) {
                        h.post(new Runnable() {
                            @Override
                            public void run() {
                                queryInFlight = false;
                                applyActivity(active);
                            }
                        });
                    }
                }
            });
        } catch (Throwable t) {
            queryInFlight = false;
            // 线程池已关闭（服务正在销毁）或提交失败：直接按空闲收尾
            stopIdle("query executor unavailable");
        }
    }

    /** 网络查询回到主线程后结算；查询期间租约可能变化，要再检查一遍 */
    private void applyActivity(int nodeActive) {
        if (!foregroundStarted || handler == null) return;
        if (hasActiveLease()) {
            ensureForegroundAndLock(TYPE_TASK, true);
            idlePolls = 0;
            unknownSince = 0L;
            schedule(POLL_ACTIVE_MS);
            return;
        }
        if (nodeActive == 1 || nodeActive == 4) {
            ensureForegroundAndLock(nodeActive == 4 ? TYPE_CONNECTED : TYPE_TASK, true);
            idlePolls = 0;
            unknownSince = 0L;
            schedule(POLL_ACTIVE_MS);
        } else if (nodeActive == 5) {
            // 限时待接收窗口已结束：保持 connectedDevice 前台服务，但释放唤醒锁与组播锁，避免息屏持续耗电。
            ensureForegroundAndLock(TYPE_CONNECTED, false);
            idlePolls = 0;
            unknownSince = 0L;
            schedule(POLL_STANDBY_MS);
        } else if (nodeActive == 0 || nodeActive == -3) {
            // 空闲，或 Node 已不在监听（连接被拒 = 没有任务在跑）：按空闲连续确认后收尾
            unknownSince = 0L;
            idlePolls++;
            if (idlePolls >= IDLE_CONFIRM_POLLS) {
                stopIdle(nodeActive == -3 ? "node not listening" : "no active node work");
            } else {
                schedule(POLL_IDLE_MS);
            }
        } else {
            // 读超时/其它：可能是主循环正忙（同步打包等），不立刻放锁；宽限期内持续重试
            long now = SystemClock.elapsedRealtime();
            if (unknownSince == 0L) unknownSince = now;
            if (now - unknownSince >= UNKNOWN_GRACE_MS) {
                stopIdle("node activity unavailable for too long");
            } else {
                schedule(POLL_UNKNOWN_MS);
            }
        }
    }

    private void stopIdle(String reason) {
        Log.i(TAG, "keepalive stop: " + reason);
        cancelPoll();
        releaseWakeLock();
        releaseMulticastLock();
        try {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } catch (Throwable ignored) { }
        foregroundStarted = false;
        foregroundType = 0;
        stopSelf();
    }

    /**
     * Android 15（API 35）起，dataSync 类型的前台服务在 24 小时内累计最多跑 6 小时；
     * 超时后系统会调用这里并自己把 FGS 停掉。必须在这里收尾：如果超时后还继续
     * startForeground，会抛 ForegroundServiceStartNotAllowedException 把进程带走。
     * 这里撤通知并释放唤醒锁，不动 Node（native 线程还在跑，下载/打包尽量做完）。
     */
    @Override
    public void onTimeout(int startId) {
        Log.w(TAG, "dataSync foreground service timeout (Android 15+ 6h limit), stop foreground");
        cancelPoll();
        releaseWakeLock();
        releaseMulticastLock();
        try {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } catch (Throwable ignored) { }
        foregroundStarted = false;
        foregroundType = 0;
        stopSelf(startId);
    }

    @Override
    public void onDestroy() {
        cancelPoll();
        releaseWakeLock();
        releaseMulticastLock();
        foregroundStarted = false;
        foregroundType = 0;
        queryInFlight = false;
        if (queryExecutor != null) {
            try { queryExecutor.shutdownNow(); } catch (Throwable ignored) { }
            queryExecutor = null;
        }
        if (INSTANCE == this) INSTANCE = null;
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm == null || nm.getNotificationChannel(CHANNEL_ID) != null) return;
        NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "后台任务与附近分享", NotificationManager.IMPORTANCE_LOW);
        ch.setDescription("下载、打包或附近分享待接收时显示，空闲或断开配对后自动消失");
        ch.setShowBadge(false);
        nm.createNotificationChannel(ch);
    }

    private Notification buildNotification(int type) {
        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent pi = PendingIntent.getActivity(this, 0, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Intent stop = new Intent(this, KeepAliveService.class).setAction(ACTION_STOP);
        PendingIntent spi = PendingIntent.getService(this, 1, stop,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Notification.Builder b = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);
        boolean nearby = type == TYPE_CONNECTED;
        b.setContentTitle(nearby ? "we-mpkg 附近分享待接收" : "we-mpkg 任务运行中")
                .setContentText(nearby
                        ? "已配对设备可随时发送文件；断开配对后自动停止"
                        : "下载 / 打包 / 检测进行中，别在系统里清理后台；空闲会自动停止")
                .setSmallIcon(nearby ? android.R.drawable.stat_sys_upload : android.R.drawable.stat_sys_download)
                .setContentIntent(pi)
                .setOngoing(true)
                .addAction(android.R.drawable.ic_menu_close_clear_cancel, "停止", spi);
        return b.build();
    }

    /** 返回 1=任务活跃，4=附近分享传输/发现或限时待接收窗口（需持锁），5=窗口结束后的已配对待接收（不持锁），0=空闲，-2=需要重读 ui-token，-3=连接被拒(Node 不在监听)，-1=读超时/其它 */
    private static int fetchActivity(Context ctx, String token) {
        HttpURLConnection conn = null;
        try {
            URL u = new URL("http://127.0.0.1:" + PORT + "/api/activity");
            conn = (HttpURLConnection) u.openConnection();
            conn.setConnectTimeout(1000);
            conn.setReadTimeout(1200);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("Accept", "application/json");
            if (token != null && !token.isEmpty()) conn.setRequestProperty("X-Wempkg-Ui", token);
            int code = conn.getResponseCode();
            if (code == 401) return -2;
            if (code != 200) return -1;
            String body = readSmall(conn.getInputStream());
            JSONObject o = new JSONObject(body);
            if (!o.optBoolean("ok", false)) return -1;
            if (!o.optBoolean("active", false)) return 0;
            if (o.optBoolean("dataSync", true)) return 1;
            // 旧服务端没有 holdLocks 字段时按 true 处理，兼容原来的持锁行为
            return o.optBoolean("holdLocks", true) ? 4 : 5;
        } catch (java.net.ConnectException t) {
            // 127.0.0.1 连接被拒 = Node 没在监听：没有下载中心/主服务，一定没有任务在跑
            return -3;
        } catch (Throwable t) {
            return -1;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static String readSmall(InputStream in) throws Exception {
        if (in == null) return "";
        StringBuilder sb = new StringBuilder();
        BufferedReader br = new BufferedReader(new InputStreamReader(in, "UTF-8"));
        try {
            char[] buf = new char[512];
            int n;
            while ((n = br.read(buf)) > 0) {
                sb.append(buf, 0, n);
                if (sb.length() >= 8192) break;
            }
        } finally {
            try { br.close(); } catch (Throwable ignored) { }
        }
        return sb.toString();
    }
}