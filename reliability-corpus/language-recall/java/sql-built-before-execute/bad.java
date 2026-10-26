package app.db;

import java.sql.Connection;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import javax.servlet.http.HttpServletRequest;

public final class Lookup {
    public ResultSet run(Connection connection, HttpServletRequest request) throws SQLException {
        // gatetest-expect: sql-concat
        String query = "SELECT account_balance FROM user_data WHERE user_name = " + request.getParameter("customerName");
        Statement statement = connection.createStatement();
        return statement.executeQuery(query);
    }
}
