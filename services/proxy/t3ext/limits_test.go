package t3ext

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/config"
	coreauth "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/auth"
)

func TestParseClaudeUsage(t *testing.T) {
	body := []byte(`{
	  "five_hour":{"utilization":42.5,"resets_at":"2026-11-07T15:00:00.123+00:00"},
	  "seven_day":{"utilization":71,"resets_at":"2026-11-10T03:00:00Z"},
	  "seven_day_opus":{"utilization":12,"resets_at":null},
	  "seven_day_oauth_apps":null,
	  "codename_feature":{"utilization":3},
	  "extra_usage":{"is_enabled":true,"monthly_limit":5000,"used_credits":120,"utilization":2.4}
	}`)
	l, err := parseClaudeUsage(body, time.Date(2026, 11, 7, 12, 0, 0, 0, time.UTC))
	if err != nil {
		t.Fatal(err)
	}
	if len(l.Windows) != 3 {
		t.Fatalf("windows = %+v", l.Windows)
	}
	w := l.Windows[0]
	if w.ID != "5h" || w.Label != "5-hour" || w.UsedPercent != 42.5 || w.ResetsAt == nil || w.ResetsAt.Hour() != 15 {
		t.Fatalf("5h window = %+v", w)
	}
	if l.Windows[1].ID != "7d" || l.Windows[1].UsedPercent != 71 || l.Windows[2].ID != "7d_opus" || l.Windows[2].ResetsAt != nil {
		t.Fatalf("weekly windows = %+v", l.Windows[1:])
	}
	if l.Extra == nil || !l.Extra.Enabled || *l.Extra.UsedPercent != 2.4 {
		t.Fatalf("extra = %+v", l.Extra)
	}
	if l.LimitReached {
		t.Fatal("limit should not be reached")
	}
}

func TestParseClaudeResetGrants(t *testing.T) {
	now := time.Date(2026, 10, 4, 12, 0, 0, 0, time.UTC)
	// Shape captured from a Max account (ids removed), plus an ended grant and a
	// spent one.
	body := []byte(`{
	  "five_hour":{"utilization":0,"resets_at":null},
	  "seven_day":{"utilization":100,"resets_at":"2026-10-04T12:00:00+00:00"},
	  "cedar_ember":{"eligible":true,"ineligible_reason":null,"at_limit":true,"exhausted":["seven_day"],
	    "weekly_resets_at":"2026-10-04T12:00:00+00:00","cooldown_until":null,
	    "grants":[
	      {"label":"Claude Opus 5.5 launch: one usage-limit reset for Pro and Max","resets_total":1,"resets_left":1,
	       "starts_at":"2026-09-22T16:00:00+00:00","ends_at":"2026-10-22T16:00:00+00:00",
	       "clears":["five_hour","seven_day"],"paused":false,"usable_now":true,"use_requires_limit":false,"blocking":[],"arm":null},
	      {"label":"Fable limit resets","resets_total":3,"resets_left":2,"starts_at":"2026-09-01T00:00:00+00:00","ends_at":"2026-12-01T00:00:00+00:00"},
	      {"label":"ended","resets_total":1,"resets_left":1,"starts_at":"2026-08-01T00:00:00+00:00","ends_at":"2026-09-01T00:00:00+00:00"},
	      {"label":"spent","resets_total":1,"resets_left":0,"starts_at":"2026-09-01T00:00:00+00:00","ends_at":"2026-12-01T00:00:00+00:00"}
	    ]}
	}`)
	l, err := parseClaudeUsage(body, now)
	if err != nil {
		t.Fatal(err)
	}
	rc := l.ResetCredits
	if rc == nil || rc.Available != 3 || len(rc.Credits) != 2 {
		t.Fatalf("reset credits = %+v", rc)
	}
	if !rc.Credits[0].ExpiresAt.Equal(time.Date(2026, 10, 22, 16, 0, 0, 0, time.UTC)) || rc.Credits[0].ID != "" {
		t.Fatalf("first credit = %+v", rc.Credits[0])
	}
	if len(l.Windows) != 2 {
		t.Fatalf("windows = %+v", l.Windows)
	}

	huge, _ := parseClaudeUsage([]byte(`{"cedar_ember":{"eligible":true,"grants":[{"resets_left":1e18},{"resets_left":-2},{"resets_left":"x"},{"resets_left":null},{}]}}`), now)
	if huge.ResetCredits == nil || huge.ResetCredits.Available != claudeMaxGrantResets || len(huge.ResetCredits.Credits) != 1 {
		t.Fatalf("bogus counts = %+v", huge.ResetCredits)
	}

	none, _ := parseClaudeUsage([]byte(`{"cedar_ember":{"eligible":true,"grants":[]}}`), now)
	if none.ResetCredits == nil || none.ResetCredits.Available != 0 {
		t.Fatalf("eligible without grants should be a real zero: %+v", none.ResetCredits)
	}
	for _, b := range []string{
		`{"cedar_ember":{"eligible":false,"ineligible_reason":"surface","grants":[]}}`,
		`{"cedar_ember":null}`,
		`{"five_hour":{"utilization":1}}`,
	} {
		l, err := parseClaudeUsage([]byte(b), now)
		if err != nil || l.ResetCredits != nil {
			t.Fatalf("%s: reset credits = %+v, err %v", b, l.ResetCredits, err)
		}
	}
}

func TestParseCodexUsage(t *testing.T) {
	now := time.Date(2026, 11, 7, 12, 0, 0, 0, time.UTC)
	body := []byte(`{
	  "plan_type":"plus",
	  "rate_limit":{"allowed":true,"limit_reached":false,
	    "primary_window":{"used_percent":8,"limit_window_seconds":18000,"reset_after_seconds":600,"reset_at":0},
	    "secondary_window":{"used_percent":55,"limit_window_seconds":604800,"reset_at":1794830400}},
	  "credits":{"has_credits":false,"unlimited":false,"balance":"0"},
	  "additional_rate_limits":[{"limit_name":"GPT-5.3-Codex-Spark","rate_limit":{"primary_window":{"used_percent":100,"limit_window_seconds":18000,"reset_after_seconds":60}}}]
	}`)
	l, err := parseCodexUsage(body, now)
	if err != nil {
		t.Fatal(err)
	}
	if l.Plan != "plus" || len(l.Windows) != 3 {
		t.Fatalf("limits = %+v", l)
	}
	if l.Windows[0].ID != "5h" || !l.Windows[0].ResetsAt.Equal(now.Add(10*time.Minute)) {
		t.Fatalf("primary = %+v", l.Windows[0])
	}
	if l.Windows[1].ID != "gpt_5_3_codex_spark_5h" || l.Windows[1].UsedPercent != 100 {
		t.Fatalf("additional = %+v", l.Windows[1])
	}
	if l.Windows[2].ID != "7d" || l.Windows[2].Label != "Weekly" || l.Windows[2].ResetsAt.Unix() != 1794830400 {
		t.Fatalf("secondary = %+v", l.Windows[2])
	}
	if l.Credits == nil || l.Credits.Balance != "0" {
		t.Fatalf("credits = %+v", l.Credits)
	}
}

func TestLimitsFromSignals(t *testing.T) {
	at := time.Date(2026, 11, 7, 12, 0, 0, 0, time.UTC)
	claude := limitsFromSignals("claude", map[string]string{
		"Anthropic-Ratelimit-Unified-5h-Utilization": "0.25",
		"Anthropic-Ratelimit-Unified-5h-Reset":       "1794070800",
		"Anthropic-Ratelimit-Unified-7d-Utilization": "0.9",
		"Anthropic-Ratelimit-Unified-Status":         "allowed",
	}, at)
	if claude == nil || len(claude.Windows) != 2 || claude.Windows[0].UsedPercent != 25 || claude.Windows[1].UsedPercent != 90 {
		t.Fatalf("claude = %+v", claude)
	}
	if claude.Windows[0].ResetsAt == nil || claude.Windows[0].ResetsAt.Unix() != 1794070800 || claude.Source != "headers" {
		t.Fatalf("claude reset/source = %+v", claude)
	}
	codex := limitsFromSignals("codex", map[string]string{
		"X-Codex-Plan-Type":                   "pro",
		"X-Codex-Primary-Used-Percent":        "12.5",
		"X-Codex-Primary-Window-Minutes":      "300",
		"X-Codex-Primary-Reset-After-Seconds": "120",
		"X-Codex-Secondary-Used-Percent":      "40",
		"X-Codex-Secondary-Window-Minutes":    "10080",
		"X-Codex-Limit-Reached":               "false",
	}, at)
	if codex == nil || codex.Plan != "pro" || len(codex.Windows) != 2 || codex.Windows[0].ID != "5h" || codex.Windows[1].ID != "7d" {
		t.Fatalf("codex = %+v", codex)
	}
	if !codex.Windows[0].ResetsAt.Equal(at.Add(2 * time.Minute)) {
		t.Fatalf("codex reset = %v", codex.Windows[0].ResetsAt)
	}
	if limitsFromSignals("claude", nil, at) != nil || limitsFromSignals("gemini", map[string]string{"x": "y"}, at) != nil {
		t.Fatal("expected nil for empty or unsupported")
	}
}

func TestOverlaySignals(t *testing.T) {
	t0 := time.Date(2026, 11, 7, 12, 0, 0, 0, time.UTC)
	t1 := t0.Add(2 * time.Minute)
	live := &AccountLimits{Source: "live", ObservedAt: &t0, Windows: []LimitWindow{
		{ID: "5h", UsedPercent: 10, WindowSeconds: 18000},
		{ID: "7d", UsedPercent: 50, WindowSeconds: 604800},
		{ID: "7d_opus", UsedPercent: 5, WindowSeconds: 604800},
	}}
	newer := &AccountLimits{Source: "headers", ObservedAt: &t1, Windows: []LimitWindow{
		{ID: "5h", UsedPercent: 30, WindowSeconds: 18000},
		{ID: "7d", UsedPercent: 52, WindowSeconds: 604800},
	}}
	m := overlaySignals(live, newer)
	if m.Windows[0].UsedPercent != 30 || m.Windows[1].UsedPercent != 52 || m.Windows[2].ID != "7d_opus" || m.Windows[2].UsedPercent != 5 {
		t.Fatalf("merged = %+v", m.Windows)
	}
	if live.Windows[0].UsedPercent != 10 {
		t.Fatal("overlay mutated the cached snapshot")
	}
	older := &AccountLimits{Source: "headers", ObservedAt: &t0, Windows: []LimitWindow{{ID: "5h", UsedPercent: 99}}}
	if overlaySignals(live, older) != live {
		t.Fatal("older headers should not win")
	}
	if overlaySignals(nil, newer) != newer {
		t.Fatal("headers should stand in for a missing live snapshot")
	}
}

func TestLimitsCacheTTL(t *testing.T) {
	var calls atomic.Int32
	fail := false
	c := NewLimitsCache(func(context.Context, *config.Config, *coreauth.Auth) (*AccountLimits, error) {
		calls.Add(1)
		if fail {
			return nil, errors.New("boom")
		}
		return &AccountLimits{Windows: []LimitWindow{{ID: "5h", UsedPercent: float64(calls.Load())}}}, nil
	})
	now := time.Date(2026, 11, 7, 12, 0, 0, 0, time.UTC)
	c.now = func() time.Time { return now }
	a := &coreauth.Auth{ID: "a1", Provider: "claude"}
	ctx := context.Background()

	l, _, _ := c.Get(ctx, nil, a, false)
	if calls.Load() != 1 || l.Source != "live" {
		t.Fatalf("first get: calls=%d l=%+v", calls.Load(), l)
	}
	now = now.Add(4*time.Minute + 59*time.Second)
	c.Get(ctx, nil, a, false)
	if calls.Load() != 1 {
		t.Fatal("refetched inside the 5 minute TTL")
	}
	c.Get(ctx, nil, a, true)
	if calls.Load() != 2 {
		t.Fatal("forced refresh should refetch once older than 30s")
	}
	now = now.Add(10 * time.Second)
	c.Get(ctx, nil, a, true)
	if calls.Load() != 2 {
		t.Fatal("forced refresh within 30s should use the cache")
	}
	now = now.Add(5 * time.Minute)
	fail = true
	l, errMsg, _ := c.Get(ctx, nil, a, false)
	if calls.Load() != 3 || errMsg != "boom" || l == nil || l.Windows[0].UsedPercent != 2 {
		t.Fatalf("failure should keep the last good snapshot: calls=%d err=%q l=%+v", calls.Load(), errMsg, l)
	}
	now = now.Add(30 * time.Second)
	c.Get(ctx, nil, a, false)
	if calls.Load() != 3 {
		t.Fatal("errors should be cached for a minute")
	}
	now = now.Add(31 * time.Second)
	fail = false
	_, errMsg, _ = c.Get(ctx, nil, a, false)
	if calls.Load() != 4 || errMsg != "" {
		t.Fatalf("retry after error TTL: calls=%d err=%q", calls.Load(), errMsg)
	}
}

func TestLimitsCacheSingleFlight(t *testing.T) {
	var calls atomic.Int32
	release := make(chan struct{})
	c := NewLimitsCache(func(context.Context, *config.Config, *coreauth.Auth) (*AccountLimits, error) {
		calls.Add(1)
		<-release
		return &AccountLimits{}, nil
	})
	a := &coreauth.Auth{ID: "a1", Provider: "codex"}
	done := make(chan struct{})
	for i := 0; i < 5; i++ {
		go func() { c.Get(context.Background(), nil, a, false); done <- struct{}{} }()
	}
	for calls.Load() == 0 {
		time.Sleep(time.Millisecond)
	}
	close(release)
	for i := 0; i < 5; i++ {
		<-done
	}
	if calls.Load() != 1 {
		t.Fatalf("concurrent gets fetched %d times", calls.Load())
	}
}

func TestSnapshotHeadersOnly(t *testing.T) {
	c := NewLimitsCache(func(context.Context, *config.Config, *coreauth.Auth) (*AccountLimits, error) {
		return nil, errors.New("no OAuth access token")
	})
	at := time.Now()
	a := &coreauth.Auth{ID: "a1", Index: "idx", Provider: "claude", Quota: coreauth.QuotaState{ObservedAt: at, Signals: map[string]string{
		"Anthropic-Ratelimit-Unified-5h-Utilization": "0.5",
	}}}
	s := c.Snapshot(context.Background(), nil, a, false)
	if s.Source != "headers" || s.AuthID != "a1" || s.AuthIndex != "idx" || s.Error == "" || len(s.Windows) != 1 || s.Windows[0].UsedPercent != 50 {
		t.Fatalf("snapshot = %+v", s)
	}
	b := &coreauth.Auth{ID: "b1", Provider: "codex"}
	s = c.Snapshot(context.Background(), nil, b, false)
	if s.Source != "none" || s.Windows == nil {
		t.Fatalf("empty snapshot = %+v", s)
	}
}

func TestParseCodexResetCredits(t *testing.T) {
	now := time.Date(2026, 11, 7, 12, 0, 0, 0, time.UTC)
	body := []byte(`{
	  "plan_type":"pro",
	  "rate_limit":{"primary_window":{"used_percent":100,"limit_window_seconds":18000,"reset_after_seconds":600}},
	  "rate_limit_reset_credits":{"available_count":2,"credits":[
	    {"id":"rc_1","granted_at":"2026-11-01T10:00:00Z","expires_at":1795000000},
	    {"id":42,"granted_at":1794000000000,"expires_at":null}
	  ]}
	}`)
	l, err := parseCodexUsage(body, now)
	if err != nil {
		t.Fatal(err)
	}
	rc := l.ResetCredits
	if rc == nil || rc.Available != 2 || len(rc.Credits) != 2 {
		t.Fatalf("reset_credits = %+v", rc)
	}
	if c := rc.Credits[0]; c.ID != "rc_1" || c.GrantedAt == nil || c.GrantedAt.Day() != 1 || c.ExpiresAt == nil || c.ExpiresAt.Unix() != 1795000000 {
		t.Fatalf("credit 0 = %+v", c)
	}
	if c := rc.Credits[1]; c.ID != "42" || c.GrantedAt == nil || c.GrantedAt.Unix() != 1794000000 || c.ExpiresAt != nil {
		t.Fatalf("credit 1 = %+v", c)
	}
	// The overlay copies the live struct, so newer headers keep reset_credits.
	l.Source = "live"
	t0 := now
	l.ObservedAt = &t0
	t1 := now.Add(time.Minute)
	m := overlaySignals(l, &AccountLimits{Source: "headers", ObservedAt: &t1, Windows: []LimitWindow{{ID: "5h", UsedPercent: 3, WindowSeconds: 18000}}})
	if m == l || m.ResetCredits == nil || m.ResetCredits.Available != 2 {
		t.Fatalf("overlay dropped reset_credits: %+v", m)
	}

	none, _ := parseCodexUsage([]byte(`{"plan_type":"plus"}`), now)
	if none.ResetCredits != nil {
		t.Fatalf("missing field should leave reset_credits nil, got %+v", none.ResetCredits)
	}
	zero, _ := parseCodexUsage([]byte(`{"rate_limit_reset_credits":{"available_count":0}}`), now)
	if zero.ResetCredits == nil || zero.ResetCredits.Available != 0 {
		t.Fatalf("zero = %+v", zero.ResetCredits)
	}
}

func TestLimitsCacheRefreshBypassesThrottle(t *testing.T) {
	var calls atomic.Int32
	c := NewLimitsCache(func(context.Context, *config.Config, *coreauth.Auth) (*AccountLimits, error) {
		calls.Add(1)
		return &AccountLimits{}, nil
	})
	now := time.Date(2026, 11, 7, 12, 0, 0, 0, time.UTC)
	c.now = func() time.Time { return now }
	a := &coreauth.Auth{ID: "a1", Provider: "codex"}
	c.Get(context.Background(), nil, a, false)
	c.Get(context.Background(), nil, a, true)
	if calls.Load() != 1 {
		t.Fatal("forced get inside 30s should use the cache")
	}
	c.Refresh(context.Background(), nil, a)
	if calls.Load() != 2 {
		t.Fatal("refresh should refetch inside the 30s throttle")
	}
	c.Get(context.Background(), nil, a, true)
	if calls.Load() != 2 {
		t.Fatal("a get right after refresh should use the fresh result")
	}
}

func TestConsumeResetCreditRoute(t *testing.T) {
	gin.SetMode(gin.TestMode)
	var (
		mu        sync.Mutex
		available = 1
		consumes  int
		gotBody   map[string]string
		gotHeader http.Header
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/usage":
			_, _ = fmt.Fprintf(w, `{"plan_type":"pro","rate_limit":{"primary_window":{"used_percent":100,"limit_window_seconds":18000}},"rate_limit_reset_credits":{"available_count":%d}}`, available)
		case r.Method == http.MethodPost && r.URL.Path == "/consume":
			consumes++
			gotHeader = r.Header.Clone()
			raw, _ := io.ReadAll(r.Body)
			gotBody = nil
			_ = json.Unmarshal(raw, &gotBody)
			available--
			_, _ = w.Write([]byte(`{}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	oldUsage, oldConsume := codexUsageURL, codexResetConsumeURL
	codexUsageURL, codexResetConsumeURL = srv.URL+"/usage", srv.URL+"/consume"
	defer func() { codexUsageURL, codexResetConsumeURL = oldUsage, oldConsume }()
	t.Setenv("MANAGEMENT_PASSWORD", "secret")

	mgr := coreauth.NewManager(nil, nil, nil)
	ctx := context.Background()
	for _, a := range []*coreauth.Auth{
		{ID: "cx", Provider: "codex", Metadata: map[string]any{"access_token": "tok", "account_id": "acct-1"}},
		{ID: "cl", Provider: "claude", Metadata: map[string]any{"access_token": "tok"}},
		{ID: "nokey", Provider: "codex", Metadata: map[string]any{}},
	} {
		if _, err := mgr.Register(ctx, a); err != nil {
			t.Fatal(err)
		}
	}
	e := gin.New()
	Mount(e, nil, mgr)
	post := func(id string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/t3/v1/limits/"+id+"/reset-credit", nil)
		req.Header.Set("Authorization", "Bearer secret")
		rec := httptest.NewRecorder()
		e.ServeHTTP(rec, req)
		return rec
	}

	rec := post("cx")
	if rec.Code != http.StatusOK {
		t.Fatalf("consume: %d %s", rec.Code, rec.Body)
	}
	if _, err := uuid.Parse(gotBody["redeem_request_id"]); err != nil || len(gotBody) != 1 {
		t.Fatalf("body = %v", gotBody)
	}
	if gotHeader.Get("Authorization") != "Bearer tok" || gotHeader.Get("ChatGPT-Account-Id") != "acct-1" ||
		gotHeader.Get("User-Agent") != codexProbeUA || gotHeader.Get("Content-Type") != "application/json" {
		t.Fatalf("headers = %v", gotHeader)
	}
	var l AccountLimits
	if err := json.Unmarshal(rec.Body.Bytes(), &l); err != nil {
		t.Fatal(err)
	}
	if l.AuthID != "cx" || l.Source != "live" || l.ResetCredits == nil || l.ResetCredits.Available != 0 {
		t.Fatalf("fresh limits after consume = %s", rec.Body)
	}

	rec = post("cx")
	if rec.Code != http.StatusConflict || consumes != 1 {
		t.Fatalf("second consume: %d %s (consumes=%d)", rec.Code, rec.Body, consumes)
	}
	if rec = post("missing"); rec.Code != http.StatusNotFound {
		t.Fatalf("unknown id: %d", rec.Code)
	}
	if rec = post("cl"); rec.Code != http.StatusBadRequest {
		t.Fatalf("claude: %d", rec.Code)
	}
	if rec = post("nokey"); rec.Code != http.StatusBadRequest {
		t.Fatalf("no token: %d", rec.Code)
	}

	// Upstream failure maps to 502.
	codexResetConsumeURL = srv.URL + "/broken"
	mu.Lock()
	available = 1
	mu.Unlock()
	// A fresh handler has no cached snapshot, so it sees the banked reset again.
	h := &handler{limits: NewLimitsCache(nil), auths: mgr}
	r := gin.New()
	r.POST("/limits/:id/reset-credit", h.consumeResetCredit)
	req := httptest.NewRequest(http.MethodPost, "/limits/cx/reset-credit", nil)
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("upstream failure: %d %s", rec.Code, rec.Body)
	}
}
