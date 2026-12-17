//go:build !darwin && !linux

package daemon

import (
	"errors"
	"time"
)

// readOS reports that this platform has no such counters.
func readOS() osReading {
	return osReading{err: errors.New("not available on this platform")}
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
