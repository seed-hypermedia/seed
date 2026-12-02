// This file declares step_timed, the measuring variant of sqlite3_step.
// See the documentation on SetStepStats.

#include <sqlite3.h>
#include <stdint.h>

// step_stats accumulates what the steps of one statement cost.
typedef struct step_stats {
	int64_t wall_ns; // Wall time spent inside sqlite3_step.
	int64_t cpu_ns;  // CPU time the calling thread used inside sqlite3_step.
	int64_t steps;   // Number of sqlite3_step calls measured.
} step_stats;

// step_timed calls sqlite3_step and adds its cost to st.
int step_timed(sqlite3_stmt* stmt, step_stats* st);
