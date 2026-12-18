package prodsender

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"time"

	"github.com/C-Azzone416/meal-planner/internal/core/draft"
)

// Distinct directory from Preview's "outbound-ledger-v1"; own lock file.
const (
	ledgerDirName = "outbound-ledger-prod-v1"
	ledgerVersion = 1
)

type Ledger struct {
	root string
	pin  pin
	now  func() time.Time
}

func OpenLedger(dataDir string) (*Ledger, error) { return openLedger(compiledPin, dataDir) }

func openLedger(p pin, dataDir string) (*Ledger, error) {
	if !p.usable() || !filepath.IsAbs(dataDir) {
		return nil, ErrUnavailable
	}
	return &Ledger{root: filepath.Join(filepath.Clean(dataDir), ledgerDirName), pin: p, now: time.Now}, nil
}

func scopeFilename(s ledgerScope) (string, error) {
	raw, err := json.Marshal(s)
	if err != nil {
		return "", ErrUnavailable
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:]) + ".json", nil
}

func newOperationKey() (string, error) {
	var raw [24]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", ErrUnavailable
	}
	return "snd_" + base64.RawURLEncoding.EncodeToString(raw[:]), nil
}

func (l *Ledger) ensureDir() error {
	if err := os.MkdirAll(l.root, 0700); err != nil {
		return ErrUnavailable
	}
	info, err := os.Lstat(l.root)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || info.Mode().Perm()&0077 != 0 {
		return ErrUnavailable
	}
	return nil
}

func (l *Ledger) withLock(ctx context.Context, fn func() error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := l.ensureDir(); err != nil {
		return err
	}
	lock, err := os.OpenFile(filepath.Join(l.root, ".lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return ErrUnavailable
	}
	defer lock.Close()
	if err := acquireLedgerLock(ctx, lock); err != nil {
		return err
	}
	defer releaseLedgerLock(lock)
	return fn()
}

func (l *Ledger) Begin(ctx context.Context, scope ledgerScope) (ledgerRecord, error) {
	var record ledgerRecord
	if !l.validScope(scope) {
		return record, ErrUnavailable
	}
	name, err := scopeFilename(scope)
	if err != nil {
		return record, err
	}
	err = l.withLock(ctx, func() error {
		path := filepath.Join(l.root, name)
		if existing, readErr := l.read(path); readErr == nil {
			if existing.Scope != scope {
				return ErrUnavailable
			}
			record = existing
			return nil
		} else if !errors.Is(readErr, os.ErrNotExist) {
			return readErr
		}
		key, keyErr := newOperationKey()
		if keyErr != nil {
			return keyErr
		}
		record = ledgerRecord{Version: ledgerVersion, Scope: scope, OperationKey: key, State: "new", UpdatedAt: l.now().UTC().Truncate(time.Second)}
		return l.write(path, record)
	})
	return record, err
}

func (l *Ledger) Update(ctx context.Context, next ledgerRecord) error {
	name, err := scopeFilename(next.Scope)
	if err != nil {
		return err
	}
	return l.withLock(ctx, func() error {
		path := filepath.Join(l.root, name)
		cur, readErr := l.read(path)
		if readErr != nil || cur.OperationKey != next.OperationKey || cur.Scope != next.Scope {
			return ErrUnavailable
		}
		if cur.State == "saved" && next.State != "saved" {
			return ErrUnavailable // monotonic: a saved receipt is never overwritten
		}
		next.Version = ledgerVersion
		next.UpdatedAt = l.now().UTC().Truncate(time.Second)
		return l.write(path, next)
	})
}

func (l *Ledger) read(path string) (ledgerRecord, error) {
	var r ledgerRecord
	f, err := os.Open(path)
	if err != nil {
		return r, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() < 2 || info.Size() > 16*1024 {
		return r, ErrUnavailable
	}
	dec := json.NewDecoder(io.LimitReader(f, 16*1024+1))
	dec.DisallowUnknownFields()
	if dec.Decode(&r) != nil || dec.Decode(new(any)) != io.EOF || !l.validRecord(r) {
		return ledgerRecord{}, ErrUnavailable
	}
	return r, nil
}

func (l *Ledger) validScope(s ledgerScope) bool {
	return s.Environment == ProductionEnvironment && s.APIOrigin == l.pin.origin && l.pin.usable() &&
		safeBindingID(s.BindingID) && draft.ValidID(s.LocalID) && s.Revision > 0 && len(s.ContentHash) == 64
}

func (l *Ledger) validRecord(r ledgerRecord) bool {
	return r.Version == ledgerVersion && r.OperationKey != "" && l.validScope(r.Scope)
}

func (l *Ledger) write(path string, r ledgerRecord) error {
	if !l.validRecord(r) {
		return ErrUnavailable
	}
	raw, err := json.Marshal(r)
	if err != nil || bytes.Contains(raw, []byte("Authorization")) {
		return ErrUnavailable
	}
	tmp, err := os.CreateTemp(l.root, ".tmp-ledger-")
	if err != nil {
		return ErrUnavailable
	}
	tmpPath := tmp.Name()
	committed := false
	defer func() {
		tmp.Close()
		if !committed {
			_ = os.Remove(tmpPath)
		}
	}()
	if err = tmp.Chmod(0600); err == nil {
		_, err = tmp.Write(raw)
	}
	if err == nil {
		err = tmp.Sync()
	}
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil || os.Rename(tmpPath, path) != nil {
		return ErrUnavailable
	}
	committed = true
	if d, e := os.Open(l.root); e == nil {
		_ = d.Sync()
		_ = d.Close()
	}
	return nil
}
