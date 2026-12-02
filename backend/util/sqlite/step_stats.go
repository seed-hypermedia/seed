package sqlite

// #include <sqlite3.h>
// #include "step_stats.h"
import "C"

import (
	"sync/atomic"
	"time"
)

// stepStatsOn selects the measuring variant of sqlite3_step for every
// statement in the process.
var stepStatsOn atomic.Bool

// SetStepStats turns the measurement of statement steps on or off for the
// whole process. While it is on, every sqlite3_step call reads the wall clock
// and the calling thread's CPU clock twice, and the totals are available
// through [Stmt.StepStats]. While it is off a step costs one atomic load more
// than a plain sqlite3_step, which is why this is a switch: turn it on only
// while investigating slowness.
func SetStepStats(on bool) {
	stepStatsOn.Store(on)
}

// StepStatsEnabled reports whether statement steps are being measured.
func StepStatsEnabled() bool {
	return stepStatsOn.Load()
}

// StepStats is what the steps of one statement cost since its counters were
// last reset. Wall minus CPU is the time the thread spent off the CPU inside
// SQLite: waiting for the disk, for a lock, or for the operating system to
// schedule it.
type StepStats struct {
	// Wall is the wall time spent inside sqlite3_step.
	Wall time.Duration
	// CPU is the CPU time the calling thread used inside sqlite3_step.
	CPU time.Duration
	// Steps is the number of sqlite3_step calls measured.
	Steps int64
}

// StepStats reports the cost of the steps measured on this statement since
// the last [Stmt.ResetStats]. It is zero unless [SetStepStats] was on while
// the statement ran.
func (stmt *Stmt) StepStats() StepStats {
	return StepStats{
		Wall:  time.Duration(stmt.stepStats.wall_ns),
		CPU:   time.Duration(stmt.stepStats.cpu_ns),
		Steps: int64(stmt.stepStats.steps),
	}
}

// StmtCounters are the counters SQLite keeps for one prepared statement.
//
// https://www.sqlite.org/c3ref/c_stmtstatus_counter.html
type StmtCounters struct {
	// VMSteps is the number of virtual machine operations executed. It is the
	// closest thing to "how much work did this statement do".
	VMSteps int64
	// FullScanSteps is the number of times SQLite stepped forward in a table
	// as part of a full table scan. Large values point at a missing index.
	FullScanSteps int64
	// Sorts is the number of sort operations, which an index could avoid.
	Sorts int64
	// AutoIndexRows is the number of rows inserted into transient indexes
	// SQLite built to run the statement, which a real index would avoid.
	AutoIndexRows int64
}

// Counters reports the counters SQLite has kept for this statement since the
// last [Stmt.ResetStats]. SQLite maintains them whether or not anybody reads
// them, and they survive [Stmt.Reset].
func (stmt *Stmt) Counters() StmtCounters {
	return StmtCounters{
		VMSteps:       stmt.status(C.SQLITE_STMTSTATUS_VM_STEP, false),
		FullScanSteps: stmt.status(C.SQLITE_STMTSTATUS_FULLSCAN_STEP, false),
		Sorts:         stmt.status(C.SQLITE_STMTSTATUS_SORT, false),
		AutoIndexRows: stmt.status(C.SQLITE_STMTSTATUS_AUTOINDEX, false),
	}
}

// ResetStats zeroes the step measurements and the SQLite counters of this
// statement, so that the next reads describe one execution. Statements are
// cached per connection and reused, so without a reset the numbers describe
// every execution so far.
func (stmt *Stmt) ResetStats() {
	stmt.stepStats = C.step_stats{}
	stmt.status(C.SQLITE_STMTSTATUS_VM_STEP, true)
	stmt.status(C.SQLITE_STMTSTATUS_FULLSCAN_STEP, true)
	stmt.status(C.SQLITE_STMTSTATUS_SORT, true)
	stmt.status(C.SQLITE_STMTSTATUS_AUTOINDEX, true)
}

func (stmt *Stmt) status(op C.int, reset bool) int64 {
	var r C.int
	if reset {
		r = 1
	}
	return int64(C.sqlite3_stmt_status(stmt.stmt, op, r))
}

// CacheMisses reports how many pages this connection has read from the
// database file, its TEMP database included, because its page cache did not
// hold them. Like every other method it must not run concurrently with a
// statement on the same connection.
func (conn *Conn) CacheMisses() int64 {
	return conn.dbStatus(C.SQLITE_DBSTATUS_CACHE_MISS)
}
