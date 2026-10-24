def delete_post(conn, post_id):
    cur = conn.cursor()
    # gatetest-expect: sql-concat
    cur.execute(f"DELETE FROM posts WHERE id = {post_id}")
    conn.commit()
