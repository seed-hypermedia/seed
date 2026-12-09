//go:build darwin

package daemon

import (
	"fmt"

	"seed/backend/util/darwinmetrics"
)

// readOS reads what macOS counts for this process and the machine.
func readOS() osReading {
	u, err := darwinmetrics.ReadUsage()
	if err != nil {
		return osReading{err: err}
	}

	r := osReading{
		counters: []osCounter{
			{name: "this process read from disk", value: u.DiskBytesRead, unit: unitBytes},
			{name: "this process wrote to disk", value: u.DiskBytesWritten, unit: unitBytes},
			{name: "this process paged in", value: u.PageIns, unit: unitPages},
			{name: "this process used the CPU for", value: uint64(u.CPUTime), unit: unitDuration},         //nolint:gosec // Not negative.
			{name: "its threads waited for a CPU for", value: uint64(u.RunnableTime), unit: unitDuration}, //nolint:gosec // Not negative.
		},
		facts: []string{
			"disk priority of this process: " + u.DiskPriority,
			"this process runs as a background process: " + u.Background,
		},
	}

	if u.HasPerformanceTime {
		r.counters = append(r.counters, osCounter{
			name:  "this process used performance cores for",
			value: uint64(u.PerformanceCPUTime), //nolint:gosec // Not negative.
			unit:  unitDuration,
		})
	}

	if u.HasCoreKinds {
		r.facts = append(r.facts, fmt.Sprintf("cores of the machine: %d performance, %d efficiency", u.PerformanceCores, u.EfficiencyCores))
	}

	if u.HasThreads {
		r.facts = append(r.facts, fmt.Sprintf("threads of this process: %d, of which running at this moment: %d", u.Threads, u.ThreadsRunning))
	}

	for _, q := range u.QoS {
		r.counters = append(r.counters, osCounter{
			name:  "CPU time in scheduling class " + q.Class,
			value: uint64(q.Time), //nolint:gosec // Not negative.
			unit:  unitDuration,
			// Most classes are never used; they would only be noise.
			skipZero: true,
		})
	}

	if u.HasMachine {
		r.counters = append(r.counters,
			osCounter{name: "machine paged in", value: u.MachinePageIns, unit: unitPages},
			osCounter{name: "machine paged out", value: u.MachinePageOuts, unit: unitPages},
			osCounter{name: "machine read from swap", value: u.MachineSwapIns, unit: unitPages},
			osCounter{name: "machine wrote to swap", value: u.MachineSwapOuts, unit: unitPages},
			osCounter{name: "machine compressed", value: u.MachineCompressions, unit: unitPages},
			osCounter{name: "machine decompressed", value: u.MachineDecompressions, unit: unitPages},
		)
	}

	if u.MemoryPressure != "" {
		r.facts = append(r.facts, "memory pressure: "+u.MemoryPressure)
	}

	return r
}
