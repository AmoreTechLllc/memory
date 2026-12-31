package store

import (
	"sync"
	"time"
)

// Scratch-only aggregate phase capture. No stream path, generation, content,
// producer ID or user identity is ever stored or logged.
type proofLatencySample struct {
	Kind          string
	At            time.Time
	CacheWait     time.Duration
	CacheHold     time.Duration
	Segment       time.Duration
	SegmentSync   time.Duration
	MetadataWait  time.Duration
	MetadataTx    time.Duration
	MetadataTotal time.Duration
	Preflight     time.Duration
	WriterClose   time.Duration
	Unlink        time.Duration
	DirectorySync time.Duration
}

type proofLatencyRecorder struct {
	mu      sync.Mutex
	samples []proofLatencySample
	dropped int
}

const proofLatencyCapacity = 20000

func (r *proofLatencyRecorder) record(sample proofLatencySample) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.samples) == proofLatencyCapacity {
		r.dropped++
		return
	}
	r.samples = append(r.samples, sample)
}

