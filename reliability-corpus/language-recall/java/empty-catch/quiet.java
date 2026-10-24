package app.io;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

public final class Cache {
    public static int parsePort(String raw) {
        try {
            return Integer.parseInt(raw);
        } catch (NumberFormatException ignored) {}
        return 8080;
    }

    public static void evictQuietly(Path entry) {
        try {
            Files.delete(entry);
        } catch (IOException e) {
            // Best effort: the entry is rebuilt on the next read.
        }
    }

    public static void pause(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }
}
