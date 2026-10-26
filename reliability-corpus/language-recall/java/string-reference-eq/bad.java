package app.auth;

public final class Roles {
    public boolean isAdmin(String role) {
        // gatetest-expect: string-reference-eq
        return role == "admin";
    }
}
