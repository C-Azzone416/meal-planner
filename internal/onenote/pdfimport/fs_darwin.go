//go:build darwin

package pdfimport

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

// File binding with openat and O_NOFOLLOW at every path component, so a symbolic link anywhere in the path
// (including a parent directory) is refused instead of followed, and a path that is replaced after binding is
// detected by identity (device, inode, size, mtime, ctime) and refused.

type stamp struct {
	key       fileKey
	size      int64
	mtimeS    int64
	mtimeN    int64
	ctimeS    int64
	ctimeN    int64
	uid       uint32
	nlink     uint16
	perm      uint32
	flags     uint32 // st_flags, e.g. SF_DATALESS
	isRegular bool
	isDir     bool
	isSymlink bool
}

func stampOf(st *unix.Stat_t) stamp {
	return stamp{
		key:       fileKey{dev: int64(st.Dev), ino: st.Ino},
		size:      st.Size,
		mtimeS:    st.Mtim.Sec,
		mtimeN:    st.Mtim.Nsec,
		ctimeS:    st.Ctim.Sec,
		ctimeN:    st.Ctim.Nsec,
		uid:       st.Uid,
		nlink:     st.Nlink,
		perm:      uint32(st.Mode) & 0o7777,
		flags:     st.Flags,
		isRegular: uint32(st.Mode)&unix.S_IFMT == unix.S_IFREG,
		isDir:     uint32(st.Mode)&unix.S_IFMT == unix.S_IFDIR,
		isSymlink: uint32(st.Mode)&unix.S_IFMT == unix.S_IFLNK,
	}
}

func eintr(f func() error) error {
	for {
		err := f()
		if !errors.Is(err, unix.EINTR) {
			return err
		}
	}
}

func openat(dfd int, name string, flags int, perm uint32) (int, error) {
	var fd int
	err := eintr(func() (e error) { fd, e = unix.Openat(dfd, name, flags, perm); return })
	return fd, err
}

func fstat(fd int) (stamp, error) {
	var st unix.Stat_t
	if err := eintr(func() error { return unix.Fstat(fd, &st) }); err != nil {
		return stamp{}, err
	}
	s := stampOf(&st)
	if statFlagsHook != nil { // test seam only; nil in production
		s.flags = statFlagsHook(fd, s.flags)
	}
	return s, nil
}

// Test seams for the local-filesystem refusal. Both are nil or the real call in production; tests wrap them and
// pass every other descriptor straight through. They exist because no real SMB, NFS or File Provider
// filesystem is used in tests.
var (
	fstatfsFn     = func(fd int, sfs *unix.Statfs_t) error { return unix.Fstatfs(fd, sfs) }
	statFlagsHook func(fd int, flags uint32) uint32
)

// localCheck fails closed unless the descriptor is on a filesystem that reports MNT_LOCAL. MNT_LOCAL is the
// filesystem's own report (best-effort: a FUSE or userspace filesystem may claim local), and a local folder
// that a sync client uploads afterwards is undetectable here.
func localCheck(fd int) error {
	var sfs unix.Statfs_t
	if err := eintr(func() error { return fstatfsFn(fd, &sfs) }); err != nil || sfs.Flags&unix.MNT_LOCAL == 0 {
		return fail(CodeNotLocal)
	}
	return nil
}

// datalessCheck refuses a File Provider placeholder: reading it would make the OS fetch it over the network.
func datalessCheck(st stamp) error {
	if st.flags&unix.SF_DATALESS != 0 {
		return fail(CodeNotLocal)
	}
	return nil
}

func fstatat(dfd int, name string) (stamp, error) {
	var st unix.Stat_t
	if err := eintr(func() error { return unix.Fstatat(dfd, name, &st, unix.AT_SYMLINK_NOFOLLOW) }); err != nil {
		return stamp{}, err
	}
	return stampOf(&st), nil
}

var errBadPath = errors.New("bad path")

// splitAbs validates a launch-bound absolute path and splits it. It rejects relative paths, NUL, URLs (they do
// not start with /), non-clean paths (., .., //, trailing /) and over-long components.
func splitAbs(p string) ([]string, error) {
	if p == "" || len(p) > 1024 || strings.ContainsRune(p, 0) || p[0] != '/' || filepath.Clean(p) != p || p == "/" {
		return nil, errBadPath
	}
	comps := strings.Split(p[1:], "/")
	for _, c := range comps {
		if c == "" || len(c) > 255 {
			return nil, errBadPath
		}
	}
	return comps, nil
}

// openParent opens every component but the last with O_NOFOLLOW|O_DIRECTORY, starting at "/", and returns the
// parent directory descriptor and its identity. The caller closes it.
func openParent(comps []string) (int, fileKey, error) {
	dfd, err := openat(unix.AT_FDCWD, "/", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, fileKey{}, err
	}
	for _, c := range comps[:len(comps)-1] {
		nfd, err := openat(dfd, c, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
		unix.Close(dfd)
		if err != nil {
			return -1, fileKey{}, err
		}
		dfd = nfd
	}
	st, err := fstat(dfd)
	if err != nil {
		unix.Close(dfd)
		return -1, fileKey{}, err
	}
	return dfd, st.key, nil
}

// srcErrCode maps a syscall error on a source path to a closed code.
func srcErrCode(err error) string {
	switch {
	case errors.Is(err, unix.ENOENT):
		return CodeSourceMissing
	case errors.Is(err, unix.ELOOP), errors.Is(err, unix.ENOTDIR):
		return CodeSourceUnsafe
	}
	return CodeSourceUnreadable
}

type source struct {
	mu     sync.Mutex
	path   string
	comps  []string
	fd     int
	st     stamp
	parent fileKey
	closed bool
}

// bindSource pins one regular .pdf file. It reads no bytes.
func bindSource(path string) (sourceFile, error) {
	comps, err := splitAbs(path)
	if err != nil {
		return nil, fail(CodeInvalidSourcePath)
	}
	last := comps[len(comps)-1]
	if !strings.EqualFold(filepath.Ext(last), ".pdf") || len(last) <= len(".pdf") {
		return nil, fail(CodeInvalidSourcePath)
	}
	dfd, pkey, err := openParent(comps)
	if err != nil {
		return nil, fail(srcErrCode(err))
	}
	defer unix.Close(dfd)
	pre, err := fstatat(dfd, last)
	if err != nil {
		return nil, fail(srcErrCode(err))
	}
	if pre.isSymlink {
		return nil, fail(CodeSourceUnsafe)
	}
	if !pre.isRegular { // a FIFO, device or directory seen here is never opened (a swap after this check is caught by identity)
		return nil, fail(CodeSourceNotRegular)
	}
	fd, err := openat(dfd, last, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, fail(srcErrCode(err))
	}
	st, err := fstat(fd)
	if err != nil || !st.isRegular || st.key != pre.key {
		unix.Close(fd)
		return nil, fail(CodeSourceChanged)
	}
	if err := firstErr(localCheck(fd), datalessCheck(st)); err != nil {
		unix.Close(fd)
		return nil, err
	}
	switch {
	case st.size == 0:
		unix.Close(fd)
		return nil, fail(CodeSourceEmpty)
	case st.size > MaxSourceBytes:
		unix.Close(fd)
		return nil, fail(CodeSourceTooLarge)
	}
	return &source{path: path, comps: comps, fd: fd, st: st, parent: pkey}, nil
}

func (s *source) Path() string       { return s.path }
func (s *source) ParentKey() fileKey { return s.parent }

func (s *source) Close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.closed {
		s.closed = true
		unix.Close(s.fd)
	}
}

// verifyLocked checks that the pinned descriptor AND a fresh walk of the bound path both still show the
// identity recorded at binding.
func (s *source) verifyLocked() error {
	if s.closed {
		return fail(CodeSourceChanged)
	}
	cur, err := fstat(s.fd)
	if err != nil {
		return fail(CodeSourceChanged)
	}
	if err := firstErr(datalessCheck(cur), localCheck(s.fd)); err != nil {
		return err
	}
	if cur != s.st {
		return fail(CodeSourceChanged)
	}
	dfd, pkey, err := openParent(s.comps)
	if err != nil {
		return fail(CodeSourceChanged)
	}
	defer unix.Close(dfd)
	name := s.comps[len(s.comps)-1]
	pre, err := fstatat(dfd, name)
	if err != nil || !pre.isRegular || pkey != s.parent {
		return fail(CodeSourceChanged)
	}
	fd, err := openat(dfd, name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return fail(CodeSourceChanged)
	}
	defer unix.Close(fd)
	now, err := fstat(fd)
	if err != nil {
		return fail(CodeSourceChanged)
	}
	if err := firstErr(datalessCheck(now), localCheck(fd)); err != nil {
		return err
	}
	if now != s.st {
		return fail(CodeSourceChanged)
	}
	return nil
}

func firstErr(errs ...error) error {
	for _, e := range errs {
		if e != nil {
			return e
		}
	}
	return nil
}

func (s *source) Verify() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.verifyLocked()
}

// Snapshot reads the whole file, at most size+1 bytes, from the pinned descriptor into one immutable buffer.
// The identity is verified before and after the read; any difference, a short read or growth refuses.
func (s *source) Snapshot() (snapshot, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.verifyLocked(); err != nil {
		return snapshot{}, err
	}
	want := int(s.st.size)
	buf := make([]byte, want+1)
	n := 0
	for n < len(buf) {
		var r int
		err := eintr(func() (e error) { r, e = unix.Pread(s.fd, buf[n:], int64(n)); return })
		if err != nil {
			return snapshot{}, fail(CodeSourceUnreadable)
		}
		if r == 0 {
			break
		}
		n += r
	}
	if n != want {
		return snapshot{}, fail(CodeSourceChanged)
	}
	data := buf[:want:want]
	if !bytes.HasPrefix(data, []byte("%PDF-")) {
		return snapshot{}, fail(CodeNotPDF)
	}
	if err := s.verifyLocked(); err != nil {
		return snapshot{}, err
	}
	return snapshot{
		data:   data,
		sha256: sha256.Sum256(data),
		size:   s.st.size,
		mtime:  time.Unix(s.st.mtimeS, s.st.mtimeN).UTC(),
		key:    s.st.key,
	}, nil
}

// ---- review directory ----

type rdir struct {
	mu     sync.Mutex
	comps  []string
	fd     int
	key    fileKey
	closed bool
}

// bindReviewDir pins the private output directory: absolute, no symbolic link in the path, owned by this user
// and mode exactly 0700.
func bindReviewDir(path string) (reviewDir, error) {
	comps, err := splitAbs(path)
	if err != nil {
		return nil, fail(CodeInvalidReviewDir)
	}
	pfd, _, err := openParent(comps)
	if err != nil {
		return nil, fail(outErrCode(err))
	}
	defer unix.Close(pfd)
	fd, err := openat(pfd, comps[len(comps)-1], unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, fail(outErrCode(err))
	}
	st, err := fstat(fd)
	if err != nil || !st.isDir || int(st.uid) != unix.Geteuid() || st.perm != 0o700 {
		unix.Close(fd)
		return nil, fail(CodeOutputUnsafe)
	}
	if err := localCheck(fd); err != nil { // private text must not be written to a network filesystem
		unix.Close(fd)
		return nil, err
	}
	return &rdir{comps: comps, fd: fd, key: st.key}, nil
}

func outErrCode(err error) string {
	if errors.Is(err, unix.ELOOP) || errors.Is(err, unix.ENOTDIR) {
		return CodeOutputUnsafe
	}
	return CodeOutputFailed
}

func (d *rdir) Key() fileKey { return d.key }

func (d *rdir) Close() {
	d.mu.Lock()
	defer d.mu.Unlock()
	if !d.closed {
		d.closed = true
		unix.Close(d.fd)
	}
}

func simpleName(n string) bool {
	return n != "" && n != "." && n != ".." && !strings.ContainsAny(n, "/\x00") && len(n) <= 200
}

func (d *rdir) Publish(tmp, final string, data []byte) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.closed || !simpleName(tmp) || !simpleName(final) {
		return fail(CodeOutputFailed)
	}
	// The directory must still be this user's 0700 directory and the bound path must still reach it.
	cur, err := fstat(d.fd)
	if err != nil || !cur.isDir || int(cur.uid) != unix.Geteuid() || cur.perm != 0o700 || cur.key != d.key {
		return fail(CodeOutputUnsafe)
	}
	if err := localCheck(d.fd); err != nil {
		return err
	}
	pfd, _, err := openParent(d.comps)
	if err != nil {
		return fail(CodeOutputUnsafe)
	}
	again, err := fstatat(pfd, d.comps[len(d.comps)-1])
	unix.Close(pfd)
	if err != nil || !again.isDir || again.key != d.key {
		return fail(CodeOutputUnsafe)
	}

	fd, err := openat(d.fd, tmp, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0o600)
	if err != nil {
		if errors.Is(err, unix.EEXIST) {
			return fail(CodeOutputExists)
		}
		return fail(CodeOutputFailed)
	}
	// From here a failure leaves ONE file named tmp, mode 0600, in the private directory. This code never
	// removes it: the owner does, by hand.
	if err := eintr(func() error { return unix.Fchmod(fd, 0o600) }); err != nil {
		unix.Close(fd)
		return fail(CodeOutputFailed)
	}
	fst, err := fstat(fd)
	if err != nil || !fst.isRegular || fst.perm != 0o600 || int(fst.uid) != unix.Geteuid() || fst.nlink != 1 {
		unix.Close(fd)
		return fail(CodeOutputUnsafe)
	}
	for off := 0; off < len(data); {
		var n int
		err := eintr(func() (e error) { n, e = unix.Write(fd, data[off:]); return })
		if err != nil || n <= 0 {
			unix.Close(fd)
			return fail(CodeOutputFailed)
		}
		off += n
	}
	if err := eintr(func() error { return unix.Fsync(fd) }); err != nil {
		unix.Close(fd)
		return fail(CodeOutputFailed)
	}
	if err := unix.Close(fd); err != nil {
		return fail(CodeOutputFailed)
	}
	if err := unix.RenameatxNp(d.fd, tmp, d.fd, final, unix.RENAME_EXCL); err != nil {
		if errors.Is(err, unix.EEXIST) {
			return fail(CodeOutputExists)
		}
		return fail(CodeOutputFailed)
	}
	_ = eintr(func() error { return unix.Fsync(d.fd) })
	return nil
}
