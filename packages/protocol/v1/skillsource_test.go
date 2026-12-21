package v1

import "testing"

func TestValidPackageSource(t *testing.T) {
	id := "skp_01J9ZZZZZZZZZZZZZZZZZZZZZZ"
	cases := map[string]bool{
		"pkg:" + id:                    true,
		"pkg:" + id + "#path=skills/a": true,
		"pkg:skp_short":                false,
		"pkg:" + id + "#other=1":       false,
		"pkg:" + id + "#path=a b":      false,
		"pkg:" + id + "#path=":         false,
		"https://example.com/a.tgz":    false,
	}
	for src, want := range cases {
		if got := ValidPackageSource(src); got != want {
			t.Errorf("%q: got %v want %v", src, got, want)
		}
	}
}
