package app.db;

import java.sql.Connection;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;

public final class Balances {
    public ResultSet forCustomer(Connection conn, String customer) throws SQLException {
        Statement statement = conn.createStatement();
        // gatetest-expect: sql-concat
        return statement.executeQuery("SELECT account_balance FROM user_data WHERE user_name = '" + customer + "'");
    }
}
