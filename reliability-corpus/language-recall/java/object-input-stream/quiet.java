package app.session;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.io.InputStream;
import java.io.ObjectOutputStream;
import java.io.OutputStream;
import java.io.Serializable;

public final class SessionCodec {
    private final ObjectMapper mapper = new ObjectMapper();

    public void write(OutputStream out, Serializable value) throws IOException {
        ObjectOutputStream oos = new ObjectOutputStream(out);
        oos.writeObject(value);
    }

    public Session read(InputStream in) throws IOException {
        return mapper.readValue(in, Session.class);
    }
}
