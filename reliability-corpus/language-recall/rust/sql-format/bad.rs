use sqlx::{postgres::PgRow, PgPool};

pub async fn find_user(pool: &PgPool, name: &str) -> sqlx::Result<PgRow> {
    // gatetest-expect: sql-format
    let q = format!("SELECT id, email FROM users WHERE name = '{name}'");
    sqlx::query(&q).fetch_one(pool).await
}
