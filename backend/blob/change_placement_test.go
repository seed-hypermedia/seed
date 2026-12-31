package blob

import (
	"strconv"
	"testing"

	"seed/backend/internal/blockplacement"

	"github.com/ipfs/go-cid"
	"github.com/multiformats/go-multihash"
	"github.com/stretchr/testify/require"
)

func TestChangePlacementCache(t *testing.T) {
	var cache changePlacementCache

	head := func(i int) cid.Cid {
		hash, err := multihash.Sum([]byte(strconv.Itoa(i)), multihash.SHA2_256, -1)
		require.NoError(t, err)
		return cid.NewCidV1(cid.Raw, hash)
	}
	stateA, stateB := &changePlacement{}, &changePlacement{}
	cache.store(head(0), stateA)
	cache.store(head(1), stateB)
	require.Same(t, stateA, cache.take(cache.find(head(0))))
	cache.store(head(2), stateA)
	require.Equal(t, -1, cache.find(head(0)))
	require.Same(t, stateB, cache.take(cache.find(head(1))))
	for i := 3; i < 19; i++ {
		cache.store(head(i), &changePlacement{})
	}

	require.Equal(t, -1, cache.find(head(2)), "oldest entry evicted even if it has no slots")
	require.Len(t, cache.entries, 16)

	large := func() *changePlacement {
		s := &changePlacement{slots: make(map[blockplacement.OpID]string)}
		for i := range 32769 {
			s.slots[blockplacement.OpID{Idx: int64(i)}] = ""
		}

		return s
	}
	cache.store(head(19), large())
	cache.store(head(20), large())
	require.Equal(t, -1, cache.find(head(19)), "combined slot budget is enforced")
	require.Len(t, cache.entries, 1)
	require.Equal(t, 32769, cache.slots)
}
