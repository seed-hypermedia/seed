//go:build darwin
// +build darwin

package darwinmetrics

// #include <stdint.h>
// #include <time.h>
// #include <unistd.h>
// #include <pthread.h>
// #include <pthread/qos.h>
// #include <notify.h>
// #include <mach/mach.h>
// #include <sys/resource.h>
//
// // How many integers the largest task policy holds.
// #define SEED_POLICY_WORDS 16
//
// typedef struct {
//     // Each policy of the task: whether it could be read, and its words.
//     // The flavors are numbers because not every SDK names all of them.
//     int have_role;
//     int role;
//     int have_suppression;
//     int suppression[SEED_POLICY_WORDS];
//     int have_base_qos;
//     int base_qos[2];
//     int have_override_qos;
//     int override_qos[2];
//
//     // The class the main thread was started in, which the program that
//     // started this process chose.
//     unsigned int main_class;
//     int nice;
//
//     // What macOS announces about the machine.
//     int have_thermal;
//     uint64_t thermal;
//     int have_low_power;
//     uint64_t low_power;
// } seed_sched;
//
// static int seed_task_policy(int flavor, int *out, int words) {
//     integer_t buf[SEED_POLICY_WORDS];
//     mach_msg_type_number_t count = SEED_POLICY_WORDS;
//     boolean_t get_default = FALSE;
//     for (int i = 0; i < SEED_POLICY_WORDS; i++) {
//         buf[i] = 0;
//     }
//     if (task_policy_get(mach_task_self(), (task_policy_flavor_t)flavor, (task_policy_t)buf, &count, &get_default) != KERN_SUCCESS) {
//         return 0;
//     }
//     for (int i = 0; i < words && i < SEED_POLICY_WORDS; i++) {
//         out[i] = (int)buf[i];
//     }
//     return 1;
// }
//
// static int seed_notify_state(const char *name, uint64_t *out) {
//     int token = 0;
//     if (notify_register_check(name, &token) != 0) {
//         return 0;
//     }
//     uint64_t state = 0;
//     uint32_t rc = notify_get_state(token, &state);
//     notify_cancel(token);
//     if (rc != 0) {
//         return 0;
//     }
//     *out = state;
//     return 1;
// }
//
// static void seed_sched_read(seed_sched *out) {
//     // 1 is the role, 3 what App Nap does to the task, 8 and 9 the
//     // latency and throughput tiers asked for and in force.
//     out->have_role = seed_task_policy(1, &out->role, 1);
//     out->have_suppression = seed_task_policy(3, out->suppression, SEED_POLICY_WORDS);
//     out->have_base_qos = seed_task_policy(8, out->base_qos, 2);
//     out->have_override_qos = seed_task_policy(9, out->override_qos, 2);
//
//     out->main_class = (unsigned int)qos_class_main();
//     out->nice = getpriority(PRIO_PROCESS, 0);
//
//     out->have_thermal = seed_notify_state("com.apple.system.thermalpressurelevel", &out->thermal);
//     out->have_low_power = seed_notify_state("com.apple.system.lowpowermode", &out->low_power);
// }
//
// typedef struct {
//     // The class to ask for, or -1 to ask for none, as the Go runtime does.
//     int requested;
//     uint64_t spin_ns;
//
//     int ran;
//     uint64_t created_ns;
//     // How long the thread waited before it ran its first instruction.
//     uint64_t waited_ns;
//     // The CPU time the thread got while it tried to use spin_ns of it.
//     uint64_t cpu_ns;
//     unsigned int got_class;
//     // The class of a thread this one started without asking for a class.
//     int have_child;
//     unsigned int child_class;
// } seed_probe;
//
// static uint64_t seed_clock_ns(clockid_t clock) {
//     struct timespec ts;
//     if (clock_gettime(clock, &ts) != 0) {
//         return 0;
//     }
//     return (uint64_t)ts.tv_sec * 1000000000ull + (uint64_t)ts.tv_nsec;
// }
//
// static void *seed_probe_child(void *arg) {
//     unsigned int *out = (unsigned int *)arg;
//     *out = (unsigned int)qos_class_self();
//     return NULL;
// }
//
// static void *seed_probe_thread(void *arg) {
//     seed_probe *p = (seed_probe *)arg;
//     uint64_t start = seed_clock_ns(CLOCK_MONOTONIC);
//     p->waited_ns = start - p->created_ns;
//     p->got_class = (unsigned int)qos_class_self();
//
//     // Reading the clock takes no system call, so this only uses the CPU.
//     while (seed_clock_ns(CLOCK_MONOTONIC) - start < p->spin_ns) {
//     }
//     p->cpu_ns = seed_clock_ns(CLOCK_THREAD_CPUTIME_ID);
//
//     pthread_t child;
//     unsigned int child_class = 0;
//     if (pthread_create(&child, NULL, seed_probe_child, &child_class) == 0) {
//         pthread_join(child, NULL);
//         p->have_child = 1;
//         p->child_class = child_class;
//     }
//
//     p->ran = 1;
//     return NULL;
// }
//
// // seed_probe_run starts one thread, lets it try to use the CPU for
// // spin_ns and waits for it to end.
// static int seed_probe_run(seed_probe *p) {
//     pthread_attr_t attr;
//     if (pthread_attr_init(&attr) != 0) {
//         return 0;
//     }
//     if (p->requested >= 0 && pthread_attr_set_qos_class_np(&attr, (qos_class_t)p->requested, 0) != 0) {
//         pthread_attr_destroy(&attr);
//         return 0;
//     }
//
//     pthread_t thread;
//     p->created_ns = seed_clock_ns(CLOCK_MONOTONIC);
//     int rc = pthread_create(&thread, &attr, seed_probe_thread, p);
//     pthread_attr_destroy(&attr);
//     if (rc != 0) {
//         return 0;
//     }
//
//     pthread_join(thread, NULL);
//     return p->ran;
// }
//
// static int seed_qos_class(int index) {
//     switch (index) {
//     case 0: return (int)QOS_CLASS_BACKGROUND;
//     case 1: return (int)QOS_CLASS_UTILITY;
//     case 2: return (int)QOS_CLASS_DEFAULT;
//     case 3: return (int)QOS_CLASS_USER_INITIATED;
//     case 4: return (int)QOS_CLASS_USER_INTERACTIVE;
//     default: return -1;
//     }
// }
import "C"

import (
	"fmt"
	"strings"
	"time"
)

// Scheduling is how macOS treats this process when it hands out CPU time,
// and the state of the machine that changes how it hands it out. All of it
// is a state at one moment, not a total.
type Scheduling struct {
	// Role is the kind of program macOS takes the process for, such as a
	// foreground or a background application. Empty when it could not be
	// read.
	Role string
	// Suppression is what App Nap does to the process, or says that it
	// could not be read.
	Suppression string
	// BaseTiers and EffectiveTiers are the latency and throughput tiers the
	// process asked for and the ones in force. Tier 0 is the best; a
	// process that is held back has a high tier. Empty when not readable.
	BaseTiers      string
	EffectiveTiers string
	// MainClass is the quality-of-service class of the main thread, which
	// the program that started the process chose.
	MainClass string
	// Nice is the nice value of the process.
	Nice int
	// Thermal is the thermal pressure macOS announces: nominal, moderate,
	// heavy, trapping or sleeping. Empty when it could not be read.
	Thermal string
	// LowPower says whether macOS announces low power mode. Empty when it
	// could not be read.
	LowPower string
}

// ReadScheduling reads how macOS treats this process at this moment.
func ReadScheduling() Scheduling {
	var raw C.seed_sched

	C.seed_sched_read(&raw)

	s := Scheduling{
		MainClass:   qosClassName(uint(raw.main_class)),
		Nice:        int(raw.nice),
		Suppression: "could not be read",
	}

	if raw.have_role != 0 {
		s.Role = roleName(int(raw.role))
	}

	if raw.have_suppression != 0 {
		// The order of struct task_suppression_policy.
		names := []string{
			"active", "low CPU priority", "timers throttled", "disk throttled", "CPU limit",
			"suspended", "throughput tier", "CPU suppressed", "background sockets",
		}
		parts := make([]string, len(names))

		for i, name := range names {
			parts[i] = fmt.Sprintf("%s %d", name, int(raw.suppression[i]))
		}

		s.Suppression = strings.Join(parts, ", ")
	}

	if raw.have_base_qos != 0 {
		s.BaseTiers = tiersName(int(raw.base_qos[0]), int(raw.base_qos[1]))
	}

	if raw.have_override_qos != 0 {
		s.EffectiveTiers = tiersName(int(raw.override_qos[0]), int(raw.override_qos[1]))
	}

	if raw.have_thermal != 0 {
		s.Thermal = thermalName(uint64(raw.thermal))
	}

	if raw.have_low_power != 0 {
		s.LowPower = "off"
		if raw.low_power != 0 {
			s.LowPower = "on"
		}
	}

	return s
}

// QoSProbe is what one thread got when it tried to use the CPU for a fixed
// time in one quality-of-service class.
type QoSProbe struct {
	// Asked is the class the thread asked for; "none" is a thread that
	// asked for no class, which is what every thread of the Go runtime is.
	Asked string
	// Got is the class the thread found itself in.
	Got string
	// OK says the thread ran. The fields below are empty otherwise.
	OK bool
	// Wanted is the CPU time the thread tried to use, CPU what it got, and
	// Waited how long it took before it ran at all.
	Wanted time.Duration
	CPU    time.Duration
	Waited time.Duration
	// Performance is how much the CPU time of the whole process on
	// performance cores grew meanwhile, and HasPerformance whether that
	// could be read. Other threads of the process are in it too.
	Performance    time.Duration
	HasPerformance bool
	// ChildClass is the class of a thread the probe started without asking
	// for a class: whether a class passes from a thread to the threads it
	// starts. Empty when that thread could not be started.
	ChildClass string
}

// ProbeQoS starts one thread per quality-of-service class, one after the
// other, and lets each try to use the CPU for d. The first asks for no
// class, like the threads of the Go runtime. What each of them gets says
// whether a thread of this process can have a CPU, and a performance core,
// when it asks for one. It takes a little more than six times d.
func ProbeQoS(d time.Duration) []QoSProbe {
	asked := []string{"none", "background", "utility", "default", "user-initiated", "user-interactive"}
	out := make([]QoSProbe, 0, len(asked))

	for i, name := range asked {
		p := QoSProbe{Asked: name, Wanted: d}

		var raw C.seed_probe

		// The first asks for no class; seed_qos_class has the rest.
		raw.requested = C.seed_qos_class(C.int(i - 1))
		raw.spin_ns = C.uint64_t(d.Nanoseconds()) //nolint:gosec // Not negative.

		before, beforeErr := ReadUsage()

		if C.seed_probe_run(&raw) != 0 {
			p.OK = true
			p.Got = qosClassName(uint(raw.got_class))
			p.CPU = time.Duration(raw.cpu_ns)       //nolint:gosec // A CPU time fits.
			p.Waited = time.Duration(raw.waited_ns) //nolint:gosec // A wait fits.

			if raw.have_child != 0 {
				p.ChildClass = qosClassName(uint(raw.child_class))
			}

			after, afterErr := ReadUsage()
			if beforeErr == nil && afterErr == nil && before.HasPerformanceTime && after.HasPerformanceTime {
				p.HasPerformance = true
				p.Performance = after.PerformanceCPUTime - before.PerformanceCPUTime
			}
		}

		out = append(out, p)
	}

	return out
}

// qosClassName names a qos_class_t from sys/qos.h.
func qosClassName(class uint) string {
	switch class {
	case 0x00:
		return "none"
	case 0x05:
		return "maintenance"
	case 0x09:
		return "background"
	case 0x11:
		return "utility"
	case 0x15:
		return "default"
	case 0x19:
		return "user-initiated"
	case 0x21:
		return "user-interactive"
	default:
		return fmt.Sprintf("unknown (0x%x)", class)
	}
}

// roleName names a task_role_t from mach/task_policy.h.
func roleName(role int) string {
	names := map[int]string{
		-1: "reniced",
		0:  "unspecified",
		1:  "foreground application",
		2:  "background application",
		3:  "control application",
		4:  "graphics server",
		5:  "throttled application",
		6:  "application without a user interface",
		7:  "default application",
		8:  "background (darwinbg) application",
	}

	if name, ok := names[role]; ok {
		return name
	}

	return fmt.Sprintf("unknown (%d)", role)
}

// tiersName writes a latency and a throughput tier from mach/task_policy.h.
// A tier is 0xFF0000 plus one more than its number; zero is no tier.
func tiersName(latency, throughput int) string {
	tier := func(v int) string {
		if v == 0 {
			return "none"
		}

		return fmt.Sprintf("%d", v&0xFF-1)
	}

	return fmt.Sprintf("latency %s, throughput %s", tier(latency), tier(throughput))
}

// thermalName names an OSThermalPressureLevel of macOS.
func thermalName(level uint64) string {
	switch level {
	case 0:
		return "nominal"
	case 1:
		return "moderate"
	case 2:
		return "heavy"
	case 3:
		return "trapping"
	case 4:
		return "sleeping"
	default:
		return fmt.Sprintf("unknown (%d)", level)
	}
}
