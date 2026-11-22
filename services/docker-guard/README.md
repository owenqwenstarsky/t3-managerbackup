# Docker guard

The dashboard talks to this small, standard-library-only Go reverse proxy rather
than receiving the Docker Engine socket. The guard is the only service that
mounts the socket. Keep port 2375 on the private `t3-docker` network with only the
dashboard: it is an unauthenticated control API, not a public listener.

Configuration:

| Variable | Default | Meaning |
| --- | --- | --- |
| `DOCKER_GUARD_LISTEN` | `:2375` | HTTP listen address |
| `DOCKER_GUARD_SOCKET` | `/var/run/docker.sock` | Upstream Unix socket |
| `DOCKER_GUARD_VISIBLE_NETWORKS` | `t3-net` | Comma-separated network names visible for migration (read only) |

Set the dashboard's `DOCKER_HOST=tcp://docker-guard:2375`. `/healthz` is local
process liveness; it does not promise Docker is reachable. The scratch image's
healthcheck runs `/docker-guard -healthcheck`, which GETs that endpoint with a
short timeout. No shell or curl is required. SIGTERM stops accepting requests
and allows up to ten seconds for ordinary in-flight HTTP requests.

## Policy

Optional Docker API version prefixes such as `/v1.47` work. Everything outside
the following allowlist returns 403 JSON `{"message":"docker-guard: <reason>"}`.
Denied requests log the method, path and reason to stderr, excluding queries,
headers and bodies.

- System: GET `/_ping`, `/version`, `/info`, `/system/df` and image inspection;
  HEAD `/_ping`.
- Containers: listing is restricted to `t3m.env=1` or `t3m.probe=1`. Docker ANDs
  label predicates, so two requests preserve the caller's filters and add each
  ownership label separately; their labelled results are merged by ID.
  Inspection, start/stop/restart/kill, rename, resource update, logs, stats,
  archive GET/HEAD/PUT, exec creation, wait, resize and deletion require an
  inspection proving one of these labels. Attach is not exposed.
- Container creation requires `t3m.env=1` plus a nonempty `t3m.name`, or
  `t3m.probe=1`. HostConfig forbids privileged mode, host/container namespace
  sharing, device access, sysctls, links, inherited volumes, custom runtimes,
  port publication and unconfined security options. Binds and mounts must use
  `t3env-*` named volumes. NetworkMode must be empty, `none` or `t3env-*-net`;
  NetworkingConfig endpoints must also be `t3env-*-net`.
  Added capabilities are limited to CHOWN, DAC_OVERRIDE, FOWNER, FSETID, KILL,
  SETGID, SETUID, SETPCAP, NET_BIND_SERVICE and AUDIT_WRITE. The dashboard
  supplies `CapDrop: ["ALL"]` and the explicit seccomp/AppArmor configuration.
- Resource updates use a field allowlist. Exec creation cannot be privileged;
  exec inspect/start/resize inspect its container before forwarding. The proxy
  supports bidirectional 101 upgrades and unframed `200 OK` raw streams,
  including stdin half-close; framed HTTP output flushes immediately. Archive uploads stream without a JSON-size limit.
- Volumes: creation requires a `t3env-*` name and `t3m.env=1`; inspection and
  deletion require that label. Custom drivers and driver options are rejected
  because they can turn named volumes into arbitrary host mounts.
- Networks: creation requires `t3env-*-net`, bridge driver and `t3m.env=1`.
  Only ordinary IPAM configuration, default IPAM driver and the bridge options
  `enable_icc` / `enable_ip_masquerade` are accepted; Attachable must be false.
  Lists preserve caller name/label filters and then filter the response to
  managed networks and configured visible migration networks. Only managed
  networks may be deleted. Inspection also permits visible migration networks.
  Connecting requires a managed network and either the compose gateway
  (`t3m.role=gateway`) or an env container with the same nonempty `t3m.name`.
  Disconnecting permits envs or the gateway from any network for migration.
  Container creation cannot mint service-role labels.

Inspected request JSON is limited to 1 MiB. Duplicate object keys, incorrectly
cased policy fields and unknown fields in inspected configuration objects are
rejected to prevent discrepancies with Docker's struct decoder and to fail
closed when Docker adds new privileged options. Docker inspection/list responses
have separate 8/32 MiB bounds. Object inspections are not cached: each operation
is checked against the daemon. Objects should be addressed by immutable IDs
when available; the guard is not a replacement for restricting other access to
the daemon (a separately authorized daemon client can race object-name checks).

## Container permissions

The image runs as root so it can open a conventional root-owned Docker socket
regardless of the host's Docker group ID. Run with `read_only: true`,
`cap_drop: [ALL]` and `security_opt: [no-new-privileges:true]`, and mount only the
socket. A read-only socket mount still allows Docker API writes; policy checks
provide that boundary. Do not publish the port on the host.

Alternatively run as a non-root UID and grant the socket's numeric group via
`group_add`; ensure that group has read/write access to the socket. The static
binary needs no writable filesystem, user database, CA store or runtime tools.

## Development

Use the Go version in `go.mod` (or newer). No Docker daemon is needed:

```sh
gofmt -l .
go vet ./...
go test ./...
CGO_ENABLED=0 go build -o /tmp/docker-guard .
```

Tests use a fake HTTP Docker Engine listening on a temporary Unix socket,
including denied configurations, ownership checks, migration network rules,
filter merging, a multi-megabyte archive upload and both exec stream modes.
