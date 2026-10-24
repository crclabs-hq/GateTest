package store

import (
	"database/sql"
	"fmt"
)

// FindUser passes the value as a query argument.
func FindUser(db *sql.DB, name string) (*sql.Rows, error) {
	return db.Query("SELECT id, email FROM users WHERE name = $1", name)
}

// Page formats an integer: %d cannot carry a quote.
func Page(db *sql.DB, limit int) (*sql.Rows, error) {
	return db.Query(fmt.Sprintf("SELECT id FROM users ORDER BY id LIMIT %d", limit))
}

// Greeting is prose that starts with a SQL keyword in lower case.
func Greeting(name string) string {
	return fmt.Sprintf("select an option, %s", name)
}
