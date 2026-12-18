//go:build windows

package prodsender

import "io/fs"

// Windows ownership is not verified; the sender is not supported there.
func fileOwnerOK(fs.FileInfo) (bool, bool) { return false, false }
