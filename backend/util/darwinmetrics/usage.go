//go:build darwin
// +build darwin

package darwinmetrics

// #include <stdint.h>
// #include <sys/types.h>
// #include <unistd.h>
// #include <libproc.h>
// #include <mach/mach.h>
// #include <mach/mach_time.h>
// #include <sys/resource.h>
// #include <sys/sysctl.h>
//
// typedef struct {
//     // Whether each group below could be read.
//     int have_process;
//     int have_machine;
//     int have_pressure;
//
//     // This process. Times are in mach time units.
//     uint64_t disk_bytes_read;
//     uint64_t disk_bytes_written;
//     uint64_t pageins;
//     uint64_t user_time;
//     uint64_t system_time;
//     uint64_t runnable_time;
//     uint64_t qos_default;
//     uint64_t qos_maintenance;
//     uint64_t qos_background;
//     uint64_t qos_utility;
//     uint64_t qos_legacy;
//     uint64_t qos_user_initiated;
//     uint64_t qos_user_interactive;
//     uint32_t timebase_numer;
//     uint32_t timebase_denom;
//     int io_policy;
//     int background;
//
//     // CPU time on performance cores, and how many cores of each kind the
//     // machine has. Only machines with two kinds of cores have these.
//     int have_core_kinds;
//     int have_performance_time;
//     uint64_t performance_time;
//     int performance_cores;
//     int efficiency_cores;
//
//     // Threads of this process, and how many of them are running.
//     int have_threads;
//     int threads;
//     int threads_running;
//
//     // The whole machine, in pages.
//     uint64_t vm_pageins;
//     uint64_t vm_pageouts;
//     uint64_t vm_swapins;
//     uint64_t vm_swapouts;
//     uint64_t vm_compressions;
//     uint64_t vm_decompressions;
//     int pressure_level;
// } seed_usage;
//
// static void seed_usage_read(seed_usage *out) {
//     struct rusage_info_v4 info;
//     if (proc_pid_rusage(getpid(), RUSAGE_INFO_V4, (rusage_info_t *)&info) == 0) {
//         out->have_process = 1;
//         out->disk_bytes_read = info.ri_diskio_bytesread;
//         out->disk_bytes_written = info.ri_diskio_byteswritten;
//         out->pageins = info.ri_pageins;
//         out->user_time = info.ri_user_time;
//         out->system_time = info.ri_system_time;
//         out->runnable_time = info.ri_runnable_time;
//         out->qos_default = info.ri_cpu_time_qos_default;
//         out->qos_maintenance = info.ri_cpu_time_qos_maintenance;
//         out->qos_background = info.ri_cpu_time_qos_background;
//         out->qos_utility = info.ri_cpu_time_qos_utility;
//         out->qos_legacy = info.ri_cpu_time_qos_legacy;
//         out->qos_user_initiated = info.ri_cpu_time_qos_user_initiated;
//         out->qos_user_interactive = info.ri_cpu_time_qos_user_interactive;
//     }
//
// #ifdef RUSAGE_INFO_V6
//     // Older systems do not know this version; the call then fails and the
//     // figure is left out.
//     struct rusage_info_v6 info6;
//     if (proc_pid_rusage(getpid(), RUSAGE_INFO_V6, (rusage_info_t *)&info6) == 0) {
//         out->have_performance_time = 1;
//         out->performance_time = info6.ri_user_ptime + info6.ri_system_ptime;
//     }
// #endif
//
//     // Level 0 is the fastest kind of core. Intel machines have one level.
//     int levels = 0;
//     size_t levels_size = sizeof(levels);
//     if (sysctlbyname("hw.nperflevels", &levels, &levels_size, NULL, 0) == 0 && levels > 1) {
//         int fast = 0, slow = 0;
//         size_t fast_size = sizeof(fast), slow_size = sizeof(slow);
//         if (sysctlbyname("hw.perflevel0.logicalcpu", &fast, &fast_size, NULL, 0) == 0 &&
//             sysctlbyname("hw.perflevel1.logicalcpu", &slow, &slow_size, NULL, 0) == 0) {
//             out->have_core_kinds = 1;
//             out->performance_cores = fast;
//             out->efficiency_cores = slow;
//         }
//     }
//
//     struct proc_taskinfo tinfo;
//     if (proc_pidinfo(getpid(), PROC_PIDTASKINFO, 0, &tinfo, sizeof(tinfo)) == (int)sizeof(tinfo)) {
//         out->have_threads = 1;
//         out->threads = tinfo.pti_threadnum;
//         out->threads_running = tinfo.pti_numrunning;
//     }
//
//     mach_timebase_info_data_t tb;
//     if (mach_timebase_info(&tb) == KERN_SUCCESS) {
//         out->timebase_numer = tb.numer;
//         out->timebase_denom = tb.denom;
//     }
//
//     out->io_policy = getiopolicy_np(IOPOL_TYPE_DISK, IOPOL_SCOPE_PROCESS);
//     out->background = getpriority(PRIO_DARWIN_PROCESS, 0);
//
//     vm_statistics64_data_t vm;
//     mach_msg_type_number_t count = HOST_VM_INFO64_COUNT;
//     mach_port_t host = mach_host_self();
//     if (host_statistics64(host, HOST_VM_INFO64, (host_info64_t)&vm, &count) == KERN_SUCCESS) {
//         out->have_machine = 1;
//         out->vm_pageins = vm.pageins;
//         out->vm_pageouts = vm.pageouts;
//         out->vm_swapins = vm.swapins;
//         out->vm_swapouts = vm.swapouts;
//         out->vm_compressions = vm.compressions;
//         out->vm_decompressions = vm.decompressions;
//     }
//     mach_port_deallocate(mach_task_self(), host);
//
//     int level = 0;
//     size_t size = sizeof(level);
//     if (sysctlbyname("kern.memorystatus_vm_pressure_level", &level, &size, NULL, 0) == 0) {
//         out->have_pressure = 1;
//         out->pressure_level = level;
//     }
// }
import "C"

import (
	"errors"
	"fmt"
	"time"
)

// QoSTime is the CPU time the process used in one of the quality-of-service
// classes macOS schedules threads by.
type QoSTime struct {
	Class string
	Time  time.Duration
}

// Usage is what macOS has counted for this process and for the machine. The
// counters are totals since the process or the machine started; two readings
// give what happened in between.
type Usage struct {
	// DiskBytesRead and DiskBytesWritten are what the process moved to and
	// from storage. A read answered from the file cache is not counted.
	DiskBytesRead    uint64
	DiskBytesWritten uint64
	// PageIns counts the pages the process had to get back from disk.
	PageIns uint64
	// CPUTime is the user plus system CPU time of the process.
	CPUTime time.Duration
	// RunnableTime is how long the threads of the process were ready to run
	// and waited for a CPU.
	RunnableTime time.Duration
	// QoS is the CPU time by quality-of-service class, lowest class first.
	QoS []QoSTime
	// DiskPriority is the I/O policy of the process, which decides whether
	// macOS delays its disk requests in favour of other processes.
	DiskPriority string
	// Background says whether the process as a whole runs as a background
	// process, which lowers its CPU, disk and network priority.
	Background string

	// HasCoreKinds says the machine has performance and efficiency cores,
	// and PerformanceCores and EfficiencyCores how many of each.
	HasCoreKinds     bool
	PerformanceCores int
	EfficiencyCores  int
	// HasPerformanceTime says PerformanceCPUTime could be read, which is
	// the part of CPUTime the process spent on performance cores. A process
	// macOS keeps on the efficiency cores has almost none.
	HasPerformanceTime bool
	PerformanceCPUTime time.Duration
	// HasThreads says Threads and ThreadsRunning could be read: the threads
	// the process has, and those among them running at this moment.
	HasThreads     bool
	Threads        int
	ThreadsRunning int

	// HasMachine says the machine counters below could be read.
	HasMachine bool
	// MachinePageIns and MachinePageOuts count pages read from and written
	// to files and swap by the whole machine.
	MachinePageIns  uint64
	MachinePageOuts uint64
	// MachineSwapIns and MachineSwapOuts count pages moved from and to the
	// swap file.
	MachineSwapIns  uint64
	MachineSwapOuts uint64
	// MachineCompressions and MachineDecompressions count pages the memory
	// compressor packed and unpacked.
	MachineCompressions   uint64
	MachineDecompressions uint64
	// MemoryPressure is the memory pressure level macOS reports: normal,
	// warning or critical. Empty when it could not be read.
	MemoryPressure string
}

// ReadUsage reads the counters of this process and of the machine.
func ReadUsage() (Usage, error) {
	var raw C.seed_usage

	C.seed_usage_read(&raw)

	if raw.have_process == 0 {
		return Usage{}, errors.New("proc_pid_rusage failed")
	}

	// Mach time units are nanoseconds on Intel and 125/3 of one on Apple
	// silicon.
	numer, denom := uint64(raw.timebase_numer), uint64(raw.timebase_denom)
	if numer == 0 || denom == 0 {
		numer, denom = 1, 1
	}

	mach := func(v C.uint64_t) time.Duration {
		return time.Duration(uint64(v) / denom * numer) //nolint:gosec // CPU times fit.
	}

	u := Usage{
		DiskBytesRead:    uint64(raw.disk_bytes_read),
		DiskBytesWritten: uint64(raw.disk_bytes_written),
		PageIns:          uint64(raw.pageins),
		CPUTime:          mach(raw.user_time) + mach(raw.system_time),
		RunnableTime:     mach(raw.runnable_time),
		QoS: []QoSTime{
			{Class: "maintenance", Time: mach(raw.qos_maintenance)},
			{Class: "background", Time: mach(raw.qos_background)},
			{Class: "utility", Time: mach(raw.qos_utility)},
			{Class: "default", Time: mach(raw.qos_default)},
			{Class: "unspecified", Time: mach(raw.qos_legacy)},
			{Class: "user-initiated", Time: mach(raw.qos_user_initiated)},
			{Class: "user-interactive", Time: mach(raw.qos_user_interactive)},
		},
		DiskPriority: diskPriorityName(int(raw.io_policy)),
		Background:   backgroundName(int(raw.background)),
	}

	if raw.have_core_kinds != 0 {
		u.HasCoreKinds = true
		u.PerformanceCores = int(raw.performance_cores)
		u.EfficiencyCores = int(raw.efficiency_cores)

		// Without two kinds of cores the split says nothing.
		if raw.have_performance_time != 0 {
			u.HasPerformanceTime = true
			u.PerformanceCPUTime = mach(raw.performance_time)
		}
	}

	if raw.have_threads != 0 {
		u.HasThreads = true
		u.Threads = int(raw.threads)
		u.ThreadsRunning = int(raw.threads_running)
	}

	if raw.have_machine != 0 {
		u.HasMachine = true
		u.MachinePageIns = uint64(raw.vm_pageins)
		u.MachinePageOuts = uint64(raw.vm_pageouts)
		u.MachineSwapIns = uint64(raw.vm_swapins)
		u.MachineSwapOuts = uint64(raw.vm_swapouts)
		u.MachineCompressions = uint64(raw.vm_compressions)
		u.MachineDecompressions = uint64(raw.vm_decompressions)
	}

	if raw.have_pressure != 0 {
		u.MemoryPressure = pressureName(int(raw.pressure_level))
	}

	return u, nil
}

// diskPriorityName names an I/O policy from sys/resource.h.
func diskPriorityName(policy int) string {
	switch policy {
	case 0:
		return "default"
	case 1:
		return "important (not throttled)"
	case 2:
		return "passive"
	case 3:
		return "throttle (delayed when other processes use the disk)"
	case 4:
		return "utility (delayed when other processes use the disk)"
	case 5:
		return "standard"
	default:
		return fmt.Sprintf("unknown (%d)", policy)
	}
}

// backgroundName names the result of getpriority(PRIO_DARWIN_PROCESS).
func backgroundName(v int) string {
	switch v {
	case 0:
		return "no"
	case 1:
		return "yes"
	default:
		return fmt.Sprintf("unknown (%d)", v)
	}
}

// pressureName names a kern.memorystatus_vm_pressure_level value.
func pressureName(level int) string {
	switch level {
	case 1:
		return "normal"
	case 2:
		return "warning"
	case 4:
		return "critical"
	default:
		return fmt.Sprintf("unknown (%d)", level)
	}
}
