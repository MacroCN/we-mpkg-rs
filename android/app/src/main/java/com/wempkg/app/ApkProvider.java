package com.wempkg.app;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.UriMatcher;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import android.util.Base64;

import java.io.File;
import java.io.FileNotFoundException;
import java.nio.charset.Charset;

/**
 * 只给「应用内更新」下载的 APK 授权用。
 *
 * 安装器从 Android 7 起不接受 file://，必须给 content://。这里不去引 androidx FileProvider，
 * 和 MpkgProvider 一样自己实现：token 是绝对路径的 Base64，只允许 update 目录里的 .apk，
 * 越界的一律 FileNotFoundException。
 */
public class ApkProvider extends ContentProvider {

    public static final String AUTHORITY = "com.wempkg.rs.app.apk";
    private static final String MIME = "application/vnd.android.package-archive";
    private static final Charset UTF8 = Charset.forName("UTF-8");
    private static final UriMatcher MATCHER = new UriMatcher(UriMatcher.NO_MATCH);

    /** 下载目录：应用外部私有目录，不需要任何存储权限 */
    public static File updateDir(android.content.Context ctx) {
        File dir = new File(ctx.getExternalFilesDir(null), "update");
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    public static Uri uriFor(File f) {
        String token = Base64.encodeToString(f.getAbsolutePath().getBytes(UTF8),
                Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
        return Uri.parse("content://" + AUTHORITY + "/" + token);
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
        String root;
        try {
            root = updateDir(getContext()).getCanonicalPath();
        } catch (java.io.IOException e) {
            throw new FileNotFoundException(uri.toString());
        }
        if (!f.getPath().startsWith(root + File.separator)) {
            throw new FileNotFoundException("不在更新目录内: " + f);
        }
        if (!f.getName().toLowerCase().endsWith(".apk")) {
            throw new FileNotFoundException("不是 APK: " + f);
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
        return ParcelFileDescriptor.open(resolve(uri), ParcelFileDescriptor.MODE_READ_ONLY);
    }

    @Override
    public String getType(Uri uri) {
        return MIME;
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
