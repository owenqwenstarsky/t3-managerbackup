package management

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/config"
)

// Getters and GetConfig must read under h.mu while Put handlers mutate the
// config in place; run with -race.
func TestConfigGettersDoNotRaceWithPuts(t *testing.T) {
	gin.SetMode(gin.TestMode)
	path := filepath.Join(t.TempDir(), "config.yaml")
	if err := os.WriteFile(path, []byte("debug: false\napi-keys:\n  - one\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := config.LoadConfig(path)
	if err != nil {
		t.Fatal(err)
	}
	h := &Handler{cfg: cfg, configFilePath: path}
	router := gin.New()
	router.GET("/debug", h.GetDebug)
	router.PUT("/debug", h.PutDebug)
	router.GET("/api-keys", h.GetAPIKeys)
	router.PUT("/api-keys", h.PutAPIKeys)
	router.GET("/config", h.GetConfig)
	router.PUT("/proxy-url", h.PutProxyURL)
	router.GET("/proxy-url", h.GetProxyURL)

	serve := func(method, url, body string) {
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(method, url, strings.NewReader(body)))
		if rec.Code != http.StatusOK {
			t.Errorf("%s %s: status %d: %s", method, url, rec.Code, rec.Body.String())
		}
	}
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(2)
		go func() {
			defer wg.Done()
			serve(http.MethodPut, "/debug", `{"value":true}`)
			serve(http.MethodPut, "/api-keys", `["a","b","c"]`)
			serve(http.MethodPut, "/proxy-url", `{"value":"http://127.0.0.1:9"}`)
		}()
		go func() {
			defer wg.Done()
			serve(http.MethodGet, "/debug", "")
			serve(http.MethodGet, "/api-keys", "")
			serve(http.MethodGet, "/config", "")
			serve(http.MethodGet, "/proxy-url", "")
		}()
	}
	wg.Wait()
}
