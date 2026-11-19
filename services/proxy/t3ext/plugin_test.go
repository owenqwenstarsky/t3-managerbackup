package t3ext

import (
	"testing"

	coreusage "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/usage"
)

func TestShouldRecordKeepsGenerateFalseWhenTokensWereUsed(t *testing.T) {
	no := false
	yes := true
	used := coreusage.Record{Generate: &no, Detail: coreusage.Detail{InputTokens: 1200, OutputTokens: 30, TotalTokens: 1230}}
	if !shouldRecord(used, EventFromRecord(used)) {
		t.Fatal(`a "generate": false request that used tokens must still be recorded`)
	}
	warmup := coreusage.Record{Generate: &no}
	if shouldRecord(warmup, EventFromRecord(warmup)) {
		t.Fatal("a warm-up that generated nothing should be dropped")
	}
	for _, r := range []coreusage.Record{{}, {Generate: &yes}} {
		if !shouldRecord(r, EventFromRecord(r)) {
			t.Fatal("records without generate=false are always kept")
		}
	}
}
