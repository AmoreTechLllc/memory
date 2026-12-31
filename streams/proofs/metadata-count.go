// Offline read-only inspection of the disposable Caddy plugin metadata file.
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"go.etcd.io/bbolt"
)

type streamMeta struct {
	Path string `json:"path"`
	ExpiresAt *int64 `json:"expires_at"`
	RefCount int `json:"ref_count"`
	ForkedFrom string `json:"forked_from"`
	SoftDeleted bool `json:"soft_deleted"`
	CurrentOffset string `json:"current_offset"`
	ForkOffset string `json:"fork_offset"`
	DirectoryName string `json:"directory_name"`
}
type result struct {
	Entries int `json:"entries"`
	Expired int `json:"expired"`
	ExpiredUnreferenced int `json:"expiredUnreferenced"`
	ForkParents int `json:"forkParents"`
	ForkLinks int `json:"forkLinks"`
	SoftDeleted int `json:"softDeleted"`
	FreePages int `json:"freePages"`
	PendingPages int `json:"pendingPages"`
	FileBytes int64 `json:"fileBytes"`
	ForkLogicalOffset string `json:"forkLogicalOffset,omitempty"`
	ForkBaseOffset string `json:"forkBaseOffset,omitempty"`
	ForkPhysicalBytes *int64 `json:"forkPhysicalBytes,omitempty"`
}

func main() {
	if os.Getenv("CI") != "true" || len(os.Args) != 2 ||
		!strings.HasSuffix(os.Args[1], "/durable-streams-expiry-proof-data/metadata/metadata.db") {
		panic("disposable proof only")
	}
	db, err := bbolt.Open(os.Args[1], 0600, &bbolt.Options{ReadOnly: true, Timeout: 2*time.Second})
	if err != nil { panic(err) }
	defer db.Close()
	var out result
	now := time.Now().Unix()
	err = db.View(func(tx *bbolt.Tx) error {
		b := tx.Bucket([]byte("metadata"))
		if b == nil { return fmt.Errorf("missing metadata bucket") }
		return b.ForEach(func(k,v []byte) error {
			if v == nil || !strings.HasPrefix(string(k), "/v1/stream/gc-") {
				return fmt.Errorf("non-fixture metadata")
			}
			var m streamMeta
			if err := json.Unmarshal(v, &m); err != nil { return err }
			if m.Path != string(k) { return fmt.Errorf("metadata path mismatch") }
			out.Entries++
			if m.RefCount > 0 { out.ForkParents++ }
			if m.ForkedFrom != "" {
				out.ForkLinks++
				if filepath.Base(m.DirectoryName) != m.DirectoryName || m.DirectoryName == "." {
					return fmt.Errorf("invalid fixture directory")
				}
				fi, err := os.Stat(filepath.Join(filepath.Dir(filepath.Dir(os.Args[1])), "streams", m.DirectoryName, "data.seg"))
				if err != nil { return err }
				size := fi.Size()
				out.ForkLogicalOffset = m.CurrentOffset
				out.ForkBaseOffset = m.ForkOffset
				out.ForkPhysicalBytes = &size
			}
			if m.SoftDeleted { out.SoftDeleted++ }
			if m.ExpiresAt != nil && *m.ExpiresAt < now {
				out.Expired++
				if m.RefCount == 0 { out.ExpiredUnreferenced++ }
			}
			return nil
		})
	})
	if err != nil { panic(err) }
	stats := db.Stats()
	out.FreePages = stats.FreePageN
	out.PendingPages = stats.PendingPageN
	fi, err := os.Stat(os.Args[1])
	if err != nil { panic(err) }
	out.FileBytes = fi.Size()
	if err := json.NewEncoder(os.Stdout).Encode(out); err != nil { panic(err) }
}
