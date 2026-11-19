//go:build !windows

package codex

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLockFileStaysInCredentialDirectory(t *testing.T) {
	root := t.TempDir()
	authDir := filepath.Join(root, "auths")
	outside := filepath.Join(root, "outside")
	for _, dir := range []string{authDir, outside} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	target := filepath.Join(outside, "secret.json")
	if err := os.WriteFile(target, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(authDir, "codex.json")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(authDir, "alias.json")
	if err := os.Symlink("codex-real.json", alias); err != nil {
		t.Fatal(err)
	}

	if err := WithFileLock(link, func() error { return nil }); err != nil {
		t.Fatalf("WithFileLock: %v", err)
	}
	if _, err := os.Stat(target + ".lock"); !os.IsNotExist(err) {
		t.Fatalf("lock file created beside the symlink target outside the auth directory (err=%v)", err)
	}
	realAuthDir, _ := filepath.EvalSymlinks(authDir)
	if got, want := lockFilePath(link), filepath.Join(realAuthDir, "codex.json.lock"); got != want {
		t.Fatalf("lockFilePath(link) = %q, want %q", got, want)
	}

	// A symlink within the same directory still shares its target's lock.
	if err := os.WriteFile(filepath.Join(authDir, "codex-real.json"), []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got, want := lockFilePath(alias), filepath.Join(realAuthDir, "codex-real.json.lock"); got != want {
		t.Fatalf("lockFilePath(alias) = %q, want %q", got, want)
	}

	// A planted lock symlink is not followed.
	planted := filepath.Join(root, "planted")
	plain := filepath.Join(authDir, "plain.json")
	if err := os.Symlink(planted, plain+".lock"); err != nil {
		t.Fatal(err)
	}
	if err := WithFileLock(plain, func() error { return nil }); err == nil {
		t.Fatal("WithFileLock followed a symlinked lock file")
	}
	if _, err := os.Stat(planted); !os.IsNotExist(err) {
		t.Fatalf("planted lock target was created (err=%v)", err)
	}
}
