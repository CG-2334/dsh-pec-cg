package com.ccdsh.app;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.RectF;
import android.hardware.camera2.CameraAccessException;
import android.hardware.camera2.CameraCaptureSession;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraDevice;
import android.hardware.camera2.CameraManager;
import android.hardware.camera2.CaptureRequest;
import android.media.Image;
import android.media.ImageReader;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.SystemClock;
import android.util.Size;
import android.view.Gravity;
import android.view.Surface;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.TextView;

import com.google.zxing.BarcodeFormat;
import com.google.zxing.BinaryBitmap;
import com.google.zxing.DecodeHintType;
import com.google.zxing.MultiFormatReader;
import com.google.zxing.PlanarYUVLuminanceSource;
import com.google.zxing.common.HybridBinarizer;

import java.nio.ByteBuffer;
import java.util.Collections;
import java.util.EnumMap;
import java.util.Map;

/**
 * Full-screen QR scanner for the pairing screen.
 *
 * The PC shows a QR that encodes {@code ccdsh://pair?url=…&code=…}. Scanning it
 * here means the phone can move off the LAN (Tailscale, another Wi-Fi) without
 * typing an address: point, decode, connect.
 *
 * Decoding is local: zxing-core is vendored under app/libs, no network and no
 * Play Services. The Camera2 preview is displayed by a SurfaceView while a
 * second output (YUV_420_888) is turned into a luminance image for zxing; the
 * Y plane is enough and avoids JPEG round-trips per frame.
 */
public class ScanActivity extends Activity {
    static final String EXTRA_TEXT = "text";
    static final String EXTRA_ERROR = "error";

    private static final int REQ_CAMERA = 6201;
    /** One decode attempt per this many milliseconds; ~6 fps is plenty. */
    private static final long DECODE_INTERVAL_MS = 160;

    private FrameLayout root;
    private SurfaceView previewView;
    private TextView hintView;
    private HandlerThread cameraThread;
    private Handler cameraHandler;
    private CameraManager cameraManager;
    private CameraDevice cameraDevice;
    private CameraCaptureSession captureSession;
    private ImageReader imageReader;
    private String cameraId;
    private Size previewSize;
    private Size readerSize;
    private volatile boolean finished;
    private long lastDecodeAt;
    private final MultiFormatReader decoder = new MultiFormatReader();
    private final Map<DecodeHintType, Object> hints = new EnumMap<>(DecodeHintType.class);

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        hints.put(DecodeHintType.POSSIBLE_FORMATS, Collections.singletonList(BarcodeFormat.QR_CODE));

        root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);

        previewView = new SurfaceView(this);
        root.addView(previewView, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        root.addView(new FrameOverlay(this), new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        hintView = new TextView(this);
        hintView.setText("把电脑上「设置 → 手机连接」里的二维码放进框内");
        hintView.setTextColor(Color.WHITE);
        hintView.setTextSize(14);
        hintView.setGravity(Gravity.CENTER);
        hintView.setShadowLayer(6, 0, 2, Color.BLACK);
        FrameLayout.LayoutParams hintParams = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT);
        hintParams.gravity = Gravity.BOTTOM;
        hintParams.bottomMargin = dp(56);
        hintParams.leftMargin = dp(24);
        hintParams.rightMargin = dp(24);
        root.addView(hintView, hintParams);

        TextView close = new TextView(this);
        close.setText("×");
        close.setTextColor(Color.WHITE);
        close.setTextSize(30);
        close.setGravity(Gravity.CENTER);
        close.setContentDescription("关闭扫描");
        close.setOnClickListener(view -> finishWithError("cancelled"));
        FrameLayout.LayoutParams closeParams = new FrameLayout.LayoutParams(dp(56), dp(56));
        closeParams.gravity = Gravity.TOP | Gravity.RIGHT;
        closeParams.topMargin = dp(16);
        closeParams.rightMargin = dp(8);
        root.addView(close, closeParams);

        setContentView(root);

        cameraThread = new HandlerThread("ccdsh-scan");
        cameraThread.start();
        cameraHandler = new Handler(cameraThread.getLooper());
        cameraManager = (CameraManager) getSystemService(CAMERA_SERVICE);

        previewView.getHolder().addCallback(new SurfaceHolder.Callback() {
            @Override
            public void surfaceCreated(SurfaceHolder holder) {
                openCamera();
            }

            @Override
            public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) {
                // The camera keeps writing to this surface; nothing to resize.
            }

            @Override
            public void surfaceDestroyed(SurfaceHolder holder) {
                closeCamera();
            }
        });
    }

    // ------------------------------------------------------------------ camera

    private void openCamera() {
        if (finished || cameraDevice != null) return;
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.CAMERA}, REQ_CAMERA);
            return;
        }
        try {
            cameraId = pickCamera();
            if (cameraId == null) {
                finishWithError("这台手机没有可用的后置相机");
                return;
            }
            CameraCharacteristics characteristics = cameraManager.getCameraCharacteristics(cameraId);
            android.hardware.camera2.params.StreamConfigurationMap map =
                    characteristics.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP);
            // Preview and analysis are separate outputs: each must use a size that
            // its own surface type supports, or createCaptureSession fails.
            previewSize = pickSize(map == null ? null : map.getOutputSizes(android.view.SurfaceHolder.class));
            readerSize = pickSize(map == null ? null : map.getOutputSizes(android.graphics.ImageFormat.YUV_420_888));
            previewView.getHolder().setFixedSize(previewSize.getWidth(), previewSize.getHeight());
            imageReader = ImageReader.newInstance(readerSize.getWidth(), readerSize.getHeight(),
                    android.graphics.ImageFormat.YUV_420_888, 2);
            imageReader.setOnImageAvailableListener(this::onFrame, cameraHandler);
            cameraManager.openCamera(cameraId, deviceCallback, cameraHandler);
        } catch (SecurityException error) {
            finishWithError("没有相机权限");
        } catch (Exception error) {
            finishWithError("相机打不开：" + error.getMessage());
        }
    }

    private String pickCamera() throws CameraAccessException {
        String fallback = null;
        for (String id : cameraManager.getCameraIdList()) {
            CameraCharacteristics characteristics = cameraManager.getCameraCharacteristics(id);
            Integer facing = characteristics.get(CameraCharacteristics.LENS_FACING);
            if (fallback == null) fallback = id;
            if (facing != null && facing == CameraCharacteristics.LENS_FACING_BACK) return id;
        }
        return fallback;
    }

    /**
     * Closest to 1280-long-edge inside [640, 1920]: sharp enough to read a QR at
     * arm's length, small enough that copying the Y plane per frame stays cheap.
     */
    private Size pickSize(Size[] sizes) {
        if (sizes == null || sizes.length == 0) return new Size(1280, 720);
        Size best = null;
        int bestDistance = Integer.MAX_VALUE;
        for (Size size : sizes) {
            int longEdge = Math.max(size.getWidth(), size.getHeight());
            if (longEdge > 1920 || longEdge < 640) continue;
            int distance = Math.abs(longEdge - 1280);
            if (distance < bestDistance) {
                bestDistance = distance;
                best = size;
            }
        }
        if (best != null) return best;
        // No size in the comfortable band: take the smallest one the surface offers.
        for (Size size : sizes) {
            if (best == null || size.getWidth() * size.getHeight() < best.getWidth() * best.getHeight()) {
                best = size;
            }
        }
        return best == null ? new Size(1280, 720) : best;
    }

    private final CameraDevice.StateCallback deviceCallback = new CameraDevice.StateCallback() {
        @Override
        public void onOpened(CameraDevice device) {
            cameraDevice = device;
            startSession();
        }

        @Override
        public void onDisconnected(CameraDevice device) {
            device.close();
            cameraDevice = null;
            finishWithError("相机被其他应用占用");
        }

        @Override
        public void onError(CameraDevice device, int code) {
            device.close();
            cameraDevice = null;
            finishWithError("相机出错（" + code + "）");
        }
    };

    private void startSession() {
        CameraDevice device = cameraDevice;
        if (device == null || finished) return;
        try {
            Surface previewSurface = previewView.getHolder().getSurface();
            Surface readerSurface = imageReader.getSurface();
            device.createCaptureSession(java.util.Arrays.asList(previewSurface, readerSurface),
                    new CameraCaptureSession.StateCallback() {
                        @Override
                        public void onConfigured(CameraCaptureSession session) {
                            if (finished || cameraDevice == null) {
                                session.close();
                                return;
                            }
                            captureSession = session;
                            try {
                                CaptureRequest.Builder builder =
                                        cameraDevice.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW);
                                builder.addTarget(previewSurface);
                                builder.addTarget(readerSurface);
                                builder.set(CaptureRequest.CONTROL_AF_MODE,
                                        CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE);
                                session.setRepeatingRequest(builder.build(), null, cameraHandler);
                            } catch (Exception error) {
                                finishWithError("相机预览启动失败：" + error.getMessage());
                            }
                        }

                        @Override
                        public void onConfigureFailed(CameraCaptureSession session) {
                            finishWithError("相机预览配置失败");
                        }
                    }, cameraHandler);
        } catch (Exception error) {
            finishWithError("相机预览启动失败：" + error.getMessage());
        }
    }

    // ------------------------------------------------------------------ decode

    private void onFrame(ImageReader reader) {
        Image image = null;
        try {
            image = reader.acquireLatestImage();
            if (image == null || finished) return;
            long now = SystemClock.elapsedRealtime();
            if (now - lastDecodeAt < DECODE_INTERVAL_MS) return;
            lastDecodeAt = now;
            String text = decode(image);
            if (text != null) {
                finished = true;
                final String value = text;
                runOnUiThread(() -> finishWithText(value));
            }
        } catch (Exception ignored) {
            // A dropped frame is not an error: the next one is 160 ms away.
        } finally {
            if (image != null) image.close();
        }
    }

    /** QR is rotation-invariant, so the luminance plane is all zxing needs. */
    private String decode(Image image) {
        try {
            Image.Plane plane = image.getPlanes()[0];
            ByteBuffer buffer = plane.getBuffer();
            int width = image.getWidth();
            int height = image.getHeight();
            int rowStride = plane.getRowStride();
            int pixelStride = plane.getPixelStride();
            byte[] data = new byte[width * height];
            int offset = buffer.position();
            for (int y = 0; y < height; y++) {
                int rowStart = offset + y * rowStride;
                for (int x = 0; x < width; x++) {
                    int index = rowStart + x * pixelStride;
                    if (index >= buffer.limit()) break;
                    data[y * width + x] = buffer.get(index);
                }
            }
            PlanarYUVLuminanceSource source =
                    new PlanarYUVLuminanceSource(data, width, height, 0, 0, width, height, false);
            BinaryBitmap bitmap = new BinaryBitmap(new HybridBinarizer(source));
            return decoder.decode(bitmap, hints).getText();
        } catch (Exception notFound) {
            return null;
        } finally {
            decoder.reset();
        }
    }

    /** Decode a QR from a still bitmap (gallery fallback, no camera involved). */
    static String decodeBitmap(android.graphics.Bitmap bitmap) {
        int width = bitmap.getWidth();
        int height = bitmap.getHeight();
        int[] pixels = new int[width * height];
        bitmap.getPixels(pixels, 0, width, 0, 0, width, height);
        com.google.zxing.RGBLuminanceSource source =
                new com.google.zxing.RGBLuminanceSource(width, height, pixels);
        BinaryBitmap image = new BinaryBitmap(new HybridBinarizer(source));
        MultiFormatReader reader = new MultiFormatReader();
        Map<DecodeHintType, Object> localHints = new EnumMap<>(DecodeHintType.class);
        localHints.put(DecodeHintType.POSSIBLE_FORMATS, Collections.singletonList(BarcodeFormat.QR_CODE));
        try {
            return reader.decode(image, localHints).getText();
        } catch (Exception notFound) {
            return null;
        } finally {
            reader.reset();
        }
    }

    // ------------------------------------------------------------------ result

    private void finishWithText(String text) {
        if (isFinishing()) return;
        Intent result = new Intent();
        result.putExtra(EXTRA_TEXT, text);
        setResult(RESULT_OK, result);
        stopCameraAndFinish();
    }

    private void finishWithError(String message) {
        if (isFinishing()) return;
        finished = true;
        Intent result = new Intent();
        result.putExtra(EXTRA_ERROR, message);
        setResult(RESULT_CANCELED, result);
        stopCameraAndFinish();
    }

    private void stopCameraAndFinish() {
        finished = true;
        closeCamera();
        finish();
    }

    private void closeCamera() {
        try {
            if (captureSession != null) {
                captureSession.close();
                captureSession = null;
            }
        } catch (Exception ignored) {
        }
        try {
            if (cameraDevice != null) {
                cameraDevice.close();
                cameraDevice = null;
            }
        } catch (Exception ignored) {
        }
        try {
            if (imageReader != null) {
                imageReader.close();
                imageReader = null;
            }
        } catch (Exception ignored) {
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        if (requestCode != REQ_CAMERA) return;
        if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) openCamera();
        else finishWithError("需要相机权限才能扫码（也可以在电脑上手动输入地址）");
    }

    @Override
    protected void onPause() {
        super.onPause();
        closeCamera();
    }

    @Override
    protected void onDestroy() {
        super.onDestroy();
        closeCamera();
        if (cameraThread != null) {
            cameraThread.quitSafely();
            cameraThread = null;
        }
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    /** Dims everything outside a square window and draws its corners. */
    private class FrameOverlay extends View {
        private final Paint dim = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint corner = new Paint(Paint.ANTI_ALIAS_FLAG);

        FrameOverlay(Activity activity) {
            super(activity);
            dim.setColor(0x99000000);
            corner.setColor(0xFFFFFFFF);
            corner.setStyle(Paint.Style.STROKE);
            corner.setStrokeWidth(dp(3));
            setWillNotDraw(false);
        }

        @Override
        protected void onDraw(Canvas canvas) {
            super.onDraw(canvas);
            int size = Math.min(getWidth(), getHeight()) * 2 / 3;
            float left = (getWidth() - size) / 2f;
            float top = (getHeight() - size) / 2f;
            RectF window = new RectF(left, top, left + size, top + size);
            canvas.drawRect(0, 0, getWidth(), top, dim);
            canvas.drawRect(0, window.bottom, getWidth(), getHeight(), dim);
            canvas.drawRect(0, top, left, window.bottom, dim);
            canvas.drawRect(window.right, top, getWidth(), window.bottom, dim);
            float arm = size / 6f;
            canvas.drawLine(window.left, window.top, window.left + arm, window.top, corner);
            canvas.drawLine(window.left, window.top, window.left, window.top + arm, corner);
            canvas.drawLine(window.right - arm, window.top, window.right, window.top, corner);
            canvas.drawLine(window.right, window.top, window.right, window.top + arm, corner);
            canvas.drawLine(window.left, window.bottom - arm, window.left, window.bottom, corner);
            canvas.drawLine(window.left, window.bottom, window.left + arm, window.bottom, corner);
            canvas.drawLine(window.right - arm, window.bottom, window.right, window.bottom, corner);
            canvas.drawLine(window.right, window.bottom - arm, window.right, window.bottom, corner);
        }
    }
}