//go:build unix

package pdfimport

import "syscall"

// disableCoreDumps sets RLIMIT_CORE to zero so a crashing worker cannot leave a core file holding page text.
func disableCoreDumps() {
	_ = syscall.Setrlimit(syscall.RLIMIT_CORE, &syscall.Rlimit{Cur: 0, Max: 0})
}
