package daemon

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	// perfDebugCommandTimeout is how long one program of the operating
	// system may run, and perfDebugStateTimeout how long all of the ones
	// that describe the machine may take together. A machine that is slow
	// enough to be captured runs them slowly too.
	perfDebugCommandTimeout = 30 * time.Second
	perfDebugStateTimeout   = 90 * time.Second
	// perfDebugProbe is how long each thread of the scheduling test tries
	// to use the CPU.
	perfDebugProbe = 400 * time.Millisecond
	// perfDebugBusiest is how many processes a capture lists from the
	// process list of the operating system.
	perfDebugBusiest = 25
	// psColumns is what the process list asks for. parseProcessList reads
	// these columns; the name is last because it can hold spaces.
	psColumns = "pid,ppid,user,pri,nice,stat,time,comm"
)

// systemCommand is a program of the operating system whose output a capture
// keeps as it is. The daemon reads a handful of figures by itself; these
// are for everything else, so that a question nobody thought of when the
// capture was designed can still be answered from the file.
type systemCommand struct {
	// file is the file of the capture the output goes to, without ".txt".
	// Commands that share a file follow each other in it.
	file string
	argv []string
}

// runSystemCommand runs a command and returns what it printed, under a line
// that names it. A command that fails, or is not there, says so in its
// output: a capture is never lost over one of them.
func runSystemCommand(ctx context.Context, c systemCommand) []byte {
	var b bytes.Buffer

	fmt.Fprintf(&b, "$ %s\n", strings.Join(c.argv, " "))

	if len(c.argv) == 0 {
		return b.Bytes()
	}

	ctx, cancel := context.WithTimeout(ctx, perfDebugCommandTimeout)
	defer cancel()

	cmd := exec.CommandContext(ctx, c.argv[0], c.argv[1:]...) //nolint:gosec // Fixed programs with fixed arguments.
	// Without a locale the output keeps one format on every machine.
	cmd.Env = append(os.Environ(), "LC_ALL=C")

	out, err := cmd.CombinedOutput()
	b.Write(out)

	if err != nil {
		fmt.Fprintf(&b, "[failed: %v]\n", err)
	}

	b.WriteString("\n")

	return b.Bytes()
}

// systemSnapshot is the output of the system commands of one capture.
type systemSnapshot struct {
	lists []systemCommand
	// listed is closed when the lists of the start have been taken, and
	// done when every command started with the capture has ended.
	listed chan struct{}
	done   chan struct{}
	// files is written by the goroutine that runs those commands; it is
	// read only after done is closed.
	files map[string][]byte

	// startList is the process list taken when the capture started, and
	// startAt when.
	startList []byte
	startAt   time.Time
}

// startSystemSnapshot runs the commands in the background: first the lists,
// which are taken again when the capture ends so that the two can be
// compared, then the ones that describe the machine. The first of lists is
// the process list in psColumns.
func startSystemSnapshot(ctx context.Context, lists, state []systemCommand) *systemSnapshot {
	s := &systemSnapshot{
		lists:  lists,
		listed: make(chan struct{}),
		done:   make(chan struct{}),
		files:  map[string][]byte{},
	}

	go func() {
		defer close(s.done)

		for i, c := range lists {
			out := runSystemCommand(ctx, c)
			if i == 0 {
				s.startList, s.startAt = out, time.Now()
			}

			s.files[c.file+"-start.txt"] = out
		}

		close(s.listed)

		ctx, cancel := context.WithTimeout(ctx, perfDebugStateTimeout)
		defer cancel()

		for _, c := range state {
			name := c.file + ".txt"
			s.files[name] = append(s.files[name], runSystemCommand(ctx, c)...)
		}
	}()

	return s
}

// finish takes the lists again, waits for the commands started with the
// capture, and adds every output to files. It returns the lines that say
// which processes used the CPU in between, of every user of the machine.
func (s *systemSnapshot) finish(ctx context.Context, files map[string][]byte) []string {
	var (
		endList []byte
		endAt   time.Time
	)

	<-s.listed

	// Before waiting for the rest: the lists are compared with the ones
	// taken at the start, and the wait can be long.
	for i, c := range s.lists {
		out := runSystemCommand(ctx, c)
		if i == 0 {
			endList, endAt = out, time.Now()
		}

		files[c.file+"-end.txt"] = out
	}

	<-s.done

	for name, out := range s.files {
		files[name] = out
	}

	if len(s.lists) == 0 {
		return nil
	}

	return busiestProcesses(parseProcessList(s.startList), parseProcessList(endList), endAt.Sub(s.startAt), os.Getpid(), perfDebugBusiest)
}

// listedProcess is one line of the process list.
type listedProcess struct {
	user string
	// pri is the priority the operating system gives the process.
	pri  string
	name string
	// cpu is the CPU time the process has used since it started.
	cpu time.Duration
}

// parseProcessList reads a process list in psColumns, by process id. Lines
// that are not a process, such as the heading, are skipped.
func parseProcessList(out []byte) map[int]listedProcess {
	columns := strings.Split(psColumns, ",")
	user, pri, cpuTime := slices.Index(columns, "user"), slices.Index(columns, "pri"), slices.Index(columns, "time")

	procs := map[int]listedProcess{}

	for line := range strings.Lines(string(out)) {
		f := strings.Fields(line)
		if len(f) < len(columns) {
			continue
		}

		pid, err := strconv.Atoi(f[0])
		if err != nil {
			continue
		}

		cpu, ok := parseCPUTime(f[cpuTime])
		if !ok {
			continue
		}

		procs[pid] = listedProcess{
			user: f[user],
			pri:  f[pri],
			// The name is the path of the program; its last part is enough.
			name: path.Base(strings.Join(f[len(columns)-1:], " ")),
			cpu:  cpu,
		}
	}

	return procs
}

// parseCPUTime reads a CPU time as ps writes it: minutes, seconds and
// hundredths as in 12:34.56, with hours and days in front when it is long,
// as in 1-02:03:04.
func parseCPUTime(s string) (time.Duration, bool) {
	var days float64

	if d, rest, ok := strings.Cut(s, "-"); ok {
		v, err := strconv.Atoi(d)
		if err != nil {
			return 0, false
		}

		days, s = float64(v), rest
	}

	var total float64

	for part := range strings.SplitSeq(s, ":") {
		v, err := strconv.ParseFloat(part, 64)
		if err != nil {
			return 0, false
		}

		total = total*60 + v
	}

	const day = 24 * 60 * 60

	return time.Duration((days*day + total) * float64(time.Second)), true
}

// busiestProcesses lists the processes that used the most CPU between two
// process lists, and then how much the processes of other users used
// together. The daemon cannot read those by itself; the process list can,
// and on a machine where the daemon gets no CPU they are often the answer.
func busiestProcesses(before, after map[int]listedProcess, window time.Duration, self, limit int) []string {
	if len(after) == 0 || len(before) == 0 {
		return []string{"unavailable: the process list could not be read"}
	}

	if window <= 0 {
		return []string{"unavailable: no time passed"}
	}

	type used struct {
		pid int
		listedProcess
	}

	var (
		all    []used
		others time.Duration
		sum    time.Duration
	)

	owner := after[self].user

	for pid, now := range after {
		// A process that started in between has all of its time in it.
		d := now.cpu - before[pid].cpu
		if d <= 0 {
			continue
		}

		now.cpu = d
		all = append(all, used{pid: pid, listedProcess: now})
		sum += d

		if now.user != owner {
			others += d
		}
	}

	sort.Slice(all, func(i, j int) bool {
		if all[i].cpu != all[j].cpu {
			return all[i].cpu > all[j].cpu
		}

		return all[i].pid < all[j].pid
	})

	if len(all) > limit {
		all = all[:limit]
	}

	// 100 % is one CPU fully used, as in top.
	percent := func(d time.Duration) float64 { return 100 * float64(d) / float64(window) }
	lines := make([]string, 0, len(all)+1)

	for _, u := range all {
		name := u.name
		if u.pid == self {
			name += " (this process)"
		}

		lines = append(lines, fmt.Sprintf("%3.0f %%  %s, pid %d, user %s, priority %s", percent(u.cpu), name, u.pid, u.user, u.pri))
	}

	return append(lines, fmt.Sprintf("%d processes listed; all of them used %.0f %% together, those of other users than %s %.0f %%",
		len(after), percent(sum), owner, percent(others)))
}
