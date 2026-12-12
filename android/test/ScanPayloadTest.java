import com.ccdsh.app.PairPayload;
import com.google.zxing.BarcodeFormat;
import com.google.zxing.BinaryBitmap;
import com.google.zxing.DecodeHintType;
import com.google.zxing.MultiFormatReader;
import com.google.zxing.RGBLuminanceSource;
import com.google.zxing.common.HybridBinarizer;

import javax.imageio.ImageIO;
import java.awt.image.BufferedImage;
import java.io.File;
import java.util.Collections;
import java.util.EnumMap;
import java.util.Map;

/**
 * Desktop checks for the scanner's two pure-Java pieces, without a phone:
 *   - zxing (the exact jar shipped in app/libs) decodes a QR generated from the
 *     plugin's real pairing link;
 *   - PairPayload.parse turns that text into {url, code} and rejects junk.
 *
 * Run: java -cp <classes>;<zxing jar> ScanPayloadTest <qr.png>
 */
public final class ScanPayloadTest {
    private static int failures = 0;

    public static void main(String[] args) throws Exception {
        String decoded = null;
        if (args.length > 0) {
            decoded = decodePng(new File(args[0]));
            check("zxing decodes the generated QR", decoded != null, String.valueOf(decoded));
        }
        if (decoded != null) {
            String[] parsed = PairPayload.parse(decoded);
            check("parsed url from QR", parsed != null && "http://192.168.1.5:7317".equals(parsed[0]),
                    parsed == null ? "null" : parsed[0]);
            check("parsed code from QR", parsed != null && "123456".equals(parsed[1]),
                    parsed == null ? "null" : parsed[1]);
        }

        // Second image: the live gateway's real QR (address varies with the LAN).
        if (args.length > 1) {
            String real = decodePng(new File(args[1]));
            check("zxing decodes the live gateway QR", real != null, String.valueOf(real));
            String[] live = PairPayload.parse(real);
            check("live QR parses to a url + 6-digit code",
                    live != null && live[0].startsWith("http") && live[1].length() == 6,
                    live == null ? "null" : live[0] + " | " + live[1]);
        }

        expect("bare http address", "http://10.0.0.2:7317", "http://10.0.0.2:7317", "");
        expect("https address", "https://pec.example.com", "https://pec.example.com", "");
        expect("deep link with encoded url", "ccdsh://pair?url=http%3A%2F%2F1.2.3.4%3A7317&code=654321",
                "http://1.2.3.4:7317", "654321");
        expect("uppercase scheme", "CCDSH://pair?url=http://x:1&code=1", "http://x:1", "1");
        expect("extra params order", "ccdsh://pair?code=222222&url=http%3A%2F%2Fh%3A9", "http://h:9", "222222");
        expect("code with spaces", "ccdsh://pair?url=http%3A%2F%2Fh&code=%20123456%20", "http://h", "123456");
        reject("null", null);
        reject("empty", "   ");
        reject("unrelated deep link", "ccdsh://other?url=x");
        reject("plain text", "hello world");
        reject("deep link without url", "ccdsh://pair?code=123456");
        reject("malformed percent", "ccdsh://pair?url=%zz");

        System.out.println(failures == 0 ? "ALL CHECKS PASSED" : failures + " FAILED");
        if (failures != 0) System.exit(1);
    }

    private static String decodePng(File file) throws Exception {
        BufferedImage image = ImageIO.read(file);
        if (image == null) return null;
        int width = image.getWidth();
        int height = image.getHeight();
        int[] pixels = new int[width * height];
        image.getRGB(0, 0, width, height, pixels, 0, width);
        RGBLuminanceSource source = new RGBLuminanceSource(width, height, pixels);
        BinaryBitmap bitmap = new BinaryBitmap(new HybridBinarizer(source));
        MultiFormatReader reader = new MultiFormatReader();
        Map<DecodeHintType, Object> hints = new EnumMap<>(DecodeHintType.class);
        hints.put(DecodeHintType.POSSIBLE_FORMATS, Collections.singletonList(BarcodeFormat.QR_CODE));
        try {
            return reader.decode(bitmap, hints).getText();
        } catch (Exception notFound) {
            return null;
        }
    }

    private static void expect(String label, String input, String url, String code) {
        String[] parsed = PairPayload.parse(input);
        boolean ok = parsed != null && url.equals(parsed[0]) && code.equals(parsed[1]);
        check(label, ok, parsed == null ? "null" : parsed[0] + " | " + parsed[1]);
    }

    private static void reject(String label, String input) {
        String[] parsed = PairPayload.parse(input);
        check(label + " is rejected", parsed == null, String.valueOf(parsed));
    }

    private static void check(String label, boolean ok, String detail) {
        if (!ok) failures += 1;
        System.out.println((ok ? "PASS  " : "FAIL  ") + label + (ok ? "" : "  -> " + detail));
    }
}