// Package t3ext holds T3 Manager's additions to CLIProxyAPI: persistent usage
// analytics, environment-labelled client keys and a Codex device-code login API.
// It lives in its own package so upstream merges stay conflict-free.
package t3ext

import (
	"bytes"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	log "github.com/sirupsen/logrus"
	"go.etcd.io/bbolt"
)

var (
	bucketEvents = []byte("events")
	bucketHourly = []byte("hourly")
	bucketKeys   = []byte("keys")
	// bucketFeed maps an insertion sequence (big-endian uint64) to an event
	// key. Events are keyed by request start, so a long request lands after
	// newer ones; the feed lists them in the order they were written.
	bucketFeed = []byte("feed")
	// bucketBlocks holds the usage-limit block list pushed by the dashboard.
	bucketBlocks = []byte("blocks")
	// bucketMeta holds the store's random ID (key "id"). Feed cursors carry
	// it, so a reader notices when the database was recreated and its
	// sequence started over.
	bucketMeta = []byte("meta")
)

// Dimensions an event can be grouped or filtered by.
const (
	DimKey      = "key"
	DimAccount  = "account"
	DimModel    = "model"
	DimProvider = "provider"
)

var allDims = []string{DimKey, DimAccount, DimModel, DimProvider}

// rollupCombos lists the dimension sets that hourly rollups are kept for.
// Each entry is sorted. The empty set is the overall total.
var rollupCombos = [][]string{
	{},
	{DimKey},
	{DimAccount},
	{DimModel},
	{DimProvider},
	{DimKey, DimModel},
	{DimAccount, DimModel},
	{DimAccount, DimKey},
	{DimModel, DimProvider},
}

// Event is one upstream model execution as stored by t3ext.
type Event struct {
	TS            int64  `json:"ts"` // unix milliseconds
	ID            string `json:"id"`
	Key           string `json:"key,omitempty"` // client key fingerprint, never the key itself
	Provider      string `json:"provider,omitempty"`
	AuthID        string `json:"auth_id,omitempty"`
	AuthIndex     string `json:"auth_index,omitempty"`
	Model         string `json:"model,omitempty"`
	Alias         string `json:"alias,omitempty"`
	SessionID     string `json:"session_id,omitempty"`
	Stream        bool   `json:"stream,omitempty"`
	Input         int64  `json:"input"`
	Output        int64  `json:"output"`
	Reasoning     int64  `json:"reasoning,omitempty"`
	CacheRead     int64  `json:"cache_read,omitempty"`
	CacheCreation int64  `json:"cache_creation,omitempty"`
	Total         int64  `json:"total"`
	LatencyMs     int64  `json:"latency_ms"`
	TTFTMs        int64  `json:"ttft_ms,omitempty"`
	Failed        bool   `json:"failed,omitempty"`
	Status        int    `json:"status,omitempty"`
	FailCode      string `json:"fail_code,omitempty"`
}

// dimValue returns the event's value for a dimension.
func (e *Event) dimValue(dim string) string {
	var v string
	switch dim {
	case DimKey:
		v = e.Key
	case DimAccount:
		v = e.AuthID
	case DimModel:
		v = e.Model
	case DimProvider:
		v = e.Provider
	}
	if v == "" {
		return "unknown"
	}
	return v
}

// latencyBounds are the upper bounds (ms) of the latency histogram buckets.
// The last bucket is open-ended.
var latencyBounds = []int64{250, 500, 1000, 2000, 4000, 8000, 15000, 30000, 60000, 120000, 300000}

// LatencyBuckets is len(latencyBounds)+1.
const LatencyBuckets = 12

// Agg is an additive usage aggregate.
type Agg struct {
	Requests      int64                 `json:"requests"`
	Failures      int64                 `json:"failures"`
	Input         int64                 `json:"input"`
	Output        int64                 `json:"output"`
	Reasoning     int64                 `json:"reasoning"`
	CacheRead     int64                 `json:"cache_read"`
	CacheCreation int64                 `json:"cache_creation"`
	Total         int64                 `json:"total"`
	Streams       int64                 `json:"streams"`
	LatencySumMs  int64                 `json:"latency_sum_ms"`
	LatencyMaxMs  int64                 `json:"latency_max_ms"`
	TTFTSumMs     int64                 `json:"ttft_sum_ms"`
	TTFTCount     int64                 `json:"ttft_count"`
	LatencyHist   [LatencyBuckets]int64 `json:"latency_hist"`
}

func (a *Agg) addEvent(e *Event) {
	a.Requests++
	if e.Failed {
		a.Failures++
	}
	a.Input += e.Input
	a.Output += e.Output
	a.Reasoning += e.Reasoning
	a.CacheRead += e.CacheRead
	a.CacheCreation += e.CacheCreation
	a.Total += e.Total
	if e.Stream {
		a.Streams++
	}
	a.LatencySumMs += e.LatencyMs
	if e.LatencyMs > a.LatencyMaxMs {
		a.LatencyMaxMs = e.LatencyMs
	}
	if e.TTFTMs > 0 {
		a.TTFTSumMs += e.TTFTMs
		a.TTFTCount++
	}
	a.LatencyHist[latencyBucket(e.LatencyMs)]++
}

func (a *Agg) merge(b *Agg) {
	a.Requests += b.Requests
	a.Failures += b.Failures
	a.Input += b.Input
	a.Output += b.Output
	a.Reasoning += b.Reasoning
	a.CacheRead += b.CacheRead
	a.CacheCreation += b.CacheCreation
	a.Total += b.Total
	a.Streams += b.Streams
	a.LatencySumMs += b.LatencySumMs
	if b.LatencyMaxMs > a.LatencyMaxMs {
		a.LatencyMaxMs = b.LatencyMaxMs
	}
	a.TTFTSumMs += b.TTFTSumMs
	a.TTFTCount += b.TTFTCount
	for i := range a.LatencyHist {
		a.LatencyHist[i] += b.LatencyHist[i]
	}
}

func latencyBucket(ms int64) int {
	for i, bound := range latencyBounds {
		if ms <= bound {
			return i
		}
	}
	return len(latencyBounds)
}

// Percentile estimates a latency percentile (0-1) from the histogram, in ms.
func (a *Agg) Percentile(p float64) int64 {
	var total int64
	for _, c := range a.LatencyHist {
		total += c
	}
	if total == 0 {
		return 0
	}
	target := int64(float64(total)*p + 0.5)
	if target < 1 {
		target = 1
	}
	var seen int64
	for i, c := range a.LatencyHist {
		seen += c
		if seen >= target {
			if i < len(latencyBounds) {
				return latencyBounds[i]
			}
			return a.LatencyMaxMs
		}
	}
	return a.LatencyMaxMs
}

// KeyLabel names a client API key, normally after the T3 environment using it.
type KeyLabel struct {
	Key       string `json:"key"` // fingerprint
	Label     string `json:"label"`
	Env       string `json:"env,omitempty"`
	CreatedAt int64  `json:"created_at"`
}

// Retention controls how long data is kept.
type Retention struct {
	Events time.Duration
	Hourly time.Duration
}

// Store persists usage events and rollups in a bbolt database.
type Store struct {
	db        *bbolt.DB
	retention Retention
	now       func() time.Time

	labelsMu sync.RWMutex
	labels   map[string]KeyLabel

	// id is this database's random ID (see bucketMeta).
	id string
}

// OpenStore opens (or creates) the usage database under dir.
func OpenStore(dir string, retention Retention) (*Store, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("t3ext: create data dir: %w", err)
	}
	db, err := bbolt.Open(filepath.Join(dir, "usage.db"), 0o600, &bbolt.Options{Timeout: 5 * time.Second})
	if err != nil {
		return nil, fmt.Errorf("t3ext: open usage db: %w", err)
	}
	if err = db.Update(func(tx *bbolt.Tx) error {
		for _, b := range [][]byte{bucketEvents, bucketHourly, bucketKeys, bucketFeed, bucketBlocks, bucketMeta} {
			if _, errCreate := tx.CreateBucketIfNotExists(b); errCreate != nil {
				return errCreate
			}
		}
		return nil
	}); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("t3ext: init buckets: %w", err)
	}
	id, err := storeID(db)
	if err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("t3ext: store id: %w", err)
	}
	s := &Store{db: db, retention: retention, now: time.Now, labels: map[string]KeyLabel{}, id: id}
	if err = s.loadLabels(); err != nil {
		_ = db.Close()
		return nil, err
	}
	return s, nil
}

// Close closes the database.
func (s *Store) Close() error { return s.db.Close() }

func eventKey(ts int64, id string) []byte {
	k := make([]byte, 8, 8+len(id))
	binary.BigEndian.PutUint64(k, uint64(ts))
	return append(k, id...)
}

func hourStart(tsMs int64) int64 {
	return tsMs - mod(tsMs, int64(time.Hour/time.Millisecond))
}

func mod(a, b int64) int64 {
	m := a % b
	if m < 0 {
		m += b
	}
	return m
}

// rollupKey encodes hour start + combo + values. Values are in combo order.
func rollupKey(hour int64, combo []string, values []string) []byte {
	var buf bytes.Buffer
	var ts [8]byte
	binary.BigEndian.PutUint64(ts[:], uint64(hour))
	buf.Write(ts[:])
	buf.WriteString(strings.Join(combo, ","))
	for _, v := range values {
		buf.WriteByte(0)
		buf.WriteString(v)
	}
	return buf.Bytes()
}

func parseRollupKey(k []byte) (hour int64, combo string, values []string, ok bool) {
	if len(k) < 8 {
		return 0, "", nil, false
	}
	hour = int64(binary.BigEndian.Uint64(k[:8]))
	parts := strings.Split(string(k[8:]), "\x00")
	return hour, parts[0], parts[1:], true
}

// Record stores one event. See RecordBatch.
func (s *Store) Record(e Event) error {
	return s.RecordBatch([]Event{e})
}

// RecordBatch stores events and updates every rollup they contribute to in a
// single transaction. Rollup deltas are merged in memory first, so each
// rollup row is read and written once per batch.
func (s *Store) RecordBatch(events []Event) error {
	if len(events) == 0 {
		return nil
	}
	type pending struct {
		key []byte
		agg Agg
	}
	deltas := map[string]*pending{}
	raws := make([][]byte, len(events))
	keys := make([][]byte, len(events))
	for i := range events {
		e := &events[i]
		if e.TS == 0 {
			e.TS = s.now().UnixMilli()
		}
		raw, err := json.Marshal(e)
		if err != nil {
			return err
		}
		raws[i], keys[i] = raw, eventKey(e.TS, e.ID)
		hour := hourStart(e.TS)
		for _, combo := range rollupCombos {
			values := make([]string, len(combo))
			for j, d := range combo {
				values[j] = e.dimValue(d)
			}
			k := rollupKey(hour, combo, values)
			p := deltas[string(k)]
			if p == nil {
				p = &pending{key: k}
				deltas[string(k)] = p
			}
			p.agg.addEvent(e)
		}
	}
	return s.db.Update(func(tx *bbolt.Tx) error {
		eb := tx.Bucket(bucketEvents)
		fb := tx.Bucket(bucketFeed)
		for i := range raws {
			if err := eb.Put(keys[i], raws[i]); err != nil {
				return err
			}
			seq, err := fb.NextSequence()
			if err != nil {
				return err
			}
			if err = fb.Put(seqKey(seq), keys[i]); err != nil {
				return err
			}
		}
		hb := tx.Bucket(bucketHourly)
		for _, p := range deltas {
			var agg Agg
			if existing := hb.Get(p.key); existing != nil {
				if err := json.Unmarshal(existing, &agg); err != nil {
					log.WithError(err).Warn("t3ext: resetting corrupt rollup")
					agg = Agg{}
				}
			}
			agg.merge(&p.agg)
			encoded, err := json.Marshal(&agg)
			if err != nil {
				return err
			}
			if err = hb.Put(p.key, encoded); err != nil {
				return err
			}
		}
		return nil
	})
}

// scanEvents calls fn for events with from <= ts < to, oldest first.
func (s *Store) scanEvents(from, to int64, fn func(e *Event) bool) error {
	return s.db.View(func(tx *bbolt.Tx) error {
		c := tx.Bucket(bucketEvents).Cursor()
		start := eventKey(from, "")
		for k, v := c.Seek(start); k != nil; k, v = c.Next() {
			if len(k) < 8 || int64(binary.BigEndian.Uint64(k[:8])) >= to {
				break
			}
			var e Event
			if err := json.Unmarshal(v, &e); err != nil {
				continue
			}
			if !fn(&e) {
				break
			}
		}
		return nil
	})
}

// scanEventsDesc calls fn for events with ts < before, newest first.
func (s *Store) scanEventsDesc(before int64, fn func(e *Event) bool) error {
	return s.db.View(func(tx *bbolt.Tx) error {
		c := tx.Bucket(bucketEvents).Cursor()
		k, v := c.Seek(eventKey(before, ""))
		if k == nil {
			k, v = c.Last()
		} else {
			k, v = c.Prev()
		}
		for ; k != nil; k, v = c.Prev() {
			if len(k) >= 8 && int64(binary.BigEndian.Uint64(k[:8])) >= before {
				continue
			}
			var e Event
			if err := json.Unmarshal(v, &e); err != nil {
				continue
			}
			if !fn(&e) {
				break
			}
		}
		return nil
	})
}

// scanRollups calls fn for rollups of one combo with from <= hour < to.
func (s *Store) scanRollups(combo []string, from, to int64, fn func(hour int64, values []string, a *Agg)) error {
	comboName := strings.Join(combo, ",")
	return s.db.View(func(tx *bbolt.Tx) error {
		c := tx.Bucket(bucketHourly).Cursor()
		var start [8]byte
		binary.BigEndian.PutUint64(start[:], uint64(hourStart(from)))
		for k, v := c.Seek(start[:]); k != nil; k, v = c.Next() {
			hour, name, values, ok := parseRollupKey(k)
			if !ok {
				continue
			}
			if hour >= to {
				break
			}
			if name != comboName || hour < from {
				continue
			}
			var a Agg
			if err := json.Unmarshal(v, &a); err != nil {
				continue
			}
			fn(hour, values, &a)
		}
		return nil
	})
}

// OldestEvent returns the timestamp of the oldest stored raw event, or 0.
func (s *Store) OldestEvent() int64 {
	var ts int64
	_ = s.db.View(func(tx *bbolt.Tx) error {
		k, _ := tx.Bucket(bucketEvents).Cursor().First()
		if len(k) >= 8 {
			ts = int64(binary.BigEndian.Uint64(k[:8]))
		}
		return nil
	})
	return ts
}

// Prune deletes events and rollups older than the retention windows.
func (s *Store) Prune() (events, rollups int, err error) {
	now := s.now()
	err = s.db.Update(func(tx *bbolt.Tx) error {
		if s.retention.Events > 0 {
			cutoff := eventKey(now.Add(-s.retention.Events).UnixMilli(), "")
			c := tx.Bucket(bucketEvents).Cursor()
			for k, _ := c.First(); k != nil && bytes.Compare(k, cutoff) < 0; k, _ = c.Next() {
				if errDel := c.Delete(); errDel != nil {
					return errDel
				}
				events++
			}
			// Feed entries go with their events (they're written in roughly
			// time order, so stop at the first one that's still kept).
			fc := tx.Bucket(bucketFeed).Cursor()
			for _, v := fc.First(); v != nil && bytes.Compare(v, cutoff) < 0; _, v = fc.Next() {
				if errDel := fc.Delete(); errDel != nil {
					return errDel
				}
			}
		}
		if s.retention.Hourly > 0 {
			var cutoff [8]byte
			binary.BigEndian.PutUint64(cutoff[:], uint64(hourStart(now.Add(-s.retention.Hourly).UnixMilli())))
			c := tx.Bucket(bucketHourly).Cursor()
			for k, _ := c.First(); k != nil && bytes.Compare(k[:8], cutoff[:]) < 0; k, _ = c.Next() {
				if errDel := c.Delete(); errDel != nil {
					return errDel
				}
				rollups++
			}
		}
		return nil
	})
	return events, rollups, err
}

func (s *Store) loadLabels() error {
	return s.db.View(func(tx *bbolt.Tx) error {
		return tx.Bucket(bucketKeys).ForEach(func(k, v []byte) error {
			var l KeyLabel
			if err := json.Unmarshal(v, &l); err == nil {
				s.labels[string(k)] = l
			}
			return nil
		})
	})
}

// Labels returns all key labels sorted by label.
func (s *Store) Labels() []KeyLabel {
	s.labelsMu.RLock()
	out := make([]KeyLabel, 0, len(s.labels))
	for _, l := range s.labels {
		out = append(out, l)
	}
	s.labelsMu.RUnlock()
	sort.Slice(out, func(i, j int) bool { return out[i].Label < out[j].Label })
	return out
}

// Label returns the label for a key fingerprint.
func (s *Store) Label(key string) (KeyLabel, bool) {
	s.labelsMu.RLock()
	defer s.labelsMu.RUnlock()
	l, ok := s.labels[key]
	return l, ok
}

// SetLabel creates or updates a key label.
func (s *Store) SetLabel(l KeyLabel) error {
	if l.Key == "" {
		return errors.New("key fingerprint is required")
	}
	if existing, ok := s.Label(l.Key); ok && l.CreatedAt == 0 {
		l.CreatedAt = existing.CreatedAt
	}
	if l.CreatedAt == 0 {
		l.CreatedAt = s.now().UnixMilli()
	}
	raw, err := json.Marshal(&l)
	if err != nil {
		return err
	}
	if err = s.db.Update(func(tx *bbolt.Tx) error { return tx.Bucket(bucketKeys).Put([]byte(l.Key), raw) }); err != nil {
		return err
	}
	s.labelsMu.Lock()
	s.labels[l.Key] = l
	s.labelsMu.Unlock()
	return nil
}

// DeleteLabel removes a key label. Usage history is kept.
func (s *Store) DeleteLabel(key string) error {
	if err := s.db.Update(func(tx *bbolt.Tx) error { return tx.Bucket(bucketKeys).Delete([]byte(key)) }); err != nil {
		return err
	}
	s.labelsMu.Lock()
	delete(s.labels, key)
	s.labelsMu.Unlock()
	return nil
}

// storeID returns the database's random ID, creating it on first open.
func storeID(db *bbolt.DB) (string, error) {
	var id string
	err := db.Update(func(tx *bbolt.Tx) error {
		b := tx.Bucket(bucketMeta)
		if v := b.Get([]byte("id")); len(v) > 0 {
			id = string(v)
			return nil
		}
		var raw [8]byte
		if _, errRand := rand.Read(raw[:]); errRand != nil {
			return errRand
		}
		id = hex.EncodeToString(raw[:])
		return b.Put([]byte("id"), []byte(id))
	})
	return id, err
}

// FeedCursor is the cursor a reader keeps: "<store id>.<sequence>".
func (s *Store) FeedCursor(seq uint64) string {
	return s.id + "." + strconv.FormatUint(seq, 10)
}

// ParseFeedCursor reads a cursor from FeedCursor (or a bare sequence, taken
// as this store's). A cursor from another store, i.e. before the database
// was recreated, reads from the start: every event here is newer than it.
func (s *Store) ParseFeedCursor(raw string) (uint64, error) {
	id, seq, found := strings.Cut(raw, ".")
	if !found {
		seq, id = raw, s.id
	}
	n, err := strconv.ParseUint(seq, 10, 64)
	if err != nil {
		return 0, err
	}
	// Another store's cursor, or one ahead of this store (restored from an
	// older copy): read from the start. The meter skips events it already
	// charged.
	if id != s.id || n > s.FeedHead() {
		return 0, nil
	}
	return n, nil
}

func seqKey(seq uint64) []byte {
	var k [8]byte
	binary.BigEndian.PutUint64(k[:], seq)
	return k[:]
}

// FeedEvent is one event in the order it was written, for the dashboard's
// usage meter.
type FeedEvent struct {
	Seq uint64 `json:"seq"`
	Event
}

// FeedResult is a page of the feed. Next is the cursor for the following page.
type FeedResult struct {
	Events []FeedEvent `json:"events"`
	Next   uint64      `json:"next"`
	More   bool        `json:"more"`
}

// FeedHead is the cursor just past the newest event: reading from it returns
// only events written later.
func (s *Store) FeedHead() uint64 {
	var head uint64
	_ = s.db.View(func(tx *bbolt.Tx) error {
		head = tx.Bucket(bucketFeed).Sequence()
		return nil
	})
	return head
}

// Feed returns up to limit events written after the cursor `after`, oldest
// first. Pruned events are skipped.
func (s *Store) Feed(after uint64, limit int) (*FeedResult, error) {
	if limit <= 0 || limit > 5000 {
		limit = 1000
	}
	res := &FeedResult{Events: []FeedEvent{}, Next: after}
	err := s.db.View(func(tx *bbolt.Tx) error {
		eb := tx.Bucket(bucketEvents)
		c := tx.Bucket(bucketFeed).Cursor()
		for k, v := c.Seek(seqKey(after + 1)); k != nil; k, v = c.Next() {
			if len(res.Events) >= limit {
				res.More = true
				break
			}
			seq := binary.BigEndian.Uint64(k)
			res.Next = seq
			raw := eb.Get(v)
			if raw == nil {
				continue
			}
			var e Event
			if err := json.Unmarshal(raw, &e); err != nil {
				continue
			}
			res.Events = append(res.Events, FeedEvent{Seq: seq, Event: e})
		}
		return nil
	})
	return res, err
}

// Block stops one client key until a time (or until lifted).
type Block struct {
	Key     string `json:"key"` // fingerprint
	Message string `json:"message"`
	// Until is unix milliseconds; nil blocks until the dashboard lifts it.
	Until *int64 `json:"until"`
}

// SaveBlocks replaces the stored block list.
func (s *Store) SaveBlocks(list []Block) error {
	raw, err := json.Marshal(list)
	if err != nil {
		return err
	}
	return s.db.Update(func(tx *bbolt.Tx) error { return tx.Bucket(bucketBlocks).Put([]byte("list"), raw) })
}

// LoadBlocks returns the stored block list.
func (s *Store) LoadBlocks() ([]Block, error) {
	var list []Block
	err := s.db.View(func(tx *bbolt.Tx) error {
		raw := tx.Bucket(bucketBlocks).Get([]byte("list"))
		if raw == nil {
			return nil
		}
		return json.Unmarshal(raw, &list)
	})
	return list, err
}
