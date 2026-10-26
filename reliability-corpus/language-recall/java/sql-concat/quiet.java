package app.db;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;

public final class Balances {
    private static final String TABLE = "user_data";

    public ResultSet forCustomer(Connection conn, String customer) throws SQLException {
        PreparedStatement ps = conn.prepareStatement("SELECT account_balance FROM user_data WHERE user_name = ?");
        ps.setString(1, customer);
        return ps.executeQuery();
    }

    public ResultSet count(Connection conn) throws SQLException {
        Statement st = conn.createStatement();
        return st.executeQuery("SELECT count(*) FROM " + TABLE);
    }
}
