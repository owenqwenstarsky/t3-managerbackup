// docker-guard exposes only the Docker operations needed by T3 Manager.
package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

func env(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}

func healthcheck(listen string) error {
	host, port, err := net.SplitHostPort(listen)
	if err != nil {
		return err
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	client := &http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{Proxy: nil}}
	resp, err := client.Get("http://" + net.JoinHostPort(host, port) + "/healthz")
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("health status: %d", resp.StatusCode)
	}
	return nil
}

func main() {
	check := flag.Bool("healthcheck", false, "check this guard's /healthz endpoint and exit")
	flag.Parse()
	listen := env("DOCKER_GUARD_LISTEN", ":2375")
	if *check {
		if err := healthcheck(listen); err != nil {
			log.Fatal(err)
		}
		return
	}
	guard := newGuard(env("DOCKER_GUARD_SOCKET", "/var/run/docker.sock"), strings.Split(env("DOCKER_GUARD_VISIBLE_NETWORKS", "t3-net"), ","), log.New(os.Stderr, "", log.LstdFlags))
	server := &http.Server{Addr: listen, Handler: guard, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 90 * time.Second, MaxHeaderBytes: 1 << 20}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdown)
	}()
	log.Printf("docker-guard listening on %s", listen)
	if err := server.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatal(err)
	}
}
