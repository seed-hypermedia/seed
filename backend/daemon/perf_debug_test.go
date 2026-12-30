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
	"seed/backend/util/syncperf"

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

// TestPerfDebugAppFiles checks that what the desktop app recorded ends up in
// the capture, whatever state its directory is in.
func TestPerfDebugAppFiles(t *testing.T) {
	rec := newPerfDebugRecorder(t.TempDir(), zap.NewNop())
	rec.profileFor = time.Millisecond
	rec.writeSQLite = func(io.Writer) error { return nil }
	rec.followEvery = time.Millisecond
	rec.followSteps = perfDebugLaterProfile
	rec.maxApp = 1000

	when := time.Date(2026, 12, 2, 13, 0, 30, 0, time.UTC)
	ep := sqlitex.PerfDebugEvent{When: when, DetailUntil: when}
	dir, err := rec.makeAppDir(ep)
	require.NoError(t, err)

	secret := filepath.Join(t.TempDir(), "secret")
	require.NoError(t, os.WriteFile(secret, []byte("secret"), 0o600))
	require.NoError(t, os.Symlink(secret, filepath.Join(dir, "link.json")))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "manifest.json"), []byte("{}"), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "trace.json.gz"), []byte("compressed"), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "half.json.gz.tmp"), []byte("half"), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "huge.json.gz"), make([]byte, 1001), 0o600))

	c, err := rec.capture(t.Context(), ep)
	require.NoError(t, err)
	require.Equal(t, "compressed", readZipFile(t, c.path, "app/trace.json.gz"))
	require.Contains(t, readZipFile(t, c.path, "app/left-out.txt"), "huge.json.gz: too large, 1001 bytes")

	names := zipNames(t, c.path)
	require.Contains(t, names, "app/manifest.json")
	require.NotContains(t, names, "app/half.json.gz.tmp", "a file the app is still writing")
	require.NotContains(t, names, "app/huge.json.gz")
	require.NotContains(t, names, "app/link.json", "only plain files")

	for _, name := range []string{"cpu-2.pprof", "allocs-start.pprof", "allocs-window.pprof", "syncs.txt"} {
		require.Positive(t, names[name], name)
	}

	require.Contains(t, readZipFile(t, c.path, "metrics-start.txt"), "go_goroutines")
	require.Contains(t, readZipFile(t, c.path, "metrics-window.txt"), "go_goroutines")
	require.Contains(t, names, "sqlite-start.html")

	// The app goes on after the detail window.
	require.NoError(t, os.WriteFile(filepath.Join(dir, "timeline.txt"), []byte("later"), 0o600))
	require.NoError(t, rec.follow(t.Context(), c))
	require.Equal(t, "later", readZipFile(t, c.path, "app/timeline.txt"))
	require.Positive(t, zipNames(t, c.path)["cpu-3.pprof"])
	require.Positive(t, zipNames(t, c.path)["metrics-end.txt"])
	require.NoDirExists(t, dir, "everything in it is in the zip")
}

// TestPerfDebugPrunesAppDirs checks that a directory left by a daemon that was
// killed goes away, and one that may still be in use does not.
func TestPerfDebugPrunesAppDirs(t *testing.T) {
	rec := newPerfDebugRecorder(t.TempDir(), zap.NewNop())
	left, err := rec.makeAppDir(sqlitex.PerfDebugEvent{When: time.Unix(0, 0)})
	require.NoError(t, err)

	inUse, err := rec.makeAppDir(sqlitex.PerfDebugEvent{When: time.Unix(5000, 0)})
	require.NoError(t, err)

	old := time.Now().Add(-perfDebugAppDirAge - time.Minute)
	require.NoError(t, os.Chtimes(left, old, old))
	require.NoError(t, rec.prune())
	require.NoDirExists(t, left)
	require.DirExists(t, inUse)
}

func TestPeerSyncReport(t *testing.T) {
	syncperf.TakePeerSyncs()
	syncperf.RecordPeerSync(syncperf.PeerSync{
		Start: time.Date(2026, 12, 2, 13, 0, 30, 0, time.UTC), Peer: "peer-a", Space: "space-a", Trigger: "on screen",
		AccessChecks: 7, AccessTime: 2500 * time.Microsecond, Total: 40 * time.Millisecond, Phase: "dial", Failed: true,
	})

	report := string(peerSyncReport())
	require.Contains(t, report, "1 syncs; 0 more were not kept")
	require.Regexp(t, `13:00:30\.000 +40 +2\.5 +0 +7 .*on screen +dial \(failed\) +peer-a +space-a`, report)
	require.Contains(t, string(peerSyncReport()), "0 syncs", "rows are reported once")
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

func TestRunSystemCommand(t *testing.T) {
	out := string(runSystemCommand(t.Context(), systemCommand{argv: []string{"/bin/sh", "-c", "echo said; echo complained >&2; exit 3"}}))
	require.Contains(t, out, "$ /bin/sh -c echo said; echo complained >&2; exit 3\n")
	require.Contains(t, out, "said\n")
	require.Contains(t, out, "complained\n", "what a command writes to its error output is kept")
	require.Contains(t, out, "[failed: exit status 3]")

	out = string(runSystemCommand(t.Context(), systemCommand{argv: []string{filepath.Join(t.TempDir(), "not-there")}}))
	require.Contains(t, out, "[failed: ", "a program that is missing is reported, not fatal")
}

func TestParseCPUTime(t *testing.T) {
	for in, want := range map[string]time.Duration{
		"0:00.05":     50 * time.Millisecond,
		"12:34.56":    12*time.Minute + 34*time.Second + 560*time.Millisecond,
		"1:02:03.00":  time.Hour + 2*time.Minute + 3*time.Second,
		"2-01:00:00":  49 * time.Hour,
		"1234:00.00":  1234 * time.Minute,
		"00:00:07":    7 * time.Second,
		"3-00:00:00":  72 * time.Hour,
		"0:59.99":     59*time.Second + 990*time.Millisecond,
		"10:00:00.50": 10*time.Hour + 500*time.Millisecond,
	} {
		got, ok := parseCPUTime(in)
		require.True(t, ok, in)
		require.InDelta(t, float64(want), float64(got), float64(time.Millisecond), in)
	}

	for _, in := range []string{"", "TIME", "1:xx", "a-1:00"} {
		_, ok := parseCPUTime(in)
		require.False(t, ok, in)
	}
}

func TestBusiestProcesses(t *testing.T) {
	const start = `  PID  PPID USER       PRI NI STAT    RSS      TIME COMM
    1     0 root        37  0 Ss  2048     1:00.00 /sbin/launchd
  300     1 root         4  0 Rs  2048    10:00.00 /System/Library/Frameworks/CoreServices.framework/Support/mds_stores
  410     1 me          31  0 S  2048      0:05.00 /Applications/Seed.app/Contents/Frameworks/Seed Helper (Renderer).app/Contents/MacOS/Seed Helper (Renderer)
  420   400 me          31  0 S  2048      0:02.00 /Applications/Seed.app/Contents/Resources/seed-daemon-aarch64-apple-darwin
`

	const end = `  PID  PPID USER       PRI NI STAT    RSS      TIME COMM
    1     0 root        37  0 Ss  2048     1:00.00 /sbin/launchd
  300     1 root         4  0 Rs  2048    10:20.00 /System/Library/Frameworks/CoreServices.framework/Support/mds_stores
  410     1 me          31  0 S  2048      0:09.00 /Applications/Seed.app/Contents/Frameworks/Seed Helper (Renderer).app/Contents/MacOS/Seed Helper (Renderer)
  420   400 me          31  0 S  2048      0:03.00 /Applications/Seed.app/Contents/Resources/seed-daemon-aarch64-apple-darwin
  500     1 _spotlight   4  0 R  2048      0:05.00 /usr/libexec/started later
`

	lines := busiestProcesses(parseProcessList([]byte(start)), parseProcessList([]byte(end)), 10*time.Second, 420, 3)
	require.Equal(t, []string{
		"200 %  mds_stores, pid 300, user root, priority 4",
		" 50 %  started later, pid 500, user _spotlight, priority 4",
		" 40 %  Seed Helper (Renderer), pid 410, user me, priority 31",
		"5 processes listed; all of them used 300 % together, those of other users than me 250 %",
	}, lines, "the busiest first, cut at the limit, and what the daemon cannot read by itself summed up")

	lines = busiestProcesses(parseProcessList([]byte(start)), parseProcessList([]byte(end)), 10*time.Second, 420, 10)
	require.Contains(t, lines, " 10 %  seed-daemon-aarch64-apple-darwin (this process), pid 420, user me, priority 31")
	require.Len(t, lines, 5, "a process that used nothing is left out")

	require.Equal(t, []string{"unavailable: the process list could not be read"},
		busiestProcesses(parseProcessList([]byte("$ ps\n[failed: exit status 1]\n")), parseProcessList([]byte(end)), time.Second, 420, 3))
}

func TestPerfDebugCaptureKeepsSystemOutput(t *testing.T) {
	dir := t.TempDir()
	counter := filepath.Join(t.TempDir(), "runs")

	rec := newPerfDebugRecorder(dir, zap.NewNop())
	rec.profileFor = time.Millisecond
	rec.dumps = 1
	rec.writeSQLite = func(w io.Writer) error {
		_, err := io.WriteString(w, "<html>page</html>")
		return err
	}

	// A process list whose CPU times grow with each run, as those of ps do.
	list := fmt.Sprintf(`n=$(cat %[1]s 2>/dev/null || echo 0); echo $((n+1)) > %[1]s
echo "PID PPID USER PRI NI STAT RSS TIME COMM"
echo "%[2]d 1 me 31 0 S 2048 0:0$n.00 /opt/seed daemon"
echo "7 1 root 4 0 R 2048 0:0$((n*3)).00 /usr/libexec/busy"`, counter, os.Getpid())
	rec.lists = []systemCommand{
		{file: "processes", argv: []string{"/bin/sh", "-c", list}},
		{file: "threads", argv: []string{"/bin/sh", "-c", "echo threads"}},
	}
	rec.state = []systemCommand{
		{file: "system", argv: []string{"/bin/sh", "-c", "echo first"}},
		{file: "system", argv: []string{"/bin/sh", "-c", "echo second"}},
		{file: "top", argv: []string{"/bin/sh", "-c", "echo busy"}},
	}

	// A detail window in the past, so the capture does not wait for it.
	when := time.Date(2026, 1, 2, 13, 0, 0, 0, time.UTC)
	c, err := rec.capture(t.Context(), sqlitex.PerfDebugEvent{When: when, DetailUntil: when})
	require.NoError(t, err)

	names := zipNames(t, c.path)
	for _, name := range []string{"processes-start.txt", "processes-end.txt", "threads-start.txt", "threads-end.txt", "system.txt", "top.txt"} {
		require.Positive(t, names[name], name)
	}

	system := readZipFile(t, c.path, "system.txt")
	require.Contains(t, system, "first\n")
	require.Contains(t, system, "second\n", "commands that share a file follow each other in it")
	require.Less(t, strings.Index(system, "first\n"), strings.Index(system, "second\n"))

	report := readZipFile(t, c.path, "process.txt")
	require.Contains(t, report, "processes of every user by CPU over the same time, from the process list")
	require.Contains(t, report, "busy, pid 7, user root, priority 4")
	require.Contains(t, report, "daemon (this process), pid "+fmt.Sprint(os.Getpid())+", user me, priority 31")
	require.Contains(t, report, "those of other users than me")
}
