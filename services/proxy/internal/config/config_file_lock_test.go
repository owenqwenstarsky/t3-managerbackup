package config

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestConcurrentConfigSavesKeepEveryUpdate(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.yaml")
	var initial strings.Builder
	initial.WriteString("tuning:\n")
	const keys = 24
	for i := 0; i < keys; i++ {
		fmt.Fprintf(&initial, "  key%d: old\n", i)
	}
	if err := os.WriteFile(path, []byte(initial.String()), 0o600); err != nil {
		t.Fatal(err)
	}

	var wg sync.WaitGroup
	for i := 0; i < keys; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			if err := SaveConfigPreserveCommentsUpdateNestedScalar(path, []string{"tuning", fmt.Sprintf("key%d", i)}, "new"); err != nil {
				t.Errorf("save key%d: %v", i, err)
			}
		}(i)
	}
	wg.Wait()

	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Count(string(data), ": new"); got != keys {
		t.Fatalf("%d of %d concurrent updates survived:\n%s", got, keys, data)
	}
}
