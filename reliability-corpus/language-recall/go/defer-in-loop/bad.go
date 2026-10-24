package archive

import "os"

// Sizes opens every file and defers each Close until Sizes returns, so a
// directory of 100k files exhausts the descriptor limit first.
func Sizes(paths []string) (map[string]int64, error) {
	out := make(map[string]int64, len(paths))
	for _, p := range paths {
		f, err := os.Open(p)
		if err != nil {
			return nil, err
		}
		// gatetest-expect: defer-in-loop
		defer f.Close()
		st, err := f.Stat()
		if err != nil {
			return nil, err
		}
		out[p] = st.Size()
	}
	return out, nil
}
