package qtaskcore

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"sync"
	"testing"
)

func open(t *testing.T, dir string) *Store {
	t.Helper()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func decode(t *testing.T, s string) any {
	t.Helper()
	var v any
	if err := json.Unmarshal([]byte(s), &v); err != nil {
		t.Fatalf("not JSON: %q: %v", s, err)
	}
	return v
}

func sameJSON(t *testing.T, got, want string) {
	t.Helper()
	if !reflect.DeepEqual(decode(t, got), decode(t, want)) {
		t.Fatalf("got %s\nwant %s", got, want)
	}
}

// scanByID decodes ScanJSON's array and keys it by each body's "_id".
func scanByID(t *testing.T, s *Store, coll string) map[string]map[string]any {
	t.Helper()
	out, err := s.ScanJSON(coll)
	if err != nil {
		t.Fatal(err)
	}
	var docs []map[string]any
	if err := json.Unmarshal([]byte(out), &docs); err != nil {
		t.Fatalf("scan is not a JSON array: %q: %v", out, err)
	}
	m := map[string]map[string]any{}
	for _, d := range docs {
		m[d["_id"].(string)] = d
	}
	return m
}

func TestVersion(t *testing.T) {
	if Version() != "qtaskcore/1" {
		t.Fatal(Version())
	}
}

func TestPutGetReplace(t *testing.T) {
	s := open(t, t.TempDir())
	defer s.Close()
	body := `{"_id":"65f0c0ffee","title":"a","done":false,"id":"caller-own","tags":["x"]}`
	if err := s.Put("tasks", "65f0c0ffee", body); err != nil {
		t.Fatal(err)
	}
	got, err := s.Get("tasks", "65f0c0ffee")
	if err != nil {
		t.Fatal(err)
	}
	sameJSON(t, got, body)

	// Replace, not merge: "tags" and "id" must be gone.
	if err := s.Put("tasks", "65f0c0ffee", `{"_id":"65f0c0ffee","title":"b","done":true}`); err != nil {
		t.Fatal(err)
	}
	got, _ = s.Get("tasks", "65f0c0ffee")
	sameJSON(t, got, `{"_id":"65f0c0ffee","title":"b","done":true}`)

	if got, err := s.Get("tasks", "missing"); err != nil || got != "" {
		t.Fatalf("missing key: %q %v", got, err)
	}
}

func TestPathLikeKeys(t *testing.T) {
	s := open(t, t.TempDir())
	defer s.Close()
	keys := []string{"sync/meta.json", "a b/ü/../x", ""}
	for i, k := range keys {
		if err := s.Put("meta", k, fmt.Sprintf(`{"_id":"%d"}`, i)); err != nil {
			t.Fatal(err)
		}
	}
	for i, k := range keys {
		got, _ := s.Get("meta", k)
		sameJSON(t, got, fmt.Sprintf(`{"_id":"%d"}`, i))
	}
}

func TestDelete(t *testing.T) {
	s := open(t, t.TempDir())
	defer s.Close()
	if err := s.Put("tasks", "k", `{"_id":"k"}`); err != nil {
		t.Fatal(err)
	}
	if err := s.Delete("tasks", "k"); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.Get("tasks", "k"); got != "" {
		t.Fatalf("deleted doc still there: %q", got)
	}
	if err := s.Delete("tasks", "k"); err != nil {
		t.Fatalf("second delete: %v", err)
	}
	if err := s.Delete("nosuch", "k"); err != nil {
		t.Fatalf("delete in unknown coll: %v", err)
	}
}

func TestScan(t *testing.T) {
	s := open(t, t.TempDir())
	defer s.Close()
	if out, err := s.ScanJSON("tasks"); err != nil || out != "[]" {
		t.Fatalf("empty scan: %q %v", out, err)
	}
	for i := 0; i < 300; i++ { // more than one ScanDocuments batch
		id := fmt.Sprintf("t%03d", i)
		if err := s.Put("tasks", id, fmt.Sprintf(`{"_id":%q,"n":%d}`, id, i)); err != nil {
			t.Fatal(err)
		}
	}
	_ = s.Delete("tasks", "t007")
	docs := scanByID(t, s, "tasks")
	if len(docs) != 299 || docs["t007"] != nil || docs["t123"]["n"].(float64) != 123 {
		t.Fatalf("scan: %d docs", len(docs))
	}
	// A collection that was written to and emptied is still "[]".
	_ = s.Put("tmp", "a", `{"_id":"a"}`)
	_ = s.Delete("tmp", "a")
	if out, _ := s.ScanJSON("tmp"); out != "[]" {
		t.Fatalf("emptied coll: %q", out)
	}
}

func TestApply(t *testing.T) {
	s := open(t, t.TempDir())
	defer s.Close()
	_ = s.Put("tasks", "old", `{"_id":"old"}`)
	ops := `[
		{"op":"put","c":"tasks","k":"a","doc":{"_id":"a","v":1,"drop":true}},
		{"op":"put","c":"lists","k":"l","doc":{"_id":"l"}},
		{"op":"put","c":"tasks","k":"a","doc":{"_id":"a","v":2}},
		{"op":"del","c":"tasks","k":"old"},
		{"op":"del","c":"tasks","k":"never"},
		{"op":"put","c":"tasks","k":"b","doc":{"_id":"b"}},
		{"op":"del","c":"tasks","k":"b"}
	]`
	if err := s.Apply(ops); err != nil {
		t.Fatal(err)
	}
	docs := scanByID(t, s, "tasks")
	keys := make([]string, 0, len(docs))
	for k := range docs {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	if !reflect.DeepEqual(keys, []string{"a"}) {
		t.Fatalf("tasks after apply: %v", keys)
	}
	got, _ := s.Get("tasks", "a")
	sameJSON(t, got, `{"_id":"a","v":2}`)
	if got, _ := s.Get("lists", "l"); got == "" {
		t.Fatal("lists/l missing")
	}

	// A bad op anywhere rejects the batch before anything is written.
	bad := `[{"op":"put","c":"tasks","k":"z","doc":{"_id":"z"}},{"op":"put","c":"bad-name","k":"y","doc":{}}]`
	if err := s.Apply(bad); err == nil {
		t.Fatal("bad coll in batch accepted")
	}
	if got, _ := s.Get("tasks", "z"); got != "" {
		t.Fatal("partial batch written")
	}
	for _, b := range []string{`not json`, `[{"op":"upsert","c":"t","k":"k"}]`, `[{"op":"put","c":"t","k":"k","doc":[1]}]`} {
		if err := s.Apply(b); err == nil {
			t.Fatalf("accepted %s", b)
		}
	}
	if err := s.Apply(`[]`); err != nil {
		t.Fatal(err)
	}
}

func TestUnknownCollDoesNotCreate(t *testing.T) {
	dir := t.TempDir()
	s := open(t, dir)
	defer s.Close()
	before := tree(t, dir)
	if got, err := s.Get("ghost", "k"); err != nil || got != "" {
		t.Fatalf("get: %q %v", got, err)
	}
	if out, err := s.ScanJSON("ghost"); err != nil || out != "[]" {
		t.Fatalf("scan: %q %v", out, err)
	}
	if err := s.Delete("ghost", "k"); err != nil {
		t.Fatal(err)
	}
	if after := tree(t, dir); !reflect.DeepEqual(before, after) {
		t.Fatalf("reading an unknown coll changed the data dir:\nbefore %v\nafter  %v", before, after)
	}
	for _, p := range tree(t, dir) {
		if strings.Contains(p, "ghost") {
			t.Fatalf("created %s", p)
		}
	}
}

func tree(t *testing.T, dir string) []string {
	t.Helper()
	var out []string
	_ = filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
		if err == nil && d.IsDir() {
			out = append(out, p)
		}
		return nil
	})
	return out
}

func TestReopenKeepsData(t *testing.T) {
	dir := t.TempDir()
	s := open(t, dir)
	_ = s.Put("tasks", "a", `{"_id":"a","v":1}`)
	_ = s.Put("lists", "l", `{"_id":"l"}`)
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatalf("second close: %v", err)
	}
	if err := s.Put("tasks", "b", `{}`); err == nil {
		t.Fatal("put after close succeeded")
	}

	// Same process, same directory: the lock must have been released.
	s2 := open(t, dir)
	defer s2.Close()
	got, _ := s2.Get("tasks", "a")
	sameJSON(t, got, `{"_id":"a","v":1}`)
	if len(scanByID(t, s2, "lists")) != 1 {
		t.Fatal("lists lost on reopen")
	}
}

func TestOpenTwiceIsRefused(t *testing.T) {
	dir := t.TempDir()
	s := open(t, dir)
	defer s.Close()
	if s2, err := Open(dir); err == nil {
		s2.Close()
		t.Fatal("second Open of a held directory succeeded")
	}
}

func TestLargeBody(t *testing.T) {
	dir := t.TempDir()
	s := open(t, dir)
	items := make([]map[string]any, 0, 40000)
	for i := 0; len(items) < cap(items); i++ {
		items = append(items, map[string]any{"_id": fmt.Sprintf("%024x", i), "title": strings.Repeat("x", 80), "n": i})
	}
	raw, _ := json.Marshal(map[string]any{"_id": "sync/meta.json", "items": items})
	if len(raw) < 5<<20 {
		t.Fatalf("body only %d bytes", len(raw))
	}
	if err := s.Put("meta", "sync/meta.json", string(raw)); err != nil {
		t.Fatal(err)
	}
	got, _ := s.Get("meta", "sync/meta.json")
	if got != string(raw) {
		sameJSON(t, got, string(raw))
	}
	s.Close()
	s = open(t, dir)
	defer s.Close()
	out, err := s.ScanJSON("meta")
	if err != nil {
		t.Fatal(err)
	}
	sameJSON(t, out, "["+string(raw)+"]")
}

func TestInvalidColl(t *testing.T) {
	s := open(t, t.TempDir())
	defer s.Close()
	for _, c := range []string{"", "a-b", "a/b", "..", "tâches", "a.b", strings.Repeat("a", 65)} {
		if err := s.Put(c, "k", `{}`); err == nil {
			t.Errorf("Put accepted %q", c)
		}
		if _, err := s.Get(c, "k"); err == nil {
			t.Errorf("Get accepted %q", c)
		}
		if _, err := s.ScanJSON(c); err == nil {
			t.Errorf("ScanJSON accepted %q", c)
		}
		if err := s.Delete(c, "k"); err == nil {
			t.Errorf("Delete accepted %q", c)
		}
	}
	if err := s.Put(strings.Repeat("a", 64), "k", `{}`); err != nil {
		t.Errorf("64-char coll refused: %v", err)
	}
	if err := s.Put("_Under_9", "k", `{}`); err != nil {
		t.Errorf("leading underscore refused: %v", err)
	}
}

func TestNonObjectBodyRefused(t *testing.T) {
	s := open(t, t.TempDir())
	defer s.Close()
	for _, b := range []string{``, `[]`, `"s"`, `null`, `{bad`} {
		if err := s.Put("tasks", "k", b); err == nil {
			t.Errorf("accepted body %q", b)
		}
	}
}

func TestConcurrentWriters(t *testing.T) {
	s := open(t, t.TempDir())
	defer s.Close()
	var wg sync.WaitGroup
	errs := make(chan error, 16*20)
	for g := 0; g < 16; g++ {
		wg.Add(1)
		go func(g int) {
			defer wg.Done()
			for i := 0; i < 20; i++ {
				k := fmt.Sprintf("g%d-%d", g, i)
				coll := []string{"tasks", "lists"}[g%2]
				if err := s.Put(coll, k, fmt.Sprintf(`{"_id":%q}`, k)); err != nil {
					errs <- err
				}
				if i%5 == 0 {
					if err := s.Delete(coll, k); err != nil {
						errs <- err
					}
				}
				if _, err := s.ScanJSON(coll); err != nil {
					errs <- err
				}
			}
		}(g)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
	if n := len(scanByID(t, s, "tasks")) + len(scanByID(t, s, "lists")); n != 16*16 {
		t.Fatalf("%d docs, want %d", n, 16*16)
	}
}
