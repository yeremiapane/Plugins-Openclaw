package adminguard

import (
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
)

func nets(t *testing.T, cidrs ...string) []*net.IPNet {
	t.Helper()
	var out []*net.IPNet
	for _, c := range cidrs {
		_, n, err := net.ParseCIDR(c)
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, n)
	}
	return out
}

func TestGuard(t *testing.T) {
	ok := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) })
	h := Guard(nets(t, "127.0.0.0/8", "::1/128", "10.0.0.0/8"), ok)

	cases := []struct {
		name   string
		remote string
		hdr    map[string]string
		want   int
	}{
		{"loopback v4", "127.0.0.1:5000", nil, 204},
		{"loopback v6", "[::1]:5000", nil, 204},
		{"private", "10.1.2.3:5000", nil, 204},
		{"v4-mapped private", "[::ffff:10.1.2.3]:5000", nil, 204},
		{"public", "203.0.113.9:5000", nil, 404},
		{"public v6", "[2001:db8::1]:5000", nil, 404},
		{"garbage remote", "nonsense", nil, 404},
		{"ngrok relay", "127.0.0.1:5000", map[string]string{"X-Forwarded-For": "1.2.3.4"}, 404},
		{"ngrok trace", "127.0.0.1:5000", map[string]string{"Ngrok-Trace-Id": "x"}, 404},
		{"forwarded", "127.0.0.1:5000", map[string]string{"Forwarded": "for=1.2.3.4"}, 404},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			req := httptest.NewRequest("GET", "/v1/peers", nil)
			req.RemoteAddr = c.remote
			for k, v := range c.hdr {
				req.Header.Set(k, v)
			}
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != c.want {
				t.Fatalf("got %d want %d", rec.Code, c.want)
			}
			if rec.Header().Get("Cache-Control") != "no-store" {
				t.Fatal("missing no-store")
			}
		})
	}
}

func TestTLSConfigErrors(t *testing.T) {
	if _, err := TLSConfig("missing.crt", "missing.key", ""); err == nil {
		t.Fatal("expected error for missing key pair")
	}
}
