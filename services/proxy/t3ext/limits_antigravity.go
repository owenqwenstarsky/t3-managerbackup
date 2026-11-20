package t3ext

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"strings"
	"time"

	"github.com/router-for-me/CLIProxyAPI/v8/internal/config"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/runtime/executor/helps"
	coreauth "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/auth"
)

// Google Antigravity limits come from Cloud Code's private quota summary, the
// same call the Antigravity agent (and T3 Code's Antigravity usage reader)
// makes. Consumer tiers are metered on the daily host and GCP-terms tiers on
// prod, so the daily host is asked first and prod only when it has nothing.

// Overridable so tests can point them at an httptest server.
var antigravitySummaryURLs = []string{
	"https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
	"https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
}

const antigravityProbeUA = "antigravity/hub/2.24.0 (aidev_client; os_type=linux; arch=x64; cl=963137146)"

// antigravityWindows maps a summary bucket's window to our id suffix, label
// and length.
var antigravityWindows = map[string]struct {
	suffix, label string
	secs          int64
}{
	"5h":     {"5h", "5-hour", 5 * 3600},
	"weekly": {"7d", "Weekly", 7 * 86400},
}

type antigravityBucket struct {
	BucketID          string   `json:"bucketId"`
	Window            string   `json:"window"`
	DisplayName       string   `json:"displayName"`
	Description       *string  `json:"description"`
	Disabled          bool     `json:"disabled"`
	RemainingFraction *float64 `json:"remainingFraction"`
	ResetTime         string   `json:"resetTime"`
}

// antigravityFamily names the quota a bucket belongs to. The plain Gemini
// family is what Gemini CLI spends, so its windows get the headline ids 5h
// and 7d; the others are prefixed (argon_5h, 3p_7d, …).
func antigravityFamily(bucketID, group string) (prefix, label string) {
	group = strings.TrimSpace(group)
	or := func(fallback string) string {
		if group != "" {
			return group
		}
		return fallback
	}
	switch {
	case strings.HasPrefix(bucketID, "gemini-argon-"):
		return "argon", or("Gemini Argon")
	case strings.HasPrefix(bucketID, "gemini-carbon-"):
		return "carbon", or("Gemini Carbon")
	case strings.HasPrefix(bucketID, "gemini-"):
		return "", "Gemini"
	case strings.HasPrefix(bucketID, "3p-"):
		return "3p", "Claude & GPT (shared)"
	}
	label = or(bucketID)
	return normalizeID(label), label
}

// parseAntigravitySummary reads a retrieveUserQuotaSummary answer requested at
// requestedAt. Buckets come grouped (groups[].buckets) or flat (buckets); each
// has remainingFraction 0-1 and an RFC 3339 resetTime. Buckets of one family
// and window are merged, keeping the most used.
func parseAntigravitySummary(body []byte, requestedAt time.Time) (*AccountLimits, error) {
	var root struct {
		Groups []struct {
			DisplayName string              `json:"displayName"`
			Buckets     []antigravityBucket `json:"buckets"`
		} `json:"groups"`
		Buckets []antigravityBucket `json:"buckets"`
	}
	if err := json.Unmarshal(body, &root); err != nil {
		return nil, fmt.Errorf("parse Antigravity quota: %w", err)
	}
	type group struct {
		name    string
		buckets []antigravityBucket
	}
	var groups []group
	for _, g := range root.Groups {
		if len(g.Buckets) > 0 {
			groups = append(groups, group{g.DisplayName, g.Buckets})
		}
	}
	if len(groups) == 0 {
		groups = []group{{"", root.Buckets}}
	}

	out := &AccountLimits{Provider: "antigravity", Windows: []LimitWindow{}}
	byID := map[string]int{}
	for _, g := range groups {
		for _, b := range g.buckets {
			if b.Disabled || strings.TrimSpace(b.BucketID) == "" || b.RemainingFraction == nil || math.IsNaN(*b.RemainingFraction) {
				continue
			}
			prefix, family := antigravityFamily(b.BucketID, g.name)
			win := LimitWindow{UsedPercent: clampPercent((1 - math.Max(0, math.Min(1, *b.RemainingFraction))) * 100)}
			spec, known := antigravityWindows[b.Window]
			if known {
				win.ID, win.WindowSeconds = spec.suffix, spec.secs
				win.Label = family + " · " + spec.label
			} else {
				win.ID = normalizeID(b.BucketID)
				name := strings.TrimSpace(b.DisplayName)
				if name == "" {
					name = "Quota"
				}
				win.Label = family + " · " + name
			}
			if known && prefix != "" {
				// Other windows keep their bucket id, which is unique already.
				win.ID = prefix + "_" + win.ID
			}
			if t, err := time.Parse(time.RFC3339, strings.TrimSpace(b.ResetTime)); err == nil {
				// An untouched bucket reports a rolling full-window reset, not a real one.
				untouched := known && *b.RemainingFraction == 1 && b.Description == nil &&
					math.Abs(float64(t.Sub(requestedAt)-time.Duration(spec.secs)*time.Second)) <= float64(time.Minute)
				if !untouched {
					t = t.UTC()
					win.ResetsAt = &t
				}
			}
			if i, seen := byID[win.ID]; seen {
				if win.UsedPercent > out.Windows[i].UsedPercent {
					out.Windows[i] = win
				}
				continue
			}
			byID[win.ID] = len(out.Windows)
			out.Windows = append(out.Windows, win)
		}
	}
	for _, w := range out.Windows {
		if w.UsedPercent >= 100 {
			out.LimitReached = true
		}
	}
	sortWindows(out.Windows)
	return out, nil
}

// fetchAntigravityLimits asks each quota host in turn and returns the first
// answer with windows; errors are reported only when every host fails.
func fetchAntigravityLimits(ctx context.Context, cfg *config.Config, a *coreauth.Auth, token string) (*AccountLimits, error) {
	project := metaString(a, "project_id")
	payload := []byte("{}")
	if project != "" {
		var err error
		if payload, err = json.Marshal(map[string]string{"project": project}); err != nil {
			return nil, err
		}
	}
	client := helps.NewProxyAwareHTTPClient(ctx, cfg, a, limitsProbeTimeout)
	var firstErr error
	var empty *AccountLimits
	for _, url := range antigravitySummaryURLs {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(payload))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Accept", "application/json")
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("User-Agent", antigravityProbeUA)
		req.Header.Set("Authorization", "Bearer "+token)
		requestedAt := time.Now()
		body, err := doLimitsRequest(client, req)
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		out, err := parseAntigravitySummary(body, requestedAt)
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		if len(out.Windows) > 0 {
			return out, nil
		}
		empty = out
	}
	if empty != nil {
		return empty, nil
	}
	return nil, firstErr
}
