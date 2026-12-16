package main

import (
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

// config is read from DASH_* environment variables. Every unsafe combination
// is rejected at startup (fail closed), mirroring the Hub's admin listener.
type config struct {
	BindAddr     string // where the BFF listens (default loopback)
	TLSCertFile  string // optional: serve the BFF itself over TLS 1.3
	TLSKeyFile   string
	HubURL       *url.URL // Hub private admin listener
	HubToken     string   // owner bearer token; never leaves this process
	HubCAFile    string   // CA that signed the Hub admin server cert
	HubCertFile  string   // client cert for Hub mTLS
	HubKeyFile   string
	PasswordHash string // pbkdf2$iter$salt$hash (see "dashboard hashpw")
	// SignKeyFile is the dashboard's own Ed25519 live-guard seed. Empty keeps the
	// dashboard strictly read-only (no write route is mounted).
	SignKeyFile string
	// UsersFile enables multi-user logins (admin-managed). Empty = one static
	// admin from DASH_PASSWORD_HASH and no user management.
	UsersFile    string
	AdminUser    string        // name of the bootstrap / static admin (default "admin")
	SessionTTL   time.Duration // absolute session lifetime
	IdleTTL      time.Duration // idle timeout
	MaxFailures  int           // failed logins per source before lockout
	Lockout      time.Duration
	AllowedHosts []string // accepted Host headers (DNS-rebinding defence)
}

func getenv(k, def string) string {
	if v := strings.TrimSpace(os.Getenv(k)); v != "" {
		return v
	}
	return def
}

func isLoopbackHost(h string) bool {
	if strings.EqualFold(h, "localhost") {
		return true
	}
	ip := net.ParseIP(h)
	return ip != nil && ip.IsLoopback()
}

func loadConfig() (config, error) {
	c := config{
		BindAddr:     getenv("DASH_BIND_ADDR", "127.0.0.1:8088"),
		TLSCertFile:  getenv("DASH_TLS_CERT_FILE", ""),
		TLSKeyFile:   getenv("DASH_TLS_KEY_FILE", ""),
		HubToken:     getenv("DASH_HUB_TOKEN", ""),
		HubCAFile:    getenv("DASH_HUB_CA_FILE", ""),
		HubCertFile:  getenv("DASH_HUB_CLIENT_CERT_FILE", ""),
		HubKeyFile:   getenv("DASH_HUB_CLIENT_KEY_FILE", ""),
		PasswordHash: getenv("DASH_PASSWORD_HASH", ""),
		SignKeyFile:  getenv("DASH_SIGN_KEY_FILE", ""),
		UsersFile:    getenv("DASH_USERS_FILE", ""),
		AdminUser:    getenv("DASH_ADMIN_USER", "admin"),
		SessionTTL:   8 * time.Hour,
		IdleTTL:      20 * time.Minute,
		MaxFailures:  5,
		Lockout:      15 * time.Minute,
	}
	var errs []string
	if f := getenv("DASH_HUB_TOKEN_FILE", ""); f != "" && c.HubToken == "" {
		b, err := os.ReadFile(f)
		if err != nil {
			errs = append(errs, "DASH_HUB_TOKEN_FILE unreadable")
		} else {
			c.HubToken = strings.TrimSpace(string(b))
		}
	}
	dur := func(key string, dst *time.Duration) {
		if v := getenv(key, ""); v != "" {
			d, err := time.ParseDuration(v)
			if err != nil || d <= 0 {
				errs = append(errs, key+" must be a positive duration")
				return
			}
			*dst = d
		}
	}
	dur("DASH_SESSION_TTL", &c.SessionTTL)
	dur("DASH_IDLE_TTL", &c.IdleTTL)
	dur("DASH_LOCKOUT", &c.Lockout)
	if v := getenv("DASH_MAX_FAILURES", ""); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 {
			errs = append(errs, "DASH_MAX_FAILURES must be >= 1")
		} else {
			c.MaxFailures = n
		}
	}

	host, _, err := net.SplitHostPort(c.BindAddr)
	if err != nil {
		errs = append(errs, "DASH_BIND_ADDR must be host:port")
	} else if !isLoopbackHost(host) && c.TLSCertFile == "" {
		errs = append(errs, "a non-loopback DASH_BIND_ADDR requires TLS (DASH_TLS_CERT_FILE/DASH_TLS_KEY_FILE)")
	}
	if v := getenv("DASH_ALLOWED_HOSTS", ""); v != "" {
		for _, h := range strings.Split(v, ",") {
			if h = strings.TrimSpace(h); h != "" {
				c.AllowedHosts = append(c.AllowedHosts, h)
			}
		}
	} else if err == nil && isLoopbackHost(host) {
		_, port, _ := net.SplitHostPort(c.BindAddr)
		for _, h := range []string{"localhost", "127.0.0.1", "[::1]"} {
			c.AllowedHosts = append(c.AllowedHosts, h+":"+port)
		}
	} else if err == nil {
		errs = append(errs, "a non-loopback DASH_BIND_ADDR requires DASH_ALLOWED_HOSTS (e.g. dash.internal:8088)")
	}
	if (c.TLSCertFile == "") != (c.TLSKeyFile == "") {
		errs = append(errs, "DASH_TLS_CERT_FILE and DASH_TLS_KEY_FILE must be set together")
	}

	raw := getenv("DASH_HUB_URL", "")
	u, err := url.Parse(raw)
	switch {
	case raw == "" || err != nil || u.Host == "":
		errs = append(errs, "DASH_HUB_URL must be the Hub admin listener URL, e.g. https://hub:9443")
	case u.Scheme == "https":
		c.HubURL = u
	case u.Scheme == "http" && isLoopbackHost(u.Hostname()):
		c.HubURL = u // development only; the bearer never crosses a network
	default:
		errs = append(errs, "DASH_HUB_URL must be https (http only for a loopback Hub)")
	}
	if (c.HubCertFile == "") != (c.HubKeyFile == "") {
		errs = append(errs, "DASH_HUB_CLIENT_CERT_FILE and DASH_HUB_CLIENT_KEY_FILE must be set together")
	}
	if c.HubURL != nil && c.HubURL.Scheme == "https" && c.HubCertFile == "" {
		errs = append(errs, "an https DASH_HUB_URL requires the mTLS client certificate (DASH_HUB_CLIENT_CERT_FILE/KEY_FILE); the bearer alone is not enough")
	}
	if len(c.HubToken) < 16 {
		errs = append(errs, "DASH_HUB_TOKEN (owner bearer) is required")
	}
	if !userNameRe.MatchString(c.AdminUser) {
		errs = append(errs, "DASH_ADMIN_USER must match "+userNameRe.String())
	}
	if _, _, _, err := parseHash(c.PasswordHash); err != nil {
		errs = append(errs, "DASH_PASSWORD_HASH invalid: generate one with 'dashboard hashpw'")
	}
	if len(errs) > 0 {
		return config{}, errors.New("invalid config: " + strings.Join(errs, "; "))
	}
	return c, nil
}

func (c config) secureCookie() bool { return c.TLSCertFile != "" }

// String never prints secrets.
func (c config) String() string {
	return fmt.Sprintf("bind=%s hub=%s tls=%v", c.BindAddr, c.HubURL.Redacted(), c.TLSCertFile != "")
}
