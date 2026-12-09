package daemon

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"seed/backend/util/sqlite/sqlitex"

	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
)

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
	const start = `  PID  PPID USER       PRI NI STAT      TIME COMM
    1     0 root        37  0 Ss     1:00.00 /sbin/launchd
  300     1 root         4  0 Rs    10:00.00 /System/Library/Frameworks/CoreServices.framework/Support/mds_stores
  410     1 me          31  0 S      0:05.00 /Applications/Seed.app/Contents/Frameworks/Seed Helper (Renderer).app/Contents/MacOS/Seed Helper (Renderer)
  420   400 me          31  0 S      0:02.00 /Applications/Seed.app/Contents/Resources/seed-daemon-aarch64-apple-darwin
`

	const end = `  PID  PPID USER       PRI NI STAT      TIME COMM
    1     0 root        37  0 Ss     1:00.00 /sbin/launchd
  300     1 root         4  0 Rs    10:20.00 /System/Library/Frameworks/CoreServices.framework/Support/mds_stores
  410     1 me          31  0 S      0:09.00 /Applications/Seed.app/Contents/Frameworks/Seed Helper (Renderer).app/Contents/MacOS/Seed Helper (Renderer)
  420   400 me          31  0 S      0:03.00 /Applications/Seed.app/Contents/Resources/seed-daemon-aarch64-apple-darwin
  500     1 _spotlight   4  0 R      0:05.00 /usr/libexec/started later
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
echo "PID PPID USER PRI NI STAT TIME COMM"
echo "%[2]d 1 me 31 0 S 0:0$n.00 /opt/seed daemon"
echo "7 1 root 4 0 R 0:0$((n*3)).00 /usr/libexec/busy"`, counter, os.Getpid())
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
