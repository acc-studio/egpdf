package com.azizcancengiz.egpdf;

import android.Manifest;
import android.app.Activity;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.Rect;
import android.graphics.Typeface;
import android.graphics.pdf.PdfRenderer;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.print.PrintAttributes;
import android.print.PrintDocumentAdapter;
import android.print.PrintJob;
import android.print.PrintManager;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.provider.Settings;
import android.util.Base64;
import android.webkit.MimeTypeMap;
import android.view.Gravity;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResult;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;
import androidx.core.content.IntentCompat;
import androidx.core.graphics.Insets;
import androidx.core.util.Consumer;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.window.area.WindowAreaCapability;
import androidx.window.area.WindowAreaController;
import androidx.window.area.WindowAreaInfo;
import androidx.window.area.WindowAreaPresentationSessionCallback;
import androidx.window.area.WindowAreaSessionPresenter;
import androidx.window.java.area.WindowAreaControllerCallbackAdapter;
import androidx.window.java.layout.WindowInfoTrackerCallbackAdapter;
import androidx.window.layout.DisplayFeature;
import androidx.window.layout.FoldingFeature;
import androidx.window.layout.WindowInfoTracker;
import androidx.window.layout.WindowLayoutInfo;

import org.w3c.dom.Document;
import org.w3c.dom.Element;
import org.w3c.dom.NodeList;

import javax.xml.parsers.DocumentBuilderFactory;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Native side of the Android window.native bridge (src/native-android.js).
 *
 * Everything here is local: listing and reading PDFs on the phone, the system
 * pickers, writing saves back, share and print. The one exception is the
 * self-updater (updateCheck / updateDownload), which only ever talks to GitHub
 * for the latest release and its egPDF.apk asset — never with document data.
 */
@CapacitorPlugin(
    name = "EgPdf",
    permissions = {
        @Permission(
            alias = "storage",
            strings = { Manifest.permission.READ_EXTERNAL_STORAGE, Manifest.permission.WRITE_EXTERNAL_STORAGE }
        )
    }
)
public class EgPdfPlugin extends Plugin {

    private static final String UPDATE_REPO = "acc-studio/egpdf";
    private static final String UPDATE_ASSET = "egPDF.apk";
    private static final String UPDATE_UA = "egPDF-updater";

    private final ExecutorService io = Executors.newFixedThreadPool(3);
    private final Handler main = new Handler(Looper.getMainLooper());
    private final List<JSObject> pendingFiles = new ArrayList<>();
    private WindowInfoTrackerCallbackAdapter windowTracker;
    private final Consumer<WindowLayoutInfo> layoutConsumer = this::onWindowLayoutInfo;
    private WindowLayoutInfo lastLayoutInfo;
    private String lastFoldJson = "";
    private View.OnLayoutChangeListener webViewLayoutListener;
    private static volatile EgPdfPlugin activeInstance;
    private boolean immersiveMode = false;
    private WindowAreaControllerCallbackAdapter areaAdapter;
    private final Consumer<List<WindowAreaInfo>> areaConsumer = this::onWindowAreaInfos;
    private WindowAreaInfo rearArea;
    private WindowAreaCapability.Status coverPresentStatus = WindowAreaCapability.Status.WINDOW_AREA_STATUS_UNSUPPORTED;
    private WindowAreaSessionPresenter coverSession;
    private ImageView coverImageView;
    private TextView coverTitleView;
    private TextView coverAuthorView;
    private LinearLayout coverFallbackBox;
    private boolean coverDisplayWanted = false;
    private Bitmap pendingCoverBitmap;
    private String pendingCoverTitle = "";
    private String pendingCoverAuthor = "";

    @Override
    public void load() {
        activeInstance = this;
        // Back goes to the web layer, which decides: close a panel, go home,
        // or leave the app (exitApp).
        getActivity().getOnBackPressedDispatcher().addCallback(getActivity(), new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                notifyListeners("backButton", new JSObject(), true);
            }
        });
        Intent launch = getActivity().getIntent();
        if (launch != null) {
            pendingFiles.addAll(filesFromIntent(launch));
            // consumed: a recreated activity must not reopen the same files
            getActivity().setIntent(new Intent(Intent.ACTION_MAIN));
        }

        Activity act = getActivity();
        if (act != null) {
            act.runOnUiThread(() -> {
                Window window = act.getWindow();
                WindowCompat.setDecorFitsSystemWindows(window, false);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    WindowManager.LayoutParams lp = window.getAttributes();
                    lp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS;
                    window.setAttributes(lp);
                } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    WindowManager.LayoutParams lp = window.getAttributes();
                    lp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
                    window.setAttributes(lp);
                }
                ViewCompat.setOnApplyWindowInsetsListener(window.getDecorView(), (v, insets) -> {
                    Insets sys = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
                    Insets ime = insets.getInsets(WindowInsetsCompat.Type.ime());
                    boolean kb = insets.isVisible(WindowInsetsCompat.Type.ime());
                    if (immersiveMode) {
                        v.setPadding(0, 0, 0, kb ? ime.bottom : 0);
                    } else {
                        v.setPadding(sys.left, sys.top, sys.right, kb ? ime.bottom : sys.bottom);
                    }
                    return new WindowInsetsCompat.Builder(insets)
                        .setInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout(), Insets.of(0, 0, 0, 0))
                        .build();
                });
                applyImmersive();
            });
        }
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        List<JSObject> files = filesFromIntent(intent);
        if (files.isEmpty()) return;
        JSObject ev = new JSObject();
        ev.put("files", toArray(files));
        notifyListeners("openFiles", ev, true);
    }

    @Override
    protected void handleOnStart() {
        super.handleOnStart();
        try {
            if (windowTracker == null) {
                windowTracker = new WindowInfoTrackerCallbackAdapter(WindowInfoTracker.getOrCreate(getActivity()));
            }
            windowTracker.addWindowLayoutInfoListener(
                getActivity(),
                ContextCompat.getMainExecutor(getActivity()),
                layoutConsumer
            );
        } catch (Throwable ignored) {}
        View wv = bridge != null ? bridge.getWebView() : null;
        if (wv != null && webViewLayoutListener == null) {
            webViewLayoutListener = (v, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom) -> {
                if ((right - left) != (oldRight - oldLeft) || (bottom - top) != (oldBottom - oldTop)) {
                    main.post(() -> emitFoldState(false));
                }
            };
            wv.addOnLayoutChangeListener(webViewLayoutListener);
        }
        try {
            if (areaAdapter == null) {
                areaAdapter = new WindowAreaControllerCallbackAdapter(WindowAreaController.getOrCreate());
            }
            areaAdapter.addWindowAreaInfoListListener(
                ContextCompat.getMainExecutor(getActivity()),
                areaConsumer
            );
        } catch (Throwable ignored) {}
        main.post(() -> emitFoldState(true));
    }

    @Override
    protected void handleOnStop() {
        super.handleOnStop();
        try {
            if (windowTracker != null) windowTracker.removeWindowLayoutInfoListener(layoutConsumer);
        } catch (Throwable ignored) {}
        try {
            if (areaAdapter != null) areaAdapter.removeWindowAreaInfoListListener(areaConsumer);
        } catch (Throwable ignored) {}
        if (coverSession != null) {
            try { coverSession.close(); } catch (Throwable ignored) {}
            coverSession = null;
        }
        View wv = bridge != null ? bridge.getWebView() : null;
        if (wv != null && webViewLayoutListener != null) {
            wv.removeOnLayoutChangeListener(webViewLayoutListener);
            webViewLayoutListener = null;
        }
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        if (immersiveMode && getActivity() != null) {
            getActivity().runOnUiThread(this::applyImmersive);
        }
    }

    @Override
    protected void handleOnConfigurationChanged(Configuration newConfig) {
        super.handleOnConfigurationChanged(newConfig);
        if (getActivity() != null) {
            getActivity().runOnUiThread(this::applyImmersive);
        }
        main.post(() -> emitFoldState(false));
    }

    public static void onHostWindowFocusChanged(boolean hasFocus) {
        EgPdfPlugin inst = activeInstance;
        if (hasFocus && inst != null && inst.immersiveMode && inst.getActivity() != null) {
            inst.getActivity().runOnUiThread(inst::applyImmersive);
        }
    }

    private void applyImmersive() {
        Activity act = getActivity();
        if (act == null) return;
        Window window = act.getWindow();
        if (window == null) return;
        View decor = window.getDecorView();
        WindowInsetsControllerCompat ctrl = WindowCompat.getInsetsController(window, decor);
        ctrl.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        int night = act.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
        boolean lightBars = night != Configuration.UI_MODE_NIGHT_YES;
        ctrl.setAppearanceLightStatusBars(lightBars);
        ctrl.setAppearanceLightNavigationBars(lightBars);
        if (immersiveMode) {
            ctrl.hide(WindowInsetsCompat.Type.systemBars());
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        } else {
            ctrl.show(WindowInsetsCompat.Type.systemBars());
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        }
        ViewCompat.requestApplyInsets(decor);
        main.postDelayed(() -> emitFoldState(true), 120);
    }

    @PluginMethod
    public void setImmersive(PluginCall call) {
        immersiveMode = call.getBoolean("enabled", false);
        Activity act = getActivity();
        if (act != null) {
            act.runOnUiThread(this::applyImmersive);
        }
        call.resolve();
    }

    // ------------------------------------------------------------------ front cover screen (WindowAreaController)

    private boolean isCoverSupported() {
        return rearArea != null
            && coverPresentStatus != WindowAreaCapability.Status.WINDOW_AREA_STATUS_UNSUPPORTED;
    }

    private boolean isCoverAvailable() {
        return rearArea != null && (
            coverPresentStatus == WindowAreaCapability.Status.WINDOW_AREA_STATUS_AVAILABLE
            || coverPresentStatus == WindowAreaCapability.Status.WINDOW_AREA_STATUS_ACTIVE
        );
    }

    private void onWindowAreaInfos(List<WindowAreaInfo> infos) {
        WindowAreaInfo found = null;
        if (infos != null) {
            for (WindowAreaInfo info : infos) {
                if (info.getType() == WindowAreaInfo.Type.TYPE_REAR_FACING) {
                    found = info;
                    break;
                }
            }
        }
        rearArea = found;
        coverPresentStatus = found != null
            ? found.getCapability(WindowAreaCapability.Operation.OPERATION_PRESENT_ON_AREA).getStatus()
            : WindowAreaCapability.Status.WINDOW_AREA_STATUS_UNSUPPORTED;

        if (coverDisplayWanted && coverSession == null
                && coverPresentStatus == WindowAreaCapability.Status.WINDOW_AREA_STATUS_AVAILABLE) {
            startCoverPresentation();
        } else if (!isCoverAvailable() && coverSession != null) {
            try { coverSession.close(); } catch (Throwable ignored) {}
            coverSession = null;
        }
        emitFoldState(false);
    }

    private void updateCoverViews() {
        if (coverSession == null || coverImageView == null || coverFallbackBox == null) return;
        if (pendingCoverBitmap != null && !pendingCoverBitmap.isRecycled()) {
            coverImageView.setImageBitmap(pendingCoverBitmap);
            coverImageView.setVisibility(View.VISIBLE);
            coverFallbackBox.setVisibility(View.GONE);
        } else {
            coverImageView.setImageDrawable(null);
            coverImageView.setVisibility(View.GONE);
            coverFallbackBox.setVisibility(View.VISIBLE);
            if (coverTitleView != null) coverTitleView.setText(pendingCoverTitle);
            if (coverAuthorView != null) {
                coverAuthorView.setText(pendingCoverAuthor);
                coverAuthorView.setVisibility(pendingCoverAuthor.isEmpty() ? View.GONE : View.VISIBLE);
            }
        }
    }

    private void startCoverPresentation() {
        Activity act = getActivity();
        if (act == null || areaAdapter == null || rearArea == null) return;
        if (coverSession != null) {
            updateCoverViews();
            return;
        }
        try {
            areaAdapter.presentContentOnWindowArea(
                rearArea.getToken(),
                act,
                ContextCompat.getMainExecutor(act),
                new WindowAreaPresentationSessionCallback() {
                    @Override
                    public void onSessionStarted(WindowAreaSessionPresenter presenter) {
                        coverSession = presenter;
                        Context ctx = presenter.getContext();
                        FrameLayout root = new FrameLayout(ctx);
                        root.setBackgroundColor(Color.BLACK);

                        ImageView img = new ImageView(ctx);
                        img.setScaleType(ImageView.ScaleType.FIT_CENTER);
                        img.setLayoutParams(new FrameLayout.LayoutParams(
                            FrameLayout.LayoutParams.MATCH_PARENT,
                            FrameLayout.LayoutParams.MATCH_PARENT
                        ));

                        LinearLayout box = new LinearLayout(ctx);
                        box.setOrientation(LinearLayout.VERTICAL);
                        box.setGravity(Gravity.CENTER);
                        int pad = Math.round(28 * ctx.getResources().getDisplayMetrics().density);
                        box.setPadding(pad, pad, pad, pad);
                        box.setLayoutParams(new FrameLayout.LayoutParams(
                            FrameLayout.LayoutParams.MATCH_PARENT,
                            FrameLayout.LayoutParams.MATCH_PARENT
                        ));

                        TextView tvTitle = new TextView(ctx);
                        tvTitle.setTextColor(Color.parseColor("#F2F0EA"));
                        tvTitle.setTextSize(22);
                        tvTitle.setTypeface(Typeface.SERIF, Typeface.BOLD);
                        tvTitle.setGravity(Gravity.CENTER);

                        TextView tvAuthor = new TextView(ctx);
                        tvAuthor.setTextColor(Color.parseColor("#A4A29D"));
                        tvAuthor.setTextSize(14);
                        tvAuthor.setTypeface(Typeface.SERIF, Typeface.ITALIC);
                        tvAuthor.setGravity(Gravity.CENTER);
                        LinearLayout.LayoutParams alp = new LinearLayout.LayoutParams(
                            LinearLayout.LayoutParams.WRAP_CONTENT,
                            LinearLayout.LayoutParams.WRAP_CONTENT
                        );
                        alp.topMargin = Math.round(12 * ctx.getResources().getDisplayMetrics().density);
                        tvAuthor.setLayoutParams(alp);

                        box.addView(tvTitle);
                        box.addView(tvAuthor);
                        root.addView(img);
                        root.addView(box);

                        coverImageView = img;
                        coverFallbackBox = box;
                        coverTitleView = tvTitle;
                        coverAuthorView = tvAuthor;
                        updateCoverViews();
                        presenter.setContentView(root);

                        JSObject ev = new JSObject();
                        ev.put("active", true);
                        notifyListeners("coverDisplayChanged", ev, true);
                        emitFoldState(true);
                    }

                    @Override
                    public void onSessionEnded(Throwable t) {
                        coverSession = null;
                        coverImageView = null;
                        coverFallbackBox = null;
                        coverTitleView = null;
                        coverAuthorView = null;
                        JSObject ev = new JSObject();
                        ev.put("active", false);
                        notifyListeners("coverDisplayChanged", ev, true);
                        emitFoldState(true);
                    }

                    @Override
                    public void onContainerVisibilityChanged(boolean isVisible) {
                        // no-op
                    }
                }
            );
        } catch (Throwable ignored) {}
    }

    @PluginMethod
    public void setCoverDisplay(PluginCall call) {
        boolean enabled = call.getBoolean("enabled", false);
        String b64 = call.getString("imageBase64", null);
        String title = call.getString("title", "");
        String author = call.getString("author", "");

        io.execute(() -> {
            Bitmap decoded = null;
            if (enabled && b64 != null && !b64.isEmpty()) {
                try {
                    byte[] raw = Base64.decode(b64, Base64.DEFAULT);
                    decoded = BitmapFactory.decodeByteArray(raw, 0, raw.length);
                } catch (Throwable ignored) {}
            }
            final Bitmap finalBmp = decoded;
            Activity act = getActivity();
            if (act == null) {
                call.resolve(new JSObject());
                return;
            }
            act.runOnUiThread(() -> {
                coverDisplayWanted = enabled;
                if (finalBmp != null) {
                    if (pendingCoverBitmap != null && pendingCoverBitmap != finalBmp && !pendingCoverBitmap.isRecycled()) {
                        pendingCoverBitmap.recycle();
                    }
                    pendingCoverBitmap = finalBmp;
                } else if (!enabled && pendingCoverBitmap != null) {
                    if (!pendingCoverBitmap.isRecycled()) pendingCoverBitmap.recycle();
                    pendingCoverBitmap = null;
                }
                pendingCoverTitle = title != null ? title : "";
                pendingCoverAuthor = author != null ? author : "";

                if (!enabled) {
                    if (coverSession != null) {
                        try { coverSession.close(); } catch (Throwable ignored) {}
                        coverSession = null;
                    }
                } else if (coverSession != null) {
                    updateCoverViews();
                } else if (coverPresentStatus == WindowAreaCapability.Status.WINDOW_AREA_STATUS_AVAILABLE) {
                    startCoverPresentation();
                }

                JSObject res = new JSObject();
                res.put("active", coverSession != null);
                res.put("supported", isCoverSupported());
                res.put("available", isCoverAvailable());
                call.resolve(res);
            });
        });
    }

    private void onWindowLayoutInfo(WindowLayoutInfo info) {
        lastLayoutInfo = info;
        emitFoldState(false);
    }

    private JSObject buildFoldState() {
        JSObject res = new JSObject();
        Activity act = getActivity();
        if (act == null) return res;
        Configuration cfg = act.getResources().getConfiguration();
        float density = act.getResources().getDisplayMetrics().density;
        if (density <= 0f) density = 1f;
        View wv = bridge != null ? bridge.getWebView() : null;

        FoldingFeature fold = null;
        if (lastLayoutInfo != null) {
            for (DisplayFeature df : lastLayoutInfo.getDisplayFeatures()) {
                if (df instanceof FoldingFeature) {
                    fold = (FoldingFeature) df;
                    break;
                }
            }
        }

        boolean hasFoldFeature = fold != null;
        String foldOrientation = "none";
        String foldState = "none";
        boolean isSeparating = false;
        if (fold != null) {
            FoldingFeature.Orientation ori = fold.getOrientation();
            if (ori == FoldingFeature.Orientation.VERTICAL) foldOrientation = "vertical";
            else if (ori == FoldingFeature.Orientation.HORIZONTAL) foldOrientation = "horizontal";

            FoldingFeature.State st = fold.getState();
            if (st == FoldingFeature.State.HALF_OPENED) foldState = "half_opened";
            else if (st == FoldingFeature.State.FLAT) foldState = "flat";

            isSeparating = fold.isSeparating();
        }

        int screenWidthDp = cfg.screenWidthDp;
        int screenHeightDp = cfg.screenHeightDp;
        int smallestScreenWidthDp = cfg.smallestScreenWidthDp;
        boolean isUnfolded = screenWidthDp >= 580 || (hasFoldFeature && ("vertical".equals(foldOrientation) || screenWidthDp >= 520));

        String posture;
        if ("half_opened".equals(foldState) && "vertical".equals(foldOrientation)) posture = "book";
        else if ("half_opened".equals(foldState) && "horizontal".equals(foldOrientation)) posture = "tabletop";
        else if (isUnfolded) posture = "unfolded";
        else posture = "folded";

        res.put("hasFoldFeature", hasFoldFeature);
        res.put("foldOrientation", foldOrientation);
        res.put("foldState", foldState);
        res.put("isSeparating", isSeparating);
        res.put("screenWidthDp", screenWidthDp);
        res.put("screenHeightDp", screenHeightDp);
        res.put("smallestScreenWidthDp", smallestScreenWidthDp);
        res.put("isUnfolded", isUnfolded);
        res.put("posture", posture);
        res.put("coverDisplaySupported", isCoverSupported());
        res.put("coverDisplayAvailable", isCoverAvailable());
        res.put("coverDisplayActive", coverSession != null);

        if (fold != null && wv != null && wv.getWidth() > 0 && wv.getHeight() > 0) {
            Rect b = fold.getBounds();
            int[] loc = new int[2];
            wv.getLocationInWindow(loc);
            int wvLeft = loc[0];
            int wvTop = loc[1];
            int wvRight = wvLeft + wv.getWidth();
            int wvBottom = wvTop + wv.getHeight();
            if (b.right >= wvLeft && b.left <= wvRight && b.bottom >= wvTop && b.top <= wvBottom) {
                JSObject hr = new JSObject();
                hr.put("left", (b.left - wvLeft) / density);
                hr.put("top", (b.top - wvTop) / density);
                hr.put("width", b.width() / density);
                hr.put("height", b.height() / density);
                hr.put("leftRatio", (double) (b.left - wvLeft) / wv.getWidth());
                hr.put("topRatio", (double) (b.top - wvTop) / wv.getHeight());
                hr.put("widthRatio", (double) b.width() / wv.getWidth());
                hr.put("heightRatio", (double) b.height() / wv.getHeight());
                res.put("hingeRect", hr);
            }
        }
        return res;
    }

    private void emitFoldState(boolean force) {
        JSObject s = buildFoldState();
        String json = s.toString();
        if (force || !json.equals(lastFoldJson)) {
            lastFoldJson = json;
            notifyListeners("foldState", s, true);
        }
    }

    @PluginMethod
    public void getFoldState(PluginCall call) {
        Activity act = getActivity();
        if (act == null) {
            call.resolve(new JSObject());
            return;
        }
        act.runOnUiThread(() -> call.resolve(buildFoldState()));
    }

    // ------------------------------------------------------------------ intents

    private List<JSObject> filesFromIntent(Intent intent) {
        List<Uri> uris = new ArrayList<>();
        String action = intent.getAction();
        if (Intent.ACTION_VIEW.equals(action) && intent.getData() != null) {
            uris.add(intent.getData());
        } else if (Intent.ACTION_SEND.equals(action)) {
            Uri u = IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri.class);
            if (u != null) uris.add(u);
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> list = IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri.class);
            if (list != null) uris.addAll(list);
        }
        List<JSObject> out = new ArrayList<>();
        for (Uri u : uris) out.add(describe(u));
        return out;
    }

    @PluginMethod
    public void getIntentFiles(PluginCall call) {
        JSObject res = new JSObject();
        res.put("files", toArray(pendingFiles));
        pendingFiles.clear();
        call.resolve(res);
    }

    // { uri, name } for the JS side. "uri" is a plain file path whenever the
    // document can be reached as one (then saving writes straight back to it),
    // otherwise the content:// URI.
    private JSObject describe(Uri uri) {
        JSObject o = new JSObject();
        String path = pathFor(uri);
        o.put("uri", path != null ? path : uri.toString());
        o.put("name", displayName(uri, path));
        return o;
    }

    private String displayName(Uri uri, String path) {
        if (path != null) return new File(path).getName();
        if ("content".equals(uri.getScheme())) {
            try (Cursor c = getContext().getContentResolver().query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
                if (c != null && c.moveToFirst()) {
                    String n = c.getString(0);
                    if (n != null && !n.isEmpty()) return n;
                }
            } catch (Exception ignored) {}
        }
        String last = uri.getLastPathSegment();
        if (last == null || last.isEmpty()) last = "document.pdf";
        last = last.substring(last.lastIndexOf('/') + 1);
        String lower = last.toLowerCase();
        return lower.endsWith(".pdf") || lower.endsWith(".udf") || lower.endsWith(".epub") ? last : last + ".pdf";
    }

    // Map a URI onto a readable+writable file path, when we have storage access.
    private String pathFor(Uri uri) {
        try {
            if ("file".equals(uri.getScheme())) return uri.getPath();
            if (!hasAllFilesAccess() || !"content".equals(uri.getScheme())) return null;
            String candidate = null;
            if (DocumentsContract.isDocumentUri(getContext(), uri)) {
                String docId = DocumentsContract.getDocumentId(uri);
                if ("com.android.externalstorage.documents".equals(uri.getAuthority())) {
                    String[] parts = docId.split(":", 2);
                    if (parts.length == 2 && "primary".equalsIgnoreCase(parts[0])) {
                        candidate = Environment.getExternalStorageDirectory() + "/" + parts[1];
                    }
                } else if (docId.startsWith("raw:")) {
                    candidate = docId.substring(4);
                }
            }
            if (candidate == null) {
                try (Cursor c = getContext().getContentResolver().query(uri, new String[] { MediaStore.MediaColumns.DATA }, null, null, null)) {
                    if (c != null && c.moveToFirst()) candidate = c.getString(0);
                } catch (Exception ignored) {}
            }
            if (candidate == null) return null;
            File f = new File(candidate);
            return f.isFile() && f.canRead() ? f.getAbsolutePath() : null;
        } catch (Exception e) {
            return null;
        }
    }

    // ------------------------------------------------------------------ storage access

    private boolean hasAllFilesAccess() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) return Environment.isExternalStorageManager();
        return ContextCompat.checkSelfPermission(getContext(), Manifest.permission.READ_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED;
    }

    @PluginMethod
    public void requestAllFilesAccess(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Intent i = new Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, Uri.parse("package:" + getContext().getPackageName()));
            try {
                getActivity().startActivity(i);
            } catch (Exception e) {
                getActivity().startActivity(new Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION));
            }
            call.resolve(); // the home screen re-checks when the app comes back
        } else {
            requestPermissionForAlias("storage", call, "storageGranted");
        }
    }

    @PermissionCallback
    private void storageGranted(PluginCall call) {
        call.resolve();
        notifyListeners("storageChanged", new JSObject(), true);
    }

    // Every PDF (and .udf) MediaStore knows about, newest arrival first.
    @PluginMethod
    public void listPdfs(PluginCall call) {
        int limit = call.getInt("limit", 600);
        io.execute(() -> {
            JSObject res = new JSObject();
            JSArray files = new JSArray();
            boolean granted = hasAllFilesAccess();
            res.put("granted", granted);
            if (granted) {
                String[] proj = {
                    MediaStore.MediaColumns.DATA, MediaStore.MediaColumns.SIZE,
                    MediaStore.MediaColumns.DATE_ADDED, MediaStore.MediaColumns.DATE_MODIFIED,
                };
                // PDFs, EPUB books, and UYAP documents (.udf)
                String sel = MediaStore.MediaColumns.MIME_TYPE + "=? OR "
                    + MediaStore.MediaColumns.MIME_TYPE + "=? OR "
                    + MediaStore.MediaColumns.DATA + " LIKE ? OR "
                    + MediaStore.MediaColumns.DATA + " LIKE ? OR "
                    + MediaStore.MediaColumns.DATA + " LIKE ?";
                String[] args = { "application/pdf", "application/epub+zip", "%.pdf", "%.epub", "%.udf" };
                try (Cursor c = getContext().getContentResolver().query(
                        MediaStore.Files.getContentUri("external"), proj, sel, args,
                        MediaStore.MediaColumns.DATE_ADDED + " DESC")) {
                    while (c != null && c.moveToNext() && files.length() < limit) {
                        String path = c.getString(0);
                        if (path == null) continue;
                        File f = new File(path);
                        if (!f.isFile()) continue;
                        JSObject o = new JSObject();
                        o.put("path", path);
                        o.put("name", f.getName());
                        o.put("size", f.length());
                        long added = c.getLong(2) * 1000L;
                        o.put("added", added > 0 ? added : f.lastModified());
                        o.put("modified", f.lastModified());
                        files.put(o);
                    }
                } catch (Exception e) {
                    res.put("error", String.valueOf(e.getMessage()));
                }
            }
            res.put("files", files);
            call.resolve(res);
        });
    }

    // First page, rendered small, as base64 JPEG. Cached on disk per file version.
    @PluginMethod
    public void thumbnail(PluginCall call) {
        String path = call.getString("path");
        int width = call.getInt("width", 120);
        io.execute(() -> {
            JSObject res = new JSObject();
            try {
                File f = new File(path);
                File dir = new File(getContext().getCacheDir(), "thumbs");
                dir.mkdirs();
                File cached = new File(dir, sha1(path + "|" + f.lastModified() + "|" + width) + ".jpg");
                byte[] jpg;
                if (cached.isFile()) {
                    jpg = readAll(new FileInputStream(cached));
                } else if (path.toLowerCase().endsWith(".epub")) {
                    jpg = extractEpubCoverJpeg(f, width);
                    if (jpg != null) {
                        try (FileOutputStream fos = new FileOutputStream(cached)) { fos.write(jpg); }
                    }
                } else {
                    try (ParcelFileDescriptor pfd = ParcelFileDescriptor.open(f, ParcelFileDescriptor.MODE_READ_ONLY);
                         PdfRenderer r = new PdfRenderer(pfd);
                         PdfRenderer.Page page = r.openPage(0)) {
                        int h = Math.max(1, Math.round(width * (float) page.getHeight() / page.getWidth()));
                        Bitmap bmp = Bitmap.createBitmap(width, Math.min(h, width * 3), Bitmap.Config.ARGB_8888);
                        bmp.eraseColor(Color.WHITE);
                        page.render(bmp, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY);
                        ByteArrayOutputStream bos = new ByteArrayOutputStream();
                        bmp.compress(Bitmap.CompressFormat.JPEG, 82, bos);
                        bmp.recycle();
                        jpg = bos.toByteArray();
                    }
                    try (FileOutputStream fos = new FileOutputStream(cached)) { fos.write(jpg); }
                }
                if (jpg != null) res.put("data", Base64.encodeToString(jpg, Base64.NO_WRAP));
            } catch (Throwable ignored) {
                // encrypted / broken / huge: the list keeps its generic icon
            }
            call.resolve(res);
        });
    }

    // ------------------------------------------------------------------ pickers

    private byte[] extractEpubCoverJpeg(File epubFile, int width) {
        try (ZipFile zip = new ZipFile(epubFile)) {
            ZipEntry cont = zip.getEntry("META-INF/container.xml");
            if (cont == null) return null;
            DocumentBuilderFactory dbf = DocumentBuilderFactory.newInstance();
            dbf.setNamespaceAware(true);
            Document cdoc = dbf.newDocumentBuilder().parse(zip.getInputStream(cont));
            NodeList roots = cdoc.getElementsByTagName("*");
            String opfPath = null;
            for (int i = 0; i < roots.getLength(); i++) {
                Element el = (Element) roots.item(i);
                if ("rootfile".equalsIgnoreCase(el.getLocalName() != null ? el.getLocalName() : el.getTagName())) {
                    opfPath = el.getAttribute("full-path");
                    if (opfPath != null && !opfPath.isEmpty()) break;
                }
            }
            if (opfPath == null || opfPath.isEmpty()) return null;
            ZipEntry opfEntry = zip.getEntry(opfPath);
            if (opfEntry == null) return null;
            String opfDir = opfPath.contains("/") ? opfPath.substring(0, opfPath.lastIndexOf('/')) : "";
            Document opf = dbf.newDocumentBuilder().parse(zip.getInputStream(opfEntry));

            String coverId = null;
            NodeList metas = opf.getElementsByTagName("*");
            for (int i = 0; i < metas.getLength(); i++) {
                Element el = (Element) metas.item(i);
                String name = el.getLocalName() != null ? el.getLocalName() : el.getTagName();
                if ("meta".equalsIgnoreCase(name) && "cover".equalsIgnoreCase(el.getAttribute("name"))) {
                    coverId = el.getAttribute("content");
                    break;
                }
            }

            String coverHref = null;
            String fallbackHref = null;
            NodeList items = opf.getElementsByTagName("*");
            for (int i = 0; i < items.getLength(); i++) {
                Element el = (Element) items.item(i);
                String name = el.getLocalName() != null ? el.getLocalName() : el.getTagName();
                if (!"item".equalsIgnoreCase(name)) continue;
                String id = el.getAttribute("id");
                String href = el.getAttribute("href");
                String mt = el.getAttribute("media-type");
                String props = el.getAttribute("properties");
                if (props != null && props.contains("cover-image") && mt != null && mt.startsWith("image/")) {
                    coverHref = href;
                    break;
                }
                if (coverId != null && coverId.equals(id) && mt != null && mt.startsWith("image/")) {
                    coverHref = href;
                } else if (fallbackHref == null && mt != null && mt.startsWith("image/")
                        && ((id != null && id.toLowerCase().contains("cover")) || (href != null && href.toLowerCase().contains("cover")))) {
                    fallbackHref = href;
                }
            }
            String chosen = coverHref != null ? coverHref : fallbackHref;
            if (chosen == null) return null;
            String fullPath = opfDir.isEmpty() ? chosen : opfDir + "/" + chosen;
            fullPath = new java.net.URI(fullPath).normalize().getPath().replaceAll("^/+", "");
            ZipEntry imgEntry = zip.getEntry(fullPath);
            if (imgEntry == null) return null;
            Bitmap bmp;
            try (InputStream is = zip.getInputStream(imgEntry)) {
                bmp = BitmapFactory.decodeStream(is);
            }
            if (bmp == null) return null;
            int h = Math.max(1, Math.round(width * (float) bmp.getHeight() / Math.max(1, bmp.getWidth())));
            Bitmap scaled = Bitmap.createScaledBitmap(bmp, width, Math.min(h, width * 3), true);
            if (scaled != bmp) bmp.recycle();
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            scaled.compress(Bitmap.CompressFormat.JPEG, 82, bos);
            scaled.recycle();
            return bos.toByteArray();
        } catch (Throwable ignored) {
            return null;
        }
    }

    @PluginMethod
    public void openDocuments(PluginCall call) {
        Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        i.addCategory(Intent.CATEGORY_OPENABLE);
        // .udf files have no MIME type of their own; they show up as binary/zip
        i.setType("*/*");
        i.putExtra(Intent.EXTRA_MIME_TYPES, new String[] { "application/pdf", "application/epub+zip", "application/octet-stream", "application/zip" });
        i.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        startActivityForResult(call, i, "openDocumentsResult");
    }

    @ActivityCallback
    private void openDocumentsResult(PluginCall call, ActivityResult result) {
        List<JSObject> out = new ArrayList<>();
        Intent data = result.getData();
        if (result.getResultCode() == Activity.RESULT_OK && data != null) {
            List<Uri> uris = new ArrayList<>();
            if (data.getClipData() != null) {
                for (int k = 0; k < data.getClipData().getItemCount(); k++) uris.add(data.getClipData().getItemAt(k).getUri());
            } else if (data.getData() != null) {
                uris.add(data.getData());
            }
            for (Uri u : uris) {
                keepAccess(u, data.getFlags());
                out.add(describe(u));
            }
        }
        JSObject res = new JSObject();
        res.put("files", toArray(out));
        call.resolve(res);
    }

    @PluginMethod
    public void createDocument(PluginCall call) {
        Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        i.addCategory(Intent.CATEGORY_OPENABLE);
        i.setType("application/pdf");
        i.putExtra(Intent.EXTRA_TITLE, call.getString("name", "document.pdf"));
        startActivityForResult(call, i, "createDocumentResult");
    }

    @ActivityCallback
    private void createDocumentResult(PluginCall call, ActivityResult result) {
        Intent data = result.getData();
        if (result.getResultCode() != Activity.RESULT_OK || data == null || data.getData() == null) {
            call.resolve(new JSObject());
            return;
        }
        Uri u = data.getData();
        keepAccess(u, data.getFlags());
        // the new file is still empty, so describe() can't vouch for a path yet;
        // the URI is always writable
        JSObject o = new JSObject();
        o.put("uri", u.toString());
        o.put("name", displayName(u, null));
        call.resolve(o);
    }

    private void keepAccess(Uri u, int flags) {
        try {
            getContext().getContentResolver().takePersistableUriPermission(u,
                flags & (Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION));
        } catch (Exception ignored) {}
    }

    // ------------------------------------------------------------------ file IO

    @PluginMethod
    public void readFile(PluginCall call) {
        String target = call.getString("target");
        io.execute(() -> {
            try {
                byte[] bytes = readAll(openIn(target));
                JSObject res = new JSObject();
                res.put("data", Base64.encodeToString(bytes, Base64.NO_WRAP));
                call.resolve(res);
            } catch (Exception e) {
                call.reject("Could not read the file: " + e.getMessage());
            }
        });
    }

    // Saves arrive in base64 chunks. They are staged in a temp file and only
    // copied over the destination once complete, so a failed save never leaves
    // a truncated PDF behind.
    @PluginMethod
    public void writeFile(PluginCall call) {
        String target = call.getString("target");
        String data = call.getString("data", "");
        boolean append = call.getBoolean("append", false);
        boolean done = call.getBoolean("done", true);
        io.execute(() -> {
            try {
                File staging = new File(getContext().getCacheDir(), "save-" + sha1(target) + ".tmp");
                try (FileOutputStream fos = new FileOutputStream(staging, append)) {
                    fos.write(Base64.decode(data, Base64.DEFAULT));
                }
                if (done) {
                    try (InputStream in = new FileInputStream(staging); OutputStream out = openOut(target)) {
                        copy(in, out);
                    } finally {
                        staging.delete();
                    }
                    if (target.startsWith("/")) {
                        MediaScannerConnection.scanFile(getContext(), new String[] { target }, new String[] { "application/pdf" }, null);
                    }
                }
                call.resolve();
            } catch (Exception e) {
                call.reject("Could not write the file: " + e.getMessage());
            }
        });
    }

    private InputStream openIn(String target) throws Exception {
        if (target.startsWith("/")) return new FileInputStream(target);
        InputStream in = getContext().getContentResolver().openInputStream(Uri.parse(target));
        if (in == null) throw new Exception("no stream");
        return in;
    }

    private OutputStream openOut(String target) throws Exception {
        if (target.startsWith("/")) {
            File f = new File(target);
            File parent = f.getParentFile();
            if (parent != null) parent.mkdirs();
            return new FileOutputStream(f, false);
        }
        OutputStream out = getContext().getContentResolver().openOutputStream(Uri.parse(target), "wt");
        if (out == null) throw new Exception("not writable");
        return out;
    }

    // ------------------------------------------------------------------ share & print

    @PluginMethod
    public void shareTarget(PluginCall call) {
        File dir = new File(getContext().getCacheDir(), "share");
        File[] old = dir.listFiles();
        if (old != null) for (File f : old) f.delete();
        dir.mkdirs();
        String name = call.getString("name", "document.pdf").replaceAll("[\\\\/:*?\"<>|]", "_");
        JSObject res = new JSObject();
        res.put("path", new File(dir, name).getAbsolutePath());
        call.resolve(res);
    }

    @PluginMethod
    public void share(PluginCall call) {
        File f = new File(call.getString("path"));
        Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", f);
        Intent send = new Intent(Intent.ACTION_SEND);
        send.setType("application/pdf");
        send.putExtra(Intent.EXTRA_STREAM, uri);
        send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        Intent chooser = Intent.createChooser(send, call.getString("name", f.getName()));
        chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        getActivity().startActivity(chooser);
        call.resolve();
    }

    // Prints the WebView itself: the print stylesheet shows only the pages
    // print.js rendered (edits and redactions baked in). Resolves once Android
    // has the document, so the page must not be torn down before then.
    @PluginMethod
    public void print(PluginCall call) {
        String name = call.getString("name", "egPDF");
        boolean landscape = call.getBoolean("landscape", false);
        getActivity().runOnUiThread(() -> {
            try {
                PrintManager pm = (PrintManager) getContext().getSystemService(Context.PRINT_SERVICE);
                PrintDocumentAdapter adapter = bridge.getWebView().createPrintDocumentAdapter(name);
                PrintAttributes attrs = new PrintAttributes.Builder()
                    .setMediaSize(landscape ? PrintAttributes.MediaSize.ISO_A4.asLandscape() : PrintAttributes.MediaSize.ISO_A4)
                    .build();
                PrintJob job = pm.print(name, adapter, attrs);
                watchPrintJob(call, job);
            } catch (Exception e) {
                call.reject(String.valueOf(e.getMessage()));
            }
        });
    }

    private void watchPrintJob(PluginCall call, PrintJob job) {
        main.postDelayed(() -> {
            if (job.isCancelled() || job.isFailed()) {
                call.reject(job.isCancelled() ? "Print cancelled" : "Printing failed");
            } else if (job.isQueued() || job.isStarted() || job.isCompleted() || job.isBlocked()) {
                call.resolve();
            } else {
                watchPrintJob(call, job);
            }
        }, 500);
    }

    // ------------------------------------------------------------------ app

    @PluginMethod
    public void getVersion(PluginCall call) {
        JSObject res = new JSObject();
        res.put("version", appVersion());
        call.resolve(res);
    }

    @PluginMethod
    public void exitApp(PluginCall call) {
        call.resolve();
        // keep the process (and any open documents) — just step back
        getActivity().runOnUiThread(() -> getActivity().moveTaskToBack(true));
    }

    @PluginMethod
    public void openExternal(PluginCall call) {
        String url = call.getString("url", "");
        if (url.startsWith("https://") || url.startsWith("http://")
                || url.startsWith("mailto:") || url.startsWith("tel:")) {
            try {
                Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getActivity().startActivity(i);
            } catch (Exception e) {
                call.reject("Could not open link: " + e.getMessage());
                return;
            }
        }
        call.resolve();
    }

    @PluginMethod
    public void statFile(PluginCall call) {
        String path = call.getString("path", "");
        JSObject res = new JSObject();
        if (path == null || !path.startsWith("/")) {
            res.put("exists", false);
            call.resolve(res);
            return;
        }
        File f = new File(path);
        boolean exists = f.exists();
        res.put("exists", exists);
        res.put("isDirectory", exists && f.isDirectory());
        res.put("isFile", exists && f.isFile());
        call.resolve(res);
    }

    @PluginMethod
    public void openPath(PluginCall call) {
        String path = call.getString("path", "");
        if (path == null || !path.startsWith("/")) {
            call.reject("Invalid file path");
            return;
        }
        File f = new File(path);
        if (!f.exists()) {
            call.reject("File not found");
            return;
        }
        String name = f.getName().toLowerCase();
        if (name.endsWith(".apk") || name.endsWith(".sh") || name.endsWith(".exe")
                || name.endsWith(".bat") || name.endsWith(".cmd")) {
            call.reject("Blocked unsafe link target: " + f.getName());
            return;
        }
        try {
            Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", f);
            String ext = "";
            int dot = name.lastIndexOf('.');
            if (dot >= 0 && dot + 1 < name.length()) ext = name.substring(dot + 1);
            String mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
            if (mime == null || mime.isEmpty()) mime = "*/*";
            Intent i = new Intent(Intent.ACTION_VIEW);
            i.setDataAndType(uri, mime);
            i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            getActivity().startActivity(i);
            call.resolve();
        } catch (Exception e) {
            call.reject("Could not open linked file: " + e.getMessage());
        }
    }

    private String appVersion() {
        try {
            return getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0).versionName;
        } catch (Exception e) {
            return "0.0.0";
        }
    }

    // ------------------------------------------------------------------ self-update

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences("egpdf", Context.MODE_PRIVATE);
    }

    @PluginMethod
    public void getAutoCheck(PluginCall call) {
        JSObject res = new JSObject();
        res.put("value", prefs().getBoolean("autoUpdateCheck", true));
        call.resolve(res);
    }

    @PluginMethod
    public void setAutoCheck(PluginCall call) {
        prefs().edit().putBoolean("autoUpdateCheck", call.getBoolean("value", true)).apply();
        call.resolve();
    }

    @PluginMethod
    public void updateCheck(PluginCall call) {
        io.execute(() -> {
            try {
                HttpURLConnection con = open("https://api.github.com/repos/" + UPDATE_REPO + "/releases/latest");
                con.setRequestProperty("Accept", "application/vnd.github+json");
                if (con.getResponseCode() != 200) throw new Exception("HTTP " + con.getResponseCode());
                JSONObject rel = new JSONObject(new String(readAll(con.getInputStream()), StandardCharsets.UTF_8));
                String version = rel.optString("tag_name", "").replaceFirst("^v", "");
                String url = null;
                JSONArray assets = rel.optJSONArray("assets");
                for (int k = 0; assets != null && k < assets.length(); k++) {
                    JSONObject a = assets.getJSONObject(k);
                    if (UPDATE_ASSET.equals(a.optString("name"))) url = a.optString("browser_download_url");
                }
                JSObject res = new JSObject();
                // a release without an APK (desktop-only) is not an update here
                res.put("available", url != null && !version.isEmpty() && isNewer(version, appVersion()));
                res.put("version", version);
                res.put("htmlUrl", rel.optString("html_url", null));
                res.put("url", url);
                call.resolve(res);
            } catch (Exception e) {
                call.reject("Could not reach GitHub: " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void updateDownload(PluginCall call) {
        String url = call.getString("url");
        String version = call.getString("version", "new");
        io.execute(() -> {
            try {
                if (url == null || !url.startsWith("https://")) throw new Exception("no APK in the latest release");
                File dir = new File(getContext().getCacheDir(), "updates");
                File[] old = dir.listFiles();
                if (old != null) for (File f : old) f.delete();
                dir.mkdirs();
                File dest = new File(dir, "egPDF-" + version.replaceAll("[^0-9A-Za-z.]", "") + ".apk");
                HttpURLConnection con = open(url);
                if (con.getResponseCode() != 200) throw new Exception("HTTP " + con.getResponseCode());
                long total = con.getContentLengthLong();
                try (InputStream in = con.getInputStream(); OutputStream out = new FileOutputStream(dest)) {
                    byte[] buf = new byte[64 * 1024];
                    long got = 0;
                    int n, lastPct = -1;
                    while ((n = in.read(buf)) > 0) {
                        out.write(buf, 0, n);
                        got += n;
                        if (total > 0) {
                            int pct = (int) (got * 100 / total);
                            if (pct != lastPct) {
                                lastPct = pct;
                                JSObject ev = new JSObject();
                                ev.put("pct", pct);
                                notifyListeners("updateProgress", ev);
                            }
                        }
                    }
                }
                JSObject res = new JSObject();
                res.put("path", dest.getAbsolutePath());
                call.resolve(res);
            } catch (Exception e) {
                call.reject("Download failed: " + e.getMessage());
            }
        });
    }

    // Hands the APK to Android's package installer, which updates egPDF in place
    // (same signing key) after the user confirms.
    @PluginMethod
    public void updateInstall(PluginCall call) {
        File apk = new File(call.getString("path", ""));
        if (!apk.isFile()) {
            call.reject("The downloaded update is missing — try again.");
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !getContext().getPackageManager().canRequestPackageInstalls()) {
            getActivity().startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getContext().getPackageName())));
            call.reject("Allow egPDF to install updates, then tap “Update now” again.");
            return;
        }
        Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", apk);
        Intent i = new Intent(Intent.ACTION_VIEW);
        i.setDataAndType(uri, "application/vnd.android.package-archive");
        i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        getActivity().startActivity(i);
        call.resolve();
    }

    private static HttpURLConnection open(String url) throws Exception {
        HttpURLConnection con = (HttpURLConnection) new URL(url).openConnection();
        con.setRequestProperty("User-Agent", UPDATE_UA);
        con.setConnectTimeout(15000);
        con.setReadTimeout(30000);
        con.setInstanceFollowRedirects(true);
        return con;
    }

    // Is `remote` a newer major.minor.patch than `local`? (same rule as main.js)
    static boolean isNewer(String remote, String local) {
        String[] a = remote.split("\\."), b = local.split("\\.");
        for (int k = 0; k < 3; k++) {
            int x = k < a.length ? parseIntSafe(a[k]) : 0;
            int y = k < b.length ? parseIntSafe(b[k]) : 0;
            if (x != y) return x > y;
        }
        return false;
    }

    private static int parseIntSafe(String s) {
        try { return Integer.parseInt(s.replaceAll("[^0-9].*$", "")); } catch (Exception e) { return 0; }
    }

    // ------------------------------------------------------------------ utils

    private static JSArray toArray(List<JSObject> list) {
        JSArray arr = new JSArray();
        for (JSObject o : list) arr.put(o);
        return arr;
    }

    private static byte[] readAll(InputStream in) throws Exception {
        try (InputStream s = in) {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            copy(s, bos);
            return bos.toByteArray();
        }
    }

    private static void copy(InputStream in, OutputStream out) throws Exception {
        byte[] buf = new byte[64 * 1024];
        int n;
        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
    }

    private static String sha1(String s) {
        try {
            byte[] d = MessageDigest.getInstance("SHA-1").digest(s.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder();
            for (byte x : d) sb.append(String.format("%02x", x));
            return sb.toString();
        } catch (Exception e) {
            return Integer.toHexString(s.hashCode());
        }
    }
}
