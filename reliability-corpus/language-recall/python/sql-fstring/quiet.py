def delete_post(conn, post_id):
    cur = conn.cursor()
    cur.execute("DELETE FROM posts WHERE id = %s", (post_id,))
    conn.commit()


def count_rows(conn):
    cur = conn.cursor()
    cur.execute(f"SELECT count(*) FROM posts")
    return cur.fetchone()[0]
