package vn.edu.dntu.unifind;

import java.net.URI;
import java.net.URISyntaxException;

final class SiteUrlPolicy {
    enum Navigation { IN_WEBVIEW, EXTERNAL_HTTPS, DIAL, EMAIL, BLOCK }

    private final URI configuredSite;

    SiteUrlPolicy(String configuredUrl) {
        configuredSite = parse(configuredUrl);
        if (!isHttpsUrl(configuredSite)) {
            throw new IllegalArgumentException("APP_URL must be a valid HTTPS URL");
        }
    }

    Navigation classifyNavigation(String url) {
        URI uri = parse(url);
        if (isHttpsUrl(uri)) {
            return hasConfiguredOrigin(uri) ? Navigation.IN_WEBVIEW : Navigation.EXTERNAL_HTTPS;
        }
        if (uri != null && uri.isOpaque() && uri.getRawFragment() == null) {
            if ("tel".equalsIgnoreCase(uri.getScheme())) return Navigation.DIAL;
            if ("mailto".equalsIgnoreCase(uri.getScheme())) return Navigation.EMAIL;
        }
        return Navigation.BLOCK;
    }

    boolean isTrustedUrl(String url) {
        URI uri = parse(url);
        return isHttpsUrl(uri) && hasConfiguredOrigin(uri);
    }

    boolean isTrustedOrigin(String origin) {
        URI uri = parse(origin);
        return isHttpsUrl(uri) && hasConfiguredOrigin(uri)
                && (uri.getRawPath().isEmpty() || "/".equals(uri.getRawPath()))
                && uri.getRawQuery() == null && uri.getRawFragment() == null;
    }

    String trustedOrigin() {
        return "https://" + configuredSite.getRawAuthority();
    }

    boolean isLoginPage(String url) {
        URI uri = parse(url);
        return isHttpsUrl(uri) && hasConfiguredOrigin(uri)
                && ("/login".equalsIgnoreCase(uri.getRawPath()) || "/login/".equalsIgnoreCase(uri.getRawPath()));
    }

    boolean isBrowserLoginRequest(String url) {
        URI uri = parse(url);
        return isHttpsUrl(uri) && hasConfiguredOrigin(uri) && "/login".equals(uri.getRawPath())
                && "androidBrowser=1".equals(uri.getRawQuery()) && uri.getRawFragment() == null;
    }

    private boolean hasConfiguredOrigin(URI uri) {
        return configuredSite.getHost().equalsIgnoreCase(uri.getHost())
                && httpsPort(configuredSite) == httpsPort(uri);
    }

    private static int httpsPort(URI uri) {
        return uri.getPort() == -1 ? 443 : uri.getPort();
    }

    private static boolean isHttpsUrl(URI uri) {
        if (uri == null || !"https".equalsIgnoreCase(uri.getScheme()) || uri.getRawUserInfo() != null) {
            return false;
        }
        String host = uri.getHost();
        int port = uri.getPort();
        if (host == null || host.endsWith(".") || host.indexOf('%') >= 0 || port == 0 || port > 65535) {
            return false;
        }
        // Require an unambiguous server authority, not an encoded host or malformed port.
        return (port == -1 ? host : host + ":" + port).equals(uri.getRawAuthority());
    }

    private static URI parse(String url) {
        if (url == null) return null;
        try {
            return new URI(url);
        } catch (URISyntaxException ignored) {
            return null;
        }
    }
}
