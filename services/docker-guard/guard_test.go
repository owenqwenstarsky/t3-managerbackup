package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type fixture struct {
	server       *httptest.Server
	guard        *guard
	mu           sync.Mutex
	forwarded    []string
	listQueries  []filters
	logger       bytes.Buffer
	archiveBytes int64
}

func newFixture(t *testing.T, custom http.HandlerFunc) *fixture {
	t.Helper()
	f := &fixture{}
	// Unix socket paths are limited to about 108 bytes, shorter than some CI temp paths.
	dir, err := os.MkdirTemp("", "dg-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	socket := filepath.Join(dir, "docker.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	upstream := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := versionPrefix.ReplaceAllString(r.URL.Path, "$1")
		if custom != nil && (strings.HasPrefix(path, "/exec/stream/") || strings.HasPrefix(path, "/exec/raw/")) && strings.HasSuffix(path, "/start") {
			custom(w, r)
			return
		}
		if strings.HasPrefix(path, "/containers/") && strings.HasSuffix(path, "/json") && path != "/containers/json" {
			id := strings.TrimSuffix(strings.TrimPrefix(path, "/containers/"), "/json")
			l := map[string]string{}
			switch id {
			case "env", "same":
				l = map[string]string{"t3m.env": "1", "t3m.name": "alice"}
			case "other":
				l = map[string]string{"t3m.env": "1", "t3m.name": "bob"}
			case "probe":
				l = map[string]string{"t3m.probe": "1"}
			case "gateway":
				l = map[string]string{"t3m.role": "gateway"}
			case "missing":
				w.WriteHeader(404)
				return
			}
			writeJSON(w, 200, map[string]any{"Config": map[string]any{"Labels": l}})
			return
		}
		if strings.HasPrefix(path, "/exec/") && strings.HasSuffix(path, "/json") {
			id := strings.Split(path, "/")[2]
			container := "env"
			if id == "foreign" {
				container = "foreign"
			}
			writeJSON(w, 200, map[string]string{"ContainerID": container})
			return
		}
		if (strings.HasPrefix(path, "/networks/") || strings.HasPrefix(path, "/volumes/")) && r.Method == "GET" {
			name := strings.Split(path, "/")[2]
			l := map[string]string{}
			if name == "owned" || name == "t3env-alice-net" {
				l = map[string]string{"t3m.env": "1", "t3m.name": "alice"}
			}
			writeJSON(w, 200, map[string]any{"Name": name, "Labels": l})
			return
		}
		if path == "/containers/json" {
			q, err := parseFilters(r.URL.Query().Get("filters"))
			if err != nil {
				t.Error(err)
			}
			f.mu.Lock()
			f.listQueries = append(f.listQueries, q)
			f.mu.Unlock()
			// Intentionally include foreign objects: guard also filters the response.
			writeJSON(w, 200, []map[string]any{{"Id": "env", "Labels": map[string]string{"t3m.env": "1"}}, {"Id": "probe", "Labels": map[string]string{"t3m.probe": "1"}}, {"Id": "gateway", "Labels": map[string]string{"t3m.role": "gateway"}}, {"Id": "foreign", "Labels": map[string]string{}}})
			return
		}
		if path == "/networks" {
			writeJSON(w, 200, []map[string]any{{"Name": "owned", "Labels": map[string]string{"t3m.env": "1"}}, {"Name": "t3-net"}, {"Name": "foreign"}})
			return
		}
		if strings.HasSuffix(path, "/archive") && r.Method == "PUT" {
			n, err := io.Copy(io.Discard, r.Body)
			if err != nil {
				t.Error(err)
			}
			f.mu.Lock()
			f.archiveBytes = n
			f.mu.Unlock()
		}
		f.mu.Lock()
		f.forwarded = append(f.forwarded, r.Method+" "+path)
		f.mu.Unlock()
		w.WriteHeader(200)
	}))
	upstream.Listener = listener
	upstream.Start()
	t.Cleanup(upstream.Close)
	f.guard = newGuard(socket, []string{"t3-net"}, log.New(&f.logger, "", 0))
	f.server = httptest.NewServer(f.guard)
	t.Cleanup(f.server.Close)
	t.Cleanup(f.guard.client.CloseIdleConnections)
	return f
}
func (f *fixture) request(t *testing.T, method, path, body string) (int, string) {
	t.Helper()
	req, err := http.NewRequest(method, f.server.URL+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	resp, err := f.server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp.StatusCode, string(data)
}
func TestPolicy(t *testing.T) {
	f := newFixture(t, nil)
	cases := []struct {
		method, path, body string
		status             int
	}{
		{"GET", "/healthz", "", 200}, {"GET", "/_ping", "", 200}, {"HEAD", "/v1.47/_ping", "", 200}, {"GET", "/v1.47/version", "", 200}, {"GET", "/info", "", 200}, {"GET", "/system/df", "", 200}, {"GET", "/images/registry.example/test:latest/json", "", 200},
		{"POST", "/images/create", "", 403}, {"GET", "/events", "", 403}, {"POST", "/build", "", 403}, {"POST", "/containers/prune", "", 403}, {"GET", "/containers/env/attach", "", 403},
		{"GET", "/v1.47/containers/env/json", "", 200}, {"POST", "/containers/env/start", "", 200}, {"POST", "/containers/probe/stop", "", 200}, {"DELETE", "/containers/env", "", 200}, {"GET", "/containers/foreign/logs", "", 403}, {"GET", "/containers/missing/json", "", 403},
		{"POST", "/containers/env/update", `{"Memory":1024,"NanoCpus":1000}`, 200}, {"POST", "/containers/env/update", `{"Privileged":true}`, 403}, {"POST", "/containers/env/update", `{"CgroupParent":"/"}`, 403},
		{"POST", "/containers/env/exec", `{"Cmd":["sh"],"Privileged":false}`, 200}, {"POST", "/containers/env/exec", `{"Privileged":true}`, 403}, {"POST", "/containers/env/exec", `{"privileged":true}`, 403},
		{"GET", "/exec/owned/json", "", 200}, {"POST", "/exec/owned/start", `{}`, 200}, {"POST", "/exec/owned/resize", "", 200}, {"POST", "/exec/foreign/start", `{}`, 403},
		{"POST", "/volumes/create", `{"Name":"t3env-alice-home","Labels":{"t3m.env":"1"}}`, 200}, {"POST", "/volumes/create", `{"Name":"evil","Labels":{"t3m.env":"1"}}`, 403},
		{"POST", "/volumes/create", `{"Name":"t3env-alice-home","Labels":{"t3m.env":"1"},"DriverOpts":{"device":"/","o":"bind","type":"none"}}`, 403},
		{"GET", "/volumes/owned", "", 200}, {"DELETE", "/volumes/foreign", "", 403},
		{"GET", "/networks/t3-net", "", 200}, {"DELETE", "/networks/t3-net", "", 403}, {"GET", "/networks/foreign", "", 403}, {"DELETE", "/networks/owned", "", 200},
		{"POST", "/networks/owned/connect", `{"Container":"gateway","EndpointConfig":{"Aliases":["t3m-gateway"]}}`, 200},
		{"POST", "/networks/owned/connect", `{"Container":"same"}`, 200}, {"POST", "/networks/owned/connect", `{"Container":"other"}`, 403}, {"POST", "/networks/owned/connect", `{"Container":"probe"}`, 403}, {"POST", "/networks/t3-net/connect", `{"Container":"gateway"}`, 403},
		{"POST", "/networks/t3-net/disconnect", `{"Container":"env"}`, 200}, {"POST", "/networks/t3-net/disconnect", `{"Container":"gateway"}`, 200}, {"POST", "/networks/t3-net/disconnect", `{"Container":"foreign"}`, 403},
		{"GET", "/containers/env/../foreign/json", "", 403},
	}
	for _, tc := range cases {
		t.Run(tc.method+tc.path+tc.body, func(t *testing.T) {
			status, body := f.request(t, tc.method, tc.path, tc.body)
			if status != tc.status {
				t.Fatalf("got %d %s, want %d", status, body, tc.status)
			}
			if status == 403 && !strings.Contains(body, `"message":"docker-guard: `) {
				t.Fatal(body)
			}
		})
	}
}
func TestContainerCreate(t *testing.T) {
	f := newFixture(t, nil)
	cases := []struct {
		name, hc string
		ok       bool
	}{
		{"empty", `{}`, true}, {"normal", `{"Binds":["t3env-alice-home:/home/dev:rw"],"NetworkMode":"t3env-alice-net","CapDrop":["ALL"],"CapAdd":["CHOWN","SETUID"],"SecurityOpt":["seccomp=builtin","apparmor=docker-default"],"Memory":1024,"Init":false}`, true},
		{"privileged", `{"Privileged":true}`, false}, {"case bypass", `{"privileged":true}`, false}, {"host bind", `{"Binds":["/etc:/etc"]}`, false}, {"relative bind", `{"Binds":["./data:/etc"]}`, false}, {"bad volume", `{"Binds":["foreign:/etc"]}`, false},
		{"mount", `{"Mounts":[{"Type":"volume","Source":"t3env-alice-home","Target":"/data"}]}`, true}, {"host mount", `{"Mounts":[{"Type":"bind","Source":"/","Target":"/data"}]}`, false}, {"mount driver", `{"Mounts":[{"Type":"volume","Source":"t3env-alice-home","Target":"/data","VolumeOptions":{"DriverConfig":{"Name":"local"}}}]}`, false},
		{"host net", `{"NetworkMode":"host"}`, false}, {"other net", `{"NetworkMode":"bridge"}`, false}, {"none net", `{"NetworkMode":"none"}`, true}, {"caps", `{"CapAdd":["SYS_ADMIN"]}`, false},
		{"devices", `{"Devices":[{"PathOnHost":"/dev/kvm"}]}`, false}, {"requests", `{"DeviceRequests":[{}]}`, false}, {"rules", `{"DeviceCgroupRules":["a"]}`, false},
		{"pid", `{"PidMode":"host"}`, false}, {"ipc", `{"IpcMode":"container:abc"}`, false}, {"uts", `{"UTSMode":"host"}`, false}, {"userns", `{"UsernsMode":"host"}`, false}, {"cgroupns", `{"CgroupnsMode":"host"}`, false},
		{"seccomp", `{"SecurityOpt":["seccomp=unconfined"]}`, false}, {"selinux", `{"SecurityOpt":["label:disable"]}`, false}, {"systempaths", `{"SecurityOpt":["systempaths=unconfined"]}`, false}, {"seccomp profile", `{"SecurityOpt":["seccomp={\"defaultAction\":\"SCMP_ACT_ALLOW\"}"]}`, false}, {"apparmor profile", `{"SecurityOpt":["apparmor=lenient-host-profile"]}`, false},
		{"sysctl", `{"Sysctls":{"net.ipv4.ip_forward":"1"}}`, false}, {"volumesfrom", `{"VolumesFrom":["foreign"]}`, false}, {"links", `{"Links":["db"]}`, false}, {"runtime", `{"Runtime":"runc"}`, false}, {"ports", `{"PortBindings":{"80/tcp":[{"HostPort":"80"}]}}`, false}, {"publishall", `{"PublishAllPorts":true}`, false}, {"extra hosts", `{"ExtraHosts":["example:1.2.3.4"]}`, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			body := `{"Image":"env","Labels":{"t3m.env":"1","t3m.name":"alice"},"HostConfig":` + tc.hc + `}`
			status, response := f.request(t, "POST", "/v1.47/containers/create", body)
			want := 403
			if tc.ok {
				want = 200
			}
			if status != want {
				t.Fatalf("%d %s want %d", status, response, want)
			}
		})
	}
	for _, body := range []string{`{}`, `{"Labels":{"t3m.env":"1"}}`, `{"Labels":{"t3m.env":"1","t3m.name":"alice","t3m.role":"gateway"}}`, `{"Labels":{"t3m.probe":"1"},"NetworkingConfig":{"EndpointsConfig":{"host":{}}}}`, `{"Labels":{"t3m.probe":"1"},"hostconfig":{"Privileged":true}}`, `{"Labels":{"t3m.probe":"1"},"HostConfig":{"Privileged":true},"HostConfig":{}}`} {
		if status, _ := f.request(t, "POST", "/containers/create", body); status != 403 {
			t.Fatalf("accepted %s", body)
		}
	}
	if status, body := f.request(t, "POST", "/containers/create?name=t3env-alice", `{"name":"t3env-alice","Image":"env","Labels":{"t3m.env":"1","t3m.name":"alice"}}`); status != 200 {
		t.Fatalf("dockerode-style create with name in body: %d %s", status, body)
	}
	if status, body := f.request(t, "POST", "/containers/create", `{"Image":"env","NetworkDisabled":true,"Labels":{"t3m.probe":"1"}}`); status != 200 {
		t.Fatalf("probe: %d %s", status, body)
	}
}
func TestNetworkCreate(t *testing.T) {
	f := newFixture(t, nil)
	for _, tc := range []struct {
		extra string
		ok    bool
	}{{``, true}, {`,"IPAM":{"Config":[{"Subnet":"10.231.0.0/28"}]},"Options":{"com.docker.network.bridge.enable_icc":"true"}`, true}, {`,"Options":{"com.docker.network.bridge.name":"eth0"}`, false}, {`,"Attachable":true`, false}, {`,"IPAM":{"Driver":"plugin"}`, false}, {`,"ConfigFrom":{"Network":"host"}`, false}} {
		body := `{"Name":"t3env-alice-net","Driver":"bridge","Labels":{"t3m.env":"1","t3m.name":"alice"}` + tc.extra + `}`
		status, response := f.request(t, "POST", "/networks/create", body)
		want := 403
		if tc.ok {
			want = 200
		}
		if status != want {
			t.Fatalf("%s: %d %s", body, status, response)
		}
	}
}
func TestLists(t *testing.T) {
	f := newFixture(t, nil)
	status, body := f.request(t, "GET", `/v1.47/containers/json?all=1&filters=%7B%22label%22:%5B%22t3m.env%3D1%22,%22t3m.name%3Dalice%22%5D,%22status%22:%5B%22running%22%5D%7D`, "")
	if status != 200 || strings.Contains(body, "foreign") || !strings.Contains(body, `"gateway"`) {
		t.Fatalf("%d %s", status, body)
	}
	f.mu.Lock()
	queries := append([]filters{}, f.listQueries...)
	f.mu.Unlock()
	if len(queries) != 3 {
		t.Fatalf("queries: %v", queries)
	}
	for i, q := range queries {
		labels := strings.Join(q["label"], ",")
		required := []string{"t3m.env=1", "t3m.probe=1", "t3m.role=gateway"}[i]
		if !strings.Contains(labels, required) || !strings.Contains(labels, "t3m.name=alice") || len(q["status"]) != 1 {
			t.Fatal(q)
		}
	}
	status, body = f.request(t, "GET", "/networks", "")
	if status != 200 || strings.Contains(body, "foreign") || !strings.Contains(body, "t3-net") || !strings.Contains(body, "owned") {
		t.Fatalf("%d %s", status, body)
	}
	for _, path := range []string{"/containers/json?filters=bad", "/networks?filters=bad"} {
		if status, _ := f.request(t, "GET", path, ""); status != 403 {
			t.Fatal(status)
		}
	}
}
func TestBodyLimitAndArchive(t *testing.T) {
	f := newFixture(t, nil)
	body := `{"Labels":{"t3m.probe":"1"},"Image":"` + strings.Repeat("x", maxJSON) + `"}`
	if status, _ := f.request(t, "POST", "/containers/create", body); status != 403 {
		t.Fatal(status)
	}
	// Chunked archive bodies are never buffered or subject to the JSON limit.
	reader, writer := io.Pipe()
	done := make(chan error, 1)
	go func() {
		_, err := io.Copy(writer, io.LimitReader(repeatingReader{}, 3*maxJSON))
		_ = writer.CloseWithError(err)
		done <- err
	}()
	req, _ := http.NewRequest("PUT", f.server.URL+"/containers/env/archive?path=/home/dev", reader)
	resp, err := f.server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatal(resp.StatusCode)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	n := f.archiveBytes
	f.mu.Unlock()
	if n != 3*maxJSON {
		t.Fatal(n)
	}
}

type repeatingReader struct{}

func (repeatingReader) Read(p []byte) (int, error) {
	for i := range p {
		p[i] = 'x'
	}
	return len(p), nil
}

func TestExecUpgradeBidirectional(t *testing.T) {
	f := newFixture(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		conn, rw, err := w.(http.Hijacker).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		defer conn.Close()
		_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
		_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\nready\n")
		_ = rw.Flush()
		line, err := rw.ReadString('\n')
		if err != nil {
			t.Error(err)
			return
		}
		_, _ = rw.WriteString("echo:" + line)
		_ = rw.Flush()
	})
	conn, err := net.Dial("tcp", strings.TrimPrefix(f.server.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	_, _ = fmt.Fprintf(conn, "POST /v1.47/exec/stream/start HTTP/1.1\r\nHost: guard\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: 2\r\n\r\n{}")
	rw := bufio.NewReader(conn)
	resp, err := http.ReadResponse(rw, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != 101 {
		t.Fatal(resp.StatusCode)
	}
	line, err := rw.ReadString('\n')
	if err != nil || line != "ready\n" {
		t.Fatalf("%q %v", line, err)
	}
	_, _ = io.WriteString(conn, "stdin\n")
	line, err = rw.ReadString('\n')
	if err != nil || line != "echo:stdin\n" {
		t.Fatalf("%q %v", line, err)
	}
}
func TestExecRawStreamFlush(t *testing.T) {
	release := make(chan struct{})
	defer close(release)
	f := newFixture(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/vnd.docker.raw-stream")
		_, _ = io.WriteString(w, "first")
		w.(http.Flusher).Flush()
		<-release
		_, _ = io.WriteString(w, "last")
	})
	client := &http.Client{Timeout: 3 * time.Second}
	resp, err := client.Post(f.server.URL+"/exec/raw/start", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	first := make([]byte, 5)
	if _, err := io.ReadFull(resp.Body, first); err != nil {
		t.Fatal(err)
	}
	if string(first) != "first" {
		t.Fatal(string(first))
	}
}
func TestDeniedLogsOmitSecrets(t *testing.T) {
	f := newFixture(t, nil)
	_, _ = f.request(t, "POST", "/build?token=secret-query", `{"secret":"secret-body"}`)
	if output := f.logger.String(); !strings.Contains(output, "denied") || strings.Contains(output, "secret-") {
		t.Fatal(output)
	}
}
func TestFilterLegacyEncoding(t *testing.T) {
	f, err := parseFilters(`{"label":{"t3m.env=1":true,"unused":false}}`)
	if err != nil || len(f["label"]) != 1 {
		t.Fatalf("%v %v", f, err)
	}
}
func TestHealthcheck(t *testing.T) {
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/healthz" {
			t.Error(r.URL.Path)
		}
		w.WriteHeader(200)
	}))
	defer s.Close()
	if err := healthcheck(strings.TrimPrefix(s.URL, "http://")); err != nil {
		t.Fatal(err)
	}
}
func TestJSONError(t *testing.T) {
	f := newFixture(t, nil)
	status, body := f.request(t, "POST", "/containers/create", `null`)
	var message map[string]string
	if status != 403 || json.Unmarshal([]byte(body), &message) != nil || !strings.HasPrefix(message["message"], "docker-guard: ") {
		t.Fatalf("%d %s", status, body)
	}
}

func TestExecRawStreamBidirectional(t *testing.T) {
	f := newFixture(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		conn, rw, err := w.(http.Hijacker).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		defer conn.Close()
		_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
		_, _ = rw.WriteString("HTTP/1.1 200 OK\r\nContent-Type: application/vnd.docker.raw-stream\r\n\r\nready\n")
		_ = rw.Flush()
		input, err := io.ReadAll(rw)
		if err != nil {
			t.Error(err)
			return
		}
		_, _ = rw.WriteString("echo:" + string(input))
		_ = rw.Flush()
	})
	conn, err := net.Dial("tcp", strings.TrimPrefix(f.server.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	// Send stdin early as well, exercising the HTTP server's buffered reader.
	_, _ = fmt.Fprintf(conn, "POST /exec/raw/start HTTP/1.1\r\nHost: guard\r\nContent-Length: 2\r\n\r\n{}stdin\n")
	reader := bufio.NewReader(conn)
	response, err := http.ReadResponse(reader, nil)
	if err != nil {
		t.Fatal(err)
	}
	if response.StatusCode != 200 {
		t.Fatal(response.StatusCode)
	}
	line, err := reader.ReadString('\n')
	if err != nil || line != "ready\n" {
		t.Fatalf("%q %v", line, err)
	}
	if err := conn.(*net.TCPConn).CloseWrite(); err != nil {
		t.Fatal(err)
	}
	rest, err := io.ReadAll(reader)
	if err != nil || string(rest) != "echo:stdin\n" {
		t.Fatalf("%q %v", rest, err)
	}
}
