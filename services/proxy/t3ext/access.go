package t3ext

import (
	"context"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/router-for-me/CLIProxyAPI/v8/internal/api"
	sdkaccess "github.com/router-for-me/CLIProxyAPI/v8/sdk/access"
	log "github.com/sirupsen/logrus"
)

// AccessProviderType identifies the usage-limit provider in upstream's
// access registry.
const AccessProviderType = "t3m-usage-limits"

// Blocks is the process-wide usage-limit block list. The dashboard pushes the
// whole list (PUT /t3/v1/blocks); it's kept in bbolt across restarts.
var Blocks = NewBlockList(time.Now)

// BlockList answers "is this key blocked right now?" without touching disk.
type BlockList struct {
	mu    sync.RWMutex
	byKey map[string]Block
	now   func() time.Time
}

// NewBlockList returns an empty list using the given clock.
func NewBlockList(now func() time.Time) *BlockList {
	return &BlockList{byKey: map[string]Block{}, now: now}
}

// Set replaces the list. Expired and malformed entries are dropped.
func (b *BlockList) Set(list []Block) []Block {
	now := b.now().UnixMilli()
	next := make(map[string]Block, len(list))
	kept := make([]Block, 0, len(list))
	for _, bl := range list {
		bl.Key = strings.TrimSpace(bl.Key)
		if len(bl.Key) != 16 || (bl.Until != nil && *bl.Until <= now) {
			continue
		}
		next[bl.Key] = bl
		kept = append(kept, bl)
	}
	b.mu.Lock()
	b.byKey = next
	b.mu.Unlock()
	return kept
}

// List returns the blocks still in force.
func (b *BlockList) List() []Block {
	now := b.now().UnixMilli()
	b.mu.RLock()
	defer b.mu.RUnlock()
	out := make([]Block, 0, len(b.byKey))
	for _, bl := range b.byKey {
		if bl.Until == nil || *bl.Until > now {
			out = append(out, bl)
		}
	}
	return out
}

// Active returns the block for a key fingerprint if one is in force. Blocks
// lift themselves at Until, so a reset happens on time even if the dashboard
// is down.
func (b *BlockList) Active(fingerprint string) (Block, bool) {
	b.mu.RLock()
	bl, ok := b.byKey[fingerprint]
	b.mu.RUnlock()
	if !ok || (bl.Until != nil && *bl.Until <= b.now().UnixMilli()) {
		return Block{}, false
	}
	return bl, true
}

func (b *BlockList) empty() bool {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return len(b.byKey) == 0
}

// loadBlocks fills Blocks from the store at startup.
func loadBlocks(s *Store) {
	list, err := s.LoadBlocks()
	if err != nil {
		log.WithError(err).Warn("t3ext: could not load usage-limit blocks")
		return
	}
	Blocks.Set(list)
}

// limitProvider refuses requests from blocked client keys with 429 and the
// dashboard's message. For every other request it answers "not handled", so
// the normal key check still decides. It's registered in init(), before
// upstream registers the config key provider, so it runs first.
type limitProvider struct {
	blocks *BlockList
	// alone reports whether no other access provider is registered.
	alone func() bool
}

func (p limitProvider) Identifier() string { return AccessProviderType }

func (p limitProvider) Authenticate(_ context.Context, r *http.Request) (*sdkaccess.Result, *sdkaccess.AuthError) {
	if !p.blocks.empty() {
		for _, key := range requestKeys(r) {
			if bl, ok := p.blocks.Active(Fingerprint(key)); ok {
				return nil, sdkaccess.NewDeniedError(bl.Message, http.StatusTooManyRequests)
			}
		}
	}
	// Upstream lets every request through when no provider is registered
	// (no api-keys configured). Being registered mustn't change that.
	if p.alone != nil && p.alone() {
		return nil, nil
	}
	return nil, sdkaccess.NewNotHandledError()
}

// onlyProvider reports whether this is the only registered access provider.
func onlyProvider() bool {
	for _, p := range sdkaccess.RegisteredProviders() {
		if p.Identifier() != AccessProviderType {
			return false
		}
	}
	return true
}

// realtimeIssuerGuard refuses a realtime client secret minted by a key
// that's now blocked. Requests with those secrets skip the access manager.
func realtimeIssuerGuard(issuer string) (int, string) {
	if bl, ok := Blocks.Active(Fingerprint(issuer)); ok {
		return http.StatusTooManyRequests, bl.Message
	}
	return 0, ""
}

// requestKeys returns every client key a request carries, the places
// upstream's config key provider reads them from.
func requestKeys(r *http.Request) []string {
	var keys []string
	add := func(v string) {
		if v = strings.TrimSpace(v); v != "" {
			keys = append(keys, v)
		}
	}
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(auth) > 7 && strings.EqualFold(auth[:7], "bearer ") {
		add(auth[7:])
	} else {
		add(auth)
	}
	add(r.Header.Get("X-Goog-Api-Key"))
	add(r.Header.Get("X-Api-Key"))
	if r.URL != nil {
		q := r.URL.Query()
		add(q.Get("key"))
		add(q.Get("auth_token"))
	}
	return keys
}

func init() {
	if Enabled() {
		sdkaccess.RegisterProvider(AccessProviderType, limitProvider{blocks: Blocks, alone: onlyProvider})
		api.RealtimeIssuerGuard = realtimeIssuerGuard
	}
}
