package config

import "fmt"

// Name reads an optional string field. The comma-ok form of a type
// assertion yields the zero value instead of panicking; no error exists.
func Name(fields map[string]any) string {
	name, _ := fields["name"].(string)
	return name
}

// Describe uses the same form inside an if statement.
func Describe(v any) string {
	if s, _ := v.(fmt.Stringer); s != nil {
		return s.String()
	}
	return ""
}
