package config

// BAD: panic inside a guard in library code — should return an error instead
// of crashing callers. Kept in a non-main package and non-Must* function after
// Standing Wave 23 exempted package main and Must*/must* helpers.
func Connect(dsn string) {
	if dsn == "" {
		panic("no DSN configured")
	}
}
