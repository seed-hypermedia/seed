package daemon

import (
	"fmt"
	"os"
	"sort"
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
