package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"regexp"
	"strings"
	"time"
)

const maxJSON = 1 << 20

var versionPrefix = regexp.MustCompile(`^/v[0-9]+\.[0-9]+(/.*)$`)
var volumeName = regexp.MustCompile(`^t3env-[a-zA-Z0-9][a-zA-Z0-9_.-]*$`)
var networkName = regexp.MustCompile(`^t3env-[a-zA-Z0-9][a-zA-Z0-9_.-]*-net$`)

type object map[string]json.RawMessage

type guard struct {
	socket  string
	client  *http.Client
	proxy   *httputil.ReverseProxy
	visible map[string]bool
	logger  *log.Logger
}

func newGuard(socket string, visible []string, logger *log.Logger) *guard {
	transport := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", socket)
	}, ResponseHeaderTimeout: 30 * time.Second, MaxIdleConns: 32, IdleConnTimeout: 90 * time.Second}
	g := &guard{socket: socket, client: &http.Client{Transport: transport, CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }}, visible: map[string]bool{}, logger: logger}
	for _, name := range visible {
		if name = strings.TrimSpace(name); name != "" {
			g.visible[name] = true
		}
	}
	g.proxy = &httputil.ReverseProxy{Rewrite: func(pr *httputil.ProxyRequest) { pr.SetURL(&url.URL{Scheme: "http", Host: "docker"}) }, Transport: transport, FlushInterval: -1, ErrorLog: logger,
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			writeJSON(w, http.StatusBadGateway, map[string]string{"message": "docker-guard: upstream unavailable"})
		}}
	return g
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
func (g *guard) deny(w http.ResponseWriter, r *http.Request, reason string) {
	// No query strings, bodies or headers: these can contain credentials.
	g.logger.Printf("denied method=%q path=%q reason=%q", r.Method, r.URL.Path, reason)
	writeJSON(w, http.StatusForbidden, map[string]string{"message": "docker-guard: " + reason})
}
func (g *guard) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/healthz" && (r.Method == "GET" || r.Method == "HEAD") {
		w.WriteHeader(http.StatusOK)
		return
	}
	path := r.URL.Path
	if m := versionPrefix.FindStringSubmatch(path); m != nil {
		path = m[1]
	}
	// Reject ambiguous paths rather than allowing a router or upstream to normalize them differently.
	if strings.Contains(path, "//") || strings.Contains(path, "\\") {
		g.deny(w, r, "invalid path")
		return
	}
	for _, p := range strings.Split(path, "/") {
		if p == "." || p == ".." {
			g.deny(w, r, "invalid path")
			return
		}
	}
	if path == "/containers/json" && r.Method == "GET" {
		g.containerList(w, r)
		return
	}
	if path == "/networks" && r.Method == "GET" {
		g.networkList(w, r)
		return
	}
	if err := g.authorize(r, path); err != nil {
		g.deny(w, r, err.Error())
		return
	}

	if strings.HasPrefix(path, "/exec/") && strings.HasSuffix(path, "/start") && r.Method == "POST" && r.Header.Get("Upgrade") == "" {
		g.execStream(w, r)
		return
	}
	g.proxy.ServeHTTP(w, r)
}

func (g *guard) inspect(r *http.Request, path string) (object, error) {
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", "http://docker"+path, nil)
	if err != nil {
		return nil, errors.New("object inspection failed")
	}
	resp, err := g.client.Do(req)
	if err != nil {
		return nil, errors.New("object inspection failed")
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, errors.New("object inspection failed")
	}
	// Inspect output can include a large environment; still bound upstream memory use.
	data, err := io.ReadAll(io.LimitReader(resp.Body, 8*maxJSON+1))
	if err != nil || len(data) > 8*maxJSON {
		return nil, errors.New("object inspection failed")
	}
	var result object
	if json.Unmarshal(data, &result) != nil || result == nil {
		return nil, errors.New("object inspection failed")
	}
	return result, nil
}
func labels(o object) map[string]string {
	var l map[string]string
	_ = json.Unmarshal(o["Labels"], &l)
	return l
}
func containerLabels(o object) map[string]string {
	var config object
	_ = json.Unmarshal(o["Config"], &config)
	return labels(config)
}
func managed(l map[string]string) bool        { return l["t3m.env"] == "1" || l["t3m.probe"] == "1" }
func stringField(o object, key string) string { var s string; _ = json.Unmarshal(o[key], &s); return s }
func (g *guard) container(r *http.Request, id string) (map[string]string, error) {
	o, err := g.inspect(r, "/containers/"+url.PathEscape(id)+"/json")
	if err != nil {
		return nil, err
	}
	return containerLabels(o), nil
}
func (g *guard) managedContainer(r *http.Request, id string) error {
	l, err := g.container(r, id)
	if err != nil {
		return err
	}
	if !managed(l) {
		return errors.New("container is not managed")
	}
	return nil
}

func (g *guard) authorize(r *http.Request, path string) error {
	method := r.Method
	if (method == "GET" && (path == "/_ping" || path == "/version" || path == "/info" || path == "/system/df")) || (method == "HEAD" && path == "/_ping") {
		return nil
	}
	if method == "GET" && strings.HasPrefix(path, "/images/") && strings.HasSuffix(path, "/json") && len(path) > len("/images//json") {
		return nil
	}
	if method == "POST" && path == "/containers/create" {
		o, err := readObject(r)
		if err != nil {
			return err
		}
		return validateCreate(o)
	}
	parts := strings.Split(strings.TrimPrefix(path, "/"), "/")
	if len(parts) >= 2 && parts[0] == "containers" && parts[1] != "" {
		action := ""
		if len(parts) == 3 {
			action = parts[2]
		} else if len(parts) != 2 {
			return errors.New("endpoint is not allowed")
		}
		allowed := map[string]string{"json": "GET", "start": "POST", "stop": "POST", "restart": "POST", "kill": "POST", "rename": "POST", "update": "POST", "logs": "GET", "stats": "GET", "exec": "POST", "wait": "POST", "resize": "POST", "": "DELETE"}
		if action == "archive" {
			if method != "GET" && method != "HEAD" && method != "PUT" {
				return errors.New("method is not allowed")
			}
		} else if allowed[action] != method {
			return errors.New("endpoint is not allowed")
		}
		if err := g.managedContainer(r, parts[1]); err != nil {
			return err
		}
		if action == "update" {
			o, err := readObject(r)
			if err != nil {
				return err
			}
			return onlyKeys(o, resourceFields)
		}
		if action == "exec" {
			o, err := readObject(r)
			if err != nil {
				return err
			}
			if err = onlyKeys(o, "AttachStdin AttachStdout AttachStderr DetachKeys Tty Env Cmd Privileged User WorkingDir ConsoleSize"); err != nil {
				return err
			}
			return falseField(o, "Privileged")
		}
		return nil
	}
	if len(parts) == 3 && parts[0] == "exec" && parts[1] != "" && ((parts[2] == "start" && method == "POST") || (parts[2] == "json" && method == "GET") || (parts[2] == "resize" && method == "POST")) {
		o, err := g.inspect(r, "/exec/"+url.PathEscape(parts[1])+"/json")
		if err != nil {
			return err
		}
		id := stringField(o, "ContainerID")
		if id == "" {
			return errors.New("exec has no container")
		}
		return g.managedContainer(r, id)
	}
	if path == "/volumes/create" && method == "POST" {
		o, err := readObject(r)
		if err != nil {
			return err
		}
		return validateVolume(o)
	}
	if len(parts) == 2 && parts[0] == "volumes" && parts[1] != "" && (method == "GET" || method == "DELETE") {
		o, err := g.inspect(r, "/volumes/"+url.PathEscape(parts[1]))
		if err != nil {
			return err
		}
		if labels(o)["t3m.env"] != "1" {
			return errors.New("volume is not managed")
		}
		return nil
	}
	if path == "/networks/create" && method == "POST" {
		o, err := readObject(r)
		if err != nil {
			return err
		}
		return validateNetwork(o)
	}
	if len(parts) >= 2 && parts[0] == "networks" && parts[1] != "" {
		if len(parts) == 2 && (method == "GET" || method == "DELETE") {
			o, err := g.inspect(r, "/networks/"+url.PathEscape(parts[1]))
			if err != nil {
				return err
			}
			if labels(o)["t3m.env"] == "1" || (method == "GET" && g.visible[stringField(o, "Name")]) {
				return nil
			}
			return errors.New("network is not managed")
		}
		if len(parts) == 3 && method == "POST" && (parts[2] == "connect" || parts[2] == "disconnect") {
			o, err := readObject(r)
			if err != nil {
				return err
			}
			keys := "Container Force"
			if parts[2] == "connect" {
				keys = "Container EndpointConfig"
			}
			if err = onlyKeys(o, keys); err != nil {
				return err
			}
			id := stringField(o, "Container")
			if id == "" {
				return errors.New("container is required")
			}
			cl, err := g.container(r, id)
			if err != nil {
				return err
			}
			if parts[2] == "disconnect" {
				if cl["t3m.env"] == "1" || cl["t3m.role"] == "gateway" {
					return nil
				}
				return errors.New("container cannot be disconnected")
			}
			network, err := g.inspect(r, "/networks/"+url.PathEscape(parts[1]))
			if err != nil {
				return err
			}
			nl := labels(network)
			if nl["t3m.env"] != "1" {
				return errors.New("network is not managed")
			}
			if cl["t3m.role"] == "gateway" || (cl["t3m.env"] == "1" && cl["t3m.name"] != "" && cl["t3m.name"] == nl["t3m.name"]) {
				return nil
			}
			return errors.New("container does not belong to network")
		}
	}
	return errors.New("endpoint is not allowed")
}

func readObject(r *http.Request) (object, error) {
	data, err := io.ReadAll(io.LimitReader(r.Body, maxJSON+1))
	if err != nil || len(data) > maxJSON {
		return nil, errors.New("JSON body exceeds limit or cannot be read")
	}
	if !json.Valid(data) {
		return nil, errors.New("invalid JSON")
	}
	if err := uniqueJSON(data); err != nil {
		return nil, err
	}
	var o object
	if json.Unmarshal(data, &o) != nil || o == nil {
		return nil, errors.New("invalid JSON object")
	}
	r.Body = io.NopCloser(bytes.NewReader(data))
	r.ContentLength = int64(len(data))
	r.TransferEncoding = nil
	return o, nil
}
func onlyKeys(o object, allowed string) error {
	set := map[string]bool{}
	for _, key := range strings.Fields(allowed) {
		set[key] = true
	}
	for key := range o {
		if !set[key] {
			return errors.New("unknown or incorrectly cased field is not allowed")
		}
	}
	return nil
}
func falseField(o object, key string) error {
	if raw, ok := o[key]; ok {
		var value bool
		if json.Unmarshal(raw, &value) != nil || value {
			return fmt.Errorf("%s must be false", key)
		}
	}
	return nil
}
func emptyField(o object, key string) error {
	raw, ok := o[key]
	if !ok || string(raw) == "null" {
		return nil
	}
	var v any
	if json.Unmarshal(raw, &v) != nil {
		return fmt.Errorf("invalid %s", key)
	}
	switch t := v.(type) {
	case []any:
		if len(t) == 0 {
			return nil
		}
	case map[string]any:
		if len(t) == 0 {
			return nil
		}
	case string:
		if t == "" {
			return nil
		}
	}
	return fmt.Errorf("%s must be empty", key)
}

// Docker decodes into structs, which merge repeated objects. Reject duplicates
// instead of checking only the last map value and forwarding an earlier escape.
func uniqueJSON(data []byte) error {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	var value func() error
	value = func() error {
		token, err := decoder.Token()
		if err != nil {
			return err
		}
		delimiter, ok := token.(json.Delim)
		if !ok {
			return nil
		}
		switch delimiter {
		case '{':
			seen := map[string]bool{}
			for decoder.More() {
				token, err := decoder.Token()
				if err != nil {
					return err
				}
				key, ok := token.(string)
				if !ok || seen[key] {
					return errors.New("duplicate JSON field")
				}
				seen[key] = true
				if err := value(); err != nil {
					return err
				}
			}
		case '[':
			for decoder.More() {
				if err := value(); err != nil {
					return err
				}
			}
		default:
			return errors.New("invalid JSON")
		}
		_, err = decoder.Token()
		return err
	}
	if err := value(); err != nil {
		return errors.New("invalid or duplicate JSON fields")
	}
	if _, err := decoder.Token(); err != io.EOF {
		return errors.New("invalid JSON")
	}
	return nil
}
