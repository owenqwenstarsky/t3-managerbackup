package config

import (
	"path/filepath"
	"sync"
)

// configFileLocks serializes read-modify-write cycles on a config file within
// this process. Writes stay in place (no rename) so a bind-mounted config file
// keeps working; the lock stops a load-time rewrite and a management save from
// interleaving and dropping one another's change.
var configFileLocks sync.Map

func lockConfigFile(configFile string) (unlock func()) {
	key := filepath.Clean(configFile)
	if abs, errAbs := filepath.Abs(key); errAbs == nil {
		key = abs
	}
	value, _ := configFileLocks.LoadOrStore(key, &sync.Mutex{})
	mu := value.(*sync.Mutex)
	mu.Lock()
	return mu.Unlock
}
