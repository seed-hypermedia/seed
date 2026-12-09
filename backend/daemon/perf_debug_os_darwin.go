//go:build darwin

package daemon

import (
	"fmt"
	"time"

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
			{name: "this process used the CPU for", value: uint64(u.CPUTime), unit: unitDuration, timeline: "used the CPU for"},             //nolint:gosec // Not negative.
			{name: "its threads waited for a CPU for", value: uint64(u.RunnableTime), unit: unitDuration, timeline: "waited for a CPU for"}, //nolint:gosec // Not negative.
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
			// In the timeline too: it shows whether the performance cores
			// come back when the daemon recovers.
			timeline: "on performance cores for",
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

// schedulingReport says how macOS treats this process when it hands out CPU
// time, and what one thread of it gets in each class when it tries to use a
// CPU for probe. The first is a state; the second is a test, and the one
// that tells a machine with no CPU to spare from a process that is kept
// away from the CPUs it could have.
func schedulingReport(probe time.Duration) (state, probes []string) {
	s := darwinmetrics.ReadScheduling()

	orUnknown := func(v string) string {
		if v == "" {
			return "could not be read"
		}

		return v
	}

	state = []string{
		"kind of program macOS takes this process for: " + orUnknown(s.Role),
		"App Nap on this process: " + s.Suppression,
		"tiers this process asked for: " + orUnknown(s.BaseTiers),
		"tiers in force: " + orUnknown(s.EffectiveTiers),
		"class its main thread was started in: " + s.MainClass,
		fmt.Sprintf("nice value: %d", s.Nice),
		"thermal pressure of the machine: " + orUnknown(s.Thermal),
		"low power mode: " + orUnknown(s.LowPower),
	}

	for _, p := range darwinmetrics.ProbeQoS(probe) {
		asked := "class " + p.Asked
		if p.Asked == "none" {
			asked = "no class, as every thread of the daemon"
		}

		if !p.OK {
			probes = append(probes, asked+": the thread could not be started")
			continue
		}

		line := fmt.Sprintf("%s: got %s of CPU, started after %s", asked,
			p.CPU.Round(time.Millisecond), p.Waited.Round(100*time.Microsecond))

		if p.HasPerformance {
			line += fmt.Sprintf(", performance-core time of the process grew by %s", p.Performance.Round(time.Millisecond))
		}

		if p.Got != p.Asked {
			line += ", ran in class " + p.Got
		}

		if p.ChildClass != "" {
			line += ", a thread it starts is in class " + p.ChildClass
		}

		probes = append(probes, line)
	}

	return state, probes
}
