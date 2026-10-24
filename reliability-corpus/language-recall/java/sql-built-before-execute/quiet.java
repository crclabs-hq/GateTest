package app.db;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import javax.servlet.http.HttpServletRequest;

public final class Lookup {
    public ResultSet run(Connection connection, HttpServletRequest request) throws SQLException {
        String query = "SELECT account_balance FROM user_data WHERE user_name = ?";
        PreparedStatement ps = connection.prepareStatement(query);
        ps.setString(1, request.getParameter("customerName"));
        return ps.executeQuery();
    }
}
