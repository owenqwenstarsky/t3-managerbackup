package api

// RealtimeIssuerGuard, when set, is asked about the client key that minted a
// realtime client secret each time the secret is used, since those requests
// skip the access manager. A non-empty message refuses the request with that
// status. T3 Manager's t3ext sets it to apply usage-limit blocks; see
// T3_PATCHES.md.
var RealtimeIssuerGuard func(issuer string) (status int, message string)
