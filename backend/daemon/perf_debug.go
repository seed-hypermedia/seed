package daemon

import (
	"archive/zip"
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"runtime/metrics"
	"runtime/pprof"
	"slices"
	"sort"
	"strings"
	"sync"
	"text/tabwriter"
	"time"

	"seed/backend/util/sqlite/sqlitex"
	"seed/backend/util/syncperf"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/shirou/gopsutil/v4/cpu"
	"github.com/shirou/gopsutil/v4/load"
	"github.com/shirou/gopsutil/v4/mem"
	"github.com/shirou/gopsutil/v4/process"
	"go.uber.org/zap"
)

const (
	// perfDebugDir is where captures go, relative to the data directory.
	perfDebugDir = "debug/perf_debug"
	// perfDebugProfileDuration is how long the CPU profile of a capture runs.
	perfDebugProfileDuration = 10 * time.Second
	// perfDebugDumps is how many goroutine dumps a capture takes, spread
	// evenly over the CPU profile.
	perfDebugDumps = 5
	// perfDebugKeep is how many captures are kept; older ones are deleted.
	perfDebugKeep = 10
	// perfDebugFollowEvery and perfDebugFollowSteps say how often and how
	// many times a capture writes a line to its timeline after the detail
	// window has closed: once a minute for an hour.
	perfDebugFollowEvery = time.Minute
	perfDebugFollowSteps = 60
	// perfDebugFollowFlush is how many timeline lines go by between two
	// saves of the capture file.
	perfDebugFollowFlush = 5
	// perfDebugAppWait is when the capture is saved for the desktop app's
	// files, counted from the detection. The app stops recording after a
	// minute.
	perfDebugAppWait = 70 * time.Second
	// perfDebugLaterProfile is after how many timeline lines the CPU is
	// profiled for the last time.
	perfDebugLaterProfile = 5
)

// perfDebugRecorder writes a capture file when the daemon detects that it
// has become slow (see sqlitex.OnPerfDebug). A capture is one zip holding
// what is needed to tell where the time goes, so that a user whose app got
// slow has a single file to send, and does not have to notice the slowness
// in time or save a debug page by hand.
type perfDebugRecorder struct {
	dir         string
	profileFor  time.Duration
	dumps       int
	keep        int
	log         *zap.Logger
	writeSQLite func(io.Writer) error
	// status returns the one-line state that goes into each timeline line.
	status func() string
	// lists and state are the programs of the operating system whose
	// output a capture keeps, see startSystemSnapshot. probeFor is how long
	// each thread of the scheduling test tries to use the CPU.
	lists    []systemCommand
	state    []systemCommand
	probeFor time.Duration

	// appThreads returns the commands that list the threads of the desktop
	// app this daemon belongs to, if any.
	appThreads func() []systemCommand
	// gather collects what /debug/metrics prints.
	gather prometheus.Gatherer
	// maxApp is how many bytes of the app's files a capture takes.
	maxApp int64

	followEvery time.Duration
	followSteps int
	followFlush int

	mu sync.Mutex
	// stopFollow ends the timeline of the previous capture, so that only
	// the newest capture is being followed.
	stopFollow context.CancelFunc
}

// perfCapture is a capture file and what is in it, kept so that the file
// can be written again with more in it.
type perfCapture struct {
	path  string
	files map[string][]byte
	// appDir is where the desktop app puts its own files for this capture.
	// They are copied into the zip from there at every save.
	appDir string
}

func newPerfDebugRecorder(dataDir string, log *zap.Logger) *perfDebugRecorder {
	return &perfDebugRecorder{
		dir:         filepath.Join(dataDir, filepath.FromSlash(perfDebugDir)),
		profileFor:  perfDebugProfileDuration,
		dumps:       perfDebugDumps,
		keep:        perfDebugKeep,
		log:         log,
		writeSQLite: sqlitex.WriteDebugPage,
		status:      sqlitex.DebugStatus,
		lists:       processListCommands(os.Getpid()),
		state:       systemStateCommands(),
		probeFor:    perfDebugProbe,
		appThreads:  appThreadCommands,
		gather:      prometheus.DefaultGatherer,
		maxApp:      perfDebugMaxApp,
		followEvery: perfDebugFollowEvery,
		followSteps: perfDebugFollowSteps,
		followFlush: perfDebugFollowFlush,
	}
}

// capture collects the evidence of one slowdown and writes it to a zip in
// the recorder's directory. The returned capture is not nil when the file
// was written, even if a later step failed.
//
// The file is written several times. The first version is on disk as soon as
// the CPU profile is done, so a daemon that is killed or restarted while it is
// slow still leaves evidence behind. The next one adds what the desktop app
// recorded. The last replaces it once the detail window has closed, with the
// debug page that holds the statement counters recorded during the window.
func (r *perfDebugRecorder) capture(ctx context.Context, ep sqlitex.PerfDebugEvent) (*perfCapture, error) {
	if err := os.MkdirAll(r.dir, 0o700); err != nil {
		return nil, err
	}

	path := filepath.Join(r.dir, captureName(ep)+".zip")
	files := map[string][]byte{}
	c := &perfCapture{path: path, files: files, appDir: r.appDir(ep)}

	// Rows left by an earlier window that nothing collected.
	syncperf.TakePeerSyncs()

	lists := r.lists
	if r.appThreads != nil {
		lists = append(slices.Clone(lists), r.appThreads()...)
	}

	before := readUsage()
	machineBefore := readMachine()
	system := startSystemSnapshot(ctx, lists, r.state)

	files["metrics-start.txt"] = r.metrics()
	addProfile(files, "allocs", "allocs-start.pprof")

	var profile bytes.Buffer

	profileErr := pprof.StartCPUProfile(&profile)

	// Several dumps instead of one. A single dump cannot tell a goroutine
	// that is stuck from one that is passing through; the same goroutine at
	// the same place in every dump is stuck. The first is taken at once, the
	// rest are spread over the CPU profile.
	t := time.NewTimer(0)
	defer t.Stop()

dumps:
	for i := range r.dumps {
		select {
		case <-ctx.Done():
			break dumps
		case <-t.C:
		}

		var stacks bytes.Buffer

		if err := pprof.Lookup("goroutine").WriteTo(&stacks, 2); err != nil {
			return nil, err
		}

		files[fmt.Sprintf("goroutines-%d.txt", i+1)] = stacks.Bytes()

		t.Reset(r.profileFor / time.Duration(max(r.dumps-1, 1)))
	}

	if profileErr == nil {
		pprof.StopCPUProfile()

		files["cpu.pprof"] = profile.Bytes()
	}

	after := readUsage()
	machineAfter := readMachine()

	for _, name := range []string{"mutex", "block"} {
		addProfile(files, name, name+".pprof")
	}

	// After the readings above, so that the test below is not in them.
	busiest := system.finish(ctx, files)
	scheduling, probes := schedulingReport(r.probeFor)

	report := processReport(ep, before, after, profileErr) +
		machineReport(before, after, machineBefore, machineAfter, r.dir) +
		schedulingSections(busiest, scheduling, probes, r.probeFor)
	files["process.txt"] = []byte(report)

	page, err := r.renderSQLite()
	if err != nil {
		return nil, err
	}

	// The page counts since the daemon started, so the first one is kept to
	// tell what happened between the two.
	files["sqlite-start.html"] = page
	files["sqlite.html"] = page

	if err := r.save(c); err != nil {
		return nil, err
	}

	if at := ep.When.Add(perfDebugAppWait); at.Before(ep.DetailUntil) {
		sleepUntil(ctx, at)

		if err := r.save(c); err != nil {
			return c, err
		}
	}

	sleepUntil(ctx, ep.DetailUntil)

	files["syncs.txt"] = peerSyncReport()
	files["metrics-window.txt"] = r.metrics()
	addProfile(files, "allocs", "allocs-window.pprof")

	page, err = r.renderSQLite()
	if err != nil {
		return c, err
	}

	files["sqlite.html"] = page

	// The first profile covers ten seconds. The daemon can get busy with
	// something else later, so it is profiled again here and in follow.
	r.profileCPU(ctx, files, "cpu-2")

	if err := r.save(c); err != nil {
		return c, err
	}

	return c, r.prune()
}

// profileCPU profiles the CPU and adds the result to files under name.
func (r *perfDebugRecorder) profileCPU(ctx context.Context, files map[string][]byte, name string) {
	if ctx.Err() != nil {
		return
	}

	var b bytes.Buffer

	if err := pprof.StartCPUProfile(&b); err != nil {
		files[name+".txt"] = []byte("no CPU profile: " + err.Error() + "\n")
		return
	}

	start := time.Now()
	sleepUntil(ctx, start.Add(r.profileFor))
	pprof.StopCPUProfile()

	files[name+".pprof"] = b.Bytes()
}

// addProfile adds one of the runtime's profiles to files.
func addProfile(files map[string][]byte, profile, name string) {
	var b bytes.Buffer

	if err := pprof.Lookup(profile).WriteTo(&b, 0); err == nil {
		files[name] = b.Bytes()
	}
}

// metrics returns what /debug/metrics prints.
func (r *perfDebugRecorder) metrics() []byte {
	path := filepath.Join(r.dir, ".perf_debug-metrics.tmp")
	defer os.Remove(path)

	if err := prometheus.WriteToTextfile(path, r.gather); err != nil {
		return []byte("unavailable: " + err.Error() + "\n")
	}

	b, err := os.ReadFile(path) //nolint:gosec // The path is ours.
	if err != nil {
		return []byte("unavailable: " + err.Error() + "\n")
	}

	return b
}

// sleepUntil waits until t, or until ctx is done.
func sleepUntil(ctx context.Context, t time.Time) {
	timer := time.NewTimer(time.Until(t))
	defer timer.Stop()

	select {
	case <-ctx.Done():
	case <-timer.C:
	}
}

// peerSyncReport lists the peer syncs of the detail window, one per line.
func peerSyncReport() []byte {
	rows, dropped := syncperf.TakePeerSyncs()

	var b bytes.Buffer

	b.WriteString("One line per sync with a peer that ended in the detail window. Times are in milliseconds.\n\n")

	w := tabwriter.NewWriter(&b, 0, 0, 2, ' ', 0)
	fmt.Fprintln(w, "start\ttotal\taccess\tfiles\tchecks\tlookups\trounds\tscopes\tareas\tranges\tmissing\ttrigger\tended in\tpeer\tspace")

	for _, p := range rows {
		end := p.Phase
		if p.Failed {
			end += " (failed)"
		}

		fmt.Fprintf(w, "%s\t%d\t%.1f\t%d\t%d\t%d\t%d\t%d\t%d\t%d\t%d\t%s\t%s\t%s\t%s\n",
			p.Start.Format("15:04:05.000"), p.Total.Milliseconds(), float64(p.AccessTime.Microseconds())/1000, p.FileTime.Milliseconds(),
			p.AccessChecks, p.FileLookups, p.Rounds, p.Scopes, p.Areas, p.Ranges, p.Missing, p.Trigger, end, p.Peer, p.Space)
	}

	_ = w.Flush()

	fmt.Fprintf(&b, "\n%d syncs; %d more were not kept\n", len(rows), dropped)

	return b.Bytes()
}

// follow keeps writing to a capture after its detail window has closed: one
// line a minute into timeline.txt, and at the end the debug page once more
// as sqlite-end.html. The capture shows what the daemon looked like when it
// was slow; the timeline shows whether it got better afterwards, and what
// changed when it did.
//
// It ends early when a newer capture starts being followed, so only one
// timeline is being written at a time.
func (r *perfDebugRecorder) follow(ctx context.Context, c *perfCapture) error {
	if r.followSteps <= 0 {
		return nil
	}

	fctx, cancel := context.WithCancel(ctx)
	defer cancel()

	r.mu.Lock()
	if r.stopFollow != nil {
		r.stopFollow()
	}

	r.stopFollow = cancel
	r.mu.Unlock()

	var timeline strings.Builder

	timeline.WriteString("One line per interval after the detail window closed. Counts are for the interval that ends at the time shown.\n\n")

	t := time.NewTimer(r.followEvery)
	defer t.Stop()

	prev := readUsage()

steps:
	for i := range r.followSteps {
		select {
		case <-fctx.Done():
			break steps
		case <-t.C:
		}

		now := readUsage()
		fmt.Fprintf(&timeline, "%s  %s, goroutines %d", now.at.Format("15:04:05"), usageBetween(prev, now), runtime.NumGoroutine())

		if r.status != nil {
			if st := r.status(); st != "" {
				fmt.Fprintf(&timeline, "; %s", st)
			}
		}

		timeline.WriteString("\n")

		prev = now
		c.files["timeline.txt"] = []byte(timeline.String())

		if i+1 == perfDebugLaterProfile {
			r.profileCPU(fctx, c.files, "cpu-3")
		}

		if (i+1)%max(r.followFlush, 1) == 0 {
			if err := r.save(c); err != nil {
				return err
			}
		}

		t.Reset(r.followEvery)
	}

	c.files["timeline.txt"] = []byte(timeline.String())

	// Not when the daemon is stopping: the database may already be closed.
	if ctx.Err() == nil {
		c.files["metrics-end.txt"] = r.metrics()

		if page, err := r.renderSQLite(); err == nil {
			c.files["sqlite-end.html"] = page
		}
	}

	if err := r.save(c); err != nil {
		return err
	}

	// Everything in it is in the zip now.
	return os.RemoveAll(c.appDir)
}

func (r *perfDebugRecorder) renderSQLite() ([]byte, error) {
	var b bytes.Buffer

	if err := r.writeSQLite(&b); err != nil {
		return nil, err
	}

	return b.Bytes(), nil
}

// prune deletes all but the newest captures. Their names sort by time.
func (r *perfDebugRecorder) prune() error {
	names, err := filepath.Glob(filepath.Join(r.dir, "perf_debug-*.zip"))
	if err != nil {
		return err
	}

	sort.Strings(names)
	for len(names) > r.keep {
		if err := os.Remove(names[0]); err != nil {
			return err
		}

		names = names[1:]
	}

	return r.pruneAppDirs()
}

// writeZip writes files into a zip at path, replacing a previous version of
// it in one step so that a reader never sees half a file.
// Then it lets more add to it, which can be nil.
func writeZip(path string, files map[string][]byte, more func(*zip.Writer) error) (err error) {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".perf_debug-*.tmp")
	if err != nil {
		return err
	}

	defer func() {
		if err != nil {
			_ = tmp.Close()
			_ = os.Remove(tmp.Name())
		}
	}()

	names := make([]string, 0, len(files))
	for name := range files {
		names = append(names, name)
	}

	sort.Strings(names)

	zw := zip.NewWriter(tmp)
	for _, name := range names {
		w, err := zw.Create(name)
		if err != nil {
			return err
		}

		if _, err := w.Write(files[name]); err != nil {
			return err
		}
	}

	if more != nil {
		if err := more(zw); err != nil {
			return err
		}
	}

	if err := zw.Close(); err != nil {
		return err
	}

	if err := tmp.Close(); err != nil {
		return err
	}

	return os.Rename(tmp.Name(), path)
}

// usage is what this process and the whole machine have used so far. Two
// readings give the load in between.
type usage struct {
	at time.Time
	// process is the user plus system CPU time of this process.
	process time.Duration
	// machineBusy and machineTotal are summed over every CPU.
	machineBusy  time.Duration
	machineTotal time.Duration
	// cores is the same for each CPU by itself, in the order the operating
	// system numbers them. The average over all of them hides a machine
	// where some CPUs are full and the others idle.
	cores []coreTime
	// load is the number of threads that were running or waiting for a CPU,
	// averaged over the last minute; loadErr says it could not be read.
	load    float64
	loadErr error
	// err says a reading could not be taken; the report then says so.
	err error

	// res is what the operating system counted for this process; resErr
	// says it is not available on this platform.
	res    resourceUsage
	resErr error
	// memTotal, memAvailable and swapUsed describe the machine; memErr says
	// they could not be read.
	memTotal     uint64
	memAvailable uint64
	swapUsed     uint64
	memErr       error

	// sys is what only this operating system counts, see osReading.
	sys osReading
}

// coreTime is how long one CPU has been busy, out of total.
type coreTime struct {
	busy  time.Duration
	total time.Duration
}

// cpuTime splits the times of one CPU, or of all of them summed.
func cpuTime(t cpu.TimesStat) coreTime {
	seconds := func(v float64) time.Duration { return time.Duration(v * float64(time.Second)) }

	idle := t.Idle + t.Iowait
	total := t.User + t.System + t.Nice + t.Irq + t.Softirq + t.Steal + idle

	return coreTime{busy: seconds(total - idle), total: seconds(total)}
}

// coresBetween writes how busy each CPU was between two readings, as
// percentages in the order the operating system numbers the CPUs. It is
// empty when the two readings do not cover the same CPUs.
func coresBetween(before, after []coreTime) string {
	if len(after) == 0 || len(before) != len(after) {
		return ""
	}

	parts := make([]string, len(after))

	for i := range after {
		total := after[i].total - before[i].total
		if total <= 0 {
			return ""
		}

		parts[i] = fmt.Sprintf("%.0f", 100*float64(after[i].busy-before[i].busy)/float64(total))
	}

	return strings.Join(parts, " ")
}

// resourceUsage holds the counters that say whether the process is waiting
// for the disk: pages it had to read back from disk, and block reads and
// writes done on its behalf.
type resourceUsage struct {
	majorFaults int64
	blockReads  int64
	blockWrites int64
}

func readUsage() usage {
	u := usage{at: time.Now()}
	u.res, u.resErr = readResourceUsage()
	u.sys = readOS()

	if avg, err := load.Avg(); err != nil {
		u.loadErr = err
	} else {
		u.load = avg.Load1
	}

	if vm, err := mem.VirtualMemory(); err != nil {
		u.memErr = err
	} else {
		u.memTotal, u.memAvailable = vm.Total, vm.Available

		if sw, err := mem.SwapMemory(); err == nil {
			u.swapUsed = sw.Used
		}
	}

	seconds := func(v float64) time.Duration { return time.Duration(v * float64(time.Second)) }

	p, err := process.NewProcess(int32(os.Getpid())) //nolint:gosec // A pid fits.
	if err != nil {
		u.err = err
		return u
	}

	pt, err := p.Times()
	if err != nil {
		u.err = err
		return u
	}

	u.process = seconds(pt.User + pt.System)

	mt, err := cpu.Times(false)
	if err != nil || len(mt) == 0 {
		u.err = fmt.Errorf("machine CPU times unavailable: %w", err)
		return u
	}

	all := cpuTime(mt[0])
	u.machineBusy, u.machineTotal = all.busy, all.total

	// Left empty when it cannot be read; the report then has the average only.
	if each, err := cpu.Times(true); err == nil {
		u.cores = make([]coreTime, len(each))
		for i, t := range each {
			u.cores[i] = cpuTime(t)
		}
	}

	return u
}

// processReport describes the process and the machine around a capture. It
// answers the question the debug page cannot: was the daemon itself using
// the CPU, was something else using it, or was nobody.
func processReport(ep sqlitex.PerfDebugEvent, before, after usage, profileErr error) string {
	var b strings.Builder

	fmt.Fprintf(&b, "performance debug started: %s\n", ep.When.Format(time.RFC3339))
	fmt.Fprintf(&b, "trigger: %s held a database scope for %s\n", ep.Caller, ep.Hold)
	fmt.Fprintf(&b, "detail window until: %s\n\n", ep.DetailUntil.Format(time.RFC3339))

	fmt.Fprintf(&b, "platform: %s/%s, %d CPUs, %s\n", runtime.GOOS, runtime.GOARCH, runtime.NumCPU(), runtime.Version())

	if info, ok := debug.ReadBuildInfo(); ok {
		for _, s := range info.Settings {
			if strings.HasPrefix(s.Key, "vcs.") {
				fmt.Fprintf(&b, "%s: %s\n", s.Key, s.Value)
			}
		}
	}

	b.WriteString("\n")

	window := after.at.Sub(before.at)
	fmt.Fprintf(&b, "CPU over %s:\n", window.Truncate(time.Millisecond))
	switch {
	case before.err != nil:
		fmt.Fprintf(&b, "  unavailable: %v\n", before.err)
	case after.err != nil:
		fmt.Fprintf(&b, "  unavailable: %v\n", after.err)
	case window <= 0:
		b.WriteString("  unavailable: no time passed\n")
	default:
		// 100 % is one CPU fully used, as in top.
		fmt.Fprintf(&b, "  this process: %.0f %% of one CPU\n", 100*float64(after.process-before.process)/float64(window))

		if total := after.machineTotal - before.machineTotal; total > 0 {
			fmt.Fprintf(&b, "  whole machine: %.0f %% busy across all CPUs\n", 100*float64(after.machineBusy-before.machineBusy)/float64(total))
		}

		if each := coresBetween(before.cores, after.cores); each != "" {
			fmt.Fprintf(&b, "  each CPU, %% busy: %s\n", each)
		}

		if after.loadErr == nil {
			fmt.Fprintf(&b, "  threads running or waiting for a CPU, average of the last minute: %.1f on %d CPUs\n", after.load, runtime.NumCPU())
		}
	}

	if profileErr != nil {
		fmt.Fprintf(&b, "  no cpu.pprof: %v\n", profileErr)
	}

	// Whether the process waits for the disk, and whether the machine is
	// short of memory, which is what turns reads of a large database file
	// from memory copies into disk reads.
	fmt.Fprintf(&b, "\ndisk and memory over the same time:\n  %s\n  %s\n\n", diskBetween(before, after), memoryAt(after))

	if p, err := process.NewProcess(int32(os.Getpid())); err == nil { //nolint:gosec // A pid fits.
		if mem, err := p.MemoryInfo(); err == nil {
			fmt.Fprintf(&b, "resident memory: %.1f MiB\n", float64(mem.RSS)/(1<<20))
		}
	}

	fmt.Fprintf(&b, "goroutines: %d\n", runtime.NumGoroutine())
	fmt.Fprintf(&b, "cgo calls since start: %d\n\n", runtime.NumCgoCall())

	// How long goroutines wait for a thread to run on, and how long the
	// garbage collector stops the world: the two ways the Go runtime itself
	// can make everything slow.
	samples := []metrics.Sample{
		{Name: "/sched/latencies:seconds"},
		{Name: "/sched/pauses/total/gc:seconds"},
		{Name: "/sched/gomaxprocs:threads"},
	}
	metrics.Read(samples)
	for _, s := range samples {
		switch s.Value.Kind() {
		case metrics.KindFloat64Histogram:
			h := s.Value.Float64Histogram()
			fmt.Fprintf(&b, "%s since start: p50 %s, p99 %s, p99.9 %s\n", s.Name,
				histogramQuantile(h, 0.50), histogramQuantile(h, 0.99), histogramQuantile(h, 0.999))
		case metrics.KindUint64:
			fmt.Fprintf(&b, "%s: %d\n", s.Name, s.Value.Uint64())
		}
	}

	return b.String()
}

// machineReport is the part of process.txt that says why a daemon that uses
// little CPU is slow all the same: whether its disk reads were real and how
// long the disk took for them, whether it had to wait for a CPU and for
// which other process, and whether the machine was short of memory.
func machineReport(before, after usage, machineBefore, machineAfter machineReading, dir string) string {
	var b strings.Builder

	section := func(title string, lines []string) {
		fmt.Fprintf(&b, "\n%s:\n", title)

		for _, l := range lines {
			fmt.Fprintf(&b, "  %s\n", l)
		}
	}

	section("what the operating system counted over the same time", osBetween(before.sys, after.sys))
	section("disks of the machine over the same time", disksBetween(machineBefore, machineAfter))
	section("volume of the data directory", []string{volumeOf(dir)})
	section("processes that used the most CPU over the same time, 100 % being one CPU", topProcesses(machineBefore, machineAfter))

	return b.String()
}

// schedulingSections is the part of process.txt that says why the daemon
// does not get a CPU: who else used them, of every user of the machine, how
// the operating system treats the daemon, and what a thread of the daemon
// gets when it asks for a CPU in each class. A section with nothing in it
// is left out, which is every one of them where the platform has no such
// thing.
func schedulingSections(busiest, scheduling, probes []string, probeFor time.Duration) string {
	var b strings.Builder

	section := func(title string, lines []string) {
		if len(lines) == 0 {
			return
		}

		fmt.Fprintf(&b, "\n%s:\n", title)

		for _, l := range lines {
			fmt.Fprintf(&b, "  %s\n", l)
		}
	}

	section("processes of every user by CPU over the same time, from the process list, 100 % being one CPU", busiest)
	section("how the operating system treats this process", scheduling)
	section(fmt.Sprintf("what one thread of this process got when it tried to use a CPU for %s, one class after the other", probeFor), probes)

	return b.String()
}

// usageBetween describes the load between two readings on one line.
func usageBetween(before, after usage) string {
	var b strings.Builder

	window := after.at.Sub(before.at)

	switch {
	case before.err != nil || after.err != nil || window <= 0:
		b.WriteString("cpu unavailable")
	default:
		fmt.Fprintf(&b, "process %.0f %% of one CPU", 100*float64(after.process-before.process)/float64(window))

		if total := after.machineTotal - before.machineTotal; total > 0 {
			fmt.Fprintf(&b, ", machine %.0f %% busy", 100*float64(after.machineBusy-before.machineBusy)/float64(total))
		}

		if each := coresBetween(before.cores, after.cores); each != "" {
			fmt.Fprintf(&b, ", each CPU %s", each)
		}
	}

	b.WriteString(osTimeline(before.sys, after.sys))
	fmt.Fprintf(&b, ", %s, %s", diskBetween(before, after), memoryAt(after))

	return b.String()
}

// diskBetween says how much the process went to the disk between two
// readings.
func diskBetween(before, after usage) string {
	if before.resErr != nil || after.resErr != nil {
		return "disk counters unavailable"
	}

	// macOS does not count reads and writes of file data here; the figures
	// that do are in the section the operating system fills.
	if runtime.GOOS == "darwin" {
		return fmt.Sprintf("major page faults %d", after.res.majorFaults-before.res.majorFaults)
	}

	return fmt.Sprintf("major page faults %d, block reads %d, block writes %d",
		after.res.majorFaults-before.res.majorFaults,
		after.res.blockReads-before.res.blockReads,
		after.res.blockWrites-before.res.blockWrites)
}

// memoryAt says how much memory the machine had left at a reading.
func memoryAt(u usage) string {
	if u.memErr != nil {
		return "memory unavailable"
	}

	const gib = 1 << 30

	return fmt.Sprintf("memory available %.1f of %.1f GiB, swap used %.1f GiB",
		float64(u.memAvailable)/gib, float64(u.memTotal)/gib, float64(u.swapUsed)/gib)
}

// histogramQuantile returns the upper bound of the bucket holding quantile q
// of a histogram of seconds.
func histogramQuantile(h *metrics.Float64Histogram, q float64) time.Duration {
	var total uint64

	for _, c := range h.Counts {
		total += c
	}

	if total == 0 {
		return 0
	}

	target := uint64(float64(total) * q)
	var seen uint64

	for i, c := range h.Counts {
		seen += c
		if seen > target {
			// Buckets has one more element than Counts; the last upper
			// bound can be +Inf, in which case the lower one is the
			// best that can be said.
			upper := h.Buckets[i+1]
			if upper > 1e9 {
				upper = h.Buckets[i]
			}

			return time.Duration(upper * float64(time.Second))
		}
	}

	return 0
}

// watchPerfDebug turns performance debugging on with the given threshold
// and writes a capture under dataDir each time it starts, until ctx is done.
// A zero threshold turns detection off, and with it the recording and the
// captures.
func watchPerfDebug(ctx context.Context, threshold time.Duration, dataDir string, log *zap.Logger) {
	sqlitex.SetPerfDebugThreshold(threshold)

	if threshold <= 0 {
		sqlitex.OnPerfDebug(nil)
		return
	}

	rec := newPerfDebugRecorder(dataDir, log)
	sqlitex.OnPerfDebug(func(ep sqlitex.PerfDebugEvent) {
		if ctx.Err() != nil {
			return
		}

		// The desktop app reads this line. It records its own side into the
		// directory, which is not there when there was an error.
		appDir, err := rec.makeAppDir(ep)
		log.Warn("PerfDebugStarted",
			zap.String("caller", ep.Caller),
			zap.Duration("hold", ep.Hold),
			zap.String("appDir", appDir),
			zap.Error(err),
		)

		c, err := rec.capture(ctx, ep)
		if err != nil {
			path := ""
			if c != nil {
				path = c.path
			}

			_ = os.RemoveAll(rec.appDir(ep))

			log.Warn("PerfDebugCaptureFailed", zap.String("path", path), zap.Error(err))

			return
		}

		log.Warn("PerfDebugCaptured", zap.String("path", c.path))

		if err := rec.follow(ctx, c); err != nil {
			log.Warn("PerfDebugFollowFailed", zap.String("path", c.path), zap.Error(err))
		}
	})
}
