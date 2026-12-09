//go:build darwin

package daemon

import "strconv"

// processListCommands are taken when a capture starts and again when it
// ends. ps is allowed to read the processes of every user, which the daemon
// is not; -M lists the threads of the daemon with the priority each has at
// that moment. Only the names of the programs are listed, not their
// arguments.
func processListCommands(pid int) []systemCommand {
	return []systemCommand{
		{file: "processes", argv: []string{"/bin/ps", "-A", "-ww", "-o", psColumns}},
		{file: "threads", argv: []string{"/bin/ps", "-M", "-ww", "-p", strconv.Itoa(pid)}},
	}
}

// systemStateCommands describe the machine: which Mac and which macOS it
// is, the power source, low power mode and the limits macOS puts on the
// CPUs when the machine is hot, whether the machine is fully awake, and what
// top sees over five seconds.
func systemStateCommands() []systemCommand {
	return []systemCommand{
		{file: "system", argv: []string{"/usr/bin/sw_vers"}},
		{file: "system", argv: []string{
			"/usr/sbin/sysctl", "hw", "machdep.cpu", "kern.osproductversion", "kern.osversion",
			"kern.boottime", "kern.sleeptime", "kern.waketime", "kern.sched", "kern.sched_recommended_cores", "vm.loadavg",
		}},
		{file: "system", argv: []string{"/usr/bin/pmset", "-g"}},
		{file: "system", argv: []string{"/usr/bin/pmset", "-g", "batt"}},
		{file: "system", argv: []string{"/usr/bin/pmset", "-g", "therm"}},
		{file: "system", argv: []string{"/usr/bin/pmset", "-g", "systemstate"}},
		{file: "system", argv: []string{"/usr/bin/pmset", "-g", "assertions"}},
		{file: "top", argv: []string{
			"/usr/bin/top", "-l", "2", "-s", "5", "-n", "40", "-o", "cpu",
			"-stats", "pid,command,cpu,time,threads,state,user",
		}},
	}
}
