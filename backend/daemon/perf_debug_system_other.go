//go:build !darwin

package daemon

import "time"

// processListCommands is empty: on this platform the daemon can read the
// processes of every user by itself.
func processListCommands(int) []systemCommand { return nil }

// systemStateCommands is empty on this platform.
func systemStateCommands() []systemCommand { return nil }

// schedulingReport is empty: only macOS has classes of threads and kinds of
// cores that it matches with each other.
func schedulingReport(time.Duration) (state, probes []string) { return nil, nil }
