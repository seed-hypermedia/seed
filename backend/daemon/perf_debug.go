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
	"sort"
	"strings"
	"time"

	"seed/backend/util/sqlite/sqlitex"

	"github.com/shirou/gopsutil/v4/cpu"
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
}

func newPerfDebugRecorder(dataDir string, log *zap.Logger) *perfDebugRecorder {
	return &perfDebugRecorder{
		dir:         filepath.Join(dataDir, filepath.FromSlash(perfDebugDir)),
		profileFor:  perfDebugProfileDuration,
		dumps:       perfDebugDumps,
		keep:        perfDebugKeep,
		log:         log,
		writeSQLite: sqlitex.WriteDebugPage,
	}
}

// capture collects the evidence of one slowdown and writes it to a zip in
// the recorder's directory, returning the path of the file.
//
// The file is written twice. The first version is on disk as soon as the CPU
// profile is done, so a daemon that is killed or restarted while it is slow
// still leaves evidence behind. The second replaces it once the detail
// window has closed, with the debug page that holds the statement counters
// recorded during the window.
func (r *perfDebugRecorder) capture(ctx context.Context, ep sqlitex.PerfDebugEvent) (string, error) {
	if err := os.MkdirAll(r.dir, 0o700); err != nil {
		return "", err
	}

	path := filepath.Join(r.dir, "perf_debug-"+ep.When.Format("20060102-150405")+".zip")
	files := map[string][]byte{}

	before := readCPUUsage()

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
			return "", err
		}

		files[fmt.Sprintf("goroutines-%d.txt", i+1)] = stacks.Bytes()

		t.Reset(r.profileFor / time.Duration(max(r.dumps-1, 1)))
	}

	if profileErr == nil {
		pprof.StopCPUProfile()

		files["cpu.pprof"] = profile.Bytes()
	}

	after := readCPUUsage()

	for _, name := range []string{"mutex", "block"} {
		var b bytes.Buffer

		if err := pprof.Lookup(name).WriteTo(&b, 0); err == nil {
			files[name+".pprof"] = b.Bytes()
		}
	}

	files["process.txt"] = []byte(processReport(ep, before, after, profileErr))

	page, err := r.renderSQLite()
	if err != nil {
		return "", err
	}

	files["sqlite.html"] = page
	if err := writeZip(path, files); err != nil {
		return "", err
	}

	if wait := time.Until(ep.DetailUntil); wait > 0 {
		t := time.NewTimer(wait)
		select {
		case <-ctx.Done():
		case <-t.C:
		}

		t.Stop()
	}

	page, err = r.renderSQLite()
	if err != nil {
		return path, err
	}

	files["sqlite.html"] = page
	if err := writeZip(path, files); err != nil {
		return path, err
	}

	return path, r.prune()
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

	return nil
}

// writeZip writes files into a zip at path, replacing a previous version of
// it in one step so that a reader never sees half a file.
func writeZip(path string, files map[string][]byte) (err error) {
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

	if err := zw.Close(); err != nil {
		return err
	}

	if err := tmp.Close(); err != nil {
		return err
	}

	return os.Rename(tmp.Name(), path)
}

// cpuUsage is the CPU time used so far by this process and by the whole
// machine. Two readings give the load in between.
type cpuUsage struct {
	at time.Time
	// process is the user plus system CPU time of this process.
	process time.Duration
	// machineBusy and machineTotal are summed over every CPU.
	machineBusy  time.Duration
	machineTotal time.Duration
	// err says a reading could not be taken; the report then says so.
	err error
}

func readCPUUsage() cpuUsage {
	u := cpuUsage{at: time.Now()}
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

	idle := mt[0].Idle + mt[0].Iowait
	total := mt[0].User + mt[0].System + mt[0].Nice + mt[0].Irq + mt[0].Softirq + mt[0].Steal + idle
	u.machineBusy = seconds(total - idle)
	u.machineTotal = seconds(total)
	return u
}

// processReport describes the process and the machine around a capture. It
// answers the question the debug page cannot: was the daemon itself using
// the CPU, was something else using it, or was nobody.
func processReport(ep sqlitex.PerfDebugEvent, before, after cpuUsage, profileErr error) string {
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
	}

	if profileErr != nil {
		fmt.Fprintf(&b, "  no cpu.pprof: %v\n", profileErr)
	}

	b.WriteString("\n")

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

		log.Warn("PerfDebugStarted",
			zap.String("caller", ep.Caller),
			zap.Duration("hold", ep.Hold),
		)

		path, err := rec.capture(ctx, ep)
		if err != nil {
			log.Warn("PerfDebugCaptureFailed", zap.String("path", path), zap.Error(err))
			return
		}

		log.Warn("PerfDebugCaptured", zap.String("path", path))
	})
}
