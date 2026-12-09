package com.nonnorounet.recordinglab;

import android.Manifest;
import android.app.Activity;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.view.View;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.core.content.FileProvider;
import androidx.webkit.WebViewAssetLoader;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.util.HashMap;
import java.util.Map;

/**
 * Recording Lab: a full-screen WebView around web/index.html.
 * The page is served from https://appassets.androidplatform.net so it is a
 * secure context (getUserMedia works) and IndexedDB keeps takes between launches.
 */
public class MainActivity extends Activity {
    private static final int REQ_MIC = 1;
    private static final int REQ_FILE = 2;
    private static final String START = "https://appassets.androidplatform.net/assets/web/index.html";

    private WebView web;
    private PermissionRequest pendingMic;
    private ValueCallback<Uri[]> pendingFile;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        boolean dark = (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
        int bg = dark ? Color.parseColor("#0c0c0d") : Color.parseColor("#d9dadc");
        getWindow().setStatusBarColor(bg);
        getWindow().setNavigationBarColor(bg);
        int flags = getWindow().getDecorView().getSystemUiVisibility();
        if (!dark) flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
        getWindow().getDecorView().setSystemUiVisibility(flags);

        web = new WebView(this);
        web.setBackgroundColor(bg);
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);

        final WebViewAssetLoader loader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();
        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest r) {
                return loader.shouldInterceptRequest(r.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                Uri u = r.getUrl();
                if ("appassets.androidplatform.net".equals(u.getHost())) return false;
                try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception ignored) { }
                return true;
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final PermissionRequest req) {
                runOnUiThread(() -> {
                    if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                        req.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
                    } else {
                        pendingMic = req;
                        requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_MIC);
                    }
                });
            }

            @Override
            public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams p) {
                if (pendingFile != null) pendingFile.onReceiveValue(null);
                pendingFile = cb;
                Intent i = new Intent(Intent.ACTION_GET_CONTENT);
                i.addCategory(Intent.CATEGORY_OPENABLE);
                i.setType("audio/*");
                try { startActivityForResult(Intent.createChooser(i, null), REQ_FILE); }
                catch (Exception e) { pendingFile = null; return false; }
                return true;
            }
        });
        web.addJavascriptInterface(new Host(), "AndroidHost");
        if (state != null) web.restoreState(state); else web.loadUrl(START);
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        web.saveState(out);
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] perms, int[] res) {
        if (code == REQ_MIC && pendingMic != null) {
            if (res.length > 0 && res[0] == PackageManager.PERMISSION_GRANTED)
                pendingMic.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
            else pendingMic.deny();
            pendingMic = null;
        }
    }

    @Override
    protected void onActivityResult(int code, int result, Intent data) {
        if (code == REQ_FILE && pendingFile != null) {
            Uri u = (result == RESULT_OK && data != null) ? data.getData() : null;
            pendingFile.onReceiveValue(u != null ? new Uri[]{u} : null);
            pendingFile = null;
        }
    }

    @Override
    public void onBackPressed() {
        web.evaluateJavascript("window.RLabBack ? String(window.RLabBack()) : 'false'", v -> {
            if (!"\"true\"".equals(v)) MainActivity.super.onBackPressed();
        });
    }

    /** Bridge used by index.html. Files are streamed in base64 chunks to avoid huge strings. */
    private class Host {
        private final Map<String, File> parts = new HashMap<>();
        private final Map<String, String[]> meta = new HashMap<>();
        private int next = 1;

        @JavascriptInterface
        public synchronized String begin(String name, String mime) {
            String id = String.valueOf(next++);
            File f = new File(getCacheDir(), "export-" + id);
            parts.put(id, f);
            meta.put(id, new String[]{safe(name), mime});
            return id;
        }

        @JavascriptInterface
        public synchronized boolean append(String id, String b64) {
            File f = parts.get(id);
            if (f == null) return false;
            try (FileOutputStream o = new FileOutputStream(f, true)) {
                o.write(Base64.decode(b64, Base64.DEFAULT));
                return true;
            } catch (Exception e) {
                return false;
            }
        }

        /** action "save": Downloads/Recording Lab; action "drive": share sheet (pick Google Drive). */
        @JavascriptInterface
        public synchronized String finish(String id, String action) {
            File f = parts.remove(id);
            String[] m = meta.remove(id);
            if (f == null || m == null) return "";
            try {
                if ("drive".equals(action)) {
                    File dir = new File(getCacheDir(), "share");
                    dir.mkdirs();
                    File out = new File(dir, m[0]);
                    if (out.exists()) out.delete();
                    if (!f.renameTo(out)) return "";
                    Uri uri = FileProvider.getUriForFile(MainActivity.this, getPackageName() + ".files", out);
                    Intent send = new Intent(Intent.ACTION_SEND);
                    send.setType(m[1]);
                    send.putExtra(Intent.EXTRA_STREAM, uri);
                    send.putExtra(Intent.EXTRA_TITLE, m[0]);
                    send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    runOnUiThread(() -> startActivity(Intent.createChooser(send, m[0])));
                    return "shared";
                }
                ContentResolver cr = getContentResolver();
                ContentValues v = new ContentValues();
                v.put(MediaStore.Downloads.DISPLAY_NAME, m[0]);
                v.put(MediaStore.Downloads.MIME_TYPE, m[1]);
                v.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Recording Lab");
                Uri uri = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
                if (uri == null) return "";
                try (OutputStream o = cr.openOutputStream(uri); java.io.FileInputStream in = new java.io.FileInputStream(f)) {
                    byte[] buf = new byte[1 << 16];
                    int n;
                    while ((n = in.read(buf)) > 0) o.write(buf, 0, n);
                }
                f.delete();
                return "Download/Recording Lab/" + m[0];
            } catch (Exception e) {
                f.delete();
                return "";
            }
        }

        @JavascriptInterface
        public void keepAwake(boolean on) {
            runOnUiThread(() -> {
                if (on) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            });
        }

        private String safe(String n) {
            String s = n == null ? "take" : n.replaceAll("[\\\\/:*?\"<>|]", "_").trim();
            return s.isEmpty() ? "take" : s;
        }
    }
}
