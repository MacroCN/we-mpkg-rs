package com.wempkg.app;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.Environment;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import android.util.Base64;

import java.io.File;
import java.io.FileNotFoundException;
import java.nio.charset.Charset;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Pattern;

/**
 * 把本应用产出的 .mpkg 以 content:// 形式临时授权给壁纸引擎读取。
 *
 * 为什么需要它：targetSdk 34 下直接传 file:// 会抛 FileUriExposedException；
 * 而纸飞机式地拷到公共目录再传 file:// 也不行 —— 壁纸引擎没有存储权限，
 * 会静默忽略这份 uri（实测：intent 到了 BrowseActivity，但没有导入界面）。
 * 用自己的 provider + FLAG_GRANT_READ_URI_PERMISSION，接收方就能直接读到字节流。
 *
 * uri 形如 content://com.wempkg.rs.app.mpkg/<base64url(绝对路径)>，
 * 只允许读下载目录/输出目录/应用私有目录里的文件。
 */
public class MpkgProvider extends ContentProvider {

    public static final String AUTHORITY = "com.wempkg.rs.app.mpkg";
    private static final String MIME = "application/vnd.mpkg";
    private static final Charset UTF8 = Charset.forName("UTF-8");
    private static final Pattern SUBSCRIPTION_JSON = Pattern.compile("^subscriptions-\\d{8}-\\d{6}\\.json$");

    public static Uri uriFor(File f) {
        String token = Base64.encodeToString(f.getAbsolutePath().getBytes(UTF8),
                Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
        return Uri.parse("content://" + AUTHORITY + "/" + token);
    }

    /** 只放开产出目录，避免变成任意文件读取器（凭据所在的 filesDir 根不在其中） */
    private static List<File> allowedRoots(android.content.Context ctx) {
        List<File> roots = new ArrayList<>();
        try {
            File dl = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
            roots.add(dl);
        } catch (Throwable ignored) { }
        File ext = ctx.getExternalFilesDir(null);
        if (ext != null) roots.add(ext);
        // 没有「所有文件访问」权限时，默认输出会退回应用私有目录的 nodejs-project/output
        roots.add(new File(ctx.getFilesDir(), "nodejs-project/output"));
        return roots;
    }

    /** 给外壳层复用：只允许把产出目录里的 .mpkg 交给壁纸引擎 */
    public static boolean isAllowedFile(android.content.Context ctx, File f) {
        return isAllowedInRoots(ctx, f, new String[]{".mpkg"});
    }

    /**
     * 分享/导出用：允许输出目录里的离线网页包（.zip）、.mpkg 与说明文件。
     * JSON 只放行订阅导出文件（subscriptions-YYYYMMDD-HHmmss.json），不放行目录里任意 .json。
     * 与 isAllowedFile 分开，避免 zip 被误当成 mpkg 塞给壁纸引擎。
     */
    public static boolean isAllowedExportFile(android.content.Context ctx, File f) {
        try {
            File canonical = f.getCanonicalFile();
            if (!canonical.isFile()) return false;
            String name = canonical.getName().toLowerCase(java.util.Locale.ROOT);
            if (!isAllowedExportName(name)) return false;
            return isUnderAllowedRoots(ctx, canonical);
        } catch (java.io.IOException ignored) {
            return false;
        }
    }

    private static boolean isAllowedExportName(String lowerName) {
        if (lowerName.endsWith(".zip") || lowerName.endsWith(".mpkg") || lowerName.endsWith(".txt")) return true;
        if (SUBSCRIPTION_JSON.matcher(lowerName).matches()) return true;
        // 工具箱解码出的图片/视频/音频：只通过一次性 URI 授权给系统查看器，provider 本身不导出
        return lowerName.matches(".*\\.(png|jpg|jpeg|gif|webp|bmp|mp4|m4v|webm|mkv|mov|avi|wmv|mp3|wav|ogg|flac|aac|m4a|opus)$");
    }

    public static String mimeOf(String name) {
        String n = name == null ? "" : name.toLowerCase();
        if (n.endsWith(".zip")) return "application/zip";
        if (n.endsWith(".mpkg")) return MIME;
        if (n.endsWith(".txt")) return "text/plain";
        if (n.endsWith(".json")) return "application/json";
        if (n.endsWith(".png")) return "image/png";
        if (n.endsWith(".jpg") || n.endsWith(".jpeg")) return "image/jpeg";
        if (n.endsWith(".gif")) return "image/gif";
        if (n.endsWith(".webp")) return "image/webp";
        if (n.endsWith(".bmp")) return "image/bmp";
        if (n.endsWith(".mp4") || n.endsWith(".m4v")) return "video/mp4";
        if (n.endsWith(".webm")) return "video/webm";
        if (n.endsWith(".mkv")) return "video/x-matroska";
        if (n.endsWith(".mov")) return "video/quicktime";
        if (n.endsWith(".avi")) return "video/x-msvideo";
        if (n.endsWith(".wmv")) return "video/x-ms-wmv";
        if (n.endsWith(".mp3")) return "audio/mpeg";
        if (n.endsWith(".wav")) return "audio/wav";
        if (n.endsWith(".ogg")) return "audio/ogg";
        if (n.endsWith(".flac")) return "audio/flac";
        if (n.endsWith(".aac")) return "audio/aac";
        if (n.endsWith(".m4a")) return "audio/mp4";
        if (n.endsWith(".opus")) return "audio/opus";
        return "application/octet-stream";
    }

    private static boolean isAllowedInRoots(android.content.Context ctx, File f, String[] exts) {
        try {
            File canonical = f.getCanonicalFile();
            if (!canonical.isFile()) return false;
            String name = canonical.getName().toLowerCase();
            boolean extOk = false;
            for (String ext : exts) {
                if (name.endsWith(ext)) { extOk = true; break; }
            }
            if (!extOk) return false;
            return isUnderAllowedRoots(ctx, canonical);
        } catch (java.io.IOException ignored) { }
        return false;
    }

    private static boolean isUnderAllowedRoots(android.content.Context ctx, File canonical) {
        for (File root : allowedRoots(ctx)) {
            try {
                String rootPath = root.getCanonicalPath();
                if (canonical.getPath().equals(rootPath)
                        || canonical.getPath().startsWith(rootPath + File.separator)) return true;
            } catch (java.io.IOException ignored) { }
        }
        return false;
    }

    private List<File> allowedRoots() {
        return allowedRoots(getContext());
    }

    private File resolve(Uri uri) throws FileNotFoundException {
        String token = uri.getLastPathSegment();
        if (token == null) throw new FileNotFoundException(uri.toString());
        byte[] raw;
        try {
            raw = Base64.decode(token, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
        } catch (IllegalArgumentException e) {
            throw new FileNotFoundException(uri.toString());
        }
        File f;
        try {
            f = new File(new String(raw, UTF8)).getCanonicalFile();
        } catch (java.io.IOException e) {
            throw new FileNotFoundException(uri.toString());
        }
        boolean inside = false;
        for (File root : allowedRoots()) {
            try {
                String rootPath = root.getCanonicalPath();
                if (f.getPath().equals(rootPath) || f.getPath().startsWith(rootPath + File.separator)) {
                    inside = true;
                    break;
                }
            } catch (java.io.IOException ignored) { }
        }
        if (!inside) throw new FileNotFoundException("不在允许的目录内: " + f);
        // 即便目录在允许范围内，也只开放导出产物的扩展名白名单；目录里别的文件不归 provider 暴露
        String name = f.getName().toLowerCase(java.util.Locale.ROOT);
        if (!isAllowedExportName(name)) {
            throw new FileNotFoundException("不支持的文件类型: " + f.getName());
        }
        if (!f.isFile()) throw new FileNotFoundException(uri.toString());
        return f;
    }

    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        File f = resolve(uri);
        return ParcelFileDescriptor.open(f, ParcelFileDescriptor.MODE_READ_ONLY);
    }

    @Override
    public String getType(Uri uri) {
        try {
            return mimeOf(resolve(uri).getName());
        } catch (FileNotFoundException e) {
            return MIME;
        }
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        File f;
        try {
            f = resolve(uri);
        } catch (FileNotFoundException e) {
            return null;
        }
        String[] cols = projection != null ? projection : new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE};
        MatrixCursor c = new MatrixCursor(cols, 1);
        Object[] row = new Object[cols.length];
        for (int i = 0; i < cols.length; i++) {
            if (OpenableColumns.DISPLAY_NAME.equals(cols[i])) row[i] = f.getName();
            else if (OpenableColumns.SIZE.equals(cols[i])) row[i] = f.length();
        }
        c.addRow(row);
        return c;
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) { return null; }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) { return 0; }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) { return 0; }
}
