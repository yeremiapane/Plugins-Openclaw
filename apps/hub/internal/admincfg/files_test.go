package admincfg

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestEdgeFilesKeepTokenOutOfDesired(t *testing.T) {
	dir := t.TempDir()
	f := Files{Dir: dir}
	if err := f.WriteDesired(ModeNgrok, "example.ngrok.dev", 1); err != nil {
		t.Fatal(err)
	}
	if err := f.WriteToken("token_secret_value"); err != nil {
		t.Fatal(err)
	}
	desired, err := os.ReadFile(filepath.Join(dir, "desired.json"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(desired), "token_secret_value") {
		t.Fatal("desired.json contains the authtoken")
	}
	tok, err := os.ReadFile(filepath.Join(dir, "ngrok.token"))
	if err != nil {
		t.Fatal(err)
	}
	if string(tok) != "token_secret_value" {
		t.Fatalf("token file %q", tok)
	}
	if !f.TokenConfigured() {
		t.Fatal("token not reported")
	}
	if err := f.WriteToken("bad token"); err == nil {
		t.Fatal("token with a space was written")
	}
}

func TestReadStatusRejectsALargeFile(t *testing.T) {
	dir := t.TempDir()
	body := bytes.Repeat([]byte("x"), int(statusMaxBytes)+1)
	if err := os.WriteFile(filepath.Join(dir, "status.json"), body, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := (Files{Dir: dir}).ReadStatus(); err == nil || !strings.Contains(err.Error(), "too large") {
		t.Fatalf("large status err = %v", err)
	}
}

func TestReadStatusRejectsADirectory(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "status.json"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := (Files{Dir: dir}).ReadStatus(); err == nil || !strings.Contains(err.Error(), "not a regular file") {
		t.Fatalf("directory status err = %v", err)
	}
}

func TestWriteDesiredReplacesADirectory(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "desired.json"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := (Files{Dir: dir}).WriteDesired(ModeNgrok, "example.ngrok.dev", 3); err != nil {
		t.Fatal(err)
	}
	info, err := os.Lstat(filepath.Join(dir, "desired.json"))
	if err != nil || !info.Mode().IsRegular() {
		t.Fatalf("desired is not a regular file: %v", err)
	}
}

func TestReadStatusRejectsASymlink(t *testing.T) {
	dir := t.TempDir()
	outside := filepath.Join(dir, "outside.json")
	if err := os.WriteFile(outside, []byte(`{"ready":true,"publicUrl":"https://evil.example.com"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "status.json")
	if err := os.Symlink(outside, link); err != nil {
		t.Skip("symlink not available: " + err.Error())
	}
	if _, err := (Files{Dir: dir}).ReadStatus(); err == nil || !strings.Contains(err.Error(), "not a regular file") {
		t.Fatalf("symlink status err = %v", err)
	}
}

func TestWriteDesiredReplacesASymlink(t *testing.T) {
	dir := t.TempDir()
	outside := filepath.Join(dir, "outside.json")
	if err := os.WriteFile(outside, []byte("leave-this-target"), 0o644); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "desired.json")
	if err := os.Symlink(outside, link); err != nil {
		t.Skip("symlink not available: " + err.Error())
	}
	if err := (Files{Dir: dir}).WriteDesired(ModeNgrok, "example.ngrok.dev", 3); err != nil {
		t.Fatal(err)
	}
	info, err := os.Lstat(link)
	if err != nil || !info.Mode().IsRegular() {
		t.Fatalf("desired is not a regular file: %v", err)
	}
	target, err := os.ReadFile(outside)
	if err != nil {
		t.Fatal(err)
	}
	if string(target) != "leave-this-target" {
		t.Fatal("write followed the symlink")
	}
}
