package auth

import (
	"html"
	"net/url"
)

// EscapeOAuthPlatformURL returns an HTTP(S) URL safe for a quoted HTML attribute.
func EscapeOAuthPlatformURL(raw, fallback string) string {
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Hostname() == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		raw = fallback
	}
	return html.EscapeString(raw)
}
