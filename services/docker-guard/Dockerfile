FROM golang:1.27.3-alpine AS build
WORKDIR /src
COPY go.mod ./
COPY *.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o /docker-guard .

FROM scratch
COPY --from=build /docker-guard /docker-guard
# Socket ownership varies by host. Root with all capabilities dropped can open
# the conventional root-owned socket; see README for a non-root alternative.
USER 0:0
EXPOSE 2375
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 CMD ["/docker-guard", "-healthcheck"]
ENTRYPOINT ["/docker-guard"]
