package t3ext

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	sdkaccess "github.com/router-for-me/CLIProxyAPI/v8/sdk/access"
)

func TestLimitProviderBlocksUntilExpiry(t *testing.T) {
	now := time.Date(2026, 11, 18, 12, 0, 0, 0, time.UTC)
	list := NewBlockList(func() time.Time { return now })
	p := limitProvider{blocks: list}
	until := now.Add(time.Hour).UnixMilli()
	list.Set([]Block{{Key: Fingerprint("t3m-alice-1"), Message: "limit reached (weekly)", Until: &until}})

	req := func(set func(r *http.Request)) *http.Request {
		r := httptest.NewRequest(http.MethodPost, "/v1/messages", nil)
		set(r)
		return r
	}
	_, err := p.Authenticate(context.Background(), req(func(r *http.Request) { r.Header.Set("Authorization", "Bearer t3m-alice-1") }))
	if err == nil || err.StatusCode != http.StatusTooManyRequests || err.Message != "limit reached (weekly)" {
		t.Fatalf("blocked bearer key: got %+v", err)
	}
	if _, err = p.Authenticate(context.Background(), req(func(r *http.Request) { r.Header.Set("X-Api-Key", "t3m-alice-1") })); err == nil || err.Code != sdkaccess.AuthErrorCodeDenied {
		t.Fatalf("blocked x-api-key: got %+v", err)
	}
	if _, err = p.Authenticate(context.Background(), req(func(r *http.Request) { r.Header.Set("Authorization", "Bearer t3m-bob-1") })); !sdkaccess.IsAuthErrorCode(err, sdkaccess.AuthErrorCodeNotHandled) {
		t.Fatalf("other key should fall through: got %+v", err)
	}
	if _, err = p.Authenticate(context.Background(), req(func(*http.Request) {})); !sdkaccess.IsAuthErrorCode(err, sdkaccess.AuthErrorCodeNotHandled) {
		t.Fatalf("no key should fall through: got %+v", err)
	}

	// The block lifts itself at its time.
	now = now.Add(time.Hour)
	if _, err = p.Authenticate(context.Background(), req(func(r *http.Request) { r.Header.Set("Authorization", "Bearer t3m-alice-1") })); !sdkaccess.IsAuthErrorCode(err, sdkaccess.AuthErrorCodeNotHandled) {
		t.Fatalf("expired block should fall through: got %+v", err)
	}
	if len(list.List()) != 0 {
		t.Fatalf("expired block still listed")
	}
}

func TestBlockListDropsBadEntriesAndKeepsIndefinite(t *testing.T) {
	now := time.Now()
	list := NewBlockList(func() time.Time { return now })
	past := now.Add(-time.Minute).UnixMilli()
	kept := list.Set([]Block{
		{Key: "short", Message: "x"},
		{Key: Fingerprint("a"), Message: "expired", Until: &past},
		{Key: Fingerprint("b"), Message: "disabled"},
	})
	if len(kept) != 1 || kept[0].Message != "disabled" {
		t.Fatalf("kept %+v", kept)
	}
	if _, ok := list.Active(Fingerprint("b")); !ok {
		t.Fatal("indefinite block not active")
	}
}

func TestFeedListsEventsInWriteOrder(t *testing.T) {
	s := newTestStore(t, base.Add(time.Hour))
	if head := s.FeedHead(); head != 0 {
		t.Fatalf("empty head = %d", head)
	}
	// A long request (started earlier) is written after a short, newer one.
	mustRecord(t, s, Event{TS: base.Add(30 * time.Minute).UnixMilli(), ID: "short", Key: "aaaaaaaaaaaaaaaa", Total: 1})
	head := s.FeedHead()
	mustRecord(t, s, Event{TS: base.Add(10 * time.Minute).UnixMilli(), ID: "long", Key: "aaaaaaaaaaaaaaaa", Total: 2})
	mustRecord(t, s, Event{TS: base.Add(40 * time.Minute).UnixMilli(), ID: "later", Key: "bbbbbbbbbbbbbbbb", Total: 3})

	res, err := s.Feed(head, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Events) != 2 || res.Events[0].ID != "long" || res.Events[1].ID != "later" || res.More {
		t.Fatalf("feed after head: %+v", res)
	}
	page, _ := s.Feed(0, 2)
	if len(page.Events) != 2 || !page.More || page.Events[0].ID != "short" {
		t.Fatalf("first page: %+v", page)
	}
	rest, _ := s.Feed(page.Next, 2)
	if len(rest.Events) != 1 || rest.Events[0].ID != "later" || rest.More {
		t.Fatalf("second page: %+v", rest)
	}
	empty, _ := s.Feed(rest.Next, 10)
	if len(empty.Events) != 0 || empty.Next != rest.Next {
		t.Fatalf("caught up: %+v", empty)
	}
}

func TestBlocksPersist(t *testing.T) {
	dir := t.TempDir()
	s, err := OpenStore(dir, Retention{})
	if err != nil {
		t.Fatal(err)
	}
	until := time.Now().Add(time.Hour).UnixMilli()
	if err = s.SaveBlocks([]Block{{Key: Fingerprint("k"), Message: "m", Until: &until}}); err != nil {
		t.Fatal(err)
	}
	_ = s.Close()
	s, err = OpenStore(dir, Retention{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = s.Close() }()
	list, err := s.LoadBlocks()
	if err != nil || len(list) != 1 || *list[0].Until != until {
		t.Fatalf("reloaded %+v %v", list, err)
	}
}
