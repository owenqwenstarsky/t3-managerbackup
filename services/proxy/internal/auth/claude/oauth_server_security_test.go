package claude

import (
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func TestOAuthSuccessEscapesPlatformLinks(t *testing.T) {
	for _, tc := range []struct {
		name        string
		platformURL string
		want        string
	}{
		{"http link", `https://example.test/?first="value"&second=two`, `https://example.test/?first=&#34;value&#34;&amp;second=two`},
		{"unsupported scheme", "urn:example:platform", "https://console.anthropic.com/"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := NewOAuthServer(0)
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, "/success?setup_required=true&platform_url="+url.QueryEscape(tc.platformURL), nil)
			server.handleSuccess(rec, req)
			if rec.Code != http.StatusOK {
				t.Fatalf("status = %d, want 200", rec.Code)
			}
			if count := strings.Count(rec.Body.String(), `href="`+tc.want+`"`); count != 2 {
				t.Fatalf("found %d safe platform links, want 2", count)
			}
		})
	}
}

func TestOAuthServerBindsLoopbackBeforeReturning(t *testing.T) {
	server := NewOAuthServer(0)
	if err := server.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := server.Stop(t.Context()); err != nil {
			t.Error(err)
		}
	}()
	host, port, err := net.SplitHostPort(server.server.Addr)
	if err != nil || host != "127.0.0.1" || port == "0" {
		t.Fatalf("callback address = %q, want bound loopback address", server.server.Addr)
	}
	conn, err := (&net.Dialer{}).DialContext(t.Context(), "tcp", server.server.Addr)
	if err != nil {
		t.Fatalf("callback listener not reachable at %s: %v", server.server.Addr, err)
	}
	if err := conn.Close(); err != nil {
		t.Error(err)
	}
}
