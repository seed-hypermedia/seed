//go:build !unix

package daemon

import "errors"

// readResourceUsage reports that this platform has no such counters.
func readResourceUsage() (resourceUsage, error) {
	return resourceUsage{}, errors.New("not available on this platform")
}
