def search(conn, term):
    query = "SELECT id, title FROM posts WHERE title LIKE %s"
    cur = conn.cursor()
    cur.execute(query, ("%" + term + "%",))
    return cur.fetchall()
