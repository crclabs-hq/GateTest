package config

import "testing"

func TestConnectPanicsOnEmptyDSN(t *testing.T) {
	defer func() {
		r := recover()
		if r == nil {
			t.Fatal("expected Connect with empty DSN to panic, but it did not")
		}
		msg, ok := r.(string)
		if !ok {
			t.Fatalf("expected string panic value, got %T (%v)", r, r)
		}
		const want = "no DSN configured"
		if msg != want {
			t.Fatalf("unexpected panic message: got %q, want %q", msg, want)
		}
	}()

	Connect("")
}

func TestConnectWithNonEmptyDSN(t *testing.T) {
	cases := []struct {
		name string
		dsn  string
	}{
		{name: "postgres url", dsn: "postgres://localhost:5432/app"},
		{name: "minimal non-empty value", dsn: "memory"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			defer func() {
				if r := recover(); r != nil {
					t.Fatalf("Connect(%q) unexpectedly panicked: %v", tc.dsn, r)
				}
			}()

			Connect(tc.dsn)
		})
	}
}
