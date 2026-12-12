package com.ccdsh.app;

import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;

/**
 * The pairing payload a QR code can carry, parsed without Android APIs so it can
 * be tested on a desktop JVM (see android/test/ScanPayloadTest.java).
 *
 * Accepted shapes:
 *   ccdsh://pair?url=http%3A%2F%2F192.168.1.5%3A7317&code=123456   (the plugin's QR)
 *   http://192.168.1.5:7317                                        (a bare address)
 */
public final class PairPayload {
    private PairPayload() {}

    /** Returns {url, code} (code may be ""), or null when the text is not ours. */
    public static String[] parse(String text) {
        if (text == null) return null;
        String value = text.trim();
        if (value.isEmpty()) return null;
        if (value.regionMatches(true, 0, "http://", 0, 7)
                || value.regionMatches(true, 0, "https://", 0, 8)) {
            return new String[]{value, ""};
        }
        if (!value.regionMatches(true, 0, "ccdsh://", 0, 8)) return null;
        try {
            URI uri = new URI(value);
            String host = uri.getHost();
            // Exact host only: "pair.attacker.example" is not our link.
            if (host == null || !"pair".equalsIgnoreCase(host.trim())) return null;
            String url = null;
            String code = "";
            String query = uri.getRawQuery();
            if (query != null) {
                for (String pair : query.split("&")) {
                    int split = pair.indexOf('=');
                    String key = split < 0 ? pair : pair.substring(0, split);
                    String raw = split < 0 ? "" : pair.substring(split + 1);
                    String decoded = URLDecoder.decode(raw, StandardCharsets.UTF_8.name());
                    if ("url".equals(key)) url = decoded;
                    else if ("code".equals(key)) code = decoded.trim();
                }
            }
            if (url == null || url.trim().isEmpty()) return null;
            return new String[]{url.trim(), code};
        } catch (Exception malformed) {
            return null;
        }
    }
}