package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"go.etcd.io/bbolt"
)

func main() {
	if os.Getenv("CI") != "true" || len(os.Args) != 2 {
		panic("isolated CI fixture required")
	}
	path := filepath.Clean(os.Args[1])
	root := filepath.Base(filepath.Dir(filepath.Dir(path)))
	if filepath.Base(path) != "metadata.db" || filepath.Base(filepath.Dir(path)) != "metadata" ||
		(root != "durable-streams-expiry-proof-data" && root != "durable-streams-restore-proof-data") {
		panic("unexpected synthetic metadata path")
	}
	db, err := bbolt.Open(path, 0600, &bbolt.Options{ReadOnly: true, Timeout: time.Second})
	if err != nil {
		panic(err)
	}
	defer db.Close()
	result := map[string]any{}
	err = db.View(func(tx *bbolt.Tx) error {
		j := tx.Bucket([]byte("papel-expiry-intents-v1"))
		s := tx.Bucket([]byte("papel-expiry-stats-v1"))
		if j == nil || s == nil {
			return fmt.Errorf("expected synthetic journal/stats")
		}
		result["cursorStatePresent"] = s.Get([]byte("sweep-cursor-v1")) != nil
		result["journalEntries"] = j.Stats().KeyN
		var counters map[string]json.RawMessage
		if err := json.Unmarshal(s.Get([]byte("counters")), &counters); err != nil {
			return err
		}
		fields := map[string]string{
			"committed": "committed", "drained": "drained", "reclaimed_bytes": "reclaimedBytes",
			"pending": "pending", "pending_bytes": "pendingBytes", "scanned": "scanned",
			"completed_scan_passes": "completedPasses", "cursor_resumes": "cursorResumes",
			"oversize_deferred_attempts": "oversize", "failures": "failures", "retry_failures": "retryFailures",
			"last_commit_unix": "lastCommitUnix", "last_drain_unix": "lastDrainUnix",
			"last_tick_unix": "lastTickUnix", "last_retry_unix": "lastRetryUnix",
		}
		for source, name := range fields {
			var value uint64
			if err := json.Unmarshal(counters[source], &value); err != nil {
				return err
			}
			result[name] = value
		}
		return nil
	})
	if err != nil {
		panic(err)
	}
	if err := json.NewEncoder(os.Stdout).Encode(result); err != nil {
		panic(err)
	}
}
