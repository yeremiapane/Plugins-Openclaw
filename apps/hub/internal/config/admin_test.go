package config

import (
	"encoding/json"
	"strings"
	"testing"
)

func adminCfg(t *testing.T, mut func(*Config)) Config {
	c := baseValidConfig(t)
	c.AdminBindAddr = "127.0.0.1:9443"
	c.AdminTLSCertFile = "cert.pem"
	c.AdminTLSKeyFile = "key.pem"
	c.AdminTLSClientCAFile = "ca.pem" // mutual TLS is mandatory
	c.AdminAllowedCIDRs = []string{"127.0.0.0/8"}
	c.PublicOwnerRoutes = true // the production default
	if mut != nil {
		mut(&c)
	}
	return c
}

func TestValidateAdmin(t *testing.T) {
	cases := []struct {
		name string
		mut  func(*Config)
		want string // substring of error, "" = valid
	}{
		{"disabled is fine", func(c *Config) { c.AdminBindAddr = "" }, ""},
		{"tls ok", nil, ""},
		{"tls without client ca refused", func(c *Config) { c.AdminTLSClientCAFile = "" }, "requires mutual TLS"},
		{"same as public", func(c *Config) { c.AdminBindAddr = c.BindAddr }, "must differ"},
		{"bad addr", func(c *Config) { c.AdminBindAddr = "nope" }, "host:port"},
		{"cert without key", func(c *Config) { c.AdminTLSKeyFile = "" }, "set together"},
		{"plain refused by default", func(c *Config) { c.AdminTLSCertFile, c.AdminTLSKeyFile = "", "" }, "requires TLS"},
		{"plain loopback dev ok", func(c *Config) { c.AdminTLSCertFile, c.AdminTLSKeyFile, c.AdminTLSClientCAFile, c.AdminAllowPlaintext = "", "", "", true }, ""},
		{"plain non-loopback refused", func(c *Config) {
			c.AdminTLSCertFile, c.AdminTLSKeyFile, c.AdminTLSClientCAFile, c.AdminAllowPlaintext = "", "", "", true
			c.AdminBindAddr = "0.0.0.0:9443"
		}, "loopback"},
		{"client ca needs tls", func(c *Config) {
			c.AdminTLSCertFile, c.AdminTLSKeyFile, c.AdminAllowPlaintext = "", "", true
			c.AdminTLSClientCAFile = "ca.pem"
		}, "CLIENT_CA_FILE requires"},
		{"non-loopback needs mtls", func(c *Config) { c.AdminBindAddr = "0.0.0.0:9443"; c.AdminTLSClientCAFile = "" }, "mutual TLS"},
		{"non-loopback with mtls ok", func(c *Config) { c.AdminBindAddr = "0.0.0.0:9443"; c.AdminTLSClientCAFile = "ca.pem" }, ""},
		{"allow-all cidr refused", func(c *Config) { c.AdminAllowedCIDRs = []string{"0.0.0.0/0"} }, "every address"},
		{"empty cidrs", func(c *Config) { c.AdminAllowedCIDRs = nil }, "at least one CIDR"},
		{"bad cidr", func(c *Config) { c.AdminAllowedCIDRs = []string{"10.0.0.1"} }, "not a CIDR"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := adminCfg(t, tc.mut).validateAdmin()
			got := strings.Join(err, ";")
			if tc.want == "" && got != "" {
				t.Fatalf("unexpected: %s", got)
			}
			if tc.want != "" && !strings.Contains(got, tc.want) {
				t.Fatalf("got %q, want substring %q", got, tc.want)
			}
		})
	}
}

func TestMetricsPlacement(t *testing.T) {
	c := adminCfg(t, nil)
	c.MetricsEnabled = true
	if c.MetricsOnPublic() || !c.MetricsOnAdmin() {
		t.Fatal("with admin on, metrics must default to the admin listener only")
	}
	c.MetricsPublic = true
	if !c.MetricsOnPublic() {
		t.Fatal("HUB_METRICS_PUBLIC must re-expose metrics")
	}
	c.AdminBindAddr = ""
	c.MetricsPublic = false
	if !c.MetricsOnPublic() || c.MetricsOnAdmin() {
		t.Fatal("admin off must keep historical public metrics")
	}
}

func TestAdminViewLeaksNoSecrets(t *testing.T) {
	c := adminCfg(t, nil)
	c.DatabaseURL = "postgres://u:DBPASSWORD@h/db"
	c.OwnerGrantSecret = "GRANTSECRETVALUE"
	c.OwnerAPITokenSHA256 = "TOKENHASHVALUE"
	c.OwnerPublicKey = "PUBKEYVALUE"
	c.MetricsToken = "METRICSTOKENVALUE"
	raw, err := json.Marshal(c.AdminView())
	if err != nil {
		t.Fatal(err)
	}
	for _, secret := range []string{"DBPASSWORD", "GRANTSECRETVALUE", "TOKENHASHVALUE", "PUBKEYVALUE", "METRICSTOKENVALUE", "postgres://"} {
		if strings.Contains(string(raw), secret) {
			t.Fatalf("AdminView leaked %q", secret)
		}
	}
}

func TestValidateDashboardKey(t *testing.T) {
	good := "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" // 32 zero bytes, base64url
	cases := []struct {
		name string
		mut  func(*Config)
		want string
	}{
		{"unset", nil, ""},
		{"ok", func(c *Config) { c.DashboardPublicKey = good }, ""},
		{"needs admin listener", func(c *Config) { c.DashboardPublicKey = good; c.AdminBindAddr = "" }, "requires HUB_ADMIN_BIND_ADDR"},
		{"owner routes off", func(c *Config) { c.DashboardPublicKey = good; c.PublicOwnerRoutes = false }, "requires HUB_PUBLIC_OWNER_ROUTES"},
		{"bad encoding", func(c *Config) { c.DashboardPublicKey = "!!!" }, "32 bytes"},
		{"short", func(c *Config) { c.DashboardPublicKey = "AAAA" }, "32 bytes"},
		{"same as owner", func(c *Config) { c.DashboardPublicKey = good; c.OwnerPublicKey = good }, "must differ"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := strings.Join(adminCfg(t, tc.mut).validateDashboardKey(), ";")
			if tc.want == "" && got != "" {
				t.Fatalf("unexpected: %s", got)
			}
			if tc.want != "" && !strings.Contains(got, tc.want) {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}
}
