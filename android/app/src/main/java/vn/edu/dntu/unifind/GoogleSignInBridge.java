package vn.edu.dntu.unifind;

import android.app.Activity;
import android.content.MutableContextWrapper;
import android.os.CancellationSignal;
import android.util.Base64;
import android.webkit.WebView;

import androidx.credentials.Credential;
import androidx.credentials.CredentialManager;
import androidx.credentials.CredentialManagerCallback;
import androidx.credentials.CustomCredential;
import androidx.credentials.GetCredentialRequest;
import androidx.credentials.GetCredentialResponse;
import androidx.credentials.exceptions.GetCredentialCancellationException;
import androidx.credentials.exceptions.GetCredentialException;
import androidx.credentials.exceptions.GetCredentialProviderConfigurationException;
import androidx.credentials.exceptions.GetCredentialUnsupportedException;
import androidx.credentials.exceptions.NoCredentialException;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import com.google.android.libraries.identity.googleid.GetSignInWithGoogleOption;
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential;

import org.json.JSONException;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.UUID;
import java.util.regex.Pattern;

/** One pending Credential Manager request, bound to the sending top-level document. */
final class GoogleSignInBridge {
    private static final String OBJECT_NAME = "UniFindGoogleSignInV1";
    private static final int MAX_TOKEN_LENGTH = 16_384;
    private static final Pattern REQUEST_ID = Pattern.compile("[0-9a-f]{32}");
    private final Activity activity;
    private final WebView webView;
    private final SiteUrlPolicy sitePolicy;
    private Pending pending;

    GoogleSignInBridge(Activity activity, WebView webView, SiteUrlPolicy sitePolicy) {
        this.activity = activity;
        this.webView = webView;
        this.sitePolicy = sitePolicy;
    }

    void install() {
        if (BuildConfig.GOOGLE_WEB_CLIENT_ID.isEmpty()
                || !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return;

        // No wildcard or addJavascriptInterface: the reply proxy targets only the sending frame.
        WebViewCompat.addWebMessageListener(webView, OBJECT_NAME, Collections.singleton(sitePolicy.trustedOrigin()),
                (view, message, sourceOrigin, isMainFrame, reply) -> {
                    if (view != webView || !isMainFrame || !sitePolicy.isTrustedOrigin(sourceOrigin.toString())
                            || message.getType() != WebMessageCompat.TYPE_STRING || !isActiveLoginPage()) return;

                    String data = message.getData();
                    if (data == null || data.length() != 39) return; // 7-character command plus 128-bit request ID
                    String id = data.substring(7);
                    if (!REQUEST_ID.matcher(id).matches()) return;
                    if (data.startsWith("cancel:")) {
                        if (pending != null && pending.id.equals(id) && pending.reply == reply) cancel();
                    } else if (data.startsWith("signin:")) {
                        if (pending == null) start(id, reply);
                        else if (!pending.id.equals(id)) send(reply, id, "busy", null);
                    }
                });
    }

    boolean isActiveLoginPage() {
        return !activity.isFinishing() && !activity.isDestroyed() && sitePolicy.isLoginPage(webView.getUrl());
    }

    void cancel() {
        Pending request = pending;
        pending = null;
        if (request != null) request.cancellation.cancel();
    }

    private void start(String id, JavaScriptReplyProxy reply) {
        Pending request = new Pending(id, reply);
        pending = request;
        try {
            GetSignInWithGoogleOption option = new GetSignInWithGoogleOption.Builder(BuildConfig.GOOGLE_WEB_CLIENT_ID)
                    .setNonce(request.nonce).build();
            GetCredentialRequest credentials = new GetCredentialRequest.Builder().addCredentialOption(option).build();
            CredentialManager.create(activity).getCredentialAsync(new MutableContextWrapper(activity), credentials,
                    request.cancellation, activity::runOnUiThread,
                    new CredentialManagerCallback<GetCredentialResponse, GetCredentialException>() {
                        @Override
                        public void onResult(GetCredentialResponse response) {
                            if (pending != request || !isActiveLoginPage()) {
                                if (pending == request) cancel();
                                return;
                            }
                            String idToken = readBoundToken(response.getCredential(), request.nonce);
                            finish(request, idToken == null ? "failed" : "ok", idToken);
                        }

                        @Override
                        public void onError(GetCredentialException error) {
                            if (error instanceof GetCredentialCancellationException) {
                                finish(request, "canceled", null);
                            } else if (error instanceof NoCredentialException
                                    || error instanceof GetCredentialProviderConfigurationException
                                    || error instanceof GetCredentialUnsupportedException) {
                                finish(request, "unavailable", null);
                            } else {
                                finish(request, "failed", null);
                            }
                        }
                    });
        } catch (RuntimeException ignored) {
            finish(request, "unavailable", null);
        }
    }

    private void finish(Pending request, String status, String idToken) {
        if (pending != request) return;
        pending = null; // Consume before sending; late or duplicate callbacks cannot reply again.
        if (isActiveLoginPage()) send(request.reply, request.id, status, idToken);
    }

    private static void send(JavaScriptReplyProxy reply, String requestId, String status, String idToken) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return;
        try {
            JSONObject message = new JSONObject().put("id", requestId).put("status", status);
            if (idToken != null) message.put("idToken", idToken);
            reply.postMessage(message.toString());
        } catch (JSONException | RuntimeException ignored) {
            // The document may have gone away. Never log the response or provider exception.
        }
    }

    private static String readBoundToken(Credential credential, String nonce) {
        if (!(credential instanceof CustomCredential)
                || !GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL.equals(credential.getType())) return null;
        try {
            String token = GoogleIdTokenCredential.createFrom(credential.getData()).getIdToken();
            if (token.length() > MAX_TOKEN_LENGTH) return null;
            String[] segments = token.split("\\.", -1);
            if (segments.length != 3 || segments[0].isEmpty() || segments[2].isEmpty()) return null;
            byte[] payload = Base64.decode(segments[1], Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
            // Correlate this response to the pending request only. Firebase validates the credential.
            JSONObject claims = new JSONObject(new String(payload, StandardCharsets.UTF_8));
            return nonce.equals(claims.optString("nonce")) ? token : null;
        } catch (JSONException | RuntimeException ignored) {
            return null;
        }
    }

    private static final class Pending {
        final String id;
        final String nonce = UUID.randomUUID().toString();
        final JavaScriptReplyProxy reply;
        final CancellationSignal cancellation = new CancellationSignal();

        Pending(String id, JavaScriptReplyProxy reply) {
            this.id = id;
            this.reply = reply;
        }
    }
}
