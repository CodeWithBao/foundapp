package vn.edu.dntu.unifind;

import static vn.edu.dntu.unifind.SiteUrlPolicy.Navigation.*;

// Standalone JVM regression test; compile alongside SiteUrlPolicy and run this main class.
public final class SiteUrlPolicyTest {
    private static final String SITE = "https://unifind-dntu.pages.dev";
    private static final SiteUrlPolicy POLICY = new SiteUrlPolicy(SITE);

    public static void main(String[] args) {
        expectNavigation(IN_WEBVIEW, SITE, SITE + "/items?filter=found#results",
                "HTTPS://UNIFIND-DNTU.PAGES.DEV:443/items");
        expectNavigation(EXTERNAL_HTTPS, "https://example.org/contact", SITE + ":8443",
                SITE + ".example.org", "https://sub.unifind-dntu.pages.dev");
        expectNavigation(DIAL, "tel:+84123456789");
        expectNavigation(EMAIL, "MAILTO:unifind@dntu.edu.vn?subject=Help%20request");
        expectNavigation(BLOCK, null, "/items", "http://unifind-dntu.pages.dev", "https:example.org",
                SITE + ".", SITE + ":", SITE + ":0", SITE + ":65536", SITE + ":0443",
                "https://user@unifind-dntu.pages.dev", "https://unifind-dntu.pages.dev@example.org",
                "https://%75nifind-dntu.pages.dev", "https://example.org\\path",
                "intent://example.org", "file:///tmp/test", "javascript:void(0)", "data:text/plain,test",
                "tel://+84123456789", "mailto:");

        expectOrigin(true, SITE, SITE + "/", "HTTPS://UNIFIND-DNTU.PAGES.DEV:443/");
        expectOrigin(false, null, "null", SITE + ":8443", SITE + "/items", SITE + "/?x=y", SITE + "/#x",
                "http://unifind-dntu.pages.dev", "https://sub.unifind-dntu.pages.dev");

        if (!SITE.equals(POLICY.trustedOrigin()) || !POLICY.isLoginPage(SITE + "/login")
                || !POLICY.isLoginPage(SITE + "/login/?redirect=ignored")) {
            throw new AssertionError("The configured site's login page should support Google sign-in");
        }
        if (!POLICY.isBrowserLoginRequest(SITE + "/login?androidBrowser=1")) {
            throw new AssertionError("The fixed browser fallback link should be recognized");
        }
        String[] disallowedLoginPages = {SITE + "/register", SITE + "/login/other", SITE + "/lo%67in",
                SITE + ":8443/login", "http://unifind-dntu.pages.dev/login", SITE + ".example.org/login",
                "https://unifind-dntu.pages.dev@example.org/login"};
        for (String url : disallowedLoginPages) {
            if (POLICY.isLoginPage(url) || POLICY.isBrowserLoginRequest(url + "?androidBrowser=1")) {
                throw new AssertionError("Unexpected Google sign-in page: " + url);
            }
        }
        if (POLICY.isBrowserLoginRequest(SITE + "/login?androidBrowser=1&next=https://example.org")
                || POLICY.isBrowserLoginRequest(SITE + "/login?androidBrowser=1#fragment")) {
            throw new AssertionError("The browser fallback must not accept other parameters");
        }

        SiteUrlPolicy customPort = new SiteUrlPolicy(SITE + ":8443/portal");
        if (!customPort.isTrustedUrl(SITE + ":8443/other") || !(SITE + ":8443").equals(customPort.trustedOrigin())
                || !customPort.isTrustedOrigin(SITE + ":8443/") || customPort.isTrustedUrl(SITE)) {
            throw new AssertionError("A configured non-default port must match exactly");
        }
        try {
            new SiteUrlPolicy("http://unifind-dntu.pages.dev");
            throw new AssertionError("Non-HTTPS configuration was accepted");
        } catch (IllegalArgumentException expected) {
            // Invalid configuration must fail closed.
        }
    }

    private static void expectNavigation(SiteUrlPolicy.Navigation expected, String... urls) {
        for (String url : urls) {
            SiteUrlPolicy.Navigation actual = POLICY.classifyNavigation(url);
            if (expected != actual) {
                throw new AssertionError(url + ": expected " + expected + ", got " + actual);
            }
        }
    }

    private static void expectOrigin(boolean expected, String... origins) {
        for (String origin : origins) {
            if (POLICY.isTrustedOrigin(origin) != expected) {
                throw new AssertionError(origin + ": expected trusted origin = " + expected);
            }
        }
    }
}
