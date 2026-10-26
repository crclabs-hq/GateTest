package app.report;

import java.sql.SQLException;

public final class Reports {
    public Report load(Store store, long id) {
        try {
            return store.find(id);
        } catch (SQLException e) {
            // gatetest-expect: printstacktrace
            e.printStackTrace();
            return null;
        }
    }
}
