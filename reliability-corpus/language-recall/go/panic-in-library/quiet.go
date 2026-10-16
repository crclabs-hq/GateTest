package parser

import (
	"log"
	"os"
	"regexp"
)

var user = os.Getenv("USER")

// Effective Go's own example: a failure during initialisation may panic.
func init() {
	if user == "" {
		panic("no value for $USER")
	}
}

// MustPattern panics by contract, like regexp.MustCompile and template.Must.
func MustPattern(expr string) *regexp.Regexp {
	re, err := regexp.Compile(expr)
	if err != nil {
		panic(err)
	}
	return re
}

// Guard recovers and logs; the word panic below is inside a string.
func Guard(fn func()) {
	defer func() {
		if r := recover(); r != nil {
			log.Printf("recovered from panic(%v)", r)
		}
	}()
	fn()
}
