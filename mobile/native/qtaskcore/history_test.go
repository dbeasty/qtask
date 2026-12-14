package qtaskcore

import (
	"fmt"
	"testing"

	"github.com/limidus/kdb/go/kdb/storage"
)

// The phone's namespaces keep no history: the sync engine rewrites a few small documents
// on every change, and keeping each version forever would only fill the disk.
func TestNamespacesKeepNoHistory(t *testing.T) {
	dir := t.TempDir()
	s := open(t, dir)
	for i := 0; i < 200; i++ {
		if err := s.Put("_files", "sync/meta.json", fmt.Sprintf(`{"_id":"sync/meta.json","n":%d}`, i)); err != nil {
			t.Fatal(err)
		}
	}
	n, err := s.ns("_files", false)
	if err != nil {
		t.Fatal(err)
	}
	if got := n.rt.HistoryMode(); got != storage.HistoryModeNone {
		t.Fatalf("history mode is %v, want none", got)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}

	// Reopening keeps the mode (KDB refuses a namespace opened as something it was not
	// built as) and the latest value.
	s = open(t, dir)
	defer s.Close()
	got, err := s.Get("_files", "sync/meta.json")
	if err != nil {
		t.Fatal(err)
	}
	if v := decode(t, got).(map[string]any)["n"]; v != float64(199) {
		t.Fatalf("after reopen n = %v, want 199", v)
	}
}
