//go:build !darwin && !linux

package daemon

import "errors"

// readOS reports that this platform has no such counters.
func readOS() osReading {
	return osReading{err: errors.New("not available on this platform")}
}
