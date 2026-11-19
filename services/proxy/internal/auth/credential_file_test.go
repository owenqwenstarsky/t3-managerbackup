package auth_test

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/router-for-me/CLIProxyAPI/v8/internal/auth"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/auth/claude"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/auth/kimi"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/auth/vertex"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/auth/xai"
)

func TestTokenStorageWritesPrivateFiles(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("requires Unix file permissions")
	}
	for name, storage := range map[string]auth.TokenStorage{
		"claude": &claude.ClaudeTokenStorage{AccessToken: "test-token"},
		"kimi":   &kimi.KimiTokenStorage{AccessToken: "test-token"},
		"vertex": &vertex.VertexCredentialStorage{ServiceAccount: map[string]any{"private_key": "test-key"}},
		"xai":    &xai.TokenStorage{AccessToken: "test-token"},
	} {
		t.Run(name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "credential.json")
			for _, existing := range []bool{false, true} {
				if existing {
					if err := os.Chmod(path, 0o644); err != nil {
						t.Fatal(err)
					}
				}
				if err := storage.SaveTokenToFile(path); err != nil {
					t.Fatal(err)
				}
				info, err := os.Stat(path)
				if err != nil {
					t.Fatal(err)
				}
				if got := info.Mode().Perm(); got&0o077 != 0 {
					t.Errorf("credential file mode = %04o with existing=%t, want owner-only permissions", got, existing)
				}
			}
		})
	}
}

func TestWriteCredentialFilePreservesExistingFileOnEncodingError(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "credential.json")
	const original = `{"type":"claude"}`
	if err := os.WriteFile(path, []byte(original), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := auth.WriteCredentialFile(path, map[string]any{"unsupported": make(chan int)}, ""); err == nil {
		t.Fatal("expected encoding error")
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != original {
		t.Fatalf("credential = %q, want %q", got, original)
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 1 {
		t.Fatalf("credential directory after failed write has %d entries, error %v", len(entries), err)
	}
}
