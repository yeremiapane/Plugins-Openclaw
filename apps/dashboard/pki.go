package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"time"
)

// writeSecret creates the file with owner-only permission from the first byte (no chmod window).
func writeSecret(path string, data []byte) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	return f.Close()
}

func newKey() (*ecdsa.PrivateKey, []byte, error) {
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, err
	}
	der, err := x509.MarshalECPrivateKey(k)
	if err != nil {
		return nil, nil, err
	}
	return k, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: der}), nil
}

func serial() (*big.Int, error) { return rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 120)) }

// generatePKI writes ca.pem, server.{pem,key} (hub admin listener) and client.{pem,key} (dashboard) into dir.
// The CA private key exists only in memory and is discarded on return, so nothing can mint further
// certificates later; renewing means running this again. Refuses to overwrite existing files.
func generatePKI(dir string, validDays int) error {
	if validDays < 1 {
		validDays = 365
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	for _, n := range []string{"ca.pem", "server.pem", "server.key", "client.pem", "client.key"} {
		if _, err := os.Stat(filepath.Join(dir, n)); err == nil {
			return errors.New(n + " already exists; remove the directory contents to regenerate")
		}
	}
	now := time.Now().Add(-5 * time.Minute)
	caKey, _, err := newKey()
	if err != nil {
		return err
	}
	sn, _ := serial()
	caTpl := &x509.Certificate{
		SerialNumber: sn, Subject: pkix.Name{CommonName: "SuperLink admin CA"},
		NotBefore: now, NotAfter: now.AddDate(0, 0, validDays+1),
		IsCA: true, BasicConstraintsValid: true, MaxPathLenZero: true,
		KeyUsage: x509.KeyUsageCertSign,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, caTpl, caTpl, &caKey.PublicKey, caKey)
	if err != nil {
		return err
	}
	ca, err := x509.ParseCertificate(caDER)
	if err != nil {
		return err
	}
	leaf := func(cn string, usage x509.ExtKeyUsage, dns []string, ips []net.IP, certName, keyName string) error {
		k, kpem, err := newKey()
		if err != nil {
			return err
		}
		sn, _ := serial()
		tpl := &x509.Certificate{
			SerialNumber: sn, Subject: pkix.Name{CommonName: cn},
			NotBefore: now, NotAfter: now.AddDate(0, 0, validDays),
			KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{usage},
			DNSNames: dns, IPAddresses: ips,
		}
		der, err := x509.CreateCertificate(rand.Reader, tpl, ca, &k.PublicKey, caKey)
		if err != nil {
			return err
		}
		if err := writeSecret(filepath.Join(dir, keyName), kpem); err != nil {
			return err
		}
		return os.WriteFile(filepath.Join(dir, certName), pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o644)
	}
	if err := leaf("superlink-hub-admin", x509.ExtKeyUsageServerAuth, []string{"localhost", "hub"}, []net.IP{net.IPv4(127, 0, 0, 1), net.IPv6loopback}, "server.pem", "server.key"); err != nil {
		return err
	}
	if err := leaf("superlink-dashboard", x509.ExtKeyUsageClientAuth, nil, nil, "client.pem", "client.key"); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, "ca.pem"), pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER}), 0o644)
}

func runPKI(args []string) error {
	if len(args) != 1 {
		return errors.New("usage: dashboard pki <new-dir>")
	}
	if err := generatePKI(args[0], 365); err != nil {
		return err
	}
	fmt.Fprintln(os.Stderr, "wrote ca.pem, server.pem/.key, client.pem/.key; the CA key was discarded (renew by regenerating, valid 365 days)")
	return nil
}
