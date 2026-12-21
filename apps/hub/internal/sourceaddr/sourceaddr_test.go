package sourceaddr

import "testing"

func TestFrom(t *testing.T) {
	tests := []struct {
		name      string
		remote    string
		forwarded string
		want      string
	}{
		{"public ipv4 ignores forwarded", "192.0.2.10:1234", "203.0.113.9", "192.0.2.10"},
		{"public ipv4 bare", "203.0.113.5", "", "203.0.113.5"},
		{"private uses rightmost public hop", "172.18.0.2:5000", "1.2.3.4, 203.0.113.9", "203.0.113.9"},
		{"loopback uses forwarded", "127.0.0.1:80", "198.51.100.8", "198.51.100.8"},
		{"all private hops use the leftmost", "10.0.0.2:1", "10.1.0.5, 10.2.0.6", "10.1.0.5"},
		{"invalid hop is skipped", "172.16.0.2:1", "not-an-ip, 203.0.113.7", "203.0.113.7"},
		{"empty forwarded keeps the proxy", "192.168.1.2:9", "", "192.168.1.2"},
		{"garbage forwarded keeps the proxy", "192.168.1.2:9", "nope", "192.168.1.2"},
		{"ipv6 same prefix", "[2001:db8:1:2::1]:443", "", "2001:db8:1:2::/64"},
		{"ipv6 other prefix", "[2001:db8:1:3::1]:443", "", "2001:db8:1:3::/64"},
		{"forwarded ipv6 prefix", "10.1.1.1:1", "2001:db8:9:9::1, 2001:db8:9:9::abcd", "2001:db8:9:9::/64"},
		{"empty remote", "", "203.0.113.1", "unknown"},
		{"unparseable stays distinct", "not-a-socket", "203.0.113.1", "not-a-socket"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := From(tt.remote, tt.forwarded); got != tt.want {
				t.Fatalf("From(%q, %q) = %q, want %q", tt.remote, tt.forwarded, got, tt.want)
			}
		})
	}
}
