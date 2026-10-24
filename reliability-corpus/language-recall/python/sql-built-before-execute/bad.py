def search(conn, term):
    # gatetest-expect: sql-concat
    query = "SELECT id, title FROM posts WHERE title LIKE '%" + term + "%'"
    cur = conn.cursor()
    cur.execute(query)
    return cur.fetchall()
