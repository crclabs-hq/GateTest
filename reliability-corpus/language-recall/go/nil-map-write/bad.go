package counter

// Counter's zero value is not ready to use: its map is nil.
type Counter struct {
	hits map[string]int
}

// Hit panics on the first call for a Counter built as Counter{}.
func (c *Counter) Hit(path string) {
	// gatetest-expect: nil-map-write
	c.hits[path]++
}
