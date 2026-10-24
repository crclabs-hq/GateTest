package app.report;

import java.io.PrintWriter;
import java.io.StringWriter;
import java.sql.SQLException;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

public final class Reports {
    private static final Logger log = LoggerFactory.getLogger(Reports.class);

    public Report load(Store store, long id) {
        try {
            return store.find(id);
        } catch (SQLException e) {
            log.error("loading report {} failed", id, e);
            throw new IllegalStateException("report " + id, e);
        }
    }

    static String traceOf(Throwable t) {
        StringWriter sw = new StringWriter();
        t.printStackTrace(new PrintWriter(sw));
        return sw.toString();
    }
}
