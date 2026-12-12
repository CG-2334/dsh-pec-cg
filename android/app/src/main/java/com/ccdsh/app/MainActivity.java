package com.ccdsh.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.net.http.SslCertificate;
import android.net.http.SslError;
import android.os.Bundle;
import android.os.Environment;
import android.os.Looper;
import android.provider.MediaStore;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.DownloadListener;
import android.webkit.JavascriptInterface;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * dsh-PEC: a thin, stable shell around the DSH phone gateway served by the
 * dsh-PEC plugin on the PC. The real UI lives on the PC (so features never
 * drift), while this app owns pairing, trust, and Android integration.
 */
@SuppressLint("SetJavaScriptEnabled")
public class MainActivity extends Activity {
    private static final String PREFS = "ccdsh";
    private static final String KEY_URL = "baseUrl";
    private static final String KEY_TOKEN = "token";
    private static final String KEY_NAME = "serverName";
    private static final String KEY_SERVER_ID = "serverId";
    private static final int REQ_FILE = 4101;
    /** A capture we handed to the camera app; its output lands in the cache. */
    private static final int REQ_CAPTURE = 4102;
    /** In-app QR scanner, the gallery fallback, and its camera permission. */
    private static final int REQ_SCAN = 4110;
    private static final int REQ_SCAN_IMAGE = 4111;
    private static final int REQ_SCAN_PERMISSION = 4112;
    /**
     * Where the camera writes its shot. Everything under this directory is
     * temporary: PhotoProvider is the only reader, and stale shots are swept on
     * start and after every capture.
     */
    private static final String PHOTO_DIR = "photos";
    /** A shot older than this is garbage: the page had a day to send it. */
    private static final long PHOTO_TTL_MS = 24L * 60 * 60 * 1000;
    /** How long a main-frame load may stay unfinished before it is called dead. */
    private static final long LOAD_TIMEOUT_MS = 12000;

    private SharedPreferences prefs;
    private FrameLayout root;
    private WebView web;
    private ProgressBar progress;
    private TextView statusBar;
    private View errorView;
    private View setupView;
    private String baseUrl;
    private String token;
    private String serverName;
    /**
     * The one Bridge the page ever sees. It is attached to the WebView only while
     * the main frame is on the gateway's origin (see {@link #syncBridge(String)}),
     * so a navigation to any other site cannot reach token()/forget().
     */
    private final Bridge bridge = new Bridge();
    /**
     * Main-frame URL recorded when a navigation starts. The JS bridge runs on a
     * dedicated thread where WebView.getUrl() is not safe to call, so the value
     * captured on the UI thread is what the origin gate compares.
     */
    private volatile String pageUrl = "";
    /** Set from ApplicationInfo: release builds keep page console output out of logcat. */
    private boolean debuggable;
    /** True while the first-contact certificate dialog is waiting for an answer. */
    private boolean certificatePromptOpen;
    private boolean setupMode;
    private boolean backPending;
    /** Set once the page answered the back probe; a silent WebView never hangs the gesture. */
    private volatile boolean backHookSeen;
    private volatile boolean pageLoaded;
    private String serverId;
    private ValueCallback<Uri[]> filePathCallback;
    /** The content:// URL a capture writes to, so it can be cleaned up after. */
    private Uri captureUri;
    private final ExecutorService io = Executors.newSingleThreadExecutor();

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        debuggable = (getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        baseUrl = trimUrl(prefs.getString(KEY_URL, ""));
        token = prefs.getString(KEY_TOKEN, "");
        serverName = prefs.getString(KEY_NAME, "dsh-PEC");
        serverId = prefs.getString(KEY_SERVER_ID, "");

        root = new FrameLayout(this);
        root.setBackgroundColor(getColor(R.color.dsh_bg));
        setContentView(root);

        sweepStalePhotos();

        if (baseUrl.isEmpty() || token.isEmpty()) showSetup();
        else showWeb();

        handleDeepLink(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        handleDeepLink(intent);
    }

    // ---------------------------------------------------------------- deep links

    /**
     * A ccdsh://pair link is only a *suggestion*: it never connects and never
     * overwrites a working pairing. The target must parse as http(s) with an
     * explicit port, and the user has to confirm before the form is filled.
     */
    private void handleDeepLink(Intent intent) {
        if (intent == null || intent.getData() == null) return;
        Uri data = intent.getData();
        if (data.getScheme() == null || !"ccdsh".equalsIgnoreCase(data.getScheme())) return;
        String host = data.getHost();
        if (host == null || !"pair".equalsIgnoreCase(host.trim())) return;
        Uri target = parsePairTarget(data.getQueryParameter("url"));
        if (target == null) {
            Toast.makeText(this, "配对链接无效：需要一个带端口的 http(s) 地址", Toast.LENGTH_LONG).show();
            return;
        }
        final String url = trimUrl(target.toString());
        String rawCode = data.getQueryParameter("code");
        final String code = rawCode == null ? "" : rawCode.trim();
        String targetHost = target.getHost();
        String currentHost = Uri.parse(baseUrl).getHost();
        final boolean replacing = !token.isEmpty() && currentHost != null
                && targetHost != null && !currentHost.equalsIgnoreCase(targetHost);
        StringBuilder message = new StringBuilder("来自外部链接的配对请求。\n\n目标电脑：");
        message.append(targetHost).append("\n地址：").append(url);
        if (!code.isEmpty()) message.append("\n配对码：").append(code);
        if (replacing) message.append("\n\n注意：这会解绑当前电脑（").append(currentHost).append("）。");
        new AlertDialog.Builder(this)
                .setTitle("确认配对")
                .setMessage(message.toString())
                .setPositiveButton(replacing ? "解绑并继续" : "填入地址",
                        (dialog, which) -> fillSetupForm(url, code, replacing))
                .setNegativeButton("取消", null)
                .show();
    }

    /** Put a confirmed target into the pairing form; connecting stays a separate tap. */
    private void fillSetupForm(String url, String code, boolean replacing) {
        if (!setupMode || setupUrlInput == null) showSetup();
        setupUrlInput.setText(url);
        setupCodeInput.setText(code == null ? "" : code);
        setupMessage.setText(replacing ? "确认后点“连接”，当前电脑的配对会被替换" : "");
    }

    // ---------------------------------------------------------------- setup

    private void showSetup() {
        setupMode = true;
        root.removeAllViews();
        web = null;

        ScrollView scroll = new ScrollView(this);
        LinearLayout column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        int pad = dp(22);
        column.setPadding(pad, dp(38), pad, dp(28));
        scroll.addView(column, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        TextView title = text("dsh-PEC", 30, R.color.dsh_text, true);
        column.addView(title);

        TextView subtitle = text("把手机接到电脑上的 DeepSeek Harness。\n在电脑 DSH 里启用 dsh-PEC 插件后，输入它显示的 6 位配对码即可。", 14, R.color.dsh_text_secondary, false);
        subtitle.setPadding(0, dp(8), 0, dp(20));
        column.addView(subtitle);

        TextView discoverLabel = text("① 找到这台电脑", 13, R.color.dsh_text_tertiary, true);
        column.addView(discoverLabel);

        LinearLayout found = new LinearLayout(this);
        found.setOrientation(LinearLayout.VERTICAL);
        found.setTag("found");
        column.addView(found, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        Button scan = button("在同一 Wi-Fi 下自动查找", true);
        scan.setOnClickListener(v -> startDiscovery(found, scan));
        column.addView(scan, lp(pad, 10));

        // Scanning beats typing: the QR on the PC already carries the address
        // (LAN or Tailscale) and the 6-digit code, so a phone on another network
        // can pair without knowing what the PC's IP is.
        Button scanQr = button("扫一扫电脑上的二维码", true);
        scanQr.setOnClickListener(v -> startQrScanner());
        column.addView(scanQr, lp(0, 8));

        Button scanImage = smallButton("从相册选二维码图片");
        scanImage.setOnClickListener(v -> pickQrImage());
        column.addView(scanImage, lp(0, 2));

        TextView manualLabel = text("② 或者直接填写地址（异地用 Tailscale IP）", 13, R.color.dsh_text_tertiary, true);
        manualLabel.setPadding(0, dp(18), 0, dp(4));
        column.addView(manualLabel);

        EditText urlInput = input("http://192.168.1.100:7317", InputType.TYPE_TEXT_VARIATION_URI);
        urlInput.setTag("url");
        column.addView(urlInput, lp(0, 6));

        TextView codeLabel = text("③ 配对码（第一次配对可留空）", 13, R.color.dsh_text_tertiary, true);
        codeLabel.setPadding(0, dp(16), 0, dp(4));
        column.addView(codeLabel);

        EditText codeInput = input("123456", InputType.TYPE_CLASS_NUMBER);
        codeInput.setTag("code");
        codeInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, 22);
        column.addView(codeInput, lp(0, 6));

        TextView message = text("", 13, R.color.dsh_danger, false);
        message.setTag("message");
        message.setPadding(0, dp(12), 0, 0);
        column.addView(message);

        Button connect = button("连接", false);
        setupUrlInput = urlInput;
        setupCodeInput = codeInput;
        setupMessage = message;
        setupConnect = connect;
        connect.setOnClickListener(v -> connectFromSetup());
        column.addView(connect, lp(0, 18));

        TextView hint = text("第一次配对不用输码：只要手机和电脑在同一 Wi-Fi（或都连了 Tailscale），点“连接”就能进。以后再加手机才需要电脑上显示的 6 位码。", 12, R.color.dsh_text_tertiary, false);
        hint.setPadding(0, dp(14), 0, 0);
        column.addView(hint);

        root.addView(scroll);
        setupView = column;
    }

    // ---------------------------------------------------------------- qr scan

    /** Setup-screen widgets, so a scan can fill them and connect in one step. */
    private EditText setupUrlInput;
    private EditText setupCodeInput;
    private TextView setupMessage;
    private Button setupConnect;

    private void startQrScanner() {
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.CAMERA}, REQ_SCAN_PERMISSION);
            return;
        }
        startActivityForResult(new Intent(this, ScanActivity.class), REQ_SCAN);
    }

    private void pickQrImage() {
        Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("image/*");
        try {
            startActivityForResult(Intent.createChooser(intent, "选择二维码图片"), REQ_SCAN_IMAGE);
        } catch (Exception error) {
            Toast.makeText(this, "打不开相册", Toast.LENGTH_SHORT).show();
        }
    }

    /** Accepts the plugin's deep link, or a bare http(s) address; else null. */
    static String[] parseScanPayload(String text) {
        return PairPayload.parse(text);
    }

    /**
     * Fill the setup fields from a scan; the user then confirms the target
     * before anything is connected (a QR is attacker-supplied input).
     */
    private void applyScannedText(String text) {
        String[] parsed = parseScanPayload(text);
        if (parsed == null) {
            Toast.makeText(this, "这不是 dsh-PEC 的配对二维码", Toast.LENGTH_LONG).show();
            return;
        }
        String url = trimUrl(parsed[0] == null ? "" : parsed[0]);
        String code = parsed[1] == null ? "" : parsed[1].trim();
        if (url.isEmpty()) {
            Toast.makeText(this, "二维码里没有电脑地址", Toast.LENGTH_LONG).show();
            return;
        }
        Uri target = parsePairTarget(url);
        if (target == null) {
            Toast.makeText(this, "二维码里的地址无效：需要一个带端口的 http(s) 地址", Toast.LENGTH_LONG).show();
            return;
        }
        if (!setupMode || setupUrlInput == null) showSetup();
        setupUrlInput.setText(url);
        setupCodeInput.setText(code);
        setupMessage.setText("");
        final String targetHost = target.getHost();
        final int targetPort = target.getPort();
        new AlertDialog.Builder(this)
                .setTitle("确认连接")
                .setMessage("即将连接到 " + targetHost + ":" + targetPort + "（" + url + "），是否继续？")
                .setPositiveButton("连接", (dialog, which) -> {
                    setupMessage.setText("");
                    connectFromSetup();
                })
                .setNegativeButton("取消", (dialog, which) -> setupMessage.setText("已填好地址，未连接"))
                .setOnCancelListener(dialog -> {
                    if (setupMessage != null) setupMessage.setText("已填好地址，未连接");
                })
                .show();
    }

    private void connectFromSetup() {
        if (setupUrlInput == null) return;
        String url = trimUrl(setupUrlInput.getText().toString());
        String code = setupCodeInput.getText().toString().trim();
        setupMessage.setText("");
        if (url.isEmpty()) {
            setupMessage.setText("请填写电脑地址");
            return;
        }
        if (!code.isEmpty() && code.length() != 6) {
            setupMessage.setText("配对码是 6 位数字；第一次配对可以留空直接连接");
            return;
        }
        setupConnect.setEnabled(false);
        setupConnect.setText("连接中…");
        io.execute(() -> pair(url, code, setupConnect, setupMessage));
    }

    /** Decode a QR from an image picked out of the gallery (no camera needed). */
    private String decodeQrImage(Uri uri) {
        try (InputStream stream = getContentResolver().openInputStream(uri)) {
            android.graphics.Bitmap bitmap = android.graphics.BitmapFactory.decodeStream(stream);
            if (bitmap == null) return null;
            return ScanActivity.decodeBitmap(bitmap);
        } catch (Exception error) {
            return null;
        }
    }

    private void startDiscovery(LinearLayout container, Button trigger) {
        container.removeAllViews();
        trigger.setEnabled(false);
        trigger.setText("正在查找…");
        io.execute(() -> {
            List<JSONObject> servers = Discovery.find(1800);
            runOnUiThread(() -> {
                trigger.setEnabled(true);
                trigger.setText("重新查找");
                if (servers.isEmpty()) {
                    TextView none = text("没找到。确认手机和电脑在同一 Wi-Fi，或直接填写地址。", 13, R.color.dsh_warn, false);
                    none.setPadding(0, dp(8), 0, dp(8));
                    container.addView(none);
                    return;
                }
                for (JSONObject server : servers) {
                    String url = "http://" + server.optString("address") + ":" + server.optInt("port", 7317);
                    String name = server.optString("name", "DeepSeek Harness");
                    Button item = button(name + "\n" + url, false);
                    item.setAllCaps(false);
                    item.setOnClickListener(v -> {
                        View urlField = setupView.findViewWithTag("url");
                        if (urlField instanceof EditText) ((EditText) urlField).setText(url);
                        View codeField = setupView.findViewWithTag("code");
                        if (codeField instanceof EditText) codeField.requestFocus();
                    });
                    container.addView(item, lp(0, 8));
                }
            });
        });
    }

    private void pair(String url, String code, Button connect, TextView message) {
        try {
            JSONObject body = new JSONObject();
            body.put("code", code);
            body.put("name", android.os.Build.MANUFACTURER + " " + android.os.Build.MODEL);
            body.put("platform", "Android " + android.os.Build.VERSION.RELEASE);
            body.put("userAgent", "dsh-PEC/" + appVersion());
            HttpURLConnection conn = (HttpURLConnection) new URL(url + "/api/pair").openConnection();
            conn.setRequestMethod("POST");
            conn.setRequestProperty("content-type", "application/json");
            conn.setConnectTimeout(8000);
            conn.setReadTimeout(15000);
            conn.setDoOutput(true);
            try (OutputStream out = conn.getOutputStream()) {
                out.write(body.toString().getBytes(StandardCharsets.UTF_8));
            }
            int status = conn.getResponseCode();
            InputStream stream = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            String text = readAll(stream);
            if (status != 200) {
                runOnUiThread(() -> {
                    connect.setEnabled(true);
                    connect.setText("连接");
                    message.setText(status == 401 ? "配对码不对或已过期，请在电脑上看新码" : "连接失败（HTTP " + status + "）");
                });
                return;
            }
            JSONObject result = new JSONObject(text);
            String newToken = result.optString("token");
            String name = result.optJSONObject("server") != null
                    ? result.optJSONObject("server").optString("name", "dsh-PEC") : "dsh-PEC";
            String id = result.optJSONObject("server") != null
                    ? result.optJSONObject("server").optString("id", "") : "";
            prefs.edit().putString(KEY_URL, url).putString(KEY_TOKEN, newToken)
                    .putString(KEY_NAME, name).putString(KEY_SERVER_ID, id).apply();
            baseUrl = url;
            token = newToken;
            serverName = name;
            serverId = id;
            runOnUiThread(() -> {
                Toast.makeText(this, "已连接", Toast.LENGTH_SHORT).show();
                showWeb();
            });
        } catch (Exception error) {
            runOnUiThread(() -> {
                connect.setEnabled(true);
                connect.setText("连接");
                message.setText("连不上：" + error.getMessage());
            });
        }
    }

    // ---------------------------------------------------------------- web

    @SuppressLint("AddJavascriptInterface")
    private void showWeb() {
        setupMode = false;
        pageUrl = baseUrl;
        root.removeAllViews();

        LinearLayout column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        column.setBackgroundColor(getColor(R.color.dsh_bg));
        root.addView(column);

        // The page owns the whole surface (header, sessions, composer); the
        // shell only contributes the connection progress line and recovery.
        statusBar = null;

        progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progress.setMax(100);
        progress.setVisibility(View.GONE);
        column.addView(progress, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(2)));

        web = new WebView(this);
        web.setBackgroundColor(getColor(R.color.dsh_bg));
        column.addView(web, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        // The page is remote code: it must not be able to reach file:// or
        // content:// URLs (and file:// pages must not reach the network).
        settings.setAllowFileAccess(false);
        // Content access stays ON: the file chooser hands WebView `content://`
        // URIs from DocumentsUI/PhotoProvider, and revoking content access breaks
        // the composer's photo/file upload (the page reads the picked URI).
        settings.setAllowContentAccess(true);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setUserAgentString(settings.getUserAgentString() + " dsh-PEC/" + appVersion());
        if (android.os.Build.VERSION.SDK_INT >= 29) {
            // The page ships its own light and dark palettes (mirrored from the
            // desktop's ui-theme); the automatic WebView darkening would invert
            // the light theme, so it stays off.
            settings.setForceDark(WebSettings.FORCE_DARK_OFF);
        }

        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        cookies.setCookie(baseUrl, "ccdsh_token=" + token + "; path=/");

        // Installed now for the first load, then re-evaluated on every main-frame
        // navigation by onPageStarted: only our own origin keeps the bridge.
        web.addJavascriptInterface(bridge, "CCDSH");
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(android.webkit.ConsoleMessage message) {
                // Only a debuggable build may put page text into logcat; a release
                // APK must not hand any log reader a transcript of the UI.
                if (debuggable) {
                    android.util.Log.i("ccdsh-web", message.message() + " @" + message.lineNumber());
                }
                return true;
            }

            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                if (progress == null) return;
                progress.setVisibility(newProgress >= 100 ? View.GONE : View.VISIBLE);
                progress.setProgress(newProgress);
            }

            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                // The WebView keeps exactly one live callback, and calling it twice
                // kills the renderer. Release a stale one before arming the new one.
                cancelFileChooser();

                // The page has two inputs: one with `capture` (camera) and one
                // `multiple` (gallery). Accept types decide whether the gallery
                // may show videos/documents; capture is an image-only intent.
                boolean imagesOnly = wantsImages(params);
                if (params != null && params.isCaptureEnabled()) {
                    Uri target = null;
                    try {
                        target = newPhotoUri();
                        Intent capture = captureIntent(target);
                        filePathCallback = callback;
                        captureUri = target;
                        startActivityForResult(capture, REQ_CAPTURE);
                        return true;
                    } catch (Exception error) {
                        // No camera app (or no usable cache): say so and fall back
                        // to the gallery rather than leaving the page waiting.
                        if (target != null) deletePhoto(target);
                        filePathCallback = null;
                        captureUri = null;
                        Toast.makeText(MainActivity.this, "打不开相机，试试从相册选择", Toast.LENGTH_SHORT).show();
                    }
                }
                return openPicker(callback, params, imagesOnly);
            }
        });

        web.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                // Attach the JS bridge for our origin only, and detach it before any
                // other site gets a chance to run script in this WebView.
                syncBridge(url);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (uri == null || uri.getScheme() == null) return true;
                String scheme = uri.getScheme().toLowerCase(Locale.ROOT);
                // Only http(s) may ever leave the app. intent:, file:, content: and
                // javascript: URLs are refused outright so a redirect cannot launch
                // another component here or execute script outside the page.
                if (!"http".equals(scheme) && !"https".equals(scheme)) return true;
                // Same scheme+host+port stays inside the WebView; anything else is
                // an external browser, which never inherits this app's pairing token.
                if (isSameOrigin(uri.toString())) return false;
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                } catch (Exception ignored) {
                }
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                pageLoaded = true;
                if (progress != null) progress.setVisibility(View.GONE);
                setStatus(serverName);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, android.webkit.WebResourceError error) {
                if (request.isForMainFrame()) showError("连不上电脑上的 dsh-PEC 插件\n" + error.getDescription());
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                // Self-signed LAN/Tailscale certificates are expected, but only for
                // our own gateway and only with the user's explicit consent on first
                // sight; a changed pin is always a hard failure.
                handleSslError(handler, error);
            }
        });

        web.setDownloadListener((url, userAgent, contentDisposition, mimeType, length) -> {
            try {
                DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
                // The pairing token is a bearer credential for our own gateway; a
                // download living on any other origin must not carry it.
                if (isSameOrigin(url)) {
                    request.addRequestHeader("Authorization", "Bearer " + token);
                    request.addRequestHeader("Cookie", "ccdsh_token=" + token);
                }
                request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS,
                        android.webkit.URLUtil.guessFileName(url, contentDisposition, mimeType));
                DownloadManager manager = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
                manager.enqueue(request);
                Toast.makeText(this, "开始下载", Toast.LENGTH_SHORT).show();
            } catch (Exception error) {
                Toast.makeText(this, "下载失败：" + error.getMessage(), Toast.LENGTH_LONG).show();
            }
        });

        web.loadUrl("about:blank");
        loadWithRecovery();
        getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
    }

    // ---------------------------------------------------------------- connect

    /**
     * Load the stored URL without ever leaving a blank WebView behind: prove the
     * server answers first, and when the saved address is dead (Tailscale turned
     * off, another Wi-Fi) look for the same server on the LAN and switch to it.
     */
    private void loadWithRecovery() {
        final String target = baseUrl;
        if (web == null || target == null || target.isEmpty()) return;
        pageLoaded = false;
        io.execute(() -> {
            if (ping(target)) {
                runOnUiThread(() -> loadPage(target));
                return;
            }
            String lan = findLanUrl();
            if (lan != null) {
                baseUrl = lan;
                prefs.edit().putString(KEY_URL, lan).apply();
                runOnUiThread(() -> {
                    Toast.makeText(this, "已切换到局域网地址", Toast.LENGTH_SHORT).show();
                    loadPage(lan);
                });
                return;
            }
            runOnUiThread(() -> showError("连不上电脑上的 dsh-PEC 插件。\n\n"
                    + "刚关掉 Tailscale 的话，点「在局域网里查找」，它会广播找这台电脑。"));
        });
    }

    private void loadPage(String url) {
        final WebView target = web;
        if (target == null) return;
        pageLoaded = false;
        target.loadUrl(url + "/");
        target.postDelayed(() -> {
            if (!pageLoaded && web == target && errorView == null) {
                showError("页面加载超时。\n\n电脑上的插件可能换了地址，或者手机不在同一个网络。");
            }
        }, LOAD_TIMEOUT_MS);
    }

    /** True when the gateway answers /api/ping within a couple of seconds. */
    private boolean ping(String base) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(base + "/api/ping").openConnection();
            conn.setConnectTimeout(2500);
            conn.setReadTimeout(2500);
            conn.setRequestMethod("GET");
            if (conn.getResponseCode() != 200) return false;
            return readAll(conn.getInputStream()).contains("\"ok\":true");
        } catch (Exception error) {
            return false;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    /**
     * Broadcast for the same server (by id when we know it, otherwise any
     * answering one) and return its LAN URL. Tailscale addresses are skipped:
     * they are exactly what just failed to answer.
     */
    private String findLanUrl() {
        try {
            for (JSONObject server : Discovery.find(1600)) {
                String address = server.optString("address", "");
                if (address.isEmpty() || address.startsWith("100.")) continue;
                String id = server.optString("serverId", "");
                if (!serverId.isEmpty() && !id.isEmpty() && !id.equals(serverId)) continue;
                String url = "http://" + address + ":" + server.optInt("port", 7317);
                if (ping(url)) return url;
            }
        } catch (Exception ignored) {
        }
        return null;
    }

    private void showMenu() {
        String[] items = {"重新配对 / 换一台电脑", "在浏览器中打开", "关于"};
        new AlertDialog.Builder(this)
                .setItems(items, (dialog, which) -> {
                    if (which == 0) {
                        prefs.edit().remove(KEY_URL).remove(KEY_TOKEN).apply();
                        baseUrl = "";
                        token = "";
                        showSetup();
                    } else if (which == 1) {
                        // Never hand the pairing token to a third-party browser:
                        // open the plain address and let the browser pair itself.
                        try {
                            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(baseUrl + "/")));
                            Toast.makeText(MainActivity.this,
                                    "外部浏览器不带配对令牌，请在本应用内使用", Toast.LENGTH_LONG).show();
                        } catch (Exception ignored) {
                        }
                    } else {
                        new AlertDialog.Builder(this)
                                .setTitle("dsh-PEC " + appVersion())
                                .setMessage("手机操控电脑上的 DeepSeek Harness。\n\n电脑端：DSH 插件 dsh-PEC 提供网关与会话控制。\n手机端：本应用只负责配对、信任与承载界面。")
                                .setPositiveButton("好", null)
                                .show();
                    }
                })
                .show();
    }

    private void showError(String message) {
        if (web == null) return;
        errorView = errorOverlay(message);
        root.addView(errorView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setStatus("未连接");
    }

    private View errorOverlay(String message) {
        LinearLayout column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        column.setGravity(Gravity.CENTER);
        column.setBackgroundColor(getColor(R.color.dsh_bg));
        column.setPadding(dp(30), dp(30), dp(30), dp(30));

        TextView title = text("连接中断", 22, R.color.dsh_text, true);
        column.addView(title);

        TextView detail = text(message, 14, R.color.dsh_text_secondary, false);
        detail.setGravity(Gravity.CENTER);
        detail.setPadding(0, dp(12), 0, dp(24));
        column.addView(detail);

        Button retry = button("重试", false);
        retry.setOnClickListener(v -> {
            if (errorView != null) root.removeView(errorView);
            errorView = null;
            loadWithRecovery();
            setStatus(serverName);
        });
        column.addView(retry, lp(0, 6));

        Button findLan = button("在局域网里查找", true);
        findLan.setOnClickListener(v -> {
            if (errorView != null) root.removeView(errorView);
            errorView = null;
            loadWithRecovery();
        });
        column.addView(findLan, lp(0, 8));

        Button other = button("换一台电脑", true);
        other.setOnClickListener(v -> {
            prefs.edit().remove(KEY_URL).remove(KEY_TOKEN).apply();
            baseUrl = "";
            token = "";
            if (errorView != null) root.removeView(errorView);
            errorView = null;
            showSetup();
        });
        column.addView(other, lp(0, 10));
        return column;
    }

    private void setStatus(String text) {
        if (statusBar != null) statusBar.setText(text);
    }

    // ---------------------------------------------------------------- trust

    /**
     * TLS is no longer "trust anything once": only a certificate error raised for
     * our own gateway's origin is even considered, and then there are exactly
     * three outcomes —
     *   pin exists and matches  -> proceed,
     *   pin exists and differs  -> cancel (the server changed under us),
     *   no pin yet              -> ask the user to compare the SHA-256 fingerprint;
     *                              only an explicit "trust" proceeds and remembers it.
     */
    private void handleSslError(SslErrorHandler handler, SslError error) {
        if (handler == null) return;
        if (error == null) {
            handler.cancel();
            return;
        }
        if (!isSameOrigin(error.getUrl())) {
            handler.cancel();
            return;
        }
        final String key = pinKey(baseUrl);
        final String fingerprint;
        try {
            fingerprint = certificateFingerprint(error.getCertificate());
        } catch (Exception exception) {
            handler.cancel();
            return;
        }
        if (key.isEmpty() || fingerprint.isEmpty()) {
            handler.cancel();
            return;
        }
        String stored = prefs.getString(key, "");
        if (!stored.isEmpty()) {
            if (stored.equals(fingerprint)) handler.proceed();
            else handler.cancel();
            return;
        }
        // The handler settles exactly once and only on the main thread: the dialog
        // below is the sole path that can still answer it.
        final SslErrorHandler settle = handler;
        runOnUiThread(() -> promptCertificate(settle, key, fingerprint));
    }

    /** SHA-256 of the certificate, as 64 lowercase hex characters. */
    private static String certificateFingerprint(SslCertificate certificate) throws Exception {
        if (certificate == null) return "";
        byte[] der = null;
        Bundle state = SslCertificate.saveState(certificate);
        if (state != null) der = state.getByteArray("x509-certificate");
        if (der == null || der.length == 0) {
            // Not every stack exposes the DER blob; the textual form is stable for
            // a given certificate, which is all a pin comparison needs.
            der = certificate.toString().getBytes(StandardCharsets.UTF_8);
        }
        return sha256(der);
    }

    /** Ask before pinning a certificate. Cancel and back both mean "reject". */
    private void promptCertificate(final SslErrorHandler handler, final String key, final String fingerprint) {
        final boolean[] settled = new boolean[1];
        if (certificatePromptOpen) {
            // One question at a time; extra handlers from the same burst are refused.
            handler.cancel();
            return;
        }
        if (isFinishing() || isDestroyed()) {
            handler.cancel();
            return;
        }
        certificatePromptOpen = true;
        String host = Uri.parse(baseUrl).getHost();
        try {
            new AlertDialog.Builder(this)
                    .setTitle("是否信任这台电脑的证书")
                    .setMessage("第一次连接 " + host + "，它的证书不是公共 CA 签发的"
                            + "（局域网 / Tailscale 自签证书属于正常）。\n\nSHA-256 指纹：\n" + fingerprint
                            + "\n\n只有确认这是你这台电脑的证书才应信任；以后指纹变了会直接拒绝连接。")
                    .setPositiveButton("信任并记住", (dialog, which) -> {
                        if (settled[0]) return;
                        settled[0] = true;
                        certificatePromptOpen = false;
                        prefs.edit().putString(key, fingerprint).apply();
                        handler.proceed();
                    })
                    .setNegativeButton("取消", (dialog, which) -> {
                        if (settled[0]) return;
                        settled[0] = true;
                        certificatePromptOpen = false;
                        handler.cancel();
                    })
                    .setOnCancelListener(dialog -> {
                        if (settled[0]) return;
                        settled[0] = true;
                        certificatePromptOpen = false;
                        handler.cancel();
                    })
                    .show();
        } catch (Exception error) {
            if (settled[0]) return;
            settled[0] = true;
            certificatePromptOpen = false;
            handler.cancel();
        }
    }

    /**
     * Pin storage key, scoped by host *and* port: two gateways on the same machine
     * (or the same host on another port) must never share a trust decision. A pin
     * written by an older build under "pin:&lt;host&gt;" is simply not read, so
     * that upgrade path behaves like a first contact — the dialog asks again.
     */
    private static String pinKey(String url) {
        Uri uri = Uri.parse(url == null ? "" : url.trim());
        String host = uri.getHost();
        if (host == null || host.isEmpty()) return "";
        int port = uri.getPort();
        if (port < 0) {
            String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
            if ("https".equals(scheme)) port = 443;
            else if ("http".equals(scheme)) port = 80;
        }
        if (port <= 0) return "";
        return "pin:" + host.toLowerCase(Locale.ROOT) + ":" + port;
    }

    // ---------------------------------------------------------------- origin

    /**
     * Canonical "scheme://host:port" for a URL (default port filled in), or null
     * when the value has no usable origin. Two URLs are the same origin only when
     * all three parts match.
     */
    private static String originOf(String url) {
        if (url == null) return null;
        String text = url.trim();
        if (text.isEmpty()) return null;
        Uri uri;
        try {
            uri = Uri.parse(text);
        } catch (Exception error) {
            return null;
        }
        String scheme = uri.getScheme();
        String host = uri.getHost();
        if (scheme == null || host == null || host.isEmpty()) return null;
        scheme = scheme.toLowerCase(Locale.ROOT);
        int port = uri.getPort();
        if (port < 0) {
            if ("https".equals(scheme)) port = 443;
            else if ("http".equals(scheme)) port = 80;
            else return null;
        }
        if (port <= 0) return null;
        return scheme + "://" + host.toLowerCase(Locale.ROOT) + ":" + port;
    }

    /** True only when both URLs exist and their scheme, host and port all match. */
    private boolean isSameOrigin(String url) {
        String base = originOf(baseUrl);
        return base != null && base.equals(originOf(url));
    }

    /** The page the user is looking at, read as safely as the calling thread allows. */
    private String currentPageUrl() {
        WebView view = web;
        if (view != null) {
            try {
                if (Looper.myLooper() == Looper.getMainLooper()) {
                    String url = view.getUrl();
                    if (url != null && !url.isEmpty()) return url;
                }
            } catch (Exception ignored) {
                // A torn-down WebView falls back to the URL recorded at navigation.
            }
        }
        return pageUrl == null ? "" : pageUrl;
    }

    /** True when the live page (or the last committed navigation) is our origin. */
    private boolean pageIsTrusted() {
        return isSameOrigin(currentPageUrl());
    }

    /**
     * (Re)install the JS bridge for the frame that is about to run. Removing first
     * keeps repeated calls idempotent: the interface exists only while the main
     * frame is on the gateway's own scheme+host+port.
     */
    private void syncBridge(String url) {
        WebView view = web;
        if (view == null) return;
        pageUrl = url == null ? "" : url;
        try {
            view.removeJavascriptInterface("CCDSH");
        } catch (Exception ignored) {
        }
        if (isSameOrigin(url)) {
            try {
                view.addJavascriptInterface(bridge, "CCDSH");
            } catch (Exception ignored) {
            }
        }
    }

    // ---------------------------------------------------------------- lifecycle

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        if (requestCode != REQ_SCAN_PERMISSION) return;
        if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) {
            startActivityForResult(new Intent(this, ScanActivity.class), REQ_SCAN);
        } else {
            Toast.makeText(this, "没有相机权限，可以用「从相册选二维码图片」", Toast.LENGTH_LONG).show();
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_SCAN) {
            String text = data == null ? null : data.getStringExtra(ScanActivity.EXTRA_TEXT);
            String error = data == null ? null : data.getStringExtra(ScanActivity.EXTRA_ERROR);
            if (resultCode == RESULT_OK && text != null) applyScannedText(text);
            else if (error != null && !"cancelled".equals(error)) {
                Toast.makeText(this, error, Toast.LENGTH_LONG).show();
            }
            return;
        }
        if (requestCode == REQ_SCAN_IMAGE) {
            if (resultCode == RESULT_OK && data != null && data.getData() != null) {
                final Uri uri = data.getData();
                io.execute(() -> {
                    String text = decodeQrImage(uri);
                    runOnUiThread(() -> {
                        if (text == null) {
                            Toast.makeText(this, "图片里没有识别到二维码", Toast.LENGTH_LONG).show();
                        } else {
                            applyScannedText(text);
                        }
                    });
                });
            }
            return;
        }
        if (requestCode == REQ_CAPTURE) {
            Uri shot = null;
            // Some camera apps return RESULT_OK without a file (the user pressed
            // back inside the camera). Only hand back a shot that really landed.
            if (resultCode == RESULT_OK && captureUri != null && photoExists(captureUri)) shot = captureUri;
            else if (captureUri != null) deletePhoto(captureUri);
            captureUri = null;
            sweepStalePhotos();
            finishFileChooser(shot == null ? null : new Uri[]{shot});
            return;
        }
        if (requestCode == REQ_FILE) {
            Uri[] result = null;
            if (resultCode == RESULT_OK && data != null) result = pickedUris(data);
            finishFileChooser(result);
        }
    }

    // ------------------------------------------------------------- file chooser

    /**
     * Hand the page its answer exactly once. Every exit path — picked, cancelled,
     * camera failed, activity recreated — funnels through here, because a second
     * onReceiveValue() crashes the WebView renderer.
     */
    private void finishFileChooser(Uri[] result) {
        ValueCallback<Uri[]> callback = filePathCallback;
        filePathCallback = null;
        if (callback == null) return;
        try {
            callback.onReceiveValue(result);
        } catch (Exception ignored) {
            // The page can be gone (tab closed, WebView torn down) while the
            // camera app still holds the result; that must not crash the shell.
        }
    }

    /** Release a callback the page left hanging (a second chooser, or teardown). */
    private void cancelFileChooser() {
        captureUri = null;
        finishFileChooser(null);
    }

    /**
     * The page asked for images only; anything else keeps the general picker.
     *
     * An input without an `accept` attribute can arrive as an empty string or a
     * wildcard MIME type, and "no type is a non-image" must not be read as
     * "images only" — that bug made the 文件 entry open a photo picker.
     */
    private static boolean wantsImages(WebChromeClient.FileChooserParams params) {
        if (params == null) return false;
        String[] types = params.getAcceptTypes();
        if (types == null || types.length == 0) return false;
        boolean sawType = false;
        for (String type : types) {
            if (type == null) continue;
            for (String part : type.split(",")) {
                String value = part.trim().toLowerCase(java.util.Locale.ROOT);
                if (value.isEmpty()) continue;
                sawType = true;
                // "image/*", "image/jpeg": the gallery must only offer images.
                if (!value.startsWith("image/") && !value.equals("image")) return false;
            }
        }
        return sawType;
    }

    private boolean openPicker(ValueCallback<Uri[]> callback, WebChromeClient.FileChooserParams params,
                               boolean imagesOnly) {
        Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType(imagesOnly ? "image/*" : "*/*");
        if (params != null && params.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
            intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        }
        filePathCallback = callback;
        try {
            startActivityForResult(Intent.createChooser(intent, imagesOnly ? "选择图片" : "选择文件"), REQ_FILE);
            return true;
        } catch (Exception error) {
            // Answer the page instead of leaving the file input waiting forever.
            finishFileChooser(null);
            Toast.makeText(this, "打不开相册，请检查系统文件选择器", Toast.LENGTH_SHORT).show();
            return true;
        }
    }

    /** Both shapes the system picker can return: one URI, or a clipped batch. */
    private static Uri[] pickedUris(Intent data) {
        ClipData clip = data.getClipData();
        if (clip != null && clip.getItemCount() > 0) {
            Uri[] uris = new Uri[clip.getItemCount()];
            for (int i = 0; i < clip.getItemCount(); i++) {
                uris[i] = clip.getItemAt(i).getUri();
            }
            // The page caps the count anyway; nulls would break its FileList.
            List<Uri> clean = new ArrayList<>();
            for (Uri uri : uris) if (uri != null) clean.add(uri);
            return clean.isEmpty() ? null : clean.toArray(new Uri[0]);
        }
        Uri single = data.getData();
        return single == null ? null : new Uri[]{single};
    }

    private Intent captureIntent(Uri target) {
        Intent intent = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
        // No CAMERA permission on purpose: ACTION_IMAGE_CAPTURE lets the camera
        // app use its own permission, while requesting CAMERA here would force a
        // runtime grant we have no UI for.
        intent.putExtra(MediaStore.EXTRA_OUTPUT, target);
        // Resolve first so an absent camera app is a clean fallback, not a crash.
        if (intent.resolveActivity(getPackageManager()) == null) throw new IllegalStateException("no camera");
        // On API 21+ the clipData + flag path is what grants the camera app write
        // access on every OEM; setData alone is not enough on some ROMs.
        intent.setClipData(ClipData.newRawUri("photo", target));
        // The camera app needs to *write* the shot, so that grant travels with the
        // intent. The explicit grant below is read-only: no component is handed a
        // read+write pair just for resolving the intent.
        intent.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        for (ResolveInfo info : getPackageManager().queryIntentActivities(intent, PackageManager.MATCH_DEFAULT_ONLY)) {
            grantUriPermission(info.activityInfo.packageName, target, Intent.FLAG_GRANT_READ_URI_PERMISSION);
        }
        return intent;
    }

    /** A fresh, empty file the camera can write; the name is never user input. */
    private Uri newPhotoUri() throws IOException {
        File dir = new File(getCacheDir(), PHOTO_DIR);
        if (!dir.isDirectory() && !dir.mkdirs() && !dir.isDirectory()) {
            throw new IOException("no cache dir");
        }
        String name = "shot-" + System.currentTimeMillis() + ".jpg";
        File file = new File(dir, name);
        if (!file.createNewFile()) throw new IOException("cannot create " + name);
        return Uri.parse("content://" + PhotoProvider.AUTHORITY + "/" + name);
    }

    private boolean photoExists(Uri uri) {
        try {
            File file = photoFile(uri);
            return file != null && file.length() > 0;
        } catch (Exception error) {
            return false;
        }
    }

    private void deletePhoto(Uri uri) {
        try {
            File file = photoFile(uri);
            if (file != null) file.delete();
        } catch (Exception ignored) {
        }
    }

    /** Only ever resolves a name inside cacheDir/photos, never a path from the URI. */
    private File photoFile(Uri uri) {
        if (uri == null || !"content".equals(uri.getScheme())) return null;
        if (!PhotoProvider.AUTHORITY.equals(uri.getAuthority())) return null;
        String name = uri.getLastPathSegment();
        if (name == null || name.isEmpty() || name.contains("/") || name.contains("..")) return null;
        return new File(new File(getCacheDir(), PHOTO_DIR), name);
    }

    /** Shots the page never sent (cancelled, app killed) must not pile up. */
    private void sweepStalePhotos() {
        io.execute(() -> {
            File dir = new File(getCacheDir(), PHOTO_DIR);
            File[] files = dir.listFiles();
            if (files == null) return;
            long cutoff = System.currentTimeMillis() - PHOTO_TTL_MS;
            for (File file : files) {
                if (file.isFile() && file.lastModified() < cutoff) file.delete();
            }
        });
    }

    @Override
    public void onBackPressed() {
        if (setupMode || web == null) {
            super.onBackPressed();
            return;
        }
        // Let the page consume the gesture first: it closes a panel, closes a
        // sheet, or leaves the conversation. Only at the session list does back
        // mean "quit", so an edge swipe inside the app never pops the exit
        // dialog by surprise.
        if (backPending) return;
        backPending = true;
        // Guard: if the WebView never answers (detached renderer, hung JS), release
        // the latch and treat the gesture as unhandled so the user is never stuck.
        final Runnable release = () -> backPending = false;
        web.postDelayed(release, 1500);
        web.evaluateJavascript(
                "(function(){try{return String(!!(window.__ccdshBack&&window.__ccdshBack()))}catch(e){return 'false'}})()",
                value -> {
                    web.removeCallbacks(release);
                    backPending = false;
                    boolean handled = value != null && value.contains("true");
                    if (!handled) confirmExit();
                });
    }

    private void confirmExit() {
        new AlertDialog.Builder(this)
                .setMessage("退出 dsh-PEC？")
                .setPositiveButton("退出", (d, w) -> finish())
                .setNegativeButton("取消", null)
                .show();
    }

    @Override
    protected void onDestroy() {
        // A live chooser callback outlives the WebView and would crash the
        // renderer when the page comes back; settle it before tearing down.
        cancelFileChooser();
        if (web != null) {
            root.removeView(web);
            web.destroy();
            web = null;
        }
        io.shutdownNow();
        super.onDestroy();
    }

    // ---------------------------------------------------------------- bridge

    private class Bridge {
        @JavascriptInterface
        public String token() {
            // The bearer token is only ever handed to a page that is still on the
            // gateway's origin; a navigated-away page gets an empty string.
            if (!pageIsTrusted()) return "";
            return token;
        }

        @JavascriptInterface
        public String baseUrl() {
            if (!pageIsTrusted()) return "";
            return baseUrl;
        }

        @JavascriptInterface
        public String serverName() {
            return serverName;
        }

        /** Readable name the PC shows in its device list. */
        @JavascriptInterface
        public String deviceName() {
            return android.os.Build.MANUFACTURER + " " + android.os.Build.MODEL;
        }

        @JavascriptInterface
        public String devicePlatform() {
            return "Android " + android.os.Build.VERSION.RELEASE;
        }

        @JavascriptInterface
        public void forget() {
            // Cross-origin callers must not be able to unbind the user's computer.
            if (!pageIsTrusted()) return;
            runOnUiThread(() -> {
                prefs.edit().remove(KEY_URL).remove(KEY_TOKEN).apply();
                baseUrl = "";
                token = "";
                showSetup();
            });
        }

        @JavascriptInterface
        public void saveConnection(String newToken, String name) {
            // Same rule as forget(): only our own page may replace the credential.
            if (!pageIsTrusted()) return;
            if (newToken == null || newToken.isEmpty()) return;
            token = newToken;
            if (name != null && !name.isEmpty()) serverName = name;
            prefs.edit().putString(KEY_TOKEN, token).putString(KEY_NAME, serverName).apply();
        }

        @JavascriptInterface
        public void toast(String message) {
            runOnUiThread(() -> Toast.makeText(MainActivity.this, message, Toast.LENGTH_SHORT).show());
        }
    }

    // ---------------------------------------------------------------- ui helpers

    private TextView text(String value, int sp, int colorRes, boolean bold) {
        TextView view = new TextView(this);
        view.setText(value);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        view.setTextColor(getColor(colorRes));
        if (bold) view.setTypeface(Typeface.DEFAULT_BOLD);
        return view;
    }

    private Button button(String label, boolean ghost) {
        Button button = new Button(this);
        button.setText(label);
        button.setAllCaps(false);
        button.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        GradientDrawable background = new GradientDrawable();
        background.setCornerRadius(dp(26));   // pill, like the DeepSeek app's buttons
        if (ghost) {
            background.setColor(getColor(R.color.dsh_ghost_bg));
            background.setStroke(dp(1), getColor(R.color.dsh_ghost_border));
            button.setTextColor(getColor(R.color.dsh_ghost_text));
        } else {
            background.setColor(getColor(R.color.dsh_accent));
            button.setTextColor(getColor(R.color.dsh_accent_text));
        }
        button.setBackground(background);
        button.setElevation(0);
        button.setStateListAnimator(null);
        button.setPadding(dp(16), dp(12), dp(16), dp(12));
        return button;
    }

    private Button smallButton(String label) {
        Button button = new Button(this);
        button.setText(label);
        button.setAllCaps(false);
        button.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        button.setTextColor(getColor(R.color.dsh_text_secondary));
        button.setBackgroundColor(Color.TRANSPARENT);
        button.setPadding(dp(10), dp(4), dp(10), dp(4));
        button.setMinWidth(0);
        button.setMinimumWidth(0);
        return button;
    }

    private EditText input(String hint, int type) {
        EditText input = new EditText(this);
        input.setHint(hint);
        input.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        input.setTextColor(getColor(R.color.dsh_text));
        input.setHintTextColor(getColor(R.color.dsh_text_tertiary));
        input.setInputType(type);
        input.setSingleLine(true);
        GradientDrawable background = new GradientDrawable();
        background.setCornerRadius(dp(10));
        background.setColor(getColor(R.color.dsh_field_bg));
        background.setStroke(dp(1), getColor(R.color.dsh_field_border));
        input.setBackground(background);
        input.setPadding(dp(14), dp(12), dp(14), dp(12));
        return input;
    }

    private LinearLayout.LayoutParams lp(int top, int bottom) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.topMargin = dp(top);
        params.bottomMargin = dp(bottom);
        return params;
    }

    /** Version name straight from the manifest: UA, About and pairing agree. */
    private String appVersion() {
        try {
            return getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
        } catch (Exception error) {
            return "unknown";
        }
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private static String trimUrl(String value) {
        if (value == null) return "";
        String url = value.trim();
        if (url.isEmpty()) return "";
        if (!url.startsWith("http://") && !url.startsWith("https://")) url = "http://" + url;
        while (url.endsWith("/")) url = url.substring(0, url.length() - 1);
        return url;
    }

    /**
     * A link or QR target is only usable when it parses as http(s) with a host and
     * an explicit port; everything else is refused before it can reach the form.
     */
    private static Uri parsePairTarget(String value) {
        if (value == null) return null;
        String text = value.trim();
        if (text.isEmpty()) return null;
        Uri uri;
        try {
            uri = Uri.parse(text);
        } catch (Exception error) {
            return null;
        }
        String scheme = uri.getScheme();
        if (scheme == null) return null;
        scheme = scheme.toLowerCase(Locale.ROOT);
        if (!"http".equals(scheme) && !"https".equals(scheme)) return null;
        String host = uri.getHost();
        if (host == null || host.isEmpty()) return null;
        int port = uri.getPort();
        if (port <= 0 || port > 65535) return null;
        return uri;
    }

    private static String sha256(byte[] data) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        byte[] hash = digest.digest(data);
        StringBuilder builder = new StringBuilder();
        for (byte value : hash) builder.append(String.format("%02x", value));
        return builder.toString();
    }

    private static String readAll(InputStream stream) throws Exception {
        if (stream == null) return "";
        StringBuilder builder = new StringBuilder();
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) builder.append(line);
        }
        return builder.toString();
    }

    // ---------------------------------------------------------------- discovery

    static final class Discovery {
        static List<JSONObject> find(int timeoutMs) {
            List<JSONObject> servers = new ArrayList<>();
            DatagramSocket socket = null;
            try {
                socket = new DatagramSocket();
                socket.setBroadcast(true);
                socket.setSoTimeout(250);
                byte[] payload = "CCDSH-DISCOVER-1".getBytes(StandardCharsets.UTF_8);

                // Android drops the limited broadcast on plenty of Wi-Fi stacks and
                // some access points filter it. Send to every interface's subnet
                // broadcast as well, and repeat: one lost datagram should not mean
                // "not found".
                List<InetAddress> targets = new ArrayList<>();
                targets.add(InetAddress.getByName("255.255.255.255"));
                try {
                    for (NetworkInterface nic : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                        if (!nic.isUp() || nic.isLoopback()) continue;
                        for (InterfaceAddress address : nic.getInterfaceAddresses()) {
                            InetAddress broadcast = address.getBroadcast();
                            if (broadcast != null) targets.add(broadcast);
                        }
                    }
                } catch (Exception ignored) {
                }

                long deadline = System.currentTimeMillis() + timeoutMs;
                int rounds = 0;
                byte[] buffer = new byte[2048];
                while (System.currentTimeMillis() < deadline) {
                    if (rounds < 4) {
                        for (InetAddress target : targets) {
                            try {
                                socket.send(new DatagramPacket(payload, payload.length, target, 55901));
                            } catch (Exception ignored) {
                            }
                        }
                        rounds += 1;
                    }
                    try {
                        DatagramPacket reply = new DatagramPacket(buffer, buffer.length);
                        socket.receive(reply);
                        String text = new String(reply.getData(), 0, reply.getLength(), StandardCharsets.UTF_8);
                        JSONObject object = new JSONObject(text);
                        object.put("address", reply.getAddress().getHostAddress());
                        servers.add(object);
                    } catch (Exception timeout) {
                        // keep waiting until the deadline
                    }
                }
            } catch (Exception ignored) {
            } finally {
                if (socket != null) socket.close();
            }
            return servers;
        }
    }
}
