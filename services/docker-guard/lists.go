package main

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
)

type filters map[string][]string

func parseFilters(raw string) (filters, error) {
	result := filters{}
	if raw == "" {
		return result, nil
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal([]byte(raw), &fields) != nil || fields == nil {
		return nil, errors.New("invalid filters")
	}
	for key, raw := range fields {
		var values []string
		if json.Unmarshal(raw, &values) != nil {
			// Older Docker clients encode sets as {"value":true}.
			var set map[string]bool
			if json.Unmarshal(raw, &set) != nil || set == nil {
				return nil, errors.New("invalid filters")
			}
			for value, enabled := range set {
				if enabled {
					values = append(values, value)
				}
			}
		}
		result[key] = values
	}
	return result, nil
}
func (g *guard) fetchList(r *http.Request, query url.Values) ([]object, int, error) {
	target := &url.URL{Scheme: "http", Host: "docker", Path: r.URL.Path, RawQuery: query.Encode()}
	req, err := http.NewRequestWithContext(r.Context(), "GET", target.String(), nil)
	if err != nil {
		return nil, 0, err
	}
	resp, err := g.client.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, resp.StatusCode, errors.New("list failed")
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 32*maxJSON+1))
	if err != nil || len(data) > 32*maxJSON {
		return nil, 0, errors.New("list exceeds limit")
	}
	var result []object
	if json.Unmarshal(data, &result) != nil {
		return nil, 0, errors.New("invalid list")
	}
	return result, 200, nil
}
func (g *guard) listError(w http.ResponseWriter, status int) {
	if status < 400 || status > 599 {
		status = http.StatusBadGateway
	}
	writeJSON(w, status, map[string]string{"message": "docker-guard: upstream list failed"})
}
func (g *guard) containerList(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	f, err := parseFilters(query.Get("filters"))
	if err != nil {
		g.deny(w, r, err.Error())
		return
	}
	original := append([]string{}, f["label"]...)
	result := []object{}
	seen := map[string]bool{}
	// Docker ANDs label predicates. Preserve all caller predicates on both branches.
	// The gateway branch lets the dashboard find mcp-hub to attach to environment
	// networks; it exposes only that container's list entry.
	for _, label := range []string{"t3m.env=1", "t3m.probe=1", "t3m.role=gateway"} {
		f["label"] = append(append([]string{}, original...), label)
		encoded, _ := json.Marshal(f)
		query.Set("filters", string(encoded))
		items, status, err := g.fetchList(r, query)
		if err != nil {
			g.listError(w, status)
			return
		}
		for _, item := range items {
			id := stringField(item, "Id")
			l := labels(item)
			if (managed(l) || l["t3m.role"] == "gateway") && !seen[id] {
				seen[id] = true
				result = append(result, item)
			}
		}
	}
	writeJSON(w, http.StatusOK, result)
}
func (g *guard) networkList(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	if _, err := parseFilters(query.Get("filters")); err != nil {
		g.deny(w, r, err.Error())
		return
	}
	// A daemon-side ownership filter would hide the legacy migration networks.
	// Keep caller name/label filters intact, then narrow the response ourselves.
	items, status, err := g.fetchList(r, query)
	if err != nil {
		g.listError(w, status)
		return
	}
	result := []object{}
	for _, item := range items {
		if labels(item)["t3m.env"] == "1" || g.visible[stringField(item, "Name")] {
			result = append(result, item)
		}
	}
	writeJSON(w, http.StatusOK, result)
}
