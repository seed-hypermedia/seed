// This file defines step_timed, the measuring variant of sqlite3_step.
// See the documentation on SetStepStats.

#ifdef __linux__
// glibc hides clock_gettime and its clock ids under -std=c99 unless asked
// for POSIX.1-2001. Other systems declare them without it.
#define _POSIX_C_SOURCE 200112L
#endif

#include "step_stats.h"

#ifdef _WIN32

#include <windows.h>

static int64_t filetime_ns(FILETIME ft) {
	ULARGE_INTEGER v;
	v.LowPart = ft.dwLowDateTime;
	v.HighPart = ft.dwHighDateTime;
	return (int64_t)v.QuadPart * 100;
}

static int64_t wall_now_ns(void) {
	LARGE_INTEGER freq, now;
	QueryPerformanceFrequency(&freq);
	QueryPerformanceCounter(&now);
	return (int64_t)((double)now.QuadPart * 1e9 / (double)freq.QuadPart);
}

static int64_t thread_cpu_now_ns(void) {
	FILETIME created, exited, kernel, user;
	if (!GetThreadTimes(GetCurrentThread(), &created, &exited, &kernel, &user)) {
		return 0;
	}
	return filetime_ns(kernel) + filetime_ns(user);
}

#else

#include <time.h>

static int64_t clock_ns(clockid_t id) {
	struct timespec ts;
	if (clock_gettime(id, &ts) != 0) {
		return 0;
	}
	return (int64_t)ts.tv_sec * 1000000000LL + (int64_t)ts.tv_nsec;
}

static int64_t wall_now_ns(void) {
	return clock_ns(CLOCK_MONOTONIC);
}

static int64_t thread_cpu_now_ns(void) {
	return clock_ns(CLOCK_THREAD_CPUTIME_ID);
}

#endif

int step_timed(sqlite3_stmt* stmt, step_stats* st) {
	int64_t wall0 = wall_now_ns();
	int64_t cpu0 = thread_cpu_now_ns();
	int res = sqlite3_step(stmt);
	st->cpu_ns += thread_cpu_now_ns() - cpu0;
	st->wall_ns += wall_now_ns() - wall0;
	st->steps++;
	return res;
}
