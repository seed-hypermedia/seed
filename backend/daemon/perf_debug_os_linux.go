//go:build linux

package daemon

import (
	"os"
	"strconv"
	"strings"
	"time"
)

// readOS reads what Linux counts for this process and the machine.
func readOS() osReading {
	var r osReading

	// Bytes that really went to storage, as opposed to the file cache.
	io, err := os.ReadFile("/proc/self/io")
	if err != nil {
		return osReading{err: err}
	}

	for line := range strings.Lines(string(io)) {
		key, value, _ := strings.Cut(strings.TrimSpace(line), ": ")

		n, err := strconv.ParseUint(value, 10, 64)
		if err != nil {
			continue
		}

		switch key {
		case "read_bytes":
			r.counters = append(r.counters, osCounter{name: "this process read from disk", value: n, unit: unitBytes})
		case "write_bytes":
			r.counters = append(r.counters, osCounter{name: "this process wrote to disk", value: n, unit: unitBytes})
		}
	}

	// Pressure stall information: how long at least one task on the machine
	// was held up for lack of each resource. Not every kernel has it.
	for _, res := range []string{"cpu", "io", "memory"} {
		data, err := os.ReadFile("/proc/pressure/" + res)
		if err != nil {
			continue
		}

		if total, ok := pressureTotal(string(data)); ok {
			r.counters = append(r.counters, osCounter{
				name:  "some task on the machine waited for " + res + " for",
				value: uint64(total), //nolint:gosec // Not negative.
				unit:  unitDuration,
			})
		}
	}

	return r
}

// pressureTotal returns the total of the "some" line of a /proc/pressure
// file, which the kernel gives in microseconds.
func pressureTotal(data string) (time.Duration, bool) {
	for line := range strings.Lines(data) {
		fields := strings.Fields(line)
		if len(fields) == 0 || fields[0] != "some" {
			continue
		}

		for _, f := range fields[1:] {
			if v, ok := strings.CutPrefix(f, "total="); ok {
				us, err := strconv.ParseInt(v, 10, 64)
				if err != nil {
					return 0, false
				}

				return time.Duration(us) * time.Microsecond, true
			}
		}
	}

	return 0, false
}

// processListCommands is empty: on this platform the daemon can read the
// processes of every user by itself.
func processListCommands(int) []systemCommand { return nil }

// appThreadCommands is empty: the trace of the desktop app has the CPU time of
// its threads, and this platform has no command that adds to it.
func appThreadCommands() []systemCommand { return nil }

// systemStateCommands is empty on this platform.
func systemStateCommands() []systemCommand { return nil }

// schedulingReport is empty: only macOS has classes of threads and kinds of
// cores that it matches with each other.
func schedulingReport(time.Duration) (state, probes []string) { return nil, nil }
