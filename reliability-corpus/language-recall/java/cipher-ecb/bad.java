package app.crypto;

import javax.crypto.Cipher;
import javax.crypto.SecretKey;

public final class Tokens {
    public byte[] seal(SecretKey key, byte[] plain) throws Exception {
        // gatetest-expect: cipher-ecb
        Cipher cipher = Cipher.getInstance("AES");
        cipher.init(Cipher.ENCRYPT_MODE, key);
        return cipher.doFinal(plain);
    }
}
