package com.wempkg.app;

import android.content.Context;
import android.content.res.AssetManager;
import android.util.Log;

import androidx.core.util.AtomicFile;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

/**
 * 把 assets/nodejs-project 解包到应用私有目录，并在线程里启动 libnode。
 * 注意：JNI 符号名必须与包名 + 类名一致（Java_com_wempkg_app_NodeRunner_startNode）。
 */
public final class NodeRunner {

    private static final String TAG = "wempkg";
    private static final java.util.concurrent.atomic.AtomicBoolean STARTED =
            new java.util.concurrent.atomic.AtomicBoolean(false);
    private static final String ASSET_PROJECT = "nodejs-project";
    private static final String PROJECT_DIR = "nodejs-project";
    /** 打包进 assets 的单个 zip（由 tools/make-assets-bundle.js 生成） */
    private static final String ASSET_ZIP = "nodejs-project.zip";
    /** zip 的 buildId 清单，用来判断要不要重新解包 */
    private static final String ASSET_MANIFEST = "nodejs-build.json";
    /** 已经解好的 buildId 记在 filesDir 下 */
    private static final String STAMP_FILE = ".nodejs-stamp";
    private static final Object EXTRACT_LOCK = new Object();

    /**
     * 加载 JNI 库。**故意不放在 static 块里**：static 初始化发生在第一个碰 NodeRunner 的线程上，
     * 也就是主线程，而 libnode 是几十 MB 的 so，dlopen + 符号重定位会直接把首帧顶后去。
     * 现在由 node-main 线程在进 native 之前调一次，主线程只付一次方法调用。
     */
    private static void ensureNativeLoaded() {
        synchronized (LOAD_LOCK) {
            if (NATIVE_LOADED) return;
            System.loadLibrary("node");
            System.loadLibrary("wempkg-node");
            NATIVE_LOADED = true;
        }
    }

    private static final Object LOAD_LOCK = new Object();
    private static boolean NATIVE_LOADED = false;

    private static native int startNode(String[] args, String nodePath, String tmpDir, String homeDir,
                                         String logPath, String nativeLibDir, String publicDownloads);

    private NodeRunner() {}

    public static String projectDir(Context ctx) {
        return new File(ctx.getFilesDir(), PROJECT_DIR).getAbsolutePath();
    }

    public static String scriptPath(Context ctx) {
        return new File(projectDir(ctx), "bin/wempkg.js").getAbsolutePath();
    }

    public static java.io.File logFile(Context ctx) {
        return new File(ctx.getFilesDir(), "node.log");
    }

    private static final long NODE_LOG_MAX = 4L * 1024 * 1024;
    private static final int NODE_LOG_KEEP = 3;

    /** Node 是否已经进过 node::Start（启动成功后不再允许第二次） */
    public static boolean isStarted() {
        return STARTED.get();
    }

    /**
     * node.log 在上一次运行里可能已经涨到几十 MB：Node 只启一次，启动前是唯一安全的轮转时机。
     * （进程内不会有人在写这个文件，rename 不会撞上 fopen 的 fd）
     */
    static void rotateNodeLog(Context ctx) {
        try {
            File f = logFile(ctx);
            if (!f.exists() || f.length() < NODE_LOG_MAX) return;
            File dir = f.getParentFile();
            new File(dir, "node.log." + NODE_LOG_KEEP).delete();
            for (int i = NODE_LOG_KEEP - 1; i >= 1; i--) {
                File from = new File(dir, "node.log." + i);
                if (from.exists()) from.renameTo(new File(dir, "node.log." + (i + 1)));
            }
            f.renameTo(new File(dir, "node.log.1"));
            // 日志被轮走了，旧的「清空点」偏移对新文件没有意义
            new File(dir, "node.log.since").delete();
            Log.i(TAG, "node.log 已轮转");
        } catch (Throwable t) {
            Log.w(TAG, "node.log 轮转失败", t);
        }
    }

    /** 清空点偏移只在「文件没被截断/轮转」时有效，否则丢掉 */
    private static void dropStaleSince(Context ctx) {
        try {
            File mark = new File(ctx.getFilesDir(), "node.log.since");
            if (!mark.exists()) return;
            // Java 里没有 Kotlin 的 File.readText()，小文件这样读最省事
            byte[] buf = new byte[(int) Math.min(mark.length(), 64)];
            int n;
            try (java.io.FileInputStream in = new java.io.FileInputStream(mark)) {
                n = in.read(buf);
            }
            if (n <= 0) { mark.delete(); return; }
            long since = Long.parseLong(new String(buf, 0, n, "UTF-8").trim());
            File live = logFile(ctx);
            if (!live.exists() || live.length() < since) mark.delete();
        } catch (Throwable t) {
            new File(ctx.getFilesDir(), "node.log.since").delete();
        }
    }

    /**
     * 下载缓存目录：放到外置储存的应用专属目录
     * (/storage/emulated/0/Android/data/com.wempkg.rs.app/files/downloads)，
     * 不占应用私有空间、不需要「所有文件访问」权限，卸载时系统一并清理。
     * 外置储存没挂载时退回 cacheDir。
     */
    public static String downloadDir(Context ctx) {
        File ext = ctx.getExternalFilesDir(null);
        File base = ext != null ? ext : ctx.getCacheDir();
        // 下载缓存里有原始 mp4 等媒体文件：在专属目录根和 downloads 里都放 .nomedia，
        // 防止部分 ROM 的媒体库把这些缓存视频扫进相册/视频列表
        hideFromMediaScanner(base);
        File dir = new File(base, "downloads");
        hideFromMediaScanner(dir);
        return dir.getAbsolutePath();
    }

    private static void hideFromMediaScanner(File dir) {
        try {
            if (!dir.exists()) dir.mkdirs();
            File marker = new File(dir, ".nomedia");
            if (!marker.exists()) marker.createNewFile();
        } catch (Exception e) {
            Log.w(TAG, "write .nomedia failed: " + dir + " (" + e.getMessage() + ")");
        }
    }

    /** 启动前把 downloadDir 写进项目 .cache/settings.json（保留其它已有设置） */
    public static void prepareSettings(Context ctx) throws IOException {
        File cache = new File(projectDir(ctx), ".cache");
        if (!cache.exists() && !cache.mkdirs()) throw new IOException("无法创建 .cache 目录");
        File f = new File(cache, "settings.json");
        AtomicFile af = new AtomicFile(f);
        org.json.JSONObject o = new org.json.JSONObject();
        // openRead 会在 base 缺失但 .bak 还在时先恢复备份；不能直接读 f，
        // 否则上次写盘被中断后会把旧设置当成“没有设置”。
        try (InputStream in = af.openRead()) {
            o = new org.json.JSONObject(readText(in));
        } catch (Exception ignored) { /* 没有旧设置或已损坏：按空设置重建 */ }
        String dir = downloadDir(ctx);
        String json;
        try {
            o.put("downloadDir", dir);
            json = o.toString(2);
        } catch (org.json.JSONException e) {
            throw new IOException("写 settings.json 失败: " + e.getMessage());
        }
        FileOutputStream out = af.startWrite();
        try {
            out.write(json.getBytes(StandardCharsets.UTF_8));
            af.finishWrite(out);
        } catch (Exception e) {
            af.failWrite(out);
            throw new IOException("写 settings.json 失败: " + e.getMessage(), e);
        }
        Log.i(TAG, "download cache dir = " + dir);
        ensureUiToken(cache);
        // 解包完成、进程马上起 Node：确保 net.json 是当前系统代理状态
        SystemProxy.writeNow(ctx);
    }

    /**
     * 界面与本地 Node 的共享口令，用来确认「改输出目录」是 App 发起的。
     * 文件放在应用私有 .cache 下：其它应用读不到，Node 侧有它才启用校验。
     */
    private static void ensureUiToken(File cache) {
        File f = new File(cache, "ui-token");
        try {
            if (f.exists()) {
                String s = readText(f).trim();
                if (s.matches("[0-9a-f]{32}")) return;
            }
        } catch (IOException ignored) { /* 读不出来就重建 */ }
        byte[] b = new byte[16];
        new java.security.SecureRandom().nextBytes(b);
        StringBuilder sb = new StringBuilder(32);
        for (byte x : b) sb.append(String.format("%02x", x));
        try {
            // 临时文件写完落到目标：避免进程被杀留下半截 ui-token，导致 Node 侧整段会话鉴权口径漂移
            File tmp = new File(f.getParentFile(), "ui-token.tmp." + android.os.Process.myPid() + "." + System.nanoTime());
            try (java.io.FileOutputStream w = new java.io.FileOutputStream(tmp, false)) {
                w.write(sb.toString().getBytes("UTF-8"));
                w.getFD().sync();
            }
            // 先在临时文件上收紧权限，再原子改名
            tmp.setReadable(false, false);
            tmp.setReadable(true, true);
            tmp.setWritable(false, false);
            tmp.setWritable(true, true);
            if (!tmp.renameTo(f)) {
                // 目标已存在时某些实现不允许覆盖；只有本来就无效才允许替换（调用前已确认无效）
                //noinspection ResultOfMethodCallIgnored
                f.delete();
                if (!tmp.renameTo(f)) {
                    //noinspection ResultOfMethodCallIgnored
                    tmp.delete();
                    Log.w(TAG, "写 ui-token 失败，输出目录变更将不做来源校验");
                    return;
                }
            }
        } catch (IOException e) {
            Log.w(TAG, "写 ui-token 失败，输出目录变更将不做来源校验", e);
            return;
        }
    }

    /** 读取共享口令；没生成过就返回空串（此时 Node 侧不做校验） */
    public static String uiToken(Context ctx) {
        try {
            String s = readText(new File(new File(projectDir(ctx), ".cache"), "ui-token")).trim();
            return s.matches("[0-9a-f]{32}") ? s : "";
        } catch (Exception e) {
            return "";
        }
    }

    /**
     * 老版本把下载缓存放进了应用私有目录（filesDir/nodejs-project/downloads），
     * 每个条目会留下几百个文件。升级后这些已经用不到了，启动时清掉一次旧缓存。
     */
    public static void cleanLegacyDownloadCache(Context ctx) {
        File old = new File(projectDir(ctx), "downloads");
        if (!old.exists()) return;
        try {
            deleteRecursive(old);
            Log.i(TAG, "legacy download cache removed: " + old.getAbsolutePath());
        } catch (Exception e) {
            Log.w(TAG, "legacy cache clean failed: " + e.getMessage());
        }
    }

    private static void deleteRecursive(File f) {
        File[] children = f.listFiles();
        if (children != null) for (File c : children) deleteRecursive(c);
        //noinspection ResultOfMethodCallIgnored
        f.delete();
    }

    private static String readText(InputStream in) throws IOException {
        StringBuilder sb = new StringBuilder();
        try (java.io.BufferedReader r = new java.io.BufferedReader(
                new java.io.InputStreamReader(in, StandardCharsets.UTF_8))) {
            String line;
            while ((line = r.readLine()) != null) sb.append(line).append('\n');
        }
        return sb.toString();
    }

    private static String readText(File f) throws IOException {
        try (InputStream in = new java.io.FileInputStream(f)) {
            return readText(in);
        }
    }

    /**
     * 确保私有目录里的 JS 工程是最新的。
     *
     * assets 里现在是 `nodejs-project.zip` + `nodejs-build.json`（构建时生成）：
     * - 清单里的 buildId 和 filesDir/.nodejs-stamp 一致 → 什么都不做（平时冷启动零成本）
     * - 不一致（首次安装 / 升级换了内容）→ 清掉运行时目录再按 zip 顺序解包，保留 .cache 与 output
     *
     * 没有清单（例如直接用 Android Studio 编译出展开的 assets 目录）时退回逐文件复制。
     */
    public static void ensureProject(Context ctx) throws IOException {
        synchronized (EXTRACT_LOCK) {
            String want = assetBuildId(ctx);
            String key = want != null ? ("zip:" + want) : ("dir:" + versionCode(ctx));
            String have = readStamp(ctx);
            if (key.equals(have) && new File(scriptPath(ctx)).isFile()) return;

            Log.i(TAG, "prepare project dir: " + key + " (was " + have + ")");
            long t0 = System.currentTimeMillis();
            if (want != null) {
                cleanRuntimeDirs(ctx);
                extractZip(ctx, want);
            } else {
                if (!hasAssetDir(ctx, ASSET_PROJECT)) {
                    throw new IOException("assets 里既没有 " + ASSET_ZIP + "，也没有展开的 " + ASSET_PROJECT);
                }
                copyAssetDir(ctx.getAssets(), ASSET_PROJECT, new File(projectDir(ctx)));
            }
            writeStamp(ctx, key);
            Log.i(TAG, "project dir ready in " + (System.currentTimeMillis() - t0) + "ms");
        }
    }

    /** 启动前预热（用户还在启动页选模式时就把解包跑掉），跟 ensureProject 共用一把锁 */
    public static void prepareInBackground(final Context ctx) {
        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    ensureProject(ctx);
                } catch (Throwable t) {
                    Log.w(TAG, "prepare failed (稍后会重试): " + t.getMessage());
                }
            }
        }, "asset-prepare").start();
    }

    private static String assetBuildId(Context ctx) {
        // 清单和 zip 必须同时存在才走 zip 路径。release 正常两者都有；
        // 但也允许手工替换 assets 时只剩 zip（没有 nodejs-build.json），
        // 这时用 zip 长度 + versionCode 做一个本地指纹，仍然按 zip 解包，
        // 不能因为缺清单就退回不存在的展开目录。
        long zipLen = assetLength(ctx, ASSET_ZIP);
        if (zipLen < 0) {
            Log.i(TAG, "no " + ASSET_ZIP + " in assets, fallback to dir copy");
            return null;
        }
        try (InputStream in = ctx.getAssets().open(ASSET_MANIFEST)) {
            org.json.JSONObject o = new org.json.JSONObject(readAll(in));
            String id = o.optString("buildId", "");
            if (!id.isEmpty()) return id;
        } catch (Exception e) {
            Log.i(TAG, "no usable " + ASSET_MANIFEST + ", use zip fingerprint");
        }
        // 返回值不带 zip: 前缀：ensureProject 会统一拼成 "zip:" + want，
        // 旧实现这里再加 zip: 会让 stamp 变成 zip:zip:...，且与清单 buildId 的键格式不一致。
        return zipLen + ":" + versionCode(ctx);
    }

    /** 返回 assets 文件长度；不存在/不是可直接 mmap 的资源时返回 -1 */
    private static long assetLength(Context ctx, String name) {
        try (android.content.res.AssetFileDescriptor fd = ctx.getAssets().openFd(name)) {
            return fd.getLength();
        } catch (Exception e) {
            try (InputStream in = ctx.getAssets().open(name)) {
                long n = 0;
                byte[] buf = new byte[8192];
                int r;
                while ((r = in.read(buf)) > 0) n += r;
                return n;
            } catch (Exception ignored) {
                return -1;
            }
        }
    }

    private static boolean hasAssetDir(Context ctx, String name) {
        try {
            String[] list = ctx.getAssets().list(name);
            return list != null && list.length > 0;
        } catch (Exception e) {
            return false;
        }
    }

    private static long versionCode(Context ctx) {
        try {
            android.content.pm.PackageInfo pi = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            return android.os.Build.VERSION.SDK_INT >= 28 ? pi.getLongVersionCode() : pi.versionCode;
        } catch (Exception e) {
            return 0;
        }
    }

    private static String readStamp(Context ctx) {
        File f = new File(ctx.getFilesDir(), STAMP_FILE);
        if (!f.exists()) return "";
        try {
            return readAll(new java.io.FileInputStream(f)).trim();
        } catch (Exception e) {
            return "";
        }
    }

    private static void writeStamp(Context ctx, String key) {
        File f = new File(ctx.getFilesDir(), STAMP_FILE);
        File tmp = new File(f.getAbsolutePath() + ".tmp");
        try (java.io.FileOutputStream out = new java.io.FileOutputStream(tmp)) {
            out.write(key.getBytes("UTF-8"));
        } catch (Exception e) {
            Log.w(TAG, "write stamp failed: " + e.getMessage());
            return;
        }
        if (!tmp.renameTo(f)) {
            //noinspection ResultOfMethodCallIgnored
            f.delete();
            //noinspection ResultOfMethodCallIgnored
            tmp.renameTo(f);
        }
    }

    private static String readAll(InputStream in) throws IOException {
        StringBuilder sb = new StringBuilder();
        try (java.io.BufferedReader r = new java.io.BufferedReader(
                new java.io.InputStreamReader(in, "UTF-8"))) {
            String line;
            while ((line = r.readLine()) != null) sb.append(line).append('\n');
        }
        return sb.toString();
    }

    /** 只清运行时目录，.cache（登录凭据 / 设置 / 续转断点）与 output 必须保留 */
    private static void cleanRuntimeDirs(Context ctx) {
        File root = new File(projectDir(ctx));
        File[] children = root.listFiles();
        if (children == null) return;
        for (java.io.File child : children) {
            String name = child.getName();
            if (name.equals(".cache") || name.equals("output") || name.equals("downloads")) continue;
            try {
                deleteRecursive(child);
            } catch (Exception e) {
                Log.w(TAG, "clean " + name + " failed: " + e.getMessage());
            }
        }
    }

    /** 按 zip 顺序解包：3478 次 asset open 变成 1 次 + 顺序读 */
    private static void extractZip(Context ctx, String buildId) throws IOException {
        File dest = new File(projectDir(ctx));
        if (!dest.exists() && !dest.mkdirs()) throw new IOException("mkdirs failed: " + dest);
        byte[] buf = new byte[65536];
        int count = 0;
        try (java.util.zip.ZipInputStream zin = new java.util.zip.ZipInputStream(ctx.getAssets().open(ASSET_ZIP))) {
            java.util.zip.ZipEntry e;
            while ((e = zin.getNextEntry()) != null) {
                String name = e.getName();
                File out = new File(dest, name);
                // 防御 zip-slip：条目必须落在 dest 目录内（带分隔符比较，避免 prefix 兄弟目录被误放行）
                String destRoot = dest.getCanonicalPath() + File.separator;
                if (!out.getCanonicalPath().startsWith(destRoot)) {
                    throw new IOException("非法的 zip 条目: " + name);
                }
                if (e.isDirectory()) {
                    //noinspection ResultOfMethodCallIgnored
                    out.mkdirs();
                    continue;
                }
                File parent = out.getParentFile();
                if (parent != null && !parent.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    parent.mkdirs();
                }
                try (OutputStream fo = new FileOutputStream(out)) {
                    int n;
                    while ((n = zin.read(buf)) != -1) fo.write(buf, 0, n);
                }
                count++;
            }
        }
        Log.i(TAG, "extracted " + count + " files from " + ASSET_ZIP + " (" + buildId + ")");
    }

    public static void extractAssets(Context ctx) throws IOException {
        ensureProject(ctx);
    }

    private static void copyAssetDir(AssetManager am, String path, File dest) throws IOException {
        String[] children = am.list(path);
        if (children == null || children.length == 0) {
            File parent = dest.getParentFile();
            if (parent != null) parent.mkdirs();
            try (InputStream in = am.open(path); OutputStream out = new FileOutputStream(dest)) {
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
            }
        } else {
            if (!dest.exists() && !dest.mkdirs()) throw new IOException("mkdirs failed: " + dest);
            for (String c : children) copyAssetDir(am, path + "/" + c, new File(dest, c));
        }
    }

    /**
     * 同步 .cache/verbose-on：Node 侧据此决定要不要打采样日志（见 src/diag.js）。
     *
     * 规则和 App 侧的日志分级一致（WempkgApp.onCreate 里的 verbose）：
     *   debug / beta 包 → 始终开（我们靠这些日志定位发热、卡顿、TLS 断连）
     *   正式版         → 只有用户开了诊断模式（files/.diag）才开
     * 只是建/删一个空文件；建不出来就算了，Node 侧会当成「关」。
     */
    private static void syncVerboseFlag(Context ctx) {
        try {
            boolean verbose = BuildConfig.DEBUG || BuildConfig.VERSION_NAME.contains("beta")
                    || new File(ctx.getFilesDir(), ".diag").exists();
            File cache = new File(projectDir(ctx), ".cache");
            File flag = new File(cache, "verbose-on");
            if (verbose) {
                if (!cache.exists()) cache.mkdirs();
                if (!flag.exists()) flag.createNewFile();
            } else if (flag.exists()) {
                flag.delete();
            }
        } catch (Throwable t) {
            Log.w(TAG, "verbose-on 标记写入失败（Node 侧按关闭处理）：" + t);
        }
    }

    /** 用户是否开着日志采集（默认开） */
    static boolean capturesLogs(Context ctx) {
        try {
            // 与 WempkgApp/设置页共用同一份偏好（键名见 WempkgApp.PREFS / KEY_LOG_CAPTURE）
            return ctx.getSharedPreferences("diag_prefs", Context.MODE_PRIVATE)
                    .getBoolean("logCapture", true);
        } catch (Throwable t) {
            return true;
        }
    }

    /**
     * 把「关采集」标记同步到 Node 侧（.cache/logcap-off）。
     *
     * 为什么用文件：node 是预编译的 libnode，JNI 签名不能加参数；diag 开关也是这套做法。
     * Node 每 5 秒复查一次，所以在设置页里切换不用重启服务。
     */
    static void syncLogCapFlag(Context ctx) {
        try {
            File flag = new File(projectDir(ctx), ".cache/logcap-off");
            if (capturesLogs(ctx)) {
                if (flag.exists()) flag.delete();
                return;
            }
            File dir = flag.getParentFile();
            if (dir != null && !dir.exists()) dir.mkdirs();
            if (!flag.exists()) flag.createNewFile();
        } catch (Throwable t) {
            Log.w(TAG, "logcap-off 标记写入失败（Node 侧按「采集开」处理）：" + t);
        }
    }

    public static void start(final Context ctx) {
        // libnode 的 node::Start 只能调一次：重复调用会直接把进程带走
        if (!STARTED.compareAndSet(false, true)) {
            Log.i(TAG, "node already started, skip");
            return;
        }
        new Thread(new Runnable() {
            @Override
            public void run() {
                boolean nativeEntered = false;
                try {
                    // 必须在建线程的这个线程上 load，再调 startNode：
                    // libnode 的回调/线程归属按加载它的线程算，跨线程 load 后再进来容易踩见不到符号的坑
                    long t = android.os.SystemClock.elapsedRealtime();
                    ensureNativeLoaded();
                    BootTrace.mark("loadLibrary 完成（node-main 线程，耗时 "
                            + (android.os.SystemClock.elapsedRealtime() - t) + "ms）");
                    ensureProject(ctx);
                    rotateNodeLog(ctx);
                    // node.log 是追加打开（shim 里 fopen "a"），重启不会截断，"清空点"依然有效；
                    // 只有文件比清空点还短（被手动截过、或刚轮转过）时才作废
                    dropStaleSince(ctx);
                    BootTrace.mark("资源解包/校验完成");
                    cleanLegacyDownloadCache(ctx);
                    prepareSettings(ctx);
                    // Node 侧的采样日志（线程级 CPU / 解码统计 / CDN 直连对端）默认只在诊断模式打，
                    // 正式版保持安静。beta 与 debug 包一直要这些日志，用 verbose-on 标记它们。
                    syncVerboseFlag(ctx);
                    // 采集关掉时 Node 只留 error：标记要在 node::Start 之前摆好
                    syncLogCapFlag(ctx);
                    String dir = projectDir(ctx);
                    // HOME 放私有 files 目录（cacheDir 会被「清除缓存」清掉）
                    File home = new File(ctx.getFilesDir(), "home");
                    if (!home.exists()) home.mkdirs();
                    // 公共下载目录由系统给：不要写死 /storage/emulated/0（分身/工作资料会是别的 userId）
                    String publicDownloads = null;
                    try {
                        publicDownloads = android.os.Environment
                                .getExternalStoragePublicDirectory(android.os.Environment.DIRECTORY_DOWNLOADS)
                                .getAbsolutePath();
                    } catch (Throwable ignored) { }
                    Log.i(TAG, "starting node, project=" + dir + ", home=" + home.getAbsolutePath()
                            + ", download=" + publicDownloads);
                    // 注意：必须带 serve 子命令，否则 CLI 只打印用法后退出
                    nativeEntered = true;
                    Logx.INSTANCE.event("node", "启动服务 port=" + AppPorts.WEB + " dir=" + dir
                            + " download=" + publicDownloads);
                    BootTrace.mark("即将进入 node::Start");
                    // 端口走 CLI 参数，不改 JNI 签名：libwempkg-node.so 是预编译产物，
                    // CI 不会重编，给 startNode 加参数只会静默丢掉、端口还是回到 3090。
                    // ui-token 存在才开本机鉴权：写失败时宁可这次不启用，也不让界面连不上。
                    String[] argv = {
                        "node", scriptPath(ctx), "serve",
                        "--port", String.valueOf(AppPorts.WEB),
                        "--hub-port", String.valueOf(AppPorts.HUB)
                    };
                    if (!uiToken(ctx).isEmpty()) {
                        String[] withAuth = java.util.Arrays.copyOf(argv, argv.length + 1);
                        withAuth[argv.length] = "--ui-auth";
                        argv = withAuth;
                    }
                    startNode(argv,
                              dir + ":" + dir + "/node_modules",
                              ctx.getCacheDir().getAbsolutePath(),
                              home.getAbsolutePath(),
                              logFile(ctx).getAbsolutePath(),
                              ctx.getApplicationInfo().nativeLibraryDir,
                              publicDownloads);
                    // 走到这里说明 node::Start 返回了：正常退出（用户点退出）或服务自己崩了，
                    // 这是区分「App 白屏」和「用户主动关」的唯一线索
                    Logx.INSTANCE.event("node", "node::Start 已返回（进程即将结束或服务已停止）");
                } catch (Throwable t) {
                    // 解包/写设置等 Java 阶段失败还没进 native，允许下次重试；
                    // 一旦进了 node::Start 就不能再启动第二次，保持 STARTED=true
                    if (!nativeEntered) STARTED.set(false);
                    Logx.INSTANCE.e("node", nativeEntered ? "node 启动流程异常退出（已进 native）" : "node 启动失败（Java 阶段），允许重试", t);
                    Log.e(TAG, "node start failed", t);
                }
            }
        }, "node-main").start();
    }

    /**
     * 退出应用：先让本地 Node 服务自杀（POST /api/shutdown），再干掉本进程。
     * libnode 跑在本进程的 native 线程里，没法从 Java 侧 join/stop，
     * 只有让进程整体结束才能真正释放端口和内存。
     */
    public static void shutdownAndExit(final Context ctx, final int port) {
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    java.net.HttpURLConnection c = (java.net.HttpURLConnection)
                        new java.net.URL("http://127.0.0.1:" + port + "/api/shutdown").openConnection();
                    c.setRequestMethod("POST");
                    c.setConnectTimeout(1200);
                    c.setReadTimeout(1200);
                    // 本机接口开了 ui-auth 后，退出也要带口令；没开时服务端不校验
                    String ui = uiToken(ctx);
                    if (!ui.isEmpty()) c.setRequestProperty("X-Wempkg-Ui", ui);
                    c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                    c.setDoOutput(true);
                    c.getOutputStream().write("{}".getBytes("UTF-8"));
                    c.getResponseCode();
                    c.disconnect();
                    Log.i(TAG, "shutdown request sent");
                } catch (Throwable t) {
                    Log.i(TAG, "shutdown request failed (可能没起服务): " + t.getMessage());
                }
                try { Thread.sleep(400); } catch (InterruptedException ignored) { }
                android.os.Process.killProcess(android.os.Process.myPid());
                System.exit(0);
            }
        }, "node-exit").start();
    }
}
