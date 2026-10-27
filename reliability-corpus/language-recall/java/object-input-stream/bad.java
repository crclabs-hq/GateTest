package app.session;

import java.io.IOException;
import java.io.InputStream;
import java.io.ObjectInputStream;

public final class SessionCodec {
    public Object read(InputStream in) throws IOException, ClassNotFoundException {
        // gatetest-expect: object-input-stream
        ObjectInputStream ois = new ObjectInputStream(in);
        return ois.readObject();
    }
}
