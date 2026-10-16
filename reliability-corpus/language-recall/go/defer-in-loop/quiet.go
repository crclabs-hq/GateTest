package archive

import "os"

// Sizes runs each iteration in a closure, so each defer fires per file.
func Sizes(paths []string) (map[string]int64, error) {
	out := make(map[string]int64, len(paths))
	for _, p := range paths {
		err := func() error {
			f, err := os.Open(p)
			if err != nil {
				return err
			}
			defer f.Close()
			st, err := f.Stat()
			if err != nil {
				return err
			}
			out[p] = st.Size()
			return nil
		}()
		if err != nil {
			return nil, err
		}
	}
	return out, nil
}

// sizeOf is the other standard fix: one function per resource.
func sizeOf(p string) (int64, error) {
	f, err := os.Open(p)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return 0, err
	}
	return st.Size(), nil
}
