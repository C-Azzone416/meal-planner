//go:build !windows

package prodsender

import (
	"io/fs"
	"os"
	"syscall"
)

// fileOwnerOK reports whether the file is owned by the current user.
func fileOwnerOK(info fs.FileInfo) (bool, bool) {
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return false, false
	}
	return int(st.Uid) == os.Getuid(), true
}
