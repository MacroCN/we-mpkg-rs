import java.io.FileInputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.security.Key;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.Signature;
import java.util.Base64;

/**
 * 更新清单签名器：从 Android 发布 keystore 取私钥，对 payload 文件做 SHA256withRSA/ECDSA 签名。
 * 由 tools/sign-update-manifest.js 调用；keystore 路径与口令只从环境变量读取，不落命令行参数。
 */
public class UpdateManifestSigner {
    private static KeyStore loadStore(Path file, char[] pass) throws Exception {
        Exception last = null;
        for (String type : new String[]{"PKCS12", "JKS"}) {
            try {
                KeyStore ks = KeyStore.getInstance(type);
                try (FileInputStream in = new FileInputStream(file.toFile())) {
                    ks.load(in, pass);
                }
                return ks;
            } catch (Exception e) {
                last = e;
            }
        }
        throw last != null ? last : new IllegalStateException("无法加载 keystore");
    }

    public static void main(String[] args) throws Exception {
        if (args.length != 2) {
            System.err.println("用法: java tools/UpdateManifestSigner.java <payload-file> <sig-out-file>");
            System.exit(2);
        }
        String ksPath = System.getenv("ANDROID_KEYSTORE_PATH");
        String storePass = System.getenv("ANDROID_KEYSTORE_PASSWORD");
        String keyPass = System.getenv("ANDROID_KEY_PASSWORD");
        String alias = System.getenv("ANDROID_KEY_ALIAS");
        if (ksPath == null || ksPath.isEmpty() || storePass == null || alias == null || alias.isEmpty()) {
            throw new IllegalStateException("缺少 ANDROID_KEYSTORE_PATH / ANDROID_KEYSTORE_PASSWORD / ANDROID_KEY_ALIAS");
        }
        if (keyPass == null || keyPass.isEmpty()) keyPass = storePass;
        KeyStore ks = loadStore(Paths.get(ksPath), storePass.toCharArray());
        if (!ks.containsAlias(alias)) throw new IllegalStateException("keystore 里找不到别名: " + alias);
        Key key = ks.getKey(alias, keyPass.toCharArray());
        if (!(key instanceof PrivateKey)) throw new IllegalStateException("别名不是私钥条目: " + alias);
        PrivateKey priv = (PrivateKey) key;
        String alg = priv.getAlgorithm();
        String sigAlg;
        if ("RSA".equalsIgnoreCase(alg)) sigAlg = "SHA256withRSA";
        else if ("EC".equalsIgnoreCase(alg)) sigAlg = "SHA256withECDSA";
        else throw new IllegalStateException("不支持的发布密钥算法: " + alg);

        Path payloadPath = Paths.get(args[0]);
        Path outPath = Paths.get(args[1]);
        byte[] payload = Files.readAllBytes(payloadPath);
        Signature signer = Signature.getInstance(sigAlg);
        signer.initSign(priv);
        signer.update(payload);
        byte[] sig = signer.sign();
        Files.write(outPath, Base64.getEncoder().encodeToString(sig).getBytes(StandardCharsets.US_ASCII));
    }
}
