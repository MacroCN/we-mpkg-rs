package com.wempkg.app;

import android.content.ActivityNotFoundException;
import androidx.activity.ComponentActivity;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Bundle;
import android.os.Environment;
import android.provider.DocumentsContract;
import android.provider.OpenableColumns;
import android.provider.Settings;
import android.view.View;
import android.widget.TextView;

import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.UUID;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.json.JSONObject;

public class MainActivity extends ComponentActivity {

    private static final int PORT = AppPorts.WEB;
    private static final int PING_DOWN = 0;
    private static final int PING_OK = 1;
    private static final int PING_OCCUPIED = 2;
    private static final int REQ_PICK_TREE = 7001;
    private static final int REQ_PICK_MPKG = 7002;
    private static final int REQ_PICK_REPLACE = 7003;
    private static final int REQ_PICK_IMPORT_FOLDER = 7004;
    private static final int REQ_PICK_SUBS_BACKUP = 7005;
    private static final int MAX_FOLDER_ZIP_ENTRIES = 50000;
    private static final long MAX_SUBS_BACKUP_BYTES = 16L * 1024 * 1024;
    private static final String STATE_PENDING_REPLACE = "pending_replace_entry";
    private static final long MAX_STAGED_BYTES = 3L * 1024 * 1024 * 1024;
    private String pendingReplaceEntry = null;
    private static final String TAG = "wempkg";

    /** Compose 界面容器（GlassHost 创建后挂到 R.id.root 上） */
    private View glass;
    private String glassUrl;
    /** Compose 界面的宿主容器，布局里就是根节点 */
    private android.view.ViewGroup rootView;

    /** 只有用户明确点「退出」才关掉本地 Node；返回/退到后台都保留 */
    private boolean quitRequested = false;

    /** 原生启动动画遮罩：冷启动盖住整屏，服务就绪后淡出 */
    private View splashView;
    private long splashShownAt = 0;

    /** 原生 Toast/分享面板的文案跟随设置页里的界面语言。 */
    private String uiText(String zh, String en) {
        return "en".equals(com.wempkg.app.ui.UiPrefs.INSTANCE.lang(this)) ? en : zh;
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (savedInstanceState != null) {
            pendingReplaceEntry = savedInstanceState.getString(STATE_PENDING_REPLACE);
        }
        BootTrace.init(this);
        BootTrace.mark("onCreate 开始");
        // 图片加载器先装好：工坊预览是 GIF/动态 WebP，默认解码器会黑屏
        com.wempkg.app.ui.ImageLoaderSetup.install(this);
        BootTrace.mark("Coil 安装完成");
        // 尽早把 Node 拉起来：UI 还在 inflate 的时候后台已经在解包资源、起服务，
        // 比等 onCreate 末尾再拉能早 1~2 秒连上。
        // loadLibrary 已经挪进 node-main 线程，这里只剩一次方法调用 + 起线程。
        // 远程电脑模式已移除：始终启动本机 Node
        try {
            NodeRunner.start(getApplicationContext());
            BootTrace.mark("已请求启动 Node（loadLibrary 在 node 线程里做）");
        } catch (Throwable ignored) { /* 后面还会再拉一次 */ }
        // 清理旧版本远程模式遗留的配置
        getPreferences(MODE_PRIVATE).edit().remove("mode").remove("remote").remove("remoteToken").apply();
        // 启动窗口底色沿用上次网页实际用的主题：主题固定成 Light，靠资源没法自动跟系统，
        // 用 SharedPreferences 记住网页报上来的明暗，冷启动就不会闪一下反色。
        String uiMode = getSharedPreferences("ui_prefs", MODE_PRIVATE).getString("theme", "auto");
        boolean sysNight = (getResources().getConfiguration().uiMode
                & android.content.res.Configuration.UI_MODE_NIGHT_MASK)
                == android.content.res.Configuration.UI_MODE_NIGHT_YES;
        boolean lastDark = "dark".equals(uiMode) || ("light".equals(uiMode) ? false : sysNight);
        int winBg = lastDark ? 0xFF0B0B0D : 0xFFF4F5F7;
        getWindow().setBackgroundDrawable(new android.graphics.drawable.ColorDrawable(winBg));
        setContentView(R.layout.activity_main);
        BootTrace.mark("setContentView 完成");

        // 沉浸式状态栏：透明底 + 浅色图标。ROM 默认主题经常给状态栏刷白色，
        // 这里显式清掉浅色图标标记，让状态栏跟着深色页面走
        android.view.Window win = getWindow();
        win.setStatusBarColor(android.graphics.Color.TRANSPARENT);
        win.setNavigationBarColor(android.graphics.Color.TRANSPARENT);
        if (android.os.Build.VERSION.SDK_INT >= 30) {
            win.setDecorFitsSystemWindows(false);
            android.view.WindowInsetsController c = win.getInsetsController();
            if (c != null) {
                c.setSystemBarsAppearance(0,
                        android.view.WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                                | android.view.WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS);
            }
        } else {
            win.getDecorView().setSystemUiVisibility(0);
        }
        requestNotifPermission();
        // 进页面就开始准备 JS 工程（首次/升级要解包 zip），等用户点「本地模式」时通常已经就绪
        NodeRunner.prepareInBackground(getApplicationContext());
        // 系统代理/VPN 状态同步给 Node（不写死端口：VPN 走系统路由，系统代理读 LinkProperties）
        SystemProxy.watch(getApplicationContext());

        showNativeSplash(lastDark);

        rootView = findViewById(R.id.root);
        // 3.2：界面全部由 Compose 绘制，启动页 / 首启向导 / 网页兜底都已移除，
        // 模式、凭据、输出目录、文件授权都在 Compose 设置页里完成。

        // 3.2：没有 WebView 了，网页兜底链路整体移除；下面只剩返回键注册与 Compose 挂载。
        // targetSdk 36 默认启用预测性返回，onBackPressed 不再被调用，必须注册 OnBackInvokedCallback，
        // 否则返回键会直接交给系统 finish 掉 Activity（页面内返回失效）
        if (android.os.Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                    new android.window.OnBackInvokedCallback() {
                        @Override public void onBackInvoked() { handleBack(); }
                    });
        }


        // Compose 界面通过 NativeHost 调原生能力（导入壁纸引擎/打开成品/选目录/回启动页）
        com.wempkg.app.ui.Native.install(new com.wempkg.app.ui.NativeHost() {
            @Override public String openMpkg(String path) {
                if (path == null || path.trim().isEmpty()) return uiText("✘ 没有拿到 mpkg 路径", "✘ No mpkg path");
                File f = new File(path.trim());
                if (!MpkgProvider.isAllowedFile(MainActivity.this, f)) {
                    return uiText("✘ 只允许导入输出目录里的 .mpkg", "✘ Only .mpkg files in the output folder can be imported");
                }
                return sendToWallpaperEngine(f.getAbsolutePath());
            }

            @Override public String openFile(String path) {
                if (path == null || path.trim().isEmpty()) return uiText("✘ 没有拿到文件路径", "✘ No file path");
                File f = new File(path.trim());
                if (!MpkgProvider.isAllowedExportFile(MainActivity.this, f)) {
                    return uiText("✘ 只允许打开输出目录里的文件", "✘ Only files in the output folder can be opened");
                }
                try {
                    Uri uri = MpkgProvider.uriFor(f);
                    Intent it = new Intent(Intent.ACTION_VIEW);
                    it.setDataAndType(uri, MpkgProvider.mimeOf(f.getName()));
                    it.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(it);
                    return uiText("已请求系统打开：", "Opening with system app: ") + f.getName();
                } catch (ActivityNotFoundException e) {
                    // 没有能直接打开的应用：退回分享面板让用户自己选
                    try {
                        Uri uri = MpkgProvider.uriFor(f);
                        Intent send = new Intent(Intent.ACTION_SEND);
                        send.setType(MpkgProvider.mimeOf(f.getName()));
                        send.putExtra(Intent.EXTRA_STREAM, uri);
                        send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        Intent chooser = Intent.createChooser(send, getString(R.string.app_name) + " · " + f.getName());
                        chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        startActivity(chooser);
                        return uiText("已打开分享面板（" + f.getName() + "）", "Share sheet opened (" + f.getName() + ")");
                    } catch (Exception e2) {
                        return uiText("✘ 打开失败: ", "✘ Failed to open: ") + e2.getMessage();
                    }
                } catch (Exception e) {
                    return uiText("✘ 打开失败: ", "✘ Failed to open: ") + e.getMessage();
                }
            }

            @Override public void pickFolder() {
                runOnUiThread(new Runnable() {
                    @Override public void run() { openTreePicker(); }
                });
            }

            @Override public void pickMpkgFile() {
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        pendingReplaceEntry = null;
                        openFilePicker(REQ_PICK_MPKG);
                    }
                });
            }

            @Override public void pickImportFolder() {
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        pendingReplaceEntry = null;
                        openImportFolderPicker();
                    }
                });
            }

            @Override public void pickSubsBackupFile() {
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        pendingReplaceEntry = null;
                        openSubsBackupPicker();
                    }
                });
            }

            @Override public void pickReplacementFile(final String entry) {
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        pendingReplaceEntry = entry;
                        openFilePicker(REQ_PICK_REPLACE);
                    }
                });
            }

            @Override public void quitApp() {
                runOnUiThread(new Runnable() {
                    @Override public void run() { MainActivity.this.quitApp(); }
                });
            }

            @Override public void startLocal() {
                runOnUiThread(new Runnable() {
                    @Override public void run() { MainActivity.this.startLocal(); }
                });
            }

            @Override public boolean hasLocalNetworkPermission() {
                return MainActivity.this.hasLocalNetworkPermission();
            }

            @Override public void requestLocalNetworkPermission() {
                runOnUiThread(new Runnable() {
                    @Override public void run() { MainActivity.this.requestLocalNetworkPermission(); }
                });
            }

            @Override public boolean allFilesAccess() {
                return android.os.Build.VERSION.SDK_INT < 30 || Environment.isExternalStorageManager();
            }

            @Override public void requestAllFiles() {
                runOnUiThread(new Runnable() {
                    @Override public void run() { requestStorage(); }
                });
            }

            @Override public boolean diagMode() {
                return new File(getFilesDir(), ".diag").exists();
            }

            @Override public String setDiagMode(boolean on) {
                try {
                    File flag = new File(getFilesDir(), ".diag");
                    // Node 侧网络 trace 靠这个文件判断，路径要和 config.CACHE_DIR 对上
                    File nodeFlag = new File(NodeRunner.projectDir(MainActivity.this), ".cache/diag-on");
                    if (on) {
                        if (!flag.exists()) flag.createNewFile();
                        // 刷新时间戳：诊断模式按「最后一次开启」起算 24 小时
                        flag.setLastModified(System.currentTimeMillis());
                        File parent = nodeFlag.getParentFile();
                        if (parent != null && !parent.exists()) parent.mkdirs();
                        if (!nodeFlag.exists()) nodeFlag.createNewFile();
                        Logx.INSTANCE.setVerbose(true);
                        // 采集被关掉时不采样：性能采样属于「非必要采集」
                        if (Logx.INSTANCE.getCapture()) PerfSampler.INSTANCE.start(MainActivity.this);
                        Logx.INSTANCE.i("diag", "诊断模式开启");
                        return uiText("✔ 诊断模式已开启（网络与性能记录立即生效）", "✔ Diagnostics enabled (network and performance tracing active)");
                    }
                    flag.delete();
                    nodeFlag.delete();
                    Logx.INSTANCE.i("diag", "诊断模式关闭");
                    PerfSampler.INSTANCE.stop();
                    Logx.INSTANCE.setVerbose(false);
                    return uiText("✔ 诊断模式已关闭", "✔ Diagnostics disabled");
                } catch (Throwable t) {
                    Logx.INSTANCE.e("diag", "切换诊断模式失败", t);
                    return uiText("✘ 切换失败：", "✘ Failed to toggle: ") + t.getMessage();
                }
            }

            @Override public boolean logCapture() {
                return NodeRunner.capturesLogs(MainActivity.this);
            }

            @Override public String setLogCapture(boolean on) {
                try {
                    getSharedPreferences("diag_prefs", MODE_PRIVATE).edit()
                            .putBoolean("logCapture", on).apply();
                    Logx.INSTANCE.setCapture(on);
                    // 关采集就别采样、别再记 info：性能采样与网络 trace 都属于「非必要采集」。
                    // 顺手把深度诊断一起收掉：它的开关文件留着，下次打开采集（或下次冷启动）
                    // 就会悄悄复活，用户会觉得「明明关过」
                    if (!on) {
                        Logx.INSTANCE.setVerbose(false);
                        PerfSampler.INSTANCE.stop();
                        new File(getFilesDir(), ".diag").delete();
                        new File(NodeRunner.projectDir(MainActivity.this), ".cache/diag-on").delete();
                    }
                    NodeRunner.syncLogCapFlag(MainActivity.this);
                    Logx.INSTANCE.event("logcap", on ? "日志采集已开启" : "日志采集已关闭");
                    return on
                            ? uiText("✔ 日志采集已开启（记录运行日志，便于排查问题）", "✔ Log capture enabled (records runtime logs for diagnostics)")
                            : uiText("✔ 日志采集已关闭（只保留错误与崩溃记录）", "✔ Log capture disabled (only errors and crashes are kept)");
                } catch (Throwable t) {
                    Logx.INSTANCE.e("logcap", "切换日志采集失败", t);
                    return uiText("✘ 切换失败：", "✘ Failed to toggle: ") + t.getMessage();
                }
            }

            @Override public String exportDiagnostics() {
                final android.content.Context appCtx = getApplicationContext();
                new Thread(new Runnable() {
                    @Override public void run() {
                        // 诊断打包会读日志/设备信息，属于「检测」类持续工作：期间保活，结束立刻释放
                        String lease = KeepAliveService.hold(appCtx, "diag-export");
                        try {
                            final File zip = DiagExport.INSTANCE.build(MainActivity.this);
                            runOnUiThread(new Runnable() {
                                @Override public void run() { shareDiag(zip); }
                            });
                        } catch (final Throwable t) {
                            Logx.INSTANCE.e("diag", "打包诊断包失败", t);
                            runOnUiThread(new Runnable() {
                                @Override public void run() {
                                    android.widget.Toast.makeText(MainActivity.this,
                                            uiText("导出失败：", "Export failed: ") + t.getMessage(), android.widget.Toast.LENGTH_LONG).show();
                                }
                            });
                        } finally {
                            KeepAliveService.release(lease);
                        }
                    }
                }, "diag-export").start();
                return uiText("正在打包日志…", "Packing logs…");
            }

            @Override public String logStats() {
                try {
                    long total = 0;
                    File[] logs = new File(getFilesDir(), "logs").listFiles();
                    if (logs != null) for (File f : logs) total += f.length();
                    // node.log 只算「清空点之后」的部分：它由 Node 持着 fd，清空时是截断而非删除，
                    // 真截断失败时会退化成偏移法——两种情况都要让界面上的数字跟着清零
                    total += DiagExport.INSTANCE.nodeLogBytes(MainActivity.this);
                    File[] root = getFilesDir().listFiles();
                    if (root != null) for (File f : root) {
                        // 轮转出来的 node.log.1/.2/.3 是真占用，单独计（清空时会被删掉）
                        if (f.getName().matches("node\\.log\\.\\d+")) total += f.length();
                    }
                    return String.format(java.util.Locale.US, "%.1f MB", total / 1048576.0);
                } catch (Throwable t) {
                    return "—";
                }
            }

            @Override public String clearLogs() {
                try {
                    DiagExport.INSTANCE.clearLogs(MainActivity.this);
                    return uiText("✔ 日志已清空", "✔ Logs cleared");
                } catch (Throwable t) {
                    return uiText("✘ 清空失败：", "✘ Failed to clear: ") + t.getMessage();
                }
            }
        });

        // 界面固定连接本机 Node；凭据、输出目录、更新通道都在 Compose 设置页里改。
        showGlass("http://127.0.0.1:" + PORT + "/");
        startLocal();
    }

    /** 诊断包分享：必须带 ClipData，否则部分接收方拿不到临时读权限 */
    private void shareDiag(File zip) {
        try {
            Uri uri = DiagProvider.uriFor(zip);
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType("application/zip");
            send.putExtra(Intent.EXTRA_STREAM, uri);
            send.putExtra(Intent.EXTRA_SUBJECT, uiText("we-mpkg-rs 诊断包", "we-mpkg-rs diagnostics"));
            send.setClipData(android.content.ClipData.newRawUri("diag", uri));
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            Intent chooser = Intent.createChooser(send, uiText("导出诊断包", "Export diagnostics"));
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivity(chooser);
        } catch (Throwable t) {
            Logx.INSTANCE.e("diag", "拉起分享失败", t);
            android.widget.Toast.makeText(this, uiText("分享失败：", "Share failed: ") + t.getMessage(),
                    android.widget.Toast.LENGTH_LONG).show();
        }
    }

    private void startLocal() {
        BootTrace.mark("startLocal 开始（本地模式）");
        // 服务已经在跑就不要再起一次：libnode 只能 Start 一遍，重复调用会让进程直接退出
        int existing = pingLocal(1000);
        if (existing == PING_OK) {
            // Node 已在跑（例如 Activity 重建）：只在确实有任务时补拉保活前台服务
            KeepAliveService.syncNode(getApplicationContext());
            scheduleNearKeepAliveSync();
            showGlass("http://127.0.0.1:" + PORT + "/");
            return;
        }
        if (existing == PING_OCCUPIED) {
            status("本地端口 " + PORT + " 已被其它程序占用（/api/ping 身份校验失败）。"
                    + "可能是旧版服务或同机其它 App，请重启手机后再试。");
            return;
        }
        status("正在启动本地 Node…（首次安装要解压资源，之后秒开）");
        // 不再一启动就常驻前台服务：等 Node 就绪后按 /api/activity 判断是否真有任务在跑
        NodeRunner.start(getApplicationContext());
        new Thread(new Runnable() {
            @Override
            public void run() {
                // 100ms 探一次：Node 的 listen 一般落在两次探测之间，500ms 一次等于平均白等 250ms。
                // 窗口还是 45 秒（450 × 100ms），超时行为不变；连续身份校验失败则提前报端口占用。
                int occupied = 0;
                for (int i = 0; i < 450; i++) {
                    int r = pingLocal(300);
                    if (r == PING_OK) {
                        BootTrace.mark("Node 端口可连（第 " + i + " 次探测）");
                        KeepAliveService.syncNode(getApplicationContext());
                        scheduleNearKeepAliveSync();
                        showGlass("http://127.0.0.1:" + PORT + "/");
                        return;
                    }
                    if (r == PING_OCCUPIED) {
                        occupied++;
                        if (occupied >= 10) {
                            status("本地端口 " + PORT + " 已被其它程序占用（/api/ping 身份校验失败）。"
                                    + "请重启手机，或检查是否有旧版服务仍在运行。\n最近日志:\n" + tailLog());
                            return;
                        }
                    } else {
                        occupied = 0;
                    }
                    try { Thread.sleep(100); } catch (InterruptedException ignored) { }
                }
                status("本地服务没起来（" + PORT + " 一直没监听）。最近日志:\n" + tailLog());
            }
        }, "port-probe").start();
    }

    /** 附近配对服务在 Node 就绪后异步启动，延迟补一次活跃检查，确保已配对设备的后台待接收保活能拉起。 */
    private void scheduleNearKeepAliveSync() {
        new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(new Runnable() {
            @Override
            public void run() {
                KeepAliveService.syncNode(getApplicationContext());
            }
        }, 1500);
    }

    /** 申请「所有文件访问」，让下载目录能设到 /storage/emulated/0/Download 这类位置 */
    private void requestStorage() {
        if (android.os.Build.VERSION.SDK_INT < 30) { // R
            status("当前系统版本无需单独授权，直接改下载目录即可");
            return;
        }
        if (Environment.isExternalStorageManager()) {
            status("✔ 已拥有全部文件访问权限，可在设置里改下载目录");
            return;
        }
        // HyperOS / MIUI 上带 package 的 MANAGE_ALL_FILES_ACCESS_PERMISSION 往往没有 Activity，
        // 逐个降级：应用级授权页 → 通用「所有文件访问」页 → 本应用详情页
        String[] actions = {
            Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
            Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION,
        };
        for (String action : actions) {
            try {
                Intent it = new Intent(action);
                if (Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION.equals(action)) {
                    it.setData(Uri.parse("package:" + getPackageName()));
                }
                if (it.resolveActivity(getPackageManager()) == null) continue;
                startActivity(it);
                status("已打开授权页：允许「所有文件访问」后返回，再在设置里改下载目录");
                return;
            } catch (Exception ignored) { /* 试下一个 */ }
        }
        // 兜底：直接进本应用的应用详情页
        try {
            Intent it = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
            it.setData(Uri.parse("package:" + getPackageName()));
            startActivity(it);
            status("本机没有「所有文件访问」授权页，已打开应用详情：请在「权限」里手动开启存储权限");
        } catch (ActivityNotFoundException e) {
            status("✘ 打开授权页失败: " + e.getMessage());
        }
    }

    /** 系统目录选择器（SAF）：选完把 tree URI 还原成真实路径回填网页 */
    private void openTreePicker() {
        try {
            Intent it = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
            it.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                    | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
            startActivityForResult(it, REQ_PICK_TREE);
        } catch (Exception e) {
            status("✘ 打开目录选择器失败: " + e.getMessage());
        }
    }

    /** 系统文件选择器（SAF）：选 .mpkg / .pkg / 原格式 .zip / 本地视频导入或替换媒体时用，选完拷到 Node 暂存目录再回传界面 */
    private void openFilePicker(int req) {
        try {
            Intent it = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            it.addCategory(Intent.CATEGORY_OPENABLE);
            it.setType("*/*");
            it.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivityForResult(it, req);
        } catch (Exception e) {
            notifyPick(req, req == REQ_PICK_REPLACE ? pendingReplaceEntry : null, null,
                    uiText("打不开系统文件选择器：", "Cannot open system file picker: ") + e.getMessage());
            pendingReplaceEntry = null;
        }
    }

    /** 系统目录选择器（SAF）：选已解包的场景/视频文件夹，后台压成暂存 zip 后复用导入流程 */
    private void openImportFolderPicker() {
        try {
            Intent it = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
            it.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivityForResult(it, REQ_PICK_IMPORT_FOLDER);
        } catch (Exception e) {
            notifyPick(REQ_PICK_IMPORT_FOLDER, null, null,
                    uiText("打不开系统文件夹选择器：", "Cannot open system folder picker: ") + e.getMessage());
        }
    }

    /** 系统文件选择器（SAF）：选订阅 JSON 备份，拷到暂存目录后由订阅页提交服务端导入 */
    private void openSubsBackupPicker() {
        try {
            Intent it = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            it.addCategory(Intent.CATEGORY_OPENABLE);
            it.setType("*/*");
            it.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivityForResult(it, REQ_PICK_SUBS_BACKUP);
        } catch (Exception e) {
            notifySubsBackupPick(null, uiText("打不开系统文件选择器：", "Cannot open system file picker: ") + e.getMessage());
        }
    }

    private void notifySubsBackupPick(final String path, final String error) {
        final String e = error == null ? null : error;
        runOnUiThread(new Runnable() {
            @Override public void run() {
                com.wempkg.app.ui.Native.notifySubsBackupPick(path, e);
            }
        });
    }

    private void notifyPick(int req, final String entry, final String path, final String error) {
        final String e = error == null ? null : error;
        runOnUiThread(new Runnable() {
            @Override public void run() {
                if (req == REQ_PICK_REPLACE) {
                    com.wempkg.app.ui.Native.notifyReplacePick(entry == null ? "" : entry, path, e);
                } else {
                    com.wempkg.app.ui.Native.notifyMpkgImport(path, e);
                }
            }
        });
    }

    private String queryDisplayName(Uri uri) {
        Cursor c = null;
        try {
            c = getContentResolver().query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null);
            if (c != null && c.moveToFirst()) {
                int idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0) {
                    String n = c.getString(idx);
                    if (n != null && !n.trim().isEmpty()) return n.trim();
                }
            }
        } catch (Exception ignored) { } finally {
            if (c != null) try { c.close(); } catch (Exception ignored) { }
        }
        String last = uri.getLastPathSegment();
        return last == null ? "" : last;
    }

    private static int utf8Bytes(String s) {
        return s.getBytes(StandardCharsets.UTF_8).length;
    }

    /** 按 UTF-8 字节截断，按码点迭代，避免截断 emoji 等代理对 */
    private static String takeUtf8Bytes(String s, int maxBytes) {
        StringBuilder out = new StringBuilder();
        int used = 0;
        for (int i = 0; i < s.length(); ) {
            int cp = s.codePointAt(i);
            int n = Character.charCount(cp);
            String ch = new String(Character.toChars(cp));
            int bytes = utf8Bytes(ch);
            if (used + bytes > maxBytes) break;
            out.append(ch);
            used += bytes;
            i += n;
        }
        return out.toString();
    }

    /** 尽量保留末尾扩展名（.mpkg/.pkg/替换文件格式），把文件名压进 UTF-8 字节上限 */
    private static String truncateFileNameUtf8(String name, int maxBytes) {
        if (utf8Bytes(name) <= maxBytes) return name;
        int dot = name.lastIndexOf('.');
        if (dot > 0 && dot < name.length() - 1 && name.length() - dot <= 22) {
            String ext = name.substring(dot);
            int extBytes = utf8Bytes(ext);
            if (extBytes < maxBytes) {
                String stem = takeUtf8Bytes(name.substring(0, dot), maxBytes - extBytes);
                if (!stem.isEmpty()) return stem + ext;
            }
        }
        return takeUtf8Bytes(name, maxBytes);
    }

    private static String safeFileName(String raw) {
        String n = raw == null ? "" : raw.trim();
        int slash = Math.max(n.lastIndexOf('/'), n.lastIndexOf('\\'));
        if (slash >= 0) n = n.substring(slash + 1);
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < n.length(); ) {
            int cp = n.codePointAt(i);
            i += Character.charCount(cp);
            if (cp < 32 || cp == 127 || cp == '/' || cp == '\\' || cp == ':' || cp == '*' || cp == '?' ||
                cp == '"' || cp == '<' || cp == '>' || cp == '|') sb.append('_');
            else sb.appendCodePoint(cp);
        }
        String out = sb.toString().trim();
        while (out.startsWith(".")) out = out.substring(1);
        // 暂存目录最终要落到 ext4/f2fs 等 255 字节文件名上限上：长中文标题按字节截断，并保留扩展名
        return truncateFileNameUtf8(out, 200).trim();
    }

    private static String extLower(String name) {
        int dot = name.lastIndexOf('.');
        return dot < 0 ? "" : name.substring(dot + 1).toLowerCase(java.util.Locale.US);
    }

    /**
     * 把系统选择器返回的 content:// 拷到 Node 工程的 .cache/import/<uuid>/<原文件名>。
     * 服务端只接受该暂存目录里的文件，处理完会删除暂存副本。
     */
    private File stagePickedFile(final Uri uri, final String displayName, final String replaceEntry) throws IOException {
        String name = safeFileName(displayName);
        if (name.isEmpty()) name = "picked";
        boolean importingPkg = replaceEntry == null;
        if (importingPkg) {
            String lower = name.toLowerCase(java.util.Locale.US);
            if (lower.endsWith(".mpkg")) {
                if (!name.endsWith(".mpkg")) name = name.substring(0, name.length() - 5) + ".mpkg";
            } else if (lower.endsWith(".pkg")) {
                if (!name.endsWith(".pkg")) name = name.substring(0, name.length() - 4) + ".pkg";
            } else if (lower.endsWith(".zip")) {
                if (!name.endsWith(".zip")) name = name.substring(0, name.length() - 4) + ".zip";
            } else if (lower.endsWith(".mp4") || lower.endsWith(".webm") || lower.endsWith(".mkv") || lower.endsWith(".mov")
                    || lower.endsWith(".m4v") || lower.endsWith(".avi") || lower.endsWith(".wmv")) {
                // 本地视频导入：保留原扩展名，由服务端按官方视频壁纸结构打包
            } else {
                throw new IOException(uiText("请选择 .mpkg、桌面 .pkg、原格式 .zip 或本地视频文件", "Please choose an .mpkg, desktop .pkg, raw-format .zip, or local video file"));
            }
        } else {
            String want = extLower(replaceEntry);
            String got = extLower(name);
            boolean ok = !want.isEmpty() && (got.equals(want) || (want.equals("jpg") && got.equals("jpeg")) || (want.equals("jpeg") && got.equals("jpg")));
            if (!ok) {
                throw new IOException(uiText("替换文件必须与目标条目同格式（." + want + "）", "Replacement must have the same extension (." + want + ")"));
            }
            if (!name.endsWith("." + got)) name = name.substring(0, name.length() - got.length()) + got;
        }
        File importRoot = new File(NodeRunner.projectDir(this), ".cache/import");
        if (!importRoot.exists() && !importRoot.mkdirs()) throw new IOException(uiText("无法创建暂存目录", "Cannot create staging folder"));
        File jobDir = new File(importRoot, UUID.randomUUID().toString().replace("-", ""));
        if (!jobDir.mkdirs()) throw new IOException(uiText("无法创建暂存目录", "Cannot create staging folder"));
        File dest = new File(jobDir, name);
        InputStream in = null;
        OutputStream out = null;
        boolean ok = false;
        try {
            in = getContentResolver().openInputStream(uri);
            if (in == null) throw new IOException(uiText("读取所选文件失败", "Cannot read the selected file"));
            long usable = jobDir.getUsableSpace();
            if (usable > 0 && usable < 64L * 1024 * 1024) throw new IOException(uiText("存储空间不足（至少留 64 MB）", "Not enough free space (keep at least 64 MB)"));
            out = new FileOutputStream(dest);
            byte[] buf = new byte[256 * 1024];
            long total = 0;
            int n;
            while ((n = in.read(buf)) > 0) {
                total += n;
                if (total > MAX_STAGED_BYTES) throw new IOException(uiText("文件超过 3 GB 上限", "File exceeds the 3 GB limit"));
                if (usable > 0 && total + 64L * 1024 * 1024 > usable) throw new IOException(uiText("存储空间不足", "Not enough free space"));
                out.write(buf, 0, n);
            }
            out.flush();
            try { ((FileOutputStream) out).getFD().sync(); } catch (Exception ignored) { }
            ok = true;
            return dest;
        } finally {
            if (in != null) try { in.close(); } catch (Exception ignored) { }
            if (out != null) try { out.close(); } catch (Exception ignored) { }
            if (!ok) deleteRecursive(jobDir);
        }
    }

    private String queryTreeDisplayName(Uri tree, String docId) {
        Uri docUri = null;
        try { docUri = DocumentsContract.buildDocumentUriUsingTree(tree, docId); } catch (Exception ignored) { }
        if (docUri != null) {
            String n = queryDisplayName(docUri);
            if (n != null && !n.trim().isEmpty()) return n.trim();
        }
        String last = docId == null ? "" : docId;
        int slash = Math.max(last.lastIndexOf('/'), last.lastIndexOf(':'));
        if (slash >= 0) last = last.substring(slash + 1);
        return last == null ? "" : last;
    }

    private static String safeZipSegment(String raw) {
        String n = raw == null ? "" : raw.trim();
        if (n.isEmpty() || ".".equals(n) || "..".equals(n)) return "";
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < n.length(); ) {
            int cp = n.codePointAt(i);
            i += Character.charCount(cp);
            if (cp < 32 || cp == 127 || cp == '/' || cp == '\\') sb.append('_');
            else sb.appendCodePoint(cp);
        }
        return sb.toString();
    }

    private static final class FolderZipStats {
        long bytes = 0;
        long usable = 0;
        int files = 0;
        int entries = 0;
    }

    private void addFolderToZip(Uri tree, String parentDocId, String prefix, int depth,
                                ZipOutputStream zos, FolderZipStats st) throws IOException {
        if (depth > 64) throw new IOException(uiText("文件夹层级过深", "Folder nesting is too deep"));
        if (st.usable > 0 && st.bytes + 64L * 1024 * 1024 > st.usable) {
            throw new IOException(uiText("存储空间不足", "Not enough free space"));
        }
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(tree, parentDocId);
        Cursor c = null;
        try {
            c = getContentResolver().query(childrenUri, new String[]{
                    DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                    DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                    DocumentsContract.Document.COLUMN_MIME_TYPE
            }, null, null, null);
            if (c == null) throw new IOException(uiText("无法读取所选文件夹", "Cannot read the selected folder"));
            while (c.moveToNext()) {
                String docId = c.getString(0);
                String displayName = c.isNull(1) ? "" : c.getString(1);
                String mime = c.isNull(2) ? "" : c.getString(2);
                if (docId == null || docId.isEmpty()) continue;
                if (DocumentsContract.Document.MIME_TYPE_DIR.equals(mime)) {
                    if ("__MACOSX".equalsIgnoreCase(displayName)) continue;
                    String seg = safeZipSegment(displayName);
                    if (seg.isEmpty()) seg = "folder";
                    addFolderToZip(tree, docId, prefix + seg + "/", depth + 1, zos, st);
                    continue;
                }
                if (".DS_Store".equalsIgnoreCase(displayName) || "Thumbs.db".equalsIgnoreCase(displayName)) continue;
                String seg = safeZipSegment(displayName);
                if (seg.isEmpty()) continue;
                if (++st.entries > MAX_FOLDER_ZIP_ENTRIES) {
                    throw new IOException(uiText("文件夹内文件数量超过 50000 上限", "The folder has more than 50000 files"));
                }
                Uri fileUri = DocumentsContract.buildDocumentUriUsingTree(tree, docId);
                InputStream in = null;
                try {
                    in = getContentResolver().openInputStream(fileUri);
                    if (in == null) throw new IOException(uiText("读取文件夹内文件失败", "Cannot read a file in the selected folder"));
                    zos.putNextEntry(new ZipEntry(prefix + seg));
                    byte[] buf = new byte[256 * 1024];
                    int n;
                    while ((n = in.read(buf)) > 0) {
                        st.bytes += n;
                        if (st.bytes > MAX_STAGED_BYTES) {
                            throw new IOException(uiText("文件夹内容超过 3 GB 上限", "Folder contents exceed the 3 GB limit"));
                        }
                        if (st.usable > 0 && st.bytes + 64L * 1024 * 1024 > st.usable) {
                            throw new IOException(uiText("存储空间不足", "Not enough free space"));
                        }
                        zos.write(buf, 0, n);
                    }
                    zos.closeEntry();
                    st.files++;
                } finally {
                    if (in != null) try { in.close(); } catch (Exception ignored) { }
                }
            }
        } finally {
            if (c != null) try { c.close(); } catch (Exception ignored) { }
        }
    }

    /**
     * 把 SAF 选中的文件夹流式压成标准 zip 到 .cache/import/<uuid>/<文件夹名>.zip。
     * 服务端只接受暂存目录里的文件，后续复用原格式 zip 的预检、解包与转换选项。
     */
    private File stagePickedFolder(final Uri tree) throws IOException {
        String docId = DocumentsContract.getTreeDocumentId(tree);
        if (docId == null || docId.isEmpty()) throw new IOException(uiText("无法读取所选文件夹", "Cannot read the selected folder"));
        String rawName = safeFileName(queryTreeDisplayName(tree, docId));
        if (rawName.toLowerCase(java.util.Locale.US).endsWith(".zip")) {
            rawName = rawName.substring(0, rawName.length() - 4);
        }
        if (rawName.isEmpty()) rawName = "folder";
        String zipName = rawName + ".zip";

        File importRoot = new File(NodeRunner.projectDir(this), ".cache/import");
        if (!importRoot.exists() && !importRoot.mkdirs()) throw new IOException(uiText("无法创建暂存目录", "Cannot create staging folder"));
        File jobDir = new File(importRoot, UUID.randomUUID().toString().replace("-", ""));
        if (!jobDir.mkdirs()) throw new IOException(uiText("无法创建暂存目录", "Cannot create staging folder"));
        File dest = new File(jobDir, zipName);
        FolderZipStats st = new FolderZipStats();
        st.usable = jobDir.getUsableSpace();
        if (st.usable > 0 && st.usable < 64L * 1024 * 1024) {
            deleteRecursive(jobDir);
            throw new IOException(uiText("存储空间不足（至少留 64 MB）", "Not enough free space (keep at least 64 MB)"));
        }
        ZipOutputStream zos = null;
        boolean ok = false;
        try {
            OutputStream rawOut = new FileOutputStream(dest);
            zos = new ZipOutputStream(new BufferedOutputStream(rawOut, 256 * 1024), StandardCharsets.UTF_8);
            addFolderToZip(tree, docId, "", 0, zos, st);
            if (st.files == 0) throw new IOException(uiText("所选文件夹里没有可导入的文件", "The selected folder has no files to import"));
            zos.finish();
            zos.close();
            zos = null;
            ok = true;
            return dest;
        } finally {
            if (zos != null) try { zos.close(); } catch (Exception ignored) { }
            if (!ok) deleteRecursive(jobDir);
        }
    }

    /** 把选中的订阅 JSON 备份拷到 .cache/import/<uuid>/<原文件名>，限制 16 MB 并校验 .json 后缀 */
    private File stagePickedSubsBackup(final Uri uri, final String displayName) throws IOException {
        String name = safeFileName(displayName);
        if (name.isEmpty()) name = "subscriptions-backup.json";
        if (!name.toLowerCase(java.util.Locale.US).endsWith(".json")) {
            throw new IOException(uiText("请选择 .json 订阅备份文件", "Please choose a .json subscription backup file"));
        }
        File importRoot = new File(NodeRunner.projectDir(this), ".cache/import");
        if (!importRoot.exists() && !importRoot.mkdirs()) throw new IOException(uiText("无法创建暂存目录", "Cannot create staging folder"));
        File jobDir = new File(importRoot, UUID.randomUUID().toString().replace("-", ""));
        if (!jobDir.mkdirs()) throw new IOException(uiText("无法创建暂存目录", "Cannot create staging folder"));
        File dest = new File(jobDir, name);
        InputStream in = null;
        OutputStream out = null;
        boolean ok = false;
        try {
            in = getContentResolver().openInputStream(uri);
            if (in == null) throw new IOException(uiText("读取所选备份文件失败", "Cannot read the selected backup file"));
            long usable = jobDir.getUsableSpace();
            if (usable > 0 && usable < 64L * 1024 * 1024) throw new IOException(uiText("存储空间不足（至少留 64 MB）", "Not enough free space (keep at least 64 MB)"));
            out = new FileOutputStream(dest);
            byte[] buf = new byte[64 * 1024];
            long total = 0;
            int n;
            while ((n = in.read(buf)) > 0) {
                total += n;
                if (total > MAX_SUBS_BACKUP_BYTES) throw new IOException(uiText("订阅备份文件超过 16 MB 上限", "Subscription backup exceeds the 16 MB limit"));
                out.write(buf, 0, n);
            }
            out.flush();
            try { ((FileOutputStream) out).getFD().sync(); } catch (Exception ignored) { }
            ok = true;
            return dest;
        } finally {
            if (in != null) try { in.close(); } catch (Exception ignored) { }
            if (out != null) try { out.close(); } catch (Exception ignored) { }
            if (!ok) deleteRecursive(jobDir);
        }
    }

    private static void deleteRecursive(File f) {
        if (f == null || !f.exists()) return;
        File[] kids = f.listFiles();
        if (kids != null) for (File k : kids) deleteRecursive(k);
        try { f.delete(); } catch (Exception ignored) { }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (pendingReplaceEntry != null) outState.putString(STATE_PENDING_REPLACE, pendingReplaceEntry);
    }

    @Override
    protected void onActivityResult(int req, int result, Intent data) {
        super.onActivityResult(req, result, data);
        if (req == REQ_PICK_MPKG || req == REQ_PICK_REPLACE) {
            final String entry = req == REQ_PICK_REPLACE ? pendingReplaceEntry : null;
            pendingReplaceEntry = null;
            if (result != RESULT_OK || data == null || data.getData() == null) {
                notifyPick(req, entry, null, null);
                return;
            }
            final Uri uri = data.getData();
            final String display = queryDisplayName(uri);
            new Thread(new Runnable() {
                @Override public void run() {
                    try {
                        File staged = stagePickedFile(uri, display, entry);
                        notifyPick(req, entry, staged.getAbsolutePath(), null);
                    } catch (Exception e) {
                        notifyPick(req, entry, null, e.getMessage() == null ? uiText("拷贝文件失败", "Failed to copy file") : e.getMessage());
                    }
                }
            }, "wempkg-pick-copy").start();
            return;
        }
        if (req == REQ_PICK_SUBS_BACKUP) {
            if (result != RESULT_OK || data == null || data.getData() == null) {
                notifySubsBackupPick(null, null);
                return;
            }
            final Uri uri = data.getData();
            final String display = queryDisplayName(uri);
            new Thread(new Runnable() {
                @Override public void run() {
                    try {
                        File staged = stagePickedSubsBackup(uri, display);
                        notifySubsBackupPick(staged.getAbsolutePath(), null);
                    } catch (Exception e) {
                        notifySubsBackupPick(null, e.getMessage() == null ? uiText("读取订阅备份失败", "Failed to read subscription backup") : e.getMessage());
                    }
                }
            }, "wempkg-pick-subs").start();
            return;
        }
        if (req == REQ_PICK_IMPORT_FOLDER) {
            if (result != RESULT_OK || data == null || data.getData() == null) {
                notifyPick(req, null, null, null);
                return;
            }
            final Uri tree = data.getData();
            new Thread(new Runnable() {
                @Override public void run() {
                    try {
                        File staged = stagePickedFolder(tree);
                        notifyPick(REQ_PICK_IMPORT_FOLDER, null, staged.getAbsolutePath(), null);
                    } catch (Exception e) {
                        notifyPick(REQ_PICK_IMPORT_FOLDER, null, null,
                                e.getMessage() == null ? uiText("打包文件夹失败", "Failed to pack the folder") : e.getMessage());
                    }
                }
            }, "wempkg-pick-folder").start();
            return;
        }
        if (req != REQ_PICK_TREE) return;
        if (result != RESULT_OK || data == null || data.getData() == null) return;
        Uri tree = data.getData();
        String path = treeToPath(tree);
        if (path == null) {
            status("✘ 这个位置拿不到真实路径，请换「内部存储」下的目录");
            return;
        }
        try {
            // 持久化授权，免得重启后访问不了
            getContentResolver().takePersistableUriPermission(
                    tree, Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        } catch (Exception ignored) { }
        File f = new File(path);
        if (!f.exists()) f.mkdirs();
        // 目录选择只有一个入口（Compose 设置页），选完直接交给界面写回服务
        com.wempkg.app.ui.Native.notifyOutputDir(path);
    }

    /** content://...documents/tree/primary%3ADownload%2Fmpkg → /storage/emulated/0/Download/mpkg */
    private String treeToPath(Uri tree) {
        try {
            String docId = DocumentsContract.getTreeDocumentId(tree);
            if (docId == null) return null;
            String[] parts = docId.split(":", 2);
            if (parts.length < 2) return null;
            String volume = parts[0];
            String rel = parts[1];
            if (volume.isEmpty() || rel.indexOf('\0') >= 0 || rel.startsWith("/") || rel.startsWith("\\")) return null;
            for (String seg : rel.split("/")) {
                if ("..".equals(seg)) return null;
            }
            String root;
            if ("primary".equalsIgnoreCase(volume)) {
                root = Environment.getExternalStorageDirectory().getAbsolutePath();
            } else if ("home".equalsIgnoreCase(volume)) {
                root = Environment.getExternalStorageDirectory().getAbsolutePath() + "/Documents";
            } else {
                // SD 卡/U 盘：volume 是卷 UUID，真实挂载路径由 StorageManager 给（不要拼 /storage/<uuid>）
                root = storageVolumePath(volume);
                if (root == null) return null;
            }
            File base = new File(root).getCanonicalFile();
            File target = rel.isEmpty() ? base : new File(base, rel).getCanonicalFile();
            String basePath = base.getPath();
            String targetPath = target.getPath();
            if (!targetPath.equals(basePath) && !targetPath.startsWith(basePath + File.separator)) return null;
            return targetPath;
        } catch (Exception e) {
            return null;
        }
    }

    /** 用 StorageManager 把卷 UUID 换成真实挂载目录（可移动存储的路径不是固定的） */
    private String storageVolumePath(String volumeId) {
        try {
            android.os.storage.StorageManager sm =
                    (android.os.storage.StorageManager) getSystemService(STORAGE_SERVICE);
            if (sm == null) return null;
            for (android.os.storage.StorageVolume vol : sm.getStorageVolumes()) {
                if (volumeId.equalsIgnoreCase(vol.getUuid())) {
                    java.io.File d = vol.getDirectory();
                    if (d != null) return d.getAbsolutePath();
                }
            }
        } catch (Throwable ignored) { }
        return null;
    }

    /**
     * 直接拉起壁纸引擎导入刚生成的 mpkg。
     * 壁纸引擎（io.wallpaperengine.weclient）注册了 application/vnd.mpkg 的 VIEW 过滤器，
     * 但它没有存储权限，所以必须用我们自己的 content:// + 临时读权限，
     * 并且显式限定包名，否则系统会弹出「用哪个应用打开」的选择框。
     * 注意：WE 的 BrowseActivity 是 singleTop。如果它已经在后台，只带 NEW_TASK 可能复用旧实例，
     * 导入会卡在「导入中」；所以显式拉起时用 NEW_TASK | CLEAR_TASK，让导入从新任务开始。
     */
    private String sendToWallpaperEngine(final String path) {
        if (path == null || path.trim().isEmpty()) return uiText("✘ 没有拿到 mpkg 路径", "✘ No mpkg path");
        final File f = new File(path.trim());
        if (!f.isFile()) return uiText("✘ 文件不存在：", "✘ File not found: ") + path;

        final android.content.pm.PackageManager pm = getPackageManager();
        final String pkg = "io.wallpaperengine.weclient";
        final boolean installed = isPackageInstalled(pm, pkg);

        runOnUiThread(new Runnable() {
            @Override public void run() {
                Uri uri = MpkgProvider.uriFor(f);
                Intent it = new Intent(Intent.ACTION_VIEW);
                it.setDataAndType(uri, "application/vnd.mpkg");
                // WE 在后台时旧 BrowseActivity 可能被复用（singleTop），导入卡在「导入中」；
                // 清掉 WE 自己的旧任务，强制用新实例接收这份 mpkg。
                it.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                        | Intent.FLAG_ACTIVITY_NEW_TASK
                        | Intent.FLAG_ACTIVITY_CLEAR_TASK);
                if (installed) {
                    // 显式组件最稳：壁纸引擎的入口固定是 .BrowseActivity，
                    // 走 setPackage/隐式解析在 Android 11+ 上可能被过滤成系统选择框
                    it.setComponent(new android.content.ComponentName(
                            "io.wallpaperengine.weclient", "io.wallpaperengine.weclient.BrowseActivity"));
                    try {
                        startActivity(it);
                        status("已把 " + f.getName() + " 交给壁纸引擎");
                        return;
                    } catch (Exception e) {
                        android.util.Log.w("wempkg", "WE 显式打开失败: " + e.getMessage());
                    }
                    // 再退一步：只限定包名，由系统在该包内解析
                    Intent byPkg = new Intent(Intent.ACTION_VIEW);
                    byPkg.setDataAndType(uri, "application/vnd.mpkg");
                    byPkg.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                            | Intent.FLAG_ACTIVITY_NEW_TASK
                            | Intent.FLAG_ACTIVITY_CLEAR_TASK);
                    byPkg.setPackage("io.wallpaperengine.weclient");
                    try {
                        startActivity(byPkg);
                        status("已把 " + f.getName() + " 交给壁纸引擎");
                        return;
                    } catch (Exception e) {
                        android.util.Log.w("wempkg", "WE 包名解析失败: " + e.getMessage());
                    }
                    // 直连失败（例如 MIUI 拦截/组件被禁用）→ 去掉包名让系统弹选择框
                    Intent relaxed = new Intent(Intent.ACTION_VIEW);
                    relaxed.setDataAndType(uri, "application/vnd.mpkg");
                    relaxed.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                    try {
                        startActivity(relaxed);
                        status("已打开「选择打开方式」，请选壁纸引擎");
                        return;
                    } catch (Exception ignored) { }
                }
                // 壁纸引擎没装（或打不开）：退回到系统选择器，让用户手动导入
                try {
                    Intent view = new Intent(Intent.ACTION_VIEW);
                    view.setDataAndType(uri, "application/vnd.mpkg");
                    view.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(view);
                    status("没找到可打开 mpkg 的应用，已在系统选择器里列出候选");
                } catch (Exception e) {
                    status("✘ 打不开 mpkg：" + e.getMessage());
                }
            }
        });
        if (!installed) return uiText("没安装壁纸引擎，已交给系统选择打开方式", "Wallpaper Engine is not installed; opening the system app chooser");
        return uiText("正在打开壁纸引擎导入…", "Opening Wallpaper Engine to import…");
    }

    private boolean isPackageInstalled(android.content.pm.PackageManager pm, String pkg) {
        try {
            pm.getPackageInfo(pkg, 0);
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    /**
     * 本机启动探测。只连 TCP 不够：端口被旧版服务/其它 App 占用时也会“可连”。
     * 有 ui-token 时要求 Node 对一次性 nonce 回 HMAC proof。Android 正常启动会在起 Node 前
     * 写 token；读不到 token 时不能接受旧版 {"ok":true}，否则首次安装遇到占端口的假服务会被骗。
     * @return PING_OK / PING_OCCUPIED / PING_DOWN
     */
    private int pingLocal(int timeoutMs) {
        Socket so = new Socket();
        boolean connected = false;
        try {
            so.connect(new InetSocketAddress("127.0.0.1", PORT), timeoutMs);
            connected = true;
            so.setSoTimeout(timeoutMs);
            String nonce = randomNonce();
            java.io.OutputStream out = so.getOutputStream();
            out.write(("GET /api/ping?nonce=" + nonce + " HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
                .getBytes(StandardCharsets.US_ASCII));
            out.flush();
            java.io.InputStream in = so.getInputStream();
            ByteArrayOutputStream body = new ByteArrayOutputStream();
            byte[] buf = new byte[1024];
            int n;
            while ((n = in.read(buf)) > 0) {
                body.write(buf, 0, n);
                if (body.size() >= 8192) break;
            }
            String resp = new String(body.toByteArray(), StandardCharsets.UTF_8);
            int sep = resp.indexOf("\r\n\r\n");
            String head = sep >= 0 ? resp.substring(0, sep) : resp;
            String payload = sep >= 0 ? resp.substring(sep + 4) : "";
            int lineEnd = head.indexOf('\r');
            String statusLine = lineEnd > 0 ? head.substring(0, lineEnd) : head;
            boolean httpOk = statusLine.startsWith("HTTP/1.1 200") || statusLine.startsWith("HTTP/1.0 200");
            if (!httpOk) return PING_OCCUPIED;
            String token = NodeRunner.uiToken(this);
            if (token.isEmpty()) {
                // 没有 token 时宁可报占用（让用户重启），也不把任意 {"ok":true} 当成自己的 Node。
                return PING_OCCUPIED;
            }
            JSONObject j = new JSONObject(payload);
            if (!j.optBoolean("ok", false) || !nonce.equals(j.optString("nonce", ""))) {
                return PING_OCCUPIED;
            }
            String want = hmacHex(token, nonce);
            String got = j.optString("proof", "");
            return MessageDigest.isEqual(
                want.getBytes(StandardCharsets.US_ASCII),
                got.toLowerCase().getBytes(StandardCharsets.US_ASCII)) ? PING_OK : PING_OCCUPIED;
        } catch (Exception e) {
            return connected ? PING_OCCUPIED : PING_DOWN;
        } finally {
            try { so.close(); } catch (Exception ignored) { }
        }
    }

    private static String randomNonce() {
        byte[] b = new byte[16];
        new SecureRandom().nextBytes(b);
        StringBuilder sb = new StringBuilder(32);
        for (byte x : b) sb.append(String.format("%02x", x));
        return sb.toString();
    }

    private static String hmacHex(String token, String nonce) throws Exception {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(token.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
        byte[] out = mac.doFinal(nonce.getBytes(StandardCharsets.UTF_8));
        StringBuilder sb = new StringBuilder(out.length * 2);
        for (byte x : out) sb.append(String.format("%02x", x));
        return sb.toString();
    }

    private String tailLog() {
        java.io.File f = NodeRunner.logFile(getApplicationContext());
        if (!f.exists()) return "（没有 node.log，说明 Node 根本没跑到写日志这一步）";
        StringBuilder sb = new StringBuilder();
        try (java.io.BufferedReader r = new java.io.BufferedReader(
                new java.io.InputStreamReader(new java.io.FileInputStream(f), "UTF-8"))) {
            String line;
            while ((line = r.readLine()) != null) {
                sb.append(line).append('\n');
                if (sb.length() > 2500) sb.delete(0, sb.length() - 2000);
            }
        } catch (Exception e) {
            return "读日志失败: " + e;
        }
        return sb.toString().trim();
    }

    /** 原生启动动画：盖住整屏，加载过程在它背后完成 */
    private void showNativeSplash(boolean dark) {
        try {
            android.view.ViewGroup root = findViewById(android.R.id.content);
            splashView = getLayoutInflater().inflate(R.layout.view_splash, root, false);
            root.addView(splashView, new android.view.ViewGroup.LayoutParams(
                    android.view.ViewGroup.LayoutParams.MATCH_PARENT,
                    android.view.ViewGroup.LayoutParams.MATCH_PARENT));
            splashShownAt = android.os.SystemClock.elapsedRealtime();
            splashView.setBackgroundColor(dark ? 0xFF0B0B0D : 0xFFF4F5F7);
            ((TextView) splashView.findViewById(R.id.splashName)).setTextColor(dark ? 0xFFF7F7FA : 0xFF16171A);
            ((TextView) splashView.findViewById(R.id.splashHint)).setTextColor(dark ? 0xFF82858F : 0xFF868B94);

            final View logo = splashView.findViewById(R.id.splashLogo);
            final View name = splashView.findViewById(R.id.splashName);
            final View hint = splashView.findViewById(R.id.splashHint);
            logo.setScaleX(0.82f);
            logo.setScaleY(0.82f);
            logo.setAlpha(0f);
            name.setAlpha(0f);
            hint.setAlpha(0f);
            logo.animate().scaleX(1f).scaleY(1f).alpha(1f).setDuration(460)
                    .setInterpolator(new android.view.animation.DecelerateInterpolator()).start();
            name.animate().alpha(1f).setStartDelay(140).setDuration(340).start();
            hint.animate().alpha(1f).setStartDelay(240).setDuration(340).start();

            android.animation.ObjectAnimator pulse = android.animation.ObjectAnimator
                    .ofFloat(hint, "alpha", 0.4f, 1f);
            pulse.setDuration(900);
            pulse.setStartDelay(620);
            pulse.setRepeatCount(android.animation.ValueAnimator.INFINITE);
            pulse.setRepeatMode(android.animation.ValueAnimator.REVERSE);
            pulse.start();

            // 兜底：跑得慢也别让用户干等，3 秒后点一下可跳过
            splashView.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    if (android.os.SystemClock.elapsedRealtime() - splashShownAt > 3000) hideNativeSplash();
                }
            });
            new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(new Runnable() {
                @Override
                public void run() {
                    if (splashView != null) {
                        TextView t = splashView.findViewById(R.id.splashHint);
                        if (t != null) t.setText("首次启动要解包运行时，稍等片刻…");
                    }
                }
            }, 6000);
        } catch (Throwable ignored) {
            splashView = null;
        }
    }

    private void hideNativeSplash() {
        if (splashView == null) return;
        final View v = splashView;
        splashView = null;
        BootTrace.mark("原生 splash 开始淡出");
        v.animate().alpha(0f).setDuration(280).withEndAction(new Runnable() {
            @Override
            public void run() {
                View parent = (View) v.getParent();
                if (parent instanceof android.view.ViewGroup) {
                    ((android.view.ViewGroup) parent).removeView(v);
                }
            }
        }).start();
    }

    /**
     * 挂上 Compose 主界面。界面固定连接本机 Node（127.0.0.1:AppPorts.WEB）。
     */
    private void showGlass(final String url) {
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                try {
                    if (glass == null || !url.equals(glassUrl)) {
                        if (glass != null) rootView.removeView(glass);
                        BootTrace.mark("开始建 Compose 宿主");
                        glass = com.wempkg.app.ui.GlassHost.create(MainActivity.this, url);
                        rootView.addView(glass);
                        BootTrace.mark("Compose 宿主已挂上布局树（尚未首帧）");
                        glassUrl = url;
                    }
                    glass.setVisibility(View.VISIBLE);
                } catch (Throwable t) {
                    // 3.2 起没有网页兜底：界面起不来就记日志，界面端口自己会显示失败
                    status("界面启动失败：" + t);
                    return;
                }
                hideNativeSplash();
                status("已连接: " + url);
            }
        });
    }

    private void status(final String msg) {
        // 网页状态条已移除：状态统一进 logcat
        android.util.Log.i(TAG, msg);
    }

    /**
     * 返回键：Compose 先消费（浮层/抽屉）→ 否则退到后台。
     * 不「隐藏界面回到启动页」、也不顺手杀进程。
     */
    @Override
    public void onBackPressed() {
        // API 33+ 已注册 OnBackInvokedCallback，系统不会再调用这里；保留是给旧版本兜底
        handleBack();
    }

    private void handleBack() {
        if (com.wempkg.app.ui.GlassBridge.onBack()) return;
        moveTaskToBack(true);
    }
    private static final int REQ_LOCAL_NETWORK = 1002;

    /**
     * Android 17（targetSdk 37）起访问 192.168.x.x 等局域网地址必须持有 ACCESS_LOCAL_NETWORK。
     * 附近分享的发送端/接收端都会用到，申请结果通过 Native.notifyLocalNetwork 回调界面。
     */
    private boolean hasLocalNetworkPermission() {
        if (android.os.Build.VERSION.SDK_INT < 37) return true;
        try {
            return checkSelfPermission("android.permission.ACCESS_LOCAL_NETWORK")
                    == android.content.pm.PackageManager.PERMISSION_GRANTED;
        } catch (Throwable ignored) {
            return true;
        }
    }

    private void requestLocalNetworkPermission() {
        if (hasLocalNetworkPermission()) {
            com.wempkg.app.ui.Native.notifyLocalNetwork(true);
            return;
        }
        try {
            requestPermissions(new String[]{"android.permission.ACCESS_LOCAL_NETWORK"}, REQ_LOCAL_NETWORK);
        } catch (Throwable ignored) {
            com.wempkg.app.ui.Native.notifyLocalNetwork(true);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != REQ_LOCAL_NETWORK) return;
        boolean granted = grantResults.length > 0
                && grantResults[0] == android.content.pm.PackageManager.PERMISSION_GRANTED;
        if (!granted) {
            android.widget.Toast.makeText(this,
                    uiText("未授予本地网络权限，附近分享可能无法连接", "Local network permission was denied; nearby sharing may not work"),
                    android.widget.Toast.LENGTH_LONG).show();
        }
        com.wempkg.app.ui.Native.notifyLocalNetwork(granted);
    }

    /** Android 13+ 前台服务通知需要运行时授权；拒绝也不影响下载，只是通知不显示 */
    private void requestNotifPermission() {
        if (android.os.Build.VERSION.SDK_INT < 33) return;
        try {
            if (checkSelfPermission("android.permission.POST_NOTIFICATIONS")
                    != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 1001);
            }
        } catch (Throwable ignored) { }
    }

    /** 退出应用：关掉本地 Node 服务并结束进程，避免后台残留占内存/占端口 */
    private void quitApp() {
        quitRequested = true;
        status("正在退出，关闭本地服务…");
        NodeRunner.shutdownAndExit(getApplicationContext(), PORT);
    }

    @Override
    protected void onDestroy() {
        // 只有用户明确点「退出」才把 Node 带走；
        // 返回键/退到后台/系统回收都保留进程，下载与打包继续跑
        com.wempkg.app.ui.Native.install(null);
        if (quitRequested && isFinishing()) {
            NodeRunner.shutdownAndExit(getApplicationContext(), PORT);
        }
        super.onDestroy();
    }
}