package daemon

import (
	"archive/zip"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"seed/backend/util/sqlite/sqlitex"

	"github.com/shirou/gopsutil/v4/disk"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
)

func zipNames(t *testing.T, path string) map[string]int {
	t.Helper()
	zr, err := zip.OpenReader(path)
	require.NoError(t, err)
	defer zr.Close()
	out := map[string]int{}
	for _, f := range zr.File {
		out[f.Name] = int(f.UncompressedSize64) //nolint:gosec // Test files are small.
	}

	return out
}

func TestPerfDebugCapture(t *testing.T) {
	dir := t.TempDir()
	rec := newPerfDebugRecorder(dir, zap.NewNop())
	rec.profileFor = time.Millisecond
	rec.dumps = 3
	rendered := 0
	rec.writeSQLite = func(w io.Writer) error {
		rendered++
		_, err := io.WriteString(w, "<html>page</html>")
		return err
	}

	when := time.Date(2026, 12, 2, 13, 0, 30, 0, time.UTC)
	c, err := rec.capture(t.Context(), sqlitex.PerfDebugEvent{
		When:   when,
		Caller: "v3alpha.(*Server).ListDirectory",
		Hold:   37 * time.Second,
		// A window that has already closed, so the capture does not wait.
		DetailUntil: when,
	})
	require.NoError(t, err)
	path := c.path
	require.Equal(t, filepath.Join(dir, "debug", "perf_debug", "perf_debug-20261202-130030.zip"), path)
	require.Equal(t, 2, rendered, "the page is saved early and again when the detail window closes")

	names := zipNames(t, path)
	for _, name := range []string{"goroutines-1.txt", "goroutines-2.txt", "goroutines-3.txt", "process.txt", "sqlite.html", "mutex.pprof", "block.pprof"} {
		require.Positive(t, names[name], name)
	}

	zr, err := zip.OpenReader(path)
	require.NoError(t, err)
	defer zr.Close()
	f, err := zr.Open("process.txt")
	require.NoError(t, err)
	report, err := io.ReadAll(f)
	require.NoError(t, err)
	require.Contains(t, string(report), "v3alpha.(*Server).ListDirectory held a database scope for 37s")
	require.Contains(t, string(report), "goroutines:")
	require.Contains(t, string(report), "/sched/latencies:seconds")
	require.Contains(t, string(report), "disk and memory over the same time:")
	require.Contains(t, string(report), "memory available")
	require.Contains(t, string(report), "what the operating system counted over the same time:")
	require.Contains(t, string(report), "disks of the machine over the same time:")
	require.Contains(t, string(report), "volume of the data directory:\n  file system ")
	require.Contains(t, string(report), "processes that used the most CPU over the same time")

	leftovers, err := filepath.Glob(filepath.Join(filepath.Dir(path), ".perf_debug-*"))
	require.NoError(t, err)
	require.Empty(t, leftovers, "no temporary file is left behind")
}

func TestPerfDebugCaptureKeepsNewest(t *testing.T) {
	dir := t.TempDir()
	rec := newPerfDebugRecorder(dir, zap.NewNop())
	rec.profileFor = time.Millisecond
	rec.keep = 2
	rec.writeSQLite = func(io.Writer) error { return nil }

	// Detail windows in the past, so no capture waits for one to close.
	when := time.Date(2026, 1, 2, 13, 0, 0, 0, time.UTC)
	var paths []string

	for i := range 4 {
		at := when.Add(time.Duration(i) * time.Hour)
		c, err := rec.capture(t.Context(), sqlitex.PerfDebugEvent{When: at, DetailUntil: at})
		require.NoError(t, err)
		paths = append(paths, c.path)
	}

	for _, gone := range paths[:2] {
		_, err := os.Stat(gone)
		require.ErrorIs(t, err, os.ErrNotExist)
	}

	for _, kept := range paths[2:] {
		_, err := os.Stat(kept)
		require.NoError(t, err)
	}
}

func readZipFile(t *testing.T, path, name string) string {
	t.Helper()
	zr, err := zip.OpenReader(path)
	require.NoError(t, err)
	defer zr.Close()
	f, err := zr.Open(name)
	require.NoError(t, err)
	defer f.Close()
	b, err := io.ReadAll(f)
	require.NoError(t, err)

	return string(b)
}

// TestPerfDebugFollow checks that a capture keeps a timeline of what the
// daemon looked like after the slowdown, and the debug page at the end.
func TestPerfDebugFollow(t *testing.T) {
	rec := newPerfDebugRecorder(t.TempDir(), zap.NewNop())
	rec.profileFor = time.Millisecond
	rec.writeSQLite = func(w io.Writer) error {
		_, err := io.WriteString(w, "<html>page</html>")
		return err
	}
	rec.followEvery = time.Millisecond
	rec.followSteps = 3
	polls := 0
	rec.status = func() string {
		polls++
		return "Database: sync scopes 3 of which stale 2"
	}

	when := time.Date(2026, 12, 2, 13, 0, 30, 0, time.UTC)
	c, err := rec.capture(t.Context(), sqlitex.PerfDebugEvent{When: when, DetailUntil: when})
	require.NoError(t, err)
	require.Zero(t, polls, "nothing is polled before the timeline starts")
	require.NotContains(t, zipNames(t, c.path), "timeline.txt")

	require.NoError(t, rec.follow(t.Context(), c))
	require.Equal(t, 3, polls)

	timeline := readZipFile(t, c.path, "timeline.txt")
	require.Equal(t, 3, strings.Count(timeline, "Database: sync scopes 3 of which stale 2"))
	require.Contains(t, timeline, "memory available")
	require.Contains(t, timeline, "goroutines")
	require.Equal(t, "<html>page</html>", readZipFile(t, c.path, "sqlite-end.html"))
}

// TestPerfDebugFollowStopsForNewerCapture checks that only the newest
// capture is being followed.
func TestPerfDebugFollowStopsForNewerCapture(t *testing.T) {
	rec := newPerfDebugRecorder(t.TempDir(), zap.NewNop())
	rec.profileFor = time.Millisecond
	rec.writeSQLite = func(io.Writer) error { return nil }
	rec.status = nil
	// The first timeline would never end by itself within the test.
	rec.followEvery = time.Hour
	rec.followSteps = 1

	when := time.Date(2026, 12, 2, 13, 0, 30, 0, time.UTC)
	first, err := rec.capture(t.Context(), sqlitex.PerfDebugEvent{When: when, DetailUntil: when})
	require.NoError(t, err)

	done := make(chan error, 1)
	go func() { done <- rec.follow(t.Context(), first) }()

	// Following a second capture takes over once the first has registered,
	// which is what rec.stopFollow being set says.
	require.Eventually(t, func() bool {
		rec.mu.Lock()
		defer rec.mu.Unlock()
		return rec.stopFollow != nil
	}, 5*time.Second, time.Millisecond)

	// A second capture that is done at once: following it ends the first.
	second, err := rec.capture(t.Context(), sqlitex.PerfDebugEvent{When: when.Add(time.Hour), DetailUntil: when})
	require.NoError(t, err)
	stopped, stop := context.WithCancel(t.Context())
	stop()
	require.NoError(t, rec.follow(stopped, second))

	require.NoError(t, <-done)
	require.Contains(t, zipNames(t, first.path), "timeline.txt")
}

func TestWatchPerfDebugOff(t *testing.T) {
	t.Cleanup(func() { sqlitex.SetPerfDebugThreshold(0) })
	dir := t.TempDir()
	watchPerfDebug(t.Context(), 0, dir, zap.NewNop())
	_, err := os.Stat(filepath.Join(dir, "debug"))
	require.ErrorIs(t, err, os.ErrNotExist, "nothing is created while detection is off")
}

// TestCoresBetween checks each CPU gets its own figure, so a machine with some
// CPUs full and the others idle does not read as half busy.
func TestCoresBetween(t *testing.T) {
	before := []coreTime{{busy: time.Second, total: 10 * time.Second}, {busy: 2 * time.Second, total: 10 * time.Second}}
	after := []coreTime{{busy: 11 * time.Second, total: 20 * time.Second}, {busy: 3 * time.Second, total: 20 * time.Second}}

	require.Equal(t, "100 10", coresBetween(before, after))
	require.Empty(t, coresBetween(nil, after), "a reading that has no CPUs gives no line")
	require.Empty(t, coresBetween(before[:1], after), "readings of different CPUs are not compared")
	require.Empty(t, coresBetween(after, after), "no time passed")

	rep := processReport(sqlitex.PerfDebugEvent{},
		usage{at: time.Unix(0, 0), cores: before, machineTotal: 20 * time.Second},
		usage{at: time.Unix(10, 0), cores: after, machineTotal: 40 * time.Second, load: 12.5}, nil)
	require.Contains(t, rep, "each CPU, % busy: 100 10\n")
	require.Contains(t, rep, "average of the last minute: 12.5 on")
}

func TestOSBetween(t *testing.T) {
	before := osReading{counters: []osCounter{
		{name: "read from disk", value: 1 << 20, unit: unitBytes},
		{name: "paged in", value: 10, unit: unitPages},
		{name: "waited for a CPU for", value: uint64(time.Second), unit: unitDuration},
		{name: "CPU time in class background", value: 5, unit: unitDuration, skipZero: true},
		{name: "went backwards", value: 9, unit: unitPages},
	}}
	after := osReading{
		counters: []osCounter{
			{name: "read from disk", value: 4 << 20, unit: unitBytes},
			{name: "paged in", value: 10, unit: unitPages},
			{name: "waited for a CPU for", value: uint64(3500 * time.Millisecond), unit: unitDuration},
			{name: "CPU time in class background", value: 5, unit: unitDuration, skipZero: true},
			{name: "went backwards", value: 3, unit: unitPages},
			{name: "not in the first reading", value: 3, unit: unitPages},
		},
		facts: []string{"disk priority: default"},
	}

	require.Equal(t, []string{
		"read from disk: 3.0 MiB",
		"paged in: 0 pages",
		"waited for a CPU for: 2.5s",
		"disk priority: default",
	}, osBetween(before, after))

	require.Equal(t, []string{"unavailable: boom"}, osBetween(osReading{err: errors.New("boom")}, after))
}

func TestTopProcesses(t *testing.T) {
	self := int32(os.Getpid()) //nolint:gosec // A pid fits.
	at := time.Date(2026, 12, 3, 15, 0, 0, 0, time.UTC)
	before := machineReading{at: at, cpu: map[int32]time.Duration{self: time.Second, -7: time.Second, -8: 4 * time.Second}}
	after := machineReading{at: at.Add(10 * time.Second), cpu: map[int32]time.Duration{
		self: 2 * time.Second,
		// Used five CPUs.
		-7: 51 * time.Second,
		// Used nothing, so it is not listed.
		-8: 4 * time.Second,
		// Started in between.
		-9: 500 * time.Millisecond,
	}}

	lines := topProcesses(before, after)
	require.Len(t, lines, 4)
	require.Equal(t, "500 %  ?, pid -7", lines[0])
	require.Contains(t, lines[1], " 10 %  ")
	require.Contains(t, lines[1], fmt.Sprintf("(this process), pid %d", self))
	require.Equal(t, "  5 %  ?, pid -9", lines[2])
	require.Equal(t, "4 processes could be read; the ones of other users may be missing", lines[3])
}

func TestDisksBetween(t *testing.T) {
	before := machineReading{disks: map[string]disk.IOCountersStat{
		"disk0": {ReadCount: 100, ReadBytes: 1 << 20, ReadTime: 50, WriteCount: 10, WriteBytes: 1 << 20, WriteTime: 5},
		"disk1": {ReadCount: 7},
	}}
	after := machineReading{disks: map[string]disk.IOCountersStat{
		"disk0": {ReadCount: 300, ReadBytes: 9 << 20, ReadTime: 6050, WriteCount: 10, WriteBytes: 1 << 20, WriteTime: 5},
		"disk1": {ReadCount: 7},
	}}

	require.Equal(t, []string{"disk0: 200 reads, 8.0 MiB, 30.00 ms each; 0 writes"}, disksBetween(before, after))
	require.Equal(t, []string{"no disk did anything"}, disksBetween(before, before))
}

func TestOSTimeline(t *testing.T) {
	reading := func(cpu, waited, read uint64) osReading {
		return osReading{counters: []osCounter{
			{name: "this process read from disk", value: read, unit: unitBytes},
			{name: "this process used the CPU for", value: cpu, unit: unitDuration, timeline: "used the CPU for"},
			{name: "its threads waited for a CPU for", value: waited, unit: unitDuration, timeline: "waited for a CPU for"},
		}}
	}

	before := reading(uint64(time.Second), uint64(time.Minute), 10)
	after := reading(uint64(3*time.Second), uint64(8*time.Minute), 20)
	require.Equal(t, ", used the CPU for 2s, waited for a CPU for 7m0s", osTimeline(before, after),
		"only the counters that have a name for the timeline")

	require.Empty(t, osTimeline(osReading{err: errors.New("no")}, after))
	require.Empty(t, osTimeline(osReading{}, osReading{}))
}
