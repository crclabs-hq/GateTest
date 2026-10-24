package parser

import "strconv"

// Port parses a port number from user input. A bad value crashes the whole
// server instead of returning an error to the caller.
func Port(s string) int {
	n, err := strconv.Atoi(s)
	if err != nil {
		// gatetest-expect: panic-in-lib
		panic(err)
	}
	return n
}
