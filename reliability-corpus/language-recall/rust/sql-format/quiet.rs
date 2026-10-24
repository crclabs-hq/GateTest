use sqlx::{postgres::PgRow, PgPool};

pub async fn find_user(pool: &PgPool, name: &str) -> sqlx::Result<PgRow> {
    sqlx::query("SELECT id, email FROM users WHERE name = $1")
        .bind(name)
        .fetch_one(pool)
        .await
}

pub fn label(name: &str) -> String {
    format!("Select a plan, {name}")
}
