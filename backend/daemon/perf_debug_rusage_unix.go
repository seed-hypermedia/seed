//go:build unix

package daemon

import "syscall"

// readResourceUsage reads the disk counters the operating system keeps for
// this process.
func readResourceUsage() (resourceUsage, error) {
	var ru syscall.Rusage

	if err := syscall.Getrusage(syscall.RUSAGE_SELF, &ru); err != nil {
		return resourceUsage{}, err
	}

	return resourceUsage{
		majorFaults: int64(ru.Majflt),
		blockReads:  int64(ru.Inblock),
		blockWrites: int64(ru.Oublock),
	}, nil
}
