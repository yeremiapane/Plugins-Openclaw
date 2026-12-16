// Command dashboard is the SuperLink admin dashboard's backend-for-frontend.
//
// It serves a static, read-only UI and relays a fixed set of GET requests to
// the Hub's private admin listener. The Hub owner token and mTLS client key
// live only in this process; the browser holds just an HttpOnly session
// cookie obtained with the dashboard password.
package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "hashpw" {
		fmt.Fprintln(os.Stderr, "Type the dashboard password, then Enter (input is hidden on a terminal):")
		var line string
		var err error
		withoutEcho(func() { line, err = bufio.NewReader(os.Stdin).ReadString('\n') })
		fmt.Fprintln(os.Stderr)
		pw := strings.TrimRight(line, "\r\n")
		if (err != nil && pw == "") || len(pw) < 12 {
			fmt.Fprintln(os.Stderr, "password must be at least 12 characters")
			os.Exit(2)
		}
		h, err := hashPassword(pw)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		fmt.Println(h)
		return
	}

	if len(os.Args) > 1 && os.Args[1] == "pki" {
		if err := runPKI(os.Args[2:]); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}

	if len(os.Args) > 1 && os.Args[1] == "genkey" {
		if len(os.Args) != 3 {
			fmt.Fprintln(os.Stderr, "usage: dashboard genkey <new-key-file>")
			os.Exit(2)
		}
		pub, err := genKey(os.Args[2])
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		fmt.Fprintln(os.Stderr, "private key written (0600). Set on the Hub:")
		fmt.Println("HUB_DASHBOARD_PUBLIC_KEY=" + pub)
		return
	}

	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	slog.SetDefault(log)
	cfg, err := loadConfig()
	if err != nil {
		log.Error("startup refused", "error", err)
		os.Exit(2)
	}
	s, err := newServer(cfg)
	if err != nil {
		log.Error("startup refused", "error", err)
		os.Exit(2)
	}
	srv := &http.Server{
		Addr:              cfg.BindAddr,
		Handler:           s.handler(),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       2 * time.Minute,
		MaxHeaderBytes:    16 << 10,
	}
	if cfg.TLSCertFile != "" {
		srv.TLSConfig = &tls.Config{MinVersion: tls.VersionTLS13}
	} else {
		log.Warn("dashboard is serving plain HTTP on loopback; use an SSH tunnel for remote access")
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	errc := make(chan error, 1)
	go func() {
		log.Info("dashboard listening", "config", cfg.String())
		if cfg.TLSCertFile != "" {
			errc <- srv.ListenAndServeTLS(cfg.TLSCertFile, cfg.TLSKeyFile)
		} else {
			errc <- srv.ListenAndServe()
		}
	}()
	select {
	case err := <-errc:
		if !errors.Is(err, http.ErrServerClosed) {
			log.Error("dashboard exited", "error", err)
			os.Exit(1)
		}
	case <-ctx.Done():
		sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = srv.Shutdown(sctx)
	}
}
