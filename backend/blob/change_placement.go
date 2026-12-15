package blob

import (
	"fmt"
	"math"
	"seed/backend/internal/blockplacement"
	"slices"
	"sync"

	"github.com/ipfs/go-cid"
	"go.uber.org/zap"
)

// Cache one exact revision, never a document's latest state. A single-parent
// successor can extend it without fetching history. Forks, merges and cache
// misses replay only the pinned Change's ancestors. CIDs make cached state
// independent of the index transaction that computed it; dependencies still
// go through the normal indexed-Change checks before this cache is used.
type changePlacementCache struct {
	mu    sync.Mutex
	head  cid.Cid
	state *changePlacement
}

type placementMove struct {
	id            blockplacement.OpID
	block, parent string
}

// Citation eligibility needs parentage, not sibling order. Keep only the
// winning positions and the parent of each original RGA slot
// (so a move's origin must still refer to a slot in the same parent list).
type changePlacement struct {
	positions blockplacement.Positions
	slots     map[blockplacement.OpID]string
}

func (s *changePlacement) read(ch *Change, moves *[]placementMove) error {
	seq := blockplacement.Sequence{TS: ch.Ts.UnixMilli(), Actor: ch.Signer.ActorID(), Index: -1}
	if seq.TS != math.MaxInt64 && seq.TS >= blockplacement.MaxTs {
		return fmt.Errorf("change timestamp exceeds operation ID bound")
	}

	move := func(id, ref blockplacement.OpID, block, parent string) error {
		if !ref.IsZero() {
			if p, ok := s.slots[ref]; !ok || p != parent {
				return fmt.Errorf("move origin %v is missing from parent %q", ref, parent)
			}
		}

		if _, ok := s.slots[id]; ok {
			return fmt.Errorf("duplicate move ID %v", id)
		}

		s.slots[id] = parent
		*moves = append(*moves, placementMove{id, block, parent})
		return nil
	}
	for op, err := range ch.Ops() {
		if err != nil {
			return err
		}

		if _, err := seq.Advance(1); err != nil {
			return err
		}

		switch op := op.(type) {
		case OpMoveBlocks:
			ref, err := seq.MoveRef(op.Ref)
			if err != nil {
				return err
			}

			if len(op.Blocks) == 0 {
				return fmt.Errorf("missing blocks in move op")
			}

			for i, block := range op.Blocks {
				id, err := seq.Advance(i)
				if err != nil {
					return err
				}

				if err := move(id, ref, block, op.Parent); err != nil {
					return err
				}

				ref = id
			}
		case OpDeleteBlocks:
			for i, block := range op.Blocks {
				id, err := seq.Advance(i)
				if err != nil {
					return err
				}

				if err := move(id, blockplacement.OpID{}, block, blockplacement.Trash); err != nil {
					return err
				}
			}
		case OpSetAttributes:
			if op.Block != "" {
				return fmt.Errorf("attributes on non-document block %q", op.Block)
			}

			for i := range op.Attrs {
				if _, err := seq.Advance(i); err != nil {
					return err
				}
			}
		}
	}

	return nil
}

func (ictx *indexingCtx) filterChangeResourceLinks(sb *structuralBlob, eb Encoded[*Change], depIDs []int64, lastReplacementLinks map[string]int) error {
	hasLinks := slices.ContainsFunc(sb.ResourceLinks, func(link resourceLink) bool { return link.Type != MetadataLinkType })
	cache := &ictx.blockStore.changePlacement
	cache.mu.Lock()
	defer cache.mu.Unlock()

	state := cache.state

	extend := state != nil && len(eb.Decoded.Deps) == 1 && cache.head.Equals(eb.Decoded.Deps[0])
	if !hasLinks && !extend {
		return nil
	}

	cache.state = nil // A failed extension must not leave partially mutated state cached.
	var moves []placementMove
	var replayErr error

	if !extend {
		state = &changePlacement{positions: make(blockplacement.Positions), slots: make(map[blockplacement.OpID]string)}

		if len(depIDs) > 0 {
			history, err := changesFromHeadIDsConn(ictx.conn, ictx.blockStore, depIDs, 0)
			if err != nil {
				return err
			}

			for _, rec := range history {
				if replayErr = state.read(rec.Data, &moves); replayErr != nil {
					break
				}
			}
		}
	}

	if replayErr == nil {
		replayErr = state.read(eb.Decoded, &moves)
	}

	if replayErr == nil {
		slices.SortFunc(moves, func(a, b placementMove) int { return a.id.Compare(b.id) })
		for _, m := range moves {
			state.positions.Apply(m.id, m.block, m.parent)
		}

		const maxCachedPlacementEntries = 65536

		if len(state.slots) <= maxCachedPlacementEntries {
			cache.head, cache.state = eb.CID, state
		}
	} else {
		// Older stores can contain signed Changes whose operations readers cannot
		// replay. Retain their raw edges without advertising unreadable citations.
		ictx.log.Debug("Skipping unreadable change block links", zap.Stringer("change", eb.CID), zap.Error(replayErr))
	}

	linkIndex := -1
	sb.ResourceLinks = slices.DeleteFunc(sb.ResourceLinks, func(link resourceLink) bool {
		linkIndex++

		if link.Type == MetadataLinkType {
			return false
		}

		meta, ok := link.Meta.(DocLinkMeta)
		return ok && (linkIndex < lastReplacementLinks[meta.Anchor] || replayErr != nil || !state.positions.Visible(meta.Anchor))
	})
	return nil
}
