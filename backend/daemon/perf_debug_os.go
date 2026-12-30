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

	"github.com/shirou/gopsutil/v4/disk"
	"github.com/shirou/gopsutil/v4/process"
)

// perfDebugTopProcesses is how many processes a capture lists by CPU use.
const perfDebugTopProcesses = 8

// counterUnit says how the value of an osCounter is written.
type counterUnit int

const (
	unitBytes counterUnit = iota
	unitPages
	// unitDuration is a time in nanoseconds.
	unitDuration
)

// osCounter is a running total kept by the operating system. One value says
// little; the difference between two readings says what happened in between.
type osCounter struct {
	name  string
	value uint64
	unit  counterUnit
	// skipZero leaves the counter out when nothing was counted.
	skipZero bool
	// timeline is the short name the counter has in a line of the
	// timeline. A counter without one is not in the timeline.
	timeline string
}

// osReading is what the operating system says about the things that make a
// process wait without using the CPU: disk reads that were real, time spent
// ready to run with no CPU to run on, a lowered priority, memory pressure.
// The debug page sees only that a statement took long; these say why.
//
// Each platform fills it with what it has, see readOS.
type osReading struct {
	counters []osCounter
	// facts are states, not totals: one line each.
	facts []string
	err   error
}

// osBetween describes what the operating system counted between two
// readings, one line per counter, followed by the facts of the second.
func osBetween(before, after osReading) []string {
	if before.err != nil {
		return []string{"unavailable: " + before.err.Error()}
	}

	if after.err != nil {
		return []string{"unavailable: " + after.err.Error()}
	}

	earlier := make(map[string]uint64, len(before.counters))
	for _, c := range before.counters {
		earlier[c.name] = c.value
	}

	var lines []string

	for _, c := range after.counters {
		prev, ok := earlier[c.name]
		if !ok || c.value < prev {
			continue
		}

		d := c.value - prev
		if d == 0 && c.skipZero {
			continue
		}

		switch c.unit {
		case unitBytes:
			lines = append(lines, fmt.Sprintf("%s: %.1f MiB", c.name, float64(d)/(1<<20)))
		case unitPages:
			lines = append(lines, fmt.Sprintf("%s: %d pages", c.name, d))
		case unitDuration:
			lines = append(lines, fmt.Sprintf("%s: %s", c.name, time.Duration(d).Round(time.Millisecond))) //nolint:gosec // A difference of two times.
		}
	}

	return append(lines, after.facts...)
}

// osTimeline writes the counters that have a place in the timeline, for the
// time between two readings, as the end of a line. It is empty when there
// are none.
func osTimeline(before, after osReading) string {
	if before.err != nil || after.err != nil {
		return ""
	}

	earlier := make(map[string]uint64, len(before.counters))
	for _, c := range before.counters {
		earlier[c.name] = c.value
	}

	var b strings.Builder

	for _, c := range after.counters {
		prev, ok := earlier[c.name]
		if c.timeline == "" || c.unit != unitDuration || !ok || c.value < prev {
			continue
		}

		fmt.Fprintf(&b, ", %s %s", c.timeline, time.Duration(c.value-prev).Round(time.Millisecond)) //nolint:gosec // A difference of two times.
	}

	return b.String()
}

// machineReading is what every process and every disk of the machine has
// done so far. It is read only around a capture: unlike the rest, it costs a
// system call per running process.
type machineReading struct {
	at time.Time
	// cpu is the user plus system CPU time by process id. Processes the
	// daemon is not allowed to look at are missing.
	cpu     map[int32]time.Duration
	cpuErr  error
	disks   map[string]disk.IOCountersStat
	diskErr error
}

func readMachine() machineReading {
	m := machineReading{at: time.Now()}

	procs, err := process.Processes()
	if err != nil {
		m.cpuErr = err
	} else {
		m.cpu = make(map[int32]time.Duration, len(procs))

		for _, p := range procs {
			t, err := p.Times()
			if err != nil {
				continue
			}

			m.cpu[p.Pid] = time.Duration((t.User + t.System) * float64(time.Second))
		}
	}

	m.disks, m.diskErr = disk.IOCounters()

	return m
}

// topProcesses lists the processes that used the most CPU between two
// readings. A daemon that is slow while it uses little CPU is often slow
// because of what else runs on the machine; this names it.
func topProcesses(before, after machineReading) []string {
	if before.cpuErr != nil {
		return []string{"unavailable: " + before.cpuErr.Error()}
	}

	if after.cpuErr != nil {
		return []string{"unavailable: " + after.cpuErr.Error()}
	}

	window := after.at.Sub(before.at)
	if window <= 0 {
		return []string{"unavailable: no time passed"}
	}

	type used struct {
		pid int32
		cpu time.Duration
	}

	var all []used

	for pid, now := range after.cpu {
		// A process that started in between has all of its time in it.
		if d := now - before.cpu[pid]; d > 0 {
			all = append(all, used{pid: pid, cpu: d})
		}
	}

	sort.Slice(all, func(i, j int) bool {
		if all[i].cpu != all[j].cpu {
			return all[i].cpu > all[j].cpu
		}

		return all[i].pid < all[j].pid
	})

	if len(all) > perfDebugTopProcesses {
		all = all[:perfDebugTopProcesses]
	}

	self := int32(os.Getpid()) //nolint:gosec // A pid fits.
	lines := make([]string, 0, len(all)+1)

	for _, u := range all {
		name := "?"

		if p, err := process.NewProcess(u.pid); err == nil {
			if n, err := p.Name(); err == nil && n != "" {
				name = n
			}
		}

		if u.pid == self {
			name += " (this process)"
		}

		// 100 % is one CPU fully used, as in top.
		lines = append(lines, fmt.Sprintf("%3.0f %%  %s, pid %d", 100*float64(u.cpu)/float64(window), name, u.pid))
	}

	return append(lines, fmt.Sprintf("%d processes could be read; the ones of other users may be missing", len(after.cpu)))
}

// disksBetween describes what each disk of the machine did between two
// readings. The time per read is the one figure that tells a disk that is
// slow or busy from a process whose reads are being held back: in the first
// case it is high for everyone, in the second it is low while the daemon's
// own reads take long.
func disksBetween(before, after machineReading) []string {
	if before.diskErr != nil {
		return []string{"unavailable: " + before.diskErr.Error()}
	}

	if after.diskErr != nil {
		return []string{"unavailable: " + after.diskErr.Error()}
	}

	names := make([]string, 0, len(after.disks))
	for name := range after.disks {
		names = append(names, name)
	}

	sort.Strings(names)

	var lines []string

	for _, name := range names {
		a, b := after.disks[name], before.disks[name]
		if a.ReadCount < b.ReadCount || a.WriteCount < b.WriteCount {
			continue
		}

		reads, writes := a.ReadCount-b.ReadCount, a.WriteCount-b.WriteCount
		if reads == 0 && writes == 0 {
			continue
		}

		lines = append(lines, fmt.Sprintf("%s: %s; %s", name,
			diskOps("reads", reads, a.ReadBytes-b.ReadBytes, a.ReadTime-b.ReadTime),
			diskOps("writes", writes, a.WriteBytes-b.WriteBytes, a.WriteTime-b.WriteTime)))
	}

	if len(lines) == 0 {
		return []string{"no disk did anything"}
	}

	return lines
}

// diskOps writes one direction of a disk's activity; ms is the total time
// the operations took, in milliseconds.
func diskOps(what string, count, bytes, ms uint64) string {
	if count == 0 {
		return "0 " + what
	}

	return fmt.Sprintf("%d %s, %.1f MiB, %.2f ms each", count, what, float64(bytes)/(1<<20), float64(ms)/float64(count))
}

// volumeOf describes the volume a directory is on. A database on a network
// share or an external disk is slow for reasons no other figure shows.
func volumeOf(dir string) string {
	u, err := disk.Usage(dir)
	if err != nil {
		return "unavailable: " + err.Error()
	}

	var b strings.Builder

	fmt.Fprintf(&b, "file system %s, %.1f GiB free of %.1f GiB", u.Fstype, float64(u.Free)/(1<<30), float64(u.Total)/(1<<30))

	// The partition with the longest mount point that holds the directory
	// is the one it is on.
	parts, err := disk.Partitions(true)
	if err != nil {
		return b.String()
	}

	var best disk.PartitionStat

	for _, p := range parts {
		under := dir == p.Mountpoint || strings.HasPrefix(dir, strings.TrimSuffix(p.Mountpoint, string(os.PathSeparator))+string(os.PathSeparator))
		if under && len(p.Mountpoint) > len(best.Mountpoint) {
			best = p
		}
	}

	if best.Mountpoint != "" {
		fmt.Fprintf(&b, ", device %s mounted at %s (%s)", best.Device, best.Mountpoint, strings.Join(best.Opts, ","))
	}

	return b.String()
}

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
	// these columns; the name is last because it can hold spaces. rss is the
	// memory of each process that is in RAM, without what is compressed.
	psColumns = "pid,ppid,user,pri,nice,stat,rss,time,comm"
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
