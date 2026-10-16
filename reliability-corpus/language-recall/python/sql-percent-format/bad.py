def find_user(conn, name):
    cur = conn.cursor()
    # gatetest-expect: sql-concat
    cur.execute("SELECT id, email FROM users WHERE name = '%s'" % name)
    return cur.fetchone()
