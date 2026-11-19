package auth

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
)

// WriteCredentialFile atomically replaces a JSON credential with an owner-only file.
func WriteCredentialFile(path string, data map[string]any, indent string) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create credential directory: %w", err)
	}
	f, err := os.CreateTemp(dir, ".credential-*.tmp")
	if err != nil {
		return fmt.Errorf("create temporary credential file: %w", err)
	}
	tmp := f.Name()
	defer func() { _ = os.Remove(tmp) }()

	encoder := json.NewEncoder(f)
	encoder.SetIndent("", indent)
	errEncode := encoder.Encode(data)
	errClose := f.Close()
	if errEncode != nil {
		return fmt.Errorf("encode credential: %w", errEncode)
	}
	if errClose != nil {
		return fmt.Errorf("close temporary credential file: %w", errClose)
	}
	if errRename := os.Rename(tmp, path); errRename != nil {
		return fmt.Errorf("replace credential file: %w", errRename)
	}
	return nil
}
