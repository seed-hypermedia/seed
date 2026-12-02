package daemon

import (
	"archive/zip"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"

	"seed/backend/util/sqlite/sqlitex"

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
	path, err := rec.capture(t.Context(), sqlitex.PerfDebugEvent{
		When:   when,
		Caller: "v3alpha.(*Server).ListDirectory",
		Hold:   37 * time.Second,
		// A window that has already closed, so the capture does not wait.
		DetailUntil: when,
	})
	require.NoError(t, err)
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
		path, err := rec.capture(t.Context(), sqlitex.PerfDebugEvent{When: at, DetailUntil: at})
		require.NoError(t, err)
		paths = append(paths, path)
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

func TestWatchPerfDebugOff(t *testing.T) {
	t.Cleanup(func() { sqlitex.SetPerfDebugThreshold(0) })
	dir := t.TempDir()
	watchPerfDebug(t.Context(), 0, dir, zap.NewNop())
	_, err := os.Stat(filepath.Join(dir, "debug"))
	require.ErrorIs(t, err, os.ErrNotExist, "nothing is created while detection is off")
}
