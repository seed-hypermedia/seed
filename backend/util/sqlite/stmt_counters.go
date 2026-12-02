package sqlite

// #include <sqlite3.h>
import "C"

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
// last [Stmt.ResetCounters]. SQLite maintains them whether or not anybody
// reads them, and they survive [Stmt.Reset].
func (stmt *Stmt) Counters() StmtCounters {
	return StmtCounters{
		VMSteps:       stmt.status(C.SQLITE_STMTSTATUS_VM_STEP, false),
		FullScanSteps: stmt.status(C.SQLITE_STMTSTATUS_FULLSCAN_STEP, false),
		Sorts:         stmt.status(C.SQLITE_STMTSTATUS_SORT, false),
		AutoIndexRows: stmt.status(C.SQLITE_STMTSTATUS_AUTOINDEX, false),
	}
}

// ResetCounters zeroes the SQLite counters of this statement, so that the
// next read describes one execution. Statements are cached per connection
// and reused, so without a reset the numbers describe every execution so far.
func (stmt *Stmt) ResetCounters() {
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
