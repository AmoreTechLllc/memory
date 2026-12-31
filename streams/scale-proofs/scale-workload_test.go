package store

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

type scaleEntry struct {
	path    string
	dir     string
	expired bool
	expiresAt time.Time
	bytes   uint64
}

type scaleLayout struct {
	entries      []scaleEntry
	expired      int
	retained     int
	accountDays  int
	olderBacklog int
	hourly       int
	payloadBytes uint64
	segmentBytes uint64
}

type scaleUsage struct {
	userCPU       time.Duration
	systemCPU     time.Duration
	readBytes     uint64
	writeBytes    uint64
	readSyscalls  uint64
	writeSyscalls uint64
	rssBytes      uint64
}

func readScaleUsage(t *testing.T) scaleUsage {
	t.Helper()
	var u scaleUsage
	var r unix.Rusage
	if err := unix.Getrusage(unix.RUSAGE_SELF, &r); err != nil {
		t.Fatal(err)
	}
	u.userCPU = time.Duration(r.Utime.Sec)*time.Second + time.Duration(r.Utime.Usec)*time.Microsecond
	u.systemCPU = time.Duration(r.Stime.Sec)*time.Second + time.Duration(r.Stime.Usec)*time.Microsecond
	io, err := os.ReadFile("/proc/self/io")
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range strings.Split(string(io), "\n") {
		parts := strings.Fields(line)
		if len(parts) != 2 {
			continue
		}
		v, err := strconv.ParseUint(parts[1], 10, 64)
		if err != nil {
			t.Fatal(err)
		}
		switch parts[0] {
		case "read_bytes:":
			u.readBytes = v
		case "write_bytes:":
			u.writeBytes = v
		case "syscr:":
			u.readSyscalls = v
		case "syscw:":
			u.writeSyscalls = v
		}
	}
	status, err := os.ReadFile("/proc/self/status")
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range strings.Split(string(status), "\n") {
		parts := strings.Fields(line)
		if len(parts) >= 2 && parts[0] == "VmRSS:" {
			v, err := strconv.ParseUint(parts[1], 10, 64)
			if err != nil {
				t.Fatal(err)
			}
			u.rssBytes = v * 1024
		}
	}
	if u.rssBytes == 0 {
		t.Fatal("process RSS unavailable")
	}
	return u
}

func scaleAccountPayload(i int) []byte {
	// Hypothetical per-account-day signal counts, not live observations:
	// 80% low, 15% moderate, 5% high activity. Production stores only kind.
	n := 1 + i%8
	if i%100 >= 80 && i%100 < 95 {
		n = 16 + i%17
	} else if i%100 >= 95 {
		n = 128
	}
	kinds := []string{"activity", "chat", "settings", "bookmarks"}
	events := make([]struct {
		Kind string `json:"c"`
	}, n)
	for j := range events {
		events[j].Kind = kinds[(i+j)%len(kinds)]
	}
	data, err := json.Marshal(events)
	if err != nil { panic(err) }
	return data
}

func scalePostPayload(hour time.Time) []byte {
	// 2,000 synthetic signals/hour; comparable order of magnitude to a
	// hypothetical busy shared public signal feed, not a measured rate.
	type signal struct {
		Network string   `json:"n"`
		Authors []string `json:"a"`
		Tags    []string `json:"t"`
		URIs    []string `json:"u"`
		At      int64    `json:"at"`
	}
	events := make([]signal, 2000)
	for i := range events {
		network := "activitypods"
		if i%2 == 0 {
			network = "atproto"
		}
		events[i] = signal{
			Network: network,
			Authors: []string{fmt.Sprintf("https://fixture.invalid/actor/%d", i%1000)},
			Tags:    []string{"fixture", fmt.Sprintf("topic-%d", i%50)},
			URIs:    []string{fmt.Sprintf("https://fixture.invalid/posts/%d/%d", hour.Unix(), i)},
			At:      hour.UnixMilli() + int64(i)*1000,
		}
	}
	data, err := json.Marshal(events)
	if err != nil { panic(err) }
	return data
}

func seedScaleFixture(t *testing.T, fs *FileStore) scaleLayout {
	t.Helper()
	const accounts = 10000
	now := time.Now().UTC()
	day := now.Truncate(24 * time.Hour)
	hour := now.Truncate(time.Hour)
	layout := scaleLayout{accountDays: accounts, olderBacklog: 1000, hourly: 26}
	add := func(path string, expires time.Time, payload []byte) {
		t.Helper()
		meta, created, err := fs.Create(path, CreateOptions{ContentType: "application/json", InitialData: payload, ExpiresAt: &expires})
		if err != nil || !created {
			t.Fatalf("synthetic scale creation failed: %v", err)
		}
		expired := expires.Before(now)
		if expired {
			layout.expired++
		} else {
			layout.retained++
		}
		layout.entries = append(layout.entries, scaleEntry{path: path, dir: fs.dirCache[path], expired: expired, expiresAt: expires, bytes: meta.CurrentOffset.ByteOffset})
		layout.payloadBytes += uint64(len(payload))
		layout.segmentBytes += meta.CurrentOffset.ByteOffset
	}
	for i := 0; i < accounts; i++ {
		key := sha256.Sum256([]byte(fmt.Sprintf("synthetic-account-%d", i)))
		prefix := "/v1/stream/accounts/" + hex.EncodeToString(key[:])
		payload := scaleAccountPayload(i)
		for d := -2; d <= 0; d++ {
			start := day.AddDate(0, 0, d)
			add(prefix+"/"+start.Format("2006010215"), start.Add(48*time.Hour), payload)
		}
		if i%10 == 0 {
			start := day.AddDate(0, 0, -3)
			add(prefix+"/"+start.Format("2006010215"), start.Add(48*time.Hour), payload)
		}
	}
	for h := -25; h <= 0; h++ {
		start := hour.Add(time.Duration(h) * time.Hour)
		add("/v1/stream/new-posts/"+start.Format("2006010215"), start.Add(2*time.Hour), scalePostPayload(start))
	}
	if len(layout.entries) != 31026 || layout.expired != 11024 || layout.retained != 20002 {
		t.Fatalf("unexpected synthetic layout totals: entries=%d expired=%d retained=%d", len(layout.entries), layout.expired, layout.retained)
	}
	t.Logf("scale hypothetical layout account-days=%d retained days=2 older account backlog=%d shared hourly=%d entries=%d expired=%d retained=%d JSON payload bytes=%d actual framed segment bytes=%d",
		layout.accountDays, layout.olderBacklog, layout.hourly, len(layout.entries), layout.expired, layout.retained, layout.payloadBytes, layout.segmentBytes)
	return layout
}

func (l scaleLayout) verify(t *testing.T, fs *FileStore) (int, int, uint64, int) {
	t.Helper()
	var metadataRemoved, physicalRemoved, matured int
	now:=time.Now()
	var bytesRemoved uint64
	// Exact known synthetic generation inventory, no filesystem-wide scan.
	for _, entry := range l.entries {
		visible := fs.metaStore.Has(entry.path)
		st, err := os.Stat(filepath.Join(fs.dataDir, "streams", entry.dir, SegmentFileName))
		missing := os.IsNotExist(err)
		if err != nil && !missing {
			t.Fatal(err)
		}
		expiredNow:=!entry.expiresAt.After(now)
		if !entry.expired&&expiredNow{matured++}
		if !expiredNow && (!visible || missing) {
			t.Fatal("retained synthetic generation was removed")
		}
		if !visible {
			metadataRemoved++
		}
		if missing {
			if visible {
				t.Fatal("live metadata points at missing synthetic segment")
			}
			physicalRemoved++
			bytesRemoved += entry.bytes
		} else if st.Size() < 0 || uint64(st.Size()) != entry.bytes {
			t.Fatal("unaffected synthetic segment bytes changed")
		}
	}
	return metadataRemoved, physicalRemoved, bytesRemoved, matured
}

func TestPapelGCScaleScenario(t *testing.T) {
	const iterations = 2500 // actual 125s per equal fixed-rate lane
	const seed = int64(20261231)
	type lane struct {
		name string
		interval time.Duration
	}
	lanes := []lane{{"off", 0}, {"60s", time.Minute}, {"30s", 30*time.Second}}
	rand.New(rand.NewSource(seed)).Shuffle(len(lanes), func(i,j int){lanes[i],lanes[j]=lanes[j],lanes[i]})
	results := map[string]dutyResult{}
	for _, lane := range lanes {
		t.Run(lane.name,func(t *testing.T){
			t.Logf("scale lane order seed=%d name=%s interval=%s",seed,lane.name,lane.interval)
			results[lane.name]=runDutyFixture(t,lane.interval,iterations)
			result:=results[lane.name]
			t.Logf("scale startup lane=%s actual RecoverStore=%s NewFileStore=%s internalTotal=%s readinessBudgetReference=60s CPU user/system=%s/%s readBytes=%d writeBytes=%d RSS start/end=%d/%d",lane.name,result.startupRecovery,result.startupLoad,result.startupRecovery+result.startupLoad,
				result.startupAfter.userCPU-result.startupBefore.userCPU,result.startupAfter.systemCPU-result.startupBefore.systemCPU,
				result.startupAfter.readBytes-result.startupBefore.readBytes,result.startupAfter.writeBytes-result.startupBefore.writeBytes,result.startupBefore.rssBytes,result.startupAfter.rssBytes)
		})
	}
	baseline,ok:=results["off"];if !ok{t.Fatal("OFF baseline unavailable")}
	for _, name:=range []string{"60s","30s"}{
		result,ok:=results[name];if !ok{t.Fatal("active lane unavailable")}
		minSweeps:=2;if name=="30s"{minSweeps=4}
		if len(result.reports)<minSweeps{t.Fatalf("lane %s not enough actual sweeps: %d",name,len(result.reports))}
		dutyCompare(t,"scale-"+name,baseline.samples,result.samples,result.reports,iterations)
		t.Logf("scale lane=%s actualSweeps=%d expiredInitial=%d maturedDuring=%d metadataCommitted=%d physicalDrained=%d pending=%d remainingPhysical=%d creditedBytes=%d elapsed=%s CPU user/system=%s/%s readBytes=%d writeBytes=%d syscr/syscw=%d/%d RSS start/end=%d/%d",
			name,len(result.reports),result.scaleExpired,result.scaleMatured,result.stats.Committed,result.stats.Drained,result.stats.Pending,uint64(result.scaleExpired+result.scaleMatured)-result.stats.Drained,result.stats.ReclaimedBytes,result.scaleElapsed,
			result.usageAfter.userCPU-result.usageBefore.userCPU,result.usageAfter.systemCPU-result.usageBefore.systemCPU,
			result.usageAfter.readBytes-result.usageBefore.readBytes,result.usageAfter.writeBytes-result.usageBefore.writeBytes,
			result.usageAfter.readSyscalls-result.usageBefore.readSyscalls,result.usageAfter.writeSyscalls-result.usageBefore.writeSyscalls,result.usageBefore.rssBytes,result.usageAfter.rssBytes)
	}
	t.Logf("scale lane=off elapsed=%s CPU user/system=%s/%s readBytes=%d writeBytes=%d syscr/syscw=%d/%d RSS start/end=%d/%d",
		baseline.scaleElapsed,baseline.usageAfter.userCPU-baseline.usageBefore.userCPU,baseline.usageAfter.systemCPU-baseline.usageBefore.systemCPU,
		baseline.usageAfter.readBytes-baseline.usageBefore.readBytes,baseline.usageAfter.writeBytes-baseline.usageBefore.writeBytes,
		baseline.usageAfter.readSyscalls-baseline.usageBefore.readSyscalls,baseline.usageAfter.writeSyscalls-baseline.usageBefore.writeSyscalls,baseline.usageBefore.rssBytes,baseline.usageAfter.rssBytes)
}
