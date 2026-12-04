package com.wempkg.app;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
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
 * 只给「导出诊断包」分享用。
 *
 * 和 ApkProvider 同一套做法：token 是绝对路径的 Base64，只允许 cacheDir/diag 下的 .zip，
 * 越界一律 FileNotFoundException。企业微信/邮件客户端拿到的只是一个临时读权限。
 */
public class DiagProvider extends ContentProvider {

    public static final String AUTHORITY = "com.wempkg.rs.app.diag";
    private static final String MIME = "application/zip";
    private static final Charset UTF8 = Charset.forName("UTF-8");

    public static File diagDir(Context ctx) {
        File dir = new File(ctx.getCacheDir(), "diag");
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
            root = diagDir(getContext()).getCanonicalPath();
        } catch (java.io.IOException e) {
            throw new FileNotFoundException(uri.toString());
        }
        if (!f.getPath().startsWith(root + File.separator)) {
            throw new FileNotFoundException("不在诊断目录内: " + f);
        }
        if (!f.getName().toLowerCase().endsWith(".zip")) {
            throw new FileNotFoundException("不是 zip: " + f);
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
