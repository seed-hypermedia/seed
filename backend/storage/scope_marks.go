package storage

import (
	"sort"
	"sync"
	"time"
)

// The reasons the daemon marks every sync scope stale at once.
const (
	// ScopesStaleCapability is a Capability blob in an indexed batch: its
	// authority can reach resources it does not name, so every scope is
	// rebuilt instead of patched.
	ScopesStaleCapability = "a Capability blob was indexed"
	// ScopesStaleUntracked is an indexed blob that can enter scopes in a way
	// the index update does not follow.
	ScopesStaleUntracked = "a blob the index update cannot follow was indexed"
	// ScopesStaleHookFailed is an index update that failed after its retries.
	ScopesStaleHookFailed = "the index update failed"
)

// ScopeMark is how often one reason marked every sync scope stale since the
// daemon started.
type ScopeMark struct {
	Reason string
	// Times is how many times it happened, and Scopes how many scopes those
	// times marked in total.
	Times  int64
	Scopes int64
	LastAt time.Time
}

// scopeMarks keeps the count per reason. Nothing reads or writes it until a
// mark happens or the debug page renders.
type scopeMarks struct {
	mu sync.Mutex
	m  map[string]ScopeMark
}

var staleScopeMarks scopeMarks

// RecordScopesMarkedStale notes that every sync scope was marked stale for
// reason, and that scopes of them were not stale before. The "Database"
// section of /debug/sqlite shows the totals.
func RecordScopesMarkedStale(reason string, scopes int) {
	staleScopeMarks.record(reason, scopes, time.Now())
}

func (s *scopeMarks) record(reason string, scopes int, now time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.m == nil {
		s.m = make(map[string]ScopeMark)
	}

	mark := s.m[reason]
	mark.Reason = reason
	mark.Times++
	mark.Scopes += int64(scopes)
	mark.LastAt = now
	s.m[reason] = mark
}

// list returns the marks, the most recent first.
func (s *scopeMarks) list() []ScopeMark {
	s.mu.Lock()
	defer s.mu.Unlock()

	out := make([]ScopeMark, 0, len(s.m))
	for _, mark := range s.m {
		out = append(out, mark)
	}

	sort.Slice(out, func(i, j int) bool { return out[i].LastAt.After(out[j].LastAt) })

	return out
}
