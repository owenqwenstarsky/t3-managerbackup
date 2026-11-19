package home

import (
	"context"
	"errors"
	"io"
	"net"
	"testing"
	"time"
)

func TestCertificateRequestCancelsWhileWaitingForResponse(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = listener.Close() }()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	claims := homeJWTClaims{IP: "127.0.0.1", Port: listener.Addr().(*net.TCPAddr).Port}
	result := make(chan error, 1)
	go func() {
		_, errRequest := requestClientCertificate(ctx, claims, nil)
		result <- errRequest
	}()
	peer, err := listener.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = peer.Close() }()
	if err := peer.SetReadDeadline(time.Now().Add(5 * time.Second)); err != nil {
		t.Fatal(err)
	}
	request := encodeRESPArray("CERTIFICATE", "REQUEST", "", "", "")
	if _, err := io.ReadFull(peer, make([]byte, len(request))); err != nil {
		t.Fatal(err)
	}
	cancel()
	select {
	case errRequest := <-result:
		if !errors.Is(errRequest, context.Canceled) {
			t.Fatalf("request error = %v, want context.Canceled", errRequest)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("request remained blocked after cancellation")
	}
}
