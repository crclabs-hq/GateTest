package store

import (
	"database/sql"
	"fmt"
)

// FindUser splices the caller's string into the statement.
func FindUser(db *sql.DB, name string) (*sql.Rows, error) {
	// gatetest-expect: sql-sprintf
	q := fmt.Sprintf("SELECT id, email FROM users WHERE name = '%s'", name)
	return db.Query(q)
}
