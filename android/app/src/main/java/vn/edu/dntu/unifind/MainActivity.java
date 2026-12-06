package vn.edu.dntu.unifind;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Bundle;
import android.view.ViewGroup;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import java.io.ByteArrayInputStream;
import java.util.Collections;

public class MainActivity extends Activity {
    private static final int FILE_CHOOSER_REQUEST = 1001;
    private static final int CAMERA_PERMISSION_REQUEST = 1002;
    private final SiteUrlPolicy siteUrlPolicy = new SiteUrlPolicy(BuildConfig.APP_URL);
    private WebView webView;
    private GoogleSignInBridge googleSignIn;
    private ValueCallback<Uri[]> fileCallback;
    private PermissionRequest pendingCameraRequest;
    private boolean cameraPermissionInFlight;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        webView = new WebView(this);
        setContentView(webView);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setAllowFileAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setUserAgentString(settings.getUserAgentString() + " UniFindAndroid/1");

        googleSignIn = new GoogleSignInBridge(this, webView, siteUrlPolicy);
        googleSignIn.install();

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String url = request.getUrl().toString();
                if (siteUrlPolicy.isBrowserLoginRequest(url)) {
                    if (request.isForMainFrame() && request.hasGesture() && !request.isRedirect()
                            && "GET".equals(request.getMethod()) && siteUrlPolicy.isLoginPage(view.getUrl())) {
                        Intent browser = new Intent(Intent.ACTION_VIEW, Uri.parse(siteUrlPolicy.trustedOrigin() + "/login"))
                                .addCategory(Intent.CATEGORY_BROWSABLE);
                        if (!launchExternal(browser)) {
                            Toast.makeText(MainActivity.this,
                                    "Không tìm thấy trình duyệt. Vui lòng dùng email và mật khẩu.", Toast.LENGTH_LONG).show();
                        }
                    }
                    return true;
                }
                SiteUrlPolicy.Navigation navigation = siteUrlPolicy.classifyNavigation(url);
                if (navigation == SiteUrlPolicy.Navigation.IN_WEBVIEW) return false;
                if (request.isForMainFrame()) openExternalLink(request, navigation);
                return true;
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                // The navigation override is not called for POSTs. Keep subresources available.
                if (request.isForMainFrame() && !siteUrlPolicy.isTrustedUrl(request.getUrl().toString())) {
                    return new WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden",
                            Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
                }
                return null;
            }

            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                googleSignIn.cancel();
                denyPendingCameraRequest();
                // Request interception only sees the first URL in a redirect chain.
                if (!siteUrlPolicy.isTrustedUrl(url)) view.stopLoading();
            }

            @Override
            public void doUpdateVisitedHistory(WebView view, String url, boolean isReload) {
                if (isReload || !siteUrlPolicy.isLoginPage(url)) googleSignIn.cancel();
            }
        });
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                completeFileChooser(null);
                fileCallback = callback;
                try {
                    startActivityForResult(params.createIntent(), FILE_CHOOSER_REQUEST);
                } catch (Exception ignored) {
                    fileCallback = null;
                    return false;
                }
                return true;
            }

            @Override
            public void onPermissionRequest(PermissionRequest request) {
                if (cameraPermissionInFlight || !isTrustedCameraRequest(request)) {
                    request.deny();
                } else if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                    grantVideoCapture(request);
                } else {
                    pendingCameraRequest = request;
                    cameraPermissionInFlight = true;
                    try {
                        requestPermissions(new String[]{Manifest.permission.CAMERA}, CAMERA_PERMISSION_REQUEST);
                    } catch (IllegalStateException | SecurityException ignored) {
                        cameraPermissionInFlight = false;
                        denyPendingCameraRequest();
                    }
                }
            }

            @Override
            public void onPermissionRequestCanceled(PermissionRequest request) {
                if (pendingCameraRequest == request) pendingCameraRequest = null;
                // The Android dialog can still return; don't assign its result to another request.
            }
        });
        webView.loadUrl(BuildConfig.APP_URL);
    }

    private void openExternalLink(WebResourceRequest request, SiteUrlPolicy.Navigation navigation) {
        Uri uri = request.getUrl().normalizeScheme();
        Intent intent;
        switch (navigation) {
            case EXTERNAL_HTTPS:
                intent = new Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE);
                break;
            case DIAL:
                if (!request.hasGesture()) return;
                intent = new Intent(Intent.ACTION_DIAL, uri);
                break;
            case EMAIL:
                if (!request.hasGesture()) return;
                intent = new Intent(Intent.ACTION_SENDTO, uri);
                break;
            default:
                return;
        }
        launchExternal(intent);
    }

    private boolean launchExternal(Intent intent) {
        try {
            startActivity(intent);
            return true;
        } catch (ActivityNotFoundException | SecurityException ignored) {
            // Leave the WebView on its current page when there is no available handler.
            return false;
        }
    }

    private boolean isTrustedCameraRequest(PermissionRequest request) {
        Uri origin = request.getOrigin();
        String[] resources = request.getResources();
        return webView != null && !isFinishing() && !isDestroyed()
                && origin != null && siteUrlPolicy.isTrustedOrigin(origin.toString())
                && siteUrlPolicy.isTrustedUrl(webView.getUrl())
                && resources != null && resources.length == 1
                && PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(resources[0]);
    }

    private static void grantVideoCapture(PermissionRequest request) {
        request.grant(new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE});
    }

    private void denyPendingCameraRequest() {
        PermissionRequest pending = pendingCameraRequest;
        pendingCameraRequest = null;
        if (pending != null) pending.deny();
    }

    private void completeFileChooser(Uri[] result) {
        ValueCallback<Uri[]> callback = fileCallback;
        fileCallback = null;
        if (callback != null) callback.onReceiveValue(result);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == FILE_CHOOSER_REQUEST && fileCallback != null) {
            completeFileChooser(WebChromeClient.FileChooserParams.parseResult(resultCode, data));
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != CAMERA_PERMISSION_REQUEST || !cameraPermissionInFlight) return;

        PermissionRequest pending = pendingCameraRequest;
        pendingCameraRequest = null;
        cameraPermissionInFlight = false;
        if (pending == null) return;

        if (permissions.length == 1 && Manifest.permission.CAMERA.equals(permissions[0])
                && grantResults.length == 1 && grantResults[0] == PackageManager.PERMISSION_GRANTED
                && checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
                && isTrustedCameraRequest(pending)) {
            grantVideoCapture(pending);
        } else {
            pending.deny();
        }
    }

    @Override
    public void onBackPressed() {
        if (webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onDestroy() {
        WebView view = webView;
        webView = null;
        if (googleSignIn != null) googleSignIn.cancel();
        cameraPermissionInFlight = false;
        denyPendingCameraRequest();
        completeFileChooser(null);
        if (view != null) {
            view.stopLoading();
            view.setWebChromeClient(null);
            view.setWebViewClient(null);
            ((ViewGroup) view.getParent()).removeView(view);
            view.destroy();
        }
        super.onDestroy();
    }
}
