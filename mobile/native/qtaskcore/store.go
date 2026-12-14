// Package qtaskcore is the QTask app's on-device document store: one KDB
// embedded file host, one namespace per collection, JSON documents keyed by
// arbitrary strings. It is bound for iOS with gomobile (see
// scripts/build-mobile-core.sh), so the exported API sticks to the types
// gomobile can carry: strings and errors.
//
// The pattern is zolik's server/internal/db/kdb.go, reduced to what the app
// needs: lazily opened namespaces, create-or-replace puts through the engine's
// write gate, deletes as committed transactions, scans of the head tree.
package qtaskcore

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sync"

	kdbauth "github.com/limidus/kdb/go/kdb/auth"
	"github.com/limidus/kdb/go/kdb/codec"
	"github.com/limidus/kdb/go/kdb/document"
	"github.com/limidus/kdb/go/kdb/embed"
	"github.com/limidus/kdb/go/kdb/schema"
	kdbserver "github.com/limidus/kdb/go/kdb/server"
	"github.com/limidus/kdb/go/kdb/storage"
)

const catalog = "qtask"

// Version identifies this package's API to the native caller.
func Version() string { return "qtaskcore/1" }

// Store is an open data directory. Safe for concurrent use.
type Store struct {
	dir  string
	host *embed.Host

	mu     sync.RWMutex
	nss    map[string]*namespace
	closed bool
}

type namespace struct {
	id  string // "qtask/<coll>"
	rt  *embed.EmbeddedKdbRuntime
	srv *kdbserver.KdbServerRuntime
	// mu serializes writes to this namespace. PutJSON and Commit both go
	// through the engine's write gate already; this keeps a put and a delete
	// (and a whole Apply run) from interleaving, as zolik's namespace lock does.
	mu sync.Mutex
}

var (
	errClosed      = errors.New("qtaskcore: store is closed")
	noPrincipal    = kdbauth.Principal{}
	errNotAnObject = errors.New("qtaskcore: document is not a JSON object")
)

// Open opens (creating if needed) the store rooted at dataDir. The host holds
// a directory lock until Close.
func Open(dataDir string) (*Store, error) {
	if dataDir == "" {
		return nil, errors.New("qtaskcore: empty data directory")
	}
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		return nil, fmt.Errorf("qtaskcore: creating %s: %w", dataDir, err)
	}
	// The sync engine rewrites a few small documents (its clock, peer cursors, the file
	// mirror) on every change, and the phone has no use for reading the database as of an
	// earlier commit: the sync engine keeps its own history. So the namespaces keep no history
	// beyond KDB's default retention window, instead of every version forever.
	host, err := embed.OpenFileHost(dataDir, embed.FileRuntimeOptions{
		Storage: embed.StorageOptions{HistoryMode: storage.HistoryModeNone},
	})
	if err != nil {
		return nil, fmt.Errorf("qtaskcore: opening %s: %w", dataDir, err)
	}
	return &Store{dir: dataDir, host: host, nss: map[string]*namespace{}}, nil
}

// Close closes every namespace and the host, releasing the directory lock so
// the same directory can be opened again. Closing twice is a no-op.
func (s *Store) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	for _, n := range s.nss {
		n.mu.Lock()
		n.rt.Close()
		n.mu.Unlock()
	}
	s.nss = nil
	return s.host.Close()
}

// Put stores json at (coll, key), replacing whatever was there whole: a field
// the new body does not carry does not survive. The parameter is named json
// (shadowing the package) because gomobile turns it into the Objective-C
// selector put:key:json:error: that the Swift side calls.
func (s *Store) Put(coll, key, json string) error {
	n, err := s.ns(coll, true)
	if err != nil {
		return err
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.put(key, json)
}

// Delete removes (coll, key). Missing documents and collections are not an error.
func (s *Store) Delete(coll, key string) error {
	n, err := s.ns(coll, false)
	if err != nil || n == nil {
		return err
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.del(key)
}

// Get returns the body at (coll, key), or "" when there is none.
func (s *Store) Get(coll, key string) (string, error) {
	n, err := s.ns(coll, false)
	if err != nil || n == nil {
		return "", err
	}
	doc, _, found, err := n.srv.GetDocument(n.id, uuidForKey(key))
	if err != nil || !found {
		return "", err
	}
	return doc, nil
}

// ScanJSON returns every document body in coll as a JSON array, in no
// particular order; "[]" when the collection is empty or does not exist.
func (s *Store) ScanJSON(coll string) (string, error) {
	n, err := s.ns(coll, false)
	if err != nil {
		return "", err
	}
	if n == nil {
		return "[]", nil
	}
	buf := []byte{'['}
	first := true
	err = n.scan(func(body string) error {
		if !first {
			buf = append(buf, ',')
		}
		first = false
		buf = append(buf, body...)
		return nil
	})
	if err != nil {
		return "", err
	}
	return string(append(buf, ']')), nil
}

type batchOp struct {
	Op  string          `json:"op"`
	C   string          `json:"c"`
	K   string          `json:"k"`
	Doc json.RawMessage `json:"doc"`
}

// Apply runs a batch of puts and deletes, in order:
//
//	[{"op":"put","c":"tasks","k":"<key>","doc":{...}}, {"op":"del","c":"tasks","k":"<key>"}]
//
// The whole batch is validated before anything is written. It is not atomic:
// an engine error part-way leaves the earlier ops applied.
func (s *Store) Apply(opsJSON string) error {
	var ops []batchOp
	if err := json.Unmarshal([]byte(opsJSON), &ops); err != nil {
		return fmt.Errorf("qtaskcore: apply: %w", err)
	}
	for i, op := range ops {
		if err := validColl(op.C); err != nil {
			return fmt.Errorf("qtaskcore: apply op %d: %w", i, err)
		}
		switch op.Op {
		case "put":
			if !isObject(op.Doc) {
				return fmt.Errorf("qtaskcore: apply op %d: %w", i, errNotAnObject)
			}
		case "del":
		default:
			return fmt.Errorf("qtaskcore: apply op %d: unknown op %q", i, op.Op)
		}
	}
	for i, op := range ops {
		var err error
		if op.Op == "put" {
			err = s.Put(op.C, op.K, string(op.Doc))
		} else {
			err = s.Delete(op.C, op.K)
		}
		if err != nil {
			return fmt.Errorf("qtaskcore: apply op %d (%s %s/%s): %w", i, op.Op, op.C, op.K, err)
		}
	}
	return nil
}

// ns returns the namespace for coll, opening it on first use. With create
// false a collection that does not exist on disk is not brought into
// existence: ns returns nil, nil.
func (s *Store) ns(coll string, create bool) (*namespace, error) {
	if err := validColl(coll); err != nil {
		return nil, err
	}
	s.mu.RLock()
	if s.closed {
		s.mu.RUnlock()
		return nil, errClosed
	}
	n := s.nss[coll]
	s.mu.RUnlock()
	if n != nil {
		return n, nil
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, errClosed
	}
	if n := s.nss[coll]; n != nil {
		return n, nil
	}
	id := catalog + "/" + coll
	if err := embed.ValidateNamespaceID(id); err != nil {
		return nil, err
	}
	if !create && !embed.NamespaceExists(s.dir, id) {
		return nil, nil
	}
	rt, err := s.host.Namespace(catalog, id, schema.None())
	if err != nil {
		return nil, fmt.Errorf("qtaskcore: opening %s: %w", id, err)
	}
	n = &namespace{id: id, rt: rt, srv: kdbserver.NewKdbServerRuntime(rt)}
	s.nss[coll] = n
	return n, nil
}

func validColl(coll string) error {
	if len(coll) < 1 || len(coll) > 64 {
		return fmt.Errorf("qtaskcore: invalid collection %q: must be 1-64 characters", coll)
	}
	for i := 0; i < len(coll); i++ {
		c := coll[i]
		if !(c == '_' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9') {
			return fmt.Errorf("qtaskcore: invalid collection %q: only [A-Za-z0-9_] allowed", coll)
		}
	}
	return nil
}

// uuidForKey maps a key onto the UUID document id the engine requires,
// deterministically, so a lookup by key is a direct read.
func uuidForKey(key string) codec.UUID {
	sum := sha256.Sum256([]byte(key))
	u, err := codec.UUIDFromBytes(sum[:16])
	if err != nil {
		panic(err) // only a wrong length is rejected, and sum[:16] is not one
	}
	return u
}

func (n *namespace) put(key, body string) error {
	if !isObject(json.RawMessage(body)) {
		return errNotAnObject
	}
	// The engine stores the body verbatim under the document id given here;
	// nothing is injected into it, so the caller's own "_id"/"id" fields
	// round-trip untouched and Get/ScanJSON need not strip anything.
	_, err := n.srv.PutJSON(n.id, uuidForKey(key), body, nil, noPrincipal)
	return err
}

func (n *namespace) del(key string) error {
	id := uuidForKey(key)
	_, _, found, err := n.srv.GetDocument(n.id, id)
	if err != nil || !found {
		return err
	}
	head, err := n.rt.DAG.Head()
	if err != nil {
		return err
	}
	txID, err := codec.RandomUUID()
	if err != nil {
		return err
	}
	tx := document.Transaction{
		ID:          txID,
		BaseVersion: head,
		Operations:  []document.Op{document.DeleteOp{DocID: id}},
		Timestamp:   codec.TimestampNow(),
	}
	_, err = n.srv.Commit(n.id, tx, "", noPrincipal)
	return err
}

func (n *namespace) scan(fn func(doc string) error) error {
	head, err := n.rt.DAG.Head()
	if err != nil {
		return err
	}
	commit, err := n.rt.DAG.GetCommitOrThrow(head)
	if err != nil {
		return err
	}
	return n.rt.Storage.ScanDocuments(n.id, commit.DocumentTreeHash, 256,
		func(batch []document.Document) error {
			for _, d := range batch {
				if err := fn(d.JSON); err != nil {
					return err
				}
			}
			return nil
		})
}
