//go:build windows

package main

import (
	"os"
	"syscall"
	"unsafe"
)

var (
	kernel32       = syscall.NewLazyDLL("kernel32.dll")
	procGetMode    = kernel32.NewProc("GetConsoleMode")
	procSetMode    = kernel32.NewProc("SetConsoleMode")
	enableEchoMode = uint32(0x0004)
)

// withoutEcho runs fn with console echo off when stdin is a console; otherwise (a pipe) it just runs fn.
func withoutEcho(fn func()) {
	h := syscall.Handle(os.Stdin.Fd())
	var mode uint32
	if r, _, _ := procGetMode.Call(uintptr(h), uintptr(unsafe.Pointer(&mode))); r == 0 {
		fn()
		return
	}
	procSetMode.Call(uintptr(h), uintptr(mode&^enableEchoMode))
	defer procSetMode.Call(uintptr(h), uintptr(mode))
	fn()
}
