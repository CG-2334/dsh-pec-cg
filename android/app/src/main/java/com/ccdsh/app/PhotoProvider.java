package com.ccdsh.app;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.UriMatcher;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import java.io.File;
import java.io.FileNotFoundException;

/**
 * Hands the camera one temporary, app-private file to write a shot into.
 *
 * The page picks a photo with ACTION_IMAGE_CAPTURE, and on API 24+ a camera app
 * cannot be given a file:// URL at all. This project has no androidx, so the
 * androidx FileProvider is not available; this is the same idea reduced to what
 * we need: read-only access, a single path shape, and files confined to
 * <cacheDir>/photos. It is exported="false": only a URI permission grant made by
 * the activity lets the camera write here.
 */
public class PhotoProvider extends ContentProvider {
    static final String AUTHORITY = "com.ccdsh.app.photos";
    private static final UriMatcher MATCHER = new UriMatcher(UriMatcher.NO_MATCH);

    static {
        MATCHER.addURI(AUTHORITY, "*", 1);
    }

    @Override
    public boolean onCreate() {
        return true;
    }

    /** Resolves a shot by file name inside cacheDir/photos, refusing anything else. */
    private File resolve(Uri uri) throws FileNotFoundException {
        if (MATCHER.match(uri) != 1) throw new FileNotFoundException(String.valueOf(uri));
        String name = uri.getLastPathSegment();
        if (name == null || name.isEmpty() || name.contains("/") || name.contains("..")) {
            throw new FileNotFoundException(String.valueOf(uri));
        }
        File dir = new File(getContext().getCacheDir(), "photos");
        File file = new File(dir, name);
        try {
            if (!file.getCanonicalPath().startsWith(dir.getCanonicalPath() + File.separator)) {
                throw new FileNotFoundException(String.valueOf(uri));
            }
        } catch (java.io.IOException error) {
            throw new FileNotFoundException(String.valueOf(uri));
        }
        return file;
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        // The camera writes ("w" / "rw"); the page reads ("r"). Anything else is
        // a bug, and no caller gets to invent a different path.
        int flags;
        if ("r".equals(mode)) flags = ParcelFileDescriptor.MODE_READ_ONLY;
        else if ("w".equals(mode) || "wt".equals(mode)) {
            flags = ParcelFileDescriptor.MODE_READ_WRITE
                    | ParcelFileDescriptor.MODE_CREATE
                    | ParcelFileDescriptor.MODE_TRUNCATE;
        } else if ("rw".equals(mode) || "rwt".equals(mode)) {
            flags = ParcelFileDescriptor.MODE_READ_WRITE
                    | ParcelFileDescriptor.MODE_CREATE
                    | ParcelFileDescriptor.MODE_TRUNCATE;
        } else {
            throw new FileNotFoundException("unsupported mode " + mode);
        }
        return ParcelFileDescriptor.open(resolve(uri), flags);
    }

    /** Only the metadata the WebView needs to read the file back (size, name). */
    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        File file = null;
        try {
            file = resolve(uri);
        } catch (FileNotFoundException ignored) {
        }
        if (file == null) return null;
        String[] columns = projection != null ? projection : new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE};
        MatrixCursor cursor = new MatrixCursor(columns, 1);
        Object[] row = new Object[columns.length];
        for (int i = 0; i < columns.length; i++) {
            if (OpenableColumns.DISPLAY_NAME.equals(columns[i])) row[i] = file.getName();
            else if (OpenableColumns.SIZE.equals(columns[i])) row[i] = file.length();
        }
        cursor.addRow(row);
        return cursor;
    }

    @Override
    public String getType(Uri uri) {
        return "image/jpeg";
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        throw new UnsupportedOperationException("read-only");
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        throw new UnsupportedOperationException("read-only");
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        throw new UnsupportedOperationException("read-only");
    }
}
