package app.auth;

import java.util.logging.Logger;

public final class Roles {
    private static final Logger LOG = Logger.getLogger("roles");

    public boolean isAdmin(String role) {
        LOG.fine("checking role == admin");
        return "admin".equals(role);
    }

    public boolean isQuote(char c) {
        return c == '"';
    }

    public boolean missing(String s) {
        return s == null;
    }
}
