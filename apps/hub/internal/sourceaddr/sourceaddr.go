// Package sourceaddr names the client bucket for admission limits.
// A public TCP peer is keyed by its own address. X-Forwarded-For is read only
// when that peer is loopback or private, which is the edge container on the
// Docker bridge. The right-most public hop is the client the proxy appended.
// When every hop is private, the left-most valid address is used. IPv6 keys
// are the /64, so one host cannot spread a limit across its addresses.
package sourceaddr

import (
	"net"
	"net/http"
	"strings"
)

// Key returns the admission bucket for r. An empty address is "unknown".
// An unparseable address stays itself, so distinct garbage does not share a bucket.
func Key(r *http.Request) string {
	if r == nil {
		return "unknown"
	}
	return From(r.RemoteAddr, r.Header.Get("X-Forwarded-For"))
}

// From is Key without an http.Request. forwarded is the raw X-Forwarded-For value.
func From(remoteAddr, forwarded string) string {
	ip := parseAddr(remoteAddr)
	if ip == nil {
		if remoteAddr == "" {
			return "unknown"
		}
		return remoteAddr
	}
	if ip.IsLoopback() || ip.IsPrivate() {
		if hop, ok := fromForwarded(forwarded); ok {
			return format(hop)
		}
	}
	return format(ip)
}

func fromForwarded(header string) (net.IP, bool) {
	if strings.TrimSpace(header) == "" {
		return nil, false
	}
	var ips []net.IP
	for _, part := range strings.Split(header, ",") {
		if ip := parseToken(strings.TrimSpace(part)); ip != nil {
			ips = append(ips, ip)
		}
	}
	if len(ips) == 0 {
		return nil, false
	}
	for i := len(ips) - 1; i >= 0; i-- {
		if isPublic(ips[i]) {
			return ips[i], true
		}
	}
	return ips[0], true
}

func isPublic(ip net.IP) bool {
	return ip != nil && !ip.IsPrivate() && !ip.IsLoopback() && !ip.IsUnspecified() && !ip.IsLinkLocalUnicast() && !ip.IsMulticast()
}

func parseAddr(remoteAddr string) net.IP {
	if remoteAddr == "" {
		return nil
	}
	if ip := parseToken(remoteAddr); ip != nil {
		return ip
	}
	return nil
}

func parseToken(s string) net.IP {
	if s == "" {
		return nil
	}
	if strings.HasPrefix(s, "[") && strings.HasSuffix(s, "]") && len(s) > 2 {
		return net.ParseIP(s[1 : len(s)-1])
	}
	if ip := net.ParseIP(s); ip != nil {
		return ip
	}
	host, _, err := net.SplitHostPort(s)
	if err != nil {
		return nil
	}
	return net.ParseIP(host)
}

func format(ip net.IP) string {
	if ip4 := ip.To4(); ip4 != nil {
		return ip4.String()
	}
	ip = ip.To16()
	if ip == nil {
		return "unknown"
	}
	return ip.Mask(net.CIDRMask(64, 128)).String() + "/64"
}
