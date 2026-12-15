// Package blockplacement shares the wire IDs and winning-placement rules of the document tree.
package blockplacement

import (
	"cmp"
	"fmt"
	"math"
	"seed/backend/core"
)

// OpID uniquely orders an operation across document Changes.
type OpID struct {
	Ts    int64
	Idx   int64
	Actor core.ActorID
}

// IsZero reports whether this ID represents the beginning of a list.
func (o OpID) IsZero() bool {
	return o.Ts == 0 && o.Idx == 0 && o.Actor == 0
}

// Encode returns the wire representation of a move origin.
func Encode(o OpID) []uint64 {
	if o.IsZero() {
		return nil
	}

	if o.Actor == math.MaxUint64 && o.Ts == 0 {
		return []uint64{uint64(o.Idx)} //nolint:gosec // We know this should not overflow.
	}

	return []uint64{
		uint64(o.Ts),    //nolint:gosec // We know this should not overflow.
		uint64(o.Idx),   //nolint:gosec // We know this should not overflow.
		uint64(o.Actor), //nolint:gosec // We know this should not overflow.
	}
}

// Decode parses a move origin from its wire representation.
func Decode(s []uint64) (OpID, error) {
	if len(s) == 0 {
		return OpID{}, nil
	}

	if len(s) == 1 {
		if s[0] > MaxIdx {
			return OpID{}, fmt.Errorf("invalid opID: index %d overflows the maximum %d", s[0], MaxIdx)
		}

		return OpID{Ts: 0, Actor: math.MaxUint64, Idx: int64(s[0])}, nil //nolint:gosec // Bounds-checked above.
	}

	if len(s) != 3 {
		return OpID{}, fmt.Errorf("invalid opID: %v", s)
	}

	if s[0] > MaxTs {
		return OpID{}, fmt.Errorf("invalid opID: timestamp %d overflows the maximum %d", s[0], MaxTs)
	}

	if s[1] > MaxIdx {
		return OpID{}, fmt.Errorf("invalid opID: index %d overflows the maximum %d", s[1], MaxIdx)
	}

	return OpID{
		Ts:    int64(s[0]), //nolint:gosec // Bounds-checked above.
		Idx:   int64(s[1]), //nolint:gosec // Bounds-checked above.
		Actor: core.ActorID(s[2]),
	}, nil
}

const (
	// MaxTs bounds timestamps in persistent operation IDs.
	MaxTs = 1<<48 - 1

	// MaxIdx is a policy bound, not a representation one: op IDs used to be
	// packed into a fixed 15-byte encoding with a 24-bit index (removed in
	// 2024's Breaking Change), but today the index is a plain int64 in memory
	// and a full uint64 on the wire. The apply loop advances the index
	// quadratically within multi-block ops, so the old 2^24 cap was reached by
	// a single move op of only ~5.8k blocks — real imported documents exceed
	// that. 2^31 allows ~65k blocks in one move op while still bounding the
	// work a hostile change can ask for.
	MaxIdx = 1<<31 - 1
)

// New builds an operation ID using validated components.
func New(ts int64, actor core.ActorID, idx int) OpID {
	if idx < 0 {
		panic("BUG: negative idx")
	}

	// We use max int64 for some work arounds.
	if ts != math.MaxInt64 && ts >= MaxTs {
		panic(fmt.Errorf("BUG: ts %d too big", ts))
	}

	if idx > MaxIdx {
		panic("BUG: idx too big")
	}

	return OpID{
		Ts:    ts,
		Idx:   int64(idx),
		Actor: actor,
	}
}

// Compare orders IDs by timestamp, operation index and actor.
func (o OpID) Compare(oo OpID) int {
	if o.Ts < oo.Ts {
		return -1
	}

	if o.Ts > oo.Ts {
		return +1
	}

	if o.Idx < oo.Idx {
		return -1
	}

	if o.Idx > oo.Idx {
		return +1
	}

	return cmp.Compare(o.Actor, oo.Actor)
}

// Sequence numbers the operations in one Change. The quadratic increments
// within a multi-item op are part of the wire format: later changes may
// refer to the resulting IDs.
type Sequence struct {
	TS    int64
	Actor core.ActorID
	Index int
}

// Advance consumes the next numbered operation or item within a batch.
func (s *Sequence) Advance(delta int) (OpID, error) {
	if delta > MaxIdx-s.Index {
		return OpID{}, fmt.Errorf("op ID index overflows the maximum %d", MaxIdx)
	}

	s.Index += delta
	return New(s.TS, s.Actor, s.Index), nil
}

// MoveRef decodes a move origin and resolves references to this Change.
func (s *Sequence) MoveRef(raw []uint64) (OpID, error) {
	id, err := Decode(raw)
	if err != nil {
		return OpID{}, err
	}

	if id.Ts == 0 && id.Actor == math.MaxUint64 {
		id.Ts, id.Actor = s.TS, s.Actor
	}

	return id, nil
}
