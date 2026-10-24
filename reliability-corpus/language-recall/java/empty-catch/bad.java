package app.io;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

public final class Cache {
    public static void evict(Path entry) {
        try {
            Files.delete(entry);
        // gatetest-expect: empty-catch
        } catch (IOException e) {
        }
    }
}
