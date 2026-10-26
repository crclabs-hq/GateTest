def find_user(conn, name):
    cur = conn.cursor()
    cur.execute("SELECT id, email FROM users WHERE name = %s", (name,))
    return cur.fetchone()


def find_many(conn, names):
    cur = conn.cursor()
    cur.execute("SELECT id FROM users WHERE name = ANY(%(names)s)", {"names": list(names)})
    return cur.fetchall()
