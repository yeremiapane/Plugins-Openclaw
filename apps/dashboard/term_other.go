//go:build !windows

package main

import (
	"os"
	"os/exec"
)

// withoutEcho runs fn with terminal echo off when stdin is a terminal; otherwise (a pipe) it just runs fn.
func withoutEcho(fn func()) {
	off := exec.Command("stty", "-echo")
	off.Stdin = os.Stdin
	if off.Run() != nil {
		fn()
		return
	}
	defer func() {
		on := exec.Command("stty", "echo")
		on.Stdin = os.Stdin
		_ = on.Run()
	}()
	fn()
}
