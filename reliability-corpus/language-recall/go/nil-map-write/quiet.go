package counter

// Counter allocates its map lazily, so the zero value is usable.
type Counter struct {
	hits map[string]int
}

// Hit makes the map on first use.
func (c *Counter) Hit(path string) {
	if c.hits == nil {
		c.hits = make(map[string]int)
	}
	c.hits[path]++
}
