package config

import (
	"io"
	"os"
)

// Load reads the whole config file. Both errors are dropped: a missing file
// becomes an empty config and the service starts on defaults.
func Load(path string) []byte {
	// gatetest-expect: ignored-error
	f, _ := os.Open(path)
	defer f.Close()
	// gatetest-expect: ignored-error
	data, _ := io.ReadAll(f)
	return data
}
