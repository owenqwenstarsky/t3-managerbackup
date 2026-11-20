package t3ext

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	coreauth "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/auth"
)

func TestParseAntigravitySummary(t *testing.T) {
	at := time.Date(2026, 11, 20, 12, 0, 0, 0, time.UTC)
	body := []byte(`{"groups":[
	  {"displayName":"Gemini","buckets":[
	    {"bucketId":"gemini-pro-5h","window":"5h","remainingFraction":0.75,"resetTime":"2026-11-20T14:00:00Z","description":"used"},
	    {"bucketId":"gemini-flash-5h","window":"5h","remainingFraction":0.9,"resetTime":"2026-11-20T15:00:00Z"},
	    {"bucketId":"gemini-weekly","window":"weekly","remainingFraction":1,"resetTime":"2026-11-27T12:00:20Z"},
	    {"bucketId":"gemini-old","window":"5h","remainingFraction":0,"disabled":true}
	  ]},
	  {"displayName":"Argon","buckets":[
	    {"bucketId":"gemini-argon-5h","window":"5h","remainingFraction":0,"resetTime":"2026-11-20T13:00:00Z"}
	  ]},
	  {"displayName":"","buckets":[
	    {"bucketId":"3p-weekly","window":"weekly","remainingFraction":0.4,"resetTime":"2026-11-25T00:00:00Z"},
	    {"bucketId":"images-daily","displayName":"Daily images","remainingFraction":0.5}
	  ]}
	]}`)
	l, err := parseAntigravitySummary(body, at)
	if err != nil {
		t.Fatal(err)
	}
	if l.Provider != "antigravity" || !l.LimitReached {
		t.Fatalf("limits = %+v", l)
	}
	got := map[string]LimitWindow{}
	for _, w := range l.Windows {
		got[w.ID] = w
	}
	if len(got) != 5 {
		t.Fatalf("windows = %+v", l.Windows)
	}
	// Two Gemini 5-hour buckets merge into one window, keeping the most used.
	if w := got["5h"]; w.Label != "Gemini · 5-hour" || w.UsedPercent != 25 || w.WindowSeconds != 18000 || w.ResetsAt == nil || w.ResetsAt.Hour() != 14 {
		t.Fatalf("5h = %+v", w)
	}
	// Untouched: full, no description, reset one full window from the request.
	if w := got["7d"]; w.UsedPercent != 0 || w.ResetsAt != nil || w.Label != "Gemini · Weekly" {
		t.Fatalf("7d = %+v", w)
	}
	if w := got["argon_5h"]; w.Label != "Argon · 5-hour" || w.UsedPercent != 100 {
		t.Fatalf("argon_5h = %+v", w)
	}
	if w := got["3p_7d"]; w.Label != "Claude & GPT (shared) · Weekly" || w.UsedPercent != 60 || w.ResetsAt == nil {
		t.Fatalf("3p_7d = %+v", w)
	}
	if w := got["images_daily"]; w.Label != "images-daily · Daily images" || w.WindowSeconds != 0 {
		t.Fatalf("other = %+v", l.Windows)
	}
	if l.Windows[0].WindowSeconds != 0 {
		t.Fatalf("windows should sort shortest first: %+v", l.Windows)
	}
}

func TestParseAntigravitySummaryFlat(t *testing.T) {
	l, err := parseAntigravitySummary([]byte(`{"groups":[{"displayName":"x"}],"buckets":[
	  {"bucketId":"gemini-5h","window":"5h","remainingFraction":0.5,"resetTime":"2026-11-20T14:00:00Z"}]}`), time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if len(l.Windows) != 1 || l.Windows[0].ID != "5h" || l.Windows[0].UsedPercent != 50 || l.LimitReached {
		t.Fatalf("limits = %+v", l)
	}
	if _, err := parseAntigravitySummary([]byte(`[`), time.Now()); err == nil {
		t.Fatal("expected a parse error")
	}
}

func TestFetchAntigravityLimitsFallsBackToProd(t *testing.T) {
	var gotProject, gotAuth, gotUA []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var body map[string]string
		_ = json.Unmarshal(raw, &body)
		gotProject = append(gotProject, body["project"])
		gotAuth = append(gotAuth, r.Header.Get("Authorization"))
		gotUA = append(gotUA, r.Header.Get("User-Agent"))
		switch r.URL.Path {
		case "/daily":
			_, _ = w.Write([]byte(`{"groups":[]}`))
		case "/prod":
			_, _ = w.Write([]byte(`{"buckets":[{"bucketId":"gemini-weekly","window":"weekly","remainingFraction":0.2,"resetTime":"2026-11-25T00:00:00Z"}]}`))
		}
	}))
	defer srv.Close()
	old := antigravitySummaryURLs
	antigravitySummaryURLs = []string{srv.URL + "/daily", srv.URL + "/prod"}
	defer func() { antigravitySummaryURLs = old }()

	a := &coreauth.Auth{ID: "ag", Provider: "antigravity", Metadata: map[string]any{"access_token": "tok", "project_id": "proj-1"}}
	if !limitsProvider(a.Provider) {
		t.Fatal("antigravity should have limits")
	}
	l, err := fetchLiveLimits(context.Background(), nil, a)
	if err != nil {
		t.Fatal(err)
	}
	if len(l.Windows) != 1 || l.Windows[0].ID != "7d" || l.Windows[0].UsedPercent != 80 {
		t.Fatalf("limits = %+v", l)
	}
	if len(gotProject) != 2 || gotProject[0] != "proj-1" || gotAuth[1] != "Bearer tok" || gotUA[0] != antigravityProbeUA {
		t.Fatalf("requests: project=%v auth=%v ua=%v", gotProject, gotAuth, gotUA)
	}
}

func TestFetchAntigravityLimitsReportsErrors(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusForbidden)
	}))
	defer srv.Close()
	old := antigravitySummaryURLs
	antigravitySummaryURLs = []string{srv.URL + "/daily", srv.URL + "/prod"}
	defer func() { antigravitySummaryURLs = old }()

	a := &coreauth.Auth{ID: "ag", Provider: "antigravity", Metadata: map[string]any{"access_token": "tok"}}
	if _, err := fetchLiveLimits(context.Background(), nil, a); err == nil {
		t.Fatal("expected an error when every host refuses")
	}
}
