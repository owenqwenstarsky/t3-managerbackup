package main

import (
	"bufio"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

// Older Docker clients request a raw connection without Connection: Upgrade.
// ReverseProxy's upgrade handling only recognizes 101. An unframed 200 response
// needs the same handoff, preserving bytes already buffered on both sides.
func (g *guard) execStream(w http.ResponseWriter, r *http.Request) {
	upstream, err := (&net.Dialer{}).DialContext(r.Context(), "unix", g.socket)
	if err != nil {
		g.proxy.ErrorHandler(w, r, err)
		return
	}
	defer upstream.Close()
	done := make(chan struct{})
	watchDone := make(chan struct{})
	stopWatching := sync.OnceFunc(func() { close(done); <-watchDone })
	defer stopWatching()
	go func() {
		defer close(watchDone)
		select {
		case <-r.Context().Done():
			_ = upstream.Close()
		case <-done:
		}
	}()
	_ = upstream.SetDeadline(time.Now().Add(30 * time.Second))
	out := r.Clone(r.Context())
	out.URL.Scheme = "http"
	out.URL.Host = "docker"
	out.Host = "docker"
	out.RequestURI = ""
	out.Header = r.Header.Clone()
	stripHopHeaders(out.Header)
	if err = out.Write(upstream); err != nil {
		g.proxy.ErrorHandler(w, r, err)
		return
	}
	reader := bufio.NewReader(upstream)
	response, err := http.ReadResponse(reader, out)
	if err != nil {
		g.proxy.ErrorHandler(w, r, err)
		return
	}
	defer response.Body.Close()
	_ = upstream.SetDeadline(time.Time{})
	raw := response.StatusCode == http.StatusOK && strings.HasPrefix(response.Header.Get("Content-Type"), "application/vnd.docker.raw-stream") && response.ContentLength < 0 && len(response.TransferEncoding) == 0
	if !raw {
		// Detached execution and framed HTTP output stay ordinary streaming HTTP.
		stripHopHeaders(response.Header)
		for key, values := range response.Header {
			for _, value := range values {
				w.Header().Add(key, value)
			}
		}
		w.WriteHeader(response.StatusCode)
		_, _ = io.Copy(flushWriter{w}, response.Body)
		return
	}
	// net/http may cancel the request context on a TCP stdin half-close.
	// Once handed off, the raw connections govern their own lifetime.
	stopWatching()
	hijacker, ok := w.(http.Hijacker)
	if !ok {
		g.proxy.ErrorHandler(w, r, http.ErrNotSupported)
		return
	}
	downstream, buffer, err := hijacker.Hijack()
	if err != nil {
		g.proxy.ErrorHandler(w, r, err)
		return
	}
	defer downstream.Close()
	// Write only the response headers: Response.Write would copy the endless body.
	stripHopHeaders(response.Header)
	_, err = buffer.WriteString("HTTP/1.1 200 OK\r\n")
	if err == nil {
		err = response.Header.Write(buffer)
	}
	if err == nil {
		_, err = buffer.WriteString("\r\n")
	}
	if err == nil {
		err = buffer.Flush()
	}
	if err != nil {
		return
	}
	copyRaw(downstream, buffer.Reader, upstream, reader)
}

func stripHopHeaders(header http.Header) {
	for _, value := range header.Values("Connection") {
		for _, key := range strings.Split(value, ",") {
			header.Del(strings.TrimSpace(key))
		}
	}
	for _, key := range []string{"Connection", "Proxy-Connection", "Keep-Alive", "Proxy-Authenticate", "Proxy-Authorization", "Te", "Trailer", "Transfer-Encoding", "Upgrade"} {
		header.Del(key)
	}
}

type flushWriter struct{ http.ResponseWriter }

func (w flushWriter) Write(data []byte) (int, error) {
	n, err := w.ResponseWriter.Write(data)
	_ = http.NewResponseController(w.ResponseWriter).Flush()
	return n, err
}

func copyRaw(downstream net.Conn, downReader io.Reader, upstream net.Conn, upReader io.Reader) {
	inputDone := make(chan struct{})
	outputDone := make(chan struct{})
	go func() {
		_, _ = io.Copy(upstream, downReader)
		if half, ok := upstream.(interface{ CloseWrite() error }); ok {
			_ = half.CloseWrite()
		}
		close(inputDone)
	}()
	go func() { _, _ = io.Copy(downstream, upReader); close(outputDone) }()
	// EOF on stdin is a half-close: Docker can still return the command's output.
	<-outputDone
	_ = upstream.Close()
	_ = downstream.Close()
	<-inputDone
	<-outputDone
}
