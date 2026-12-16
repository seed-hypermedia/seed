package syncing

import (
	"fmt"

	"seed/backend/blob"
	"seed/backend/core"
	p2p "seed/backend/genproto/p2p/v1alpha"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/ipfs/go-cid"
)

// syncAreaKinds are the areas a space syncs, in the order a sync pulls them.
// The public area goes first, because it holds the space's Profiles, which
// say who reads the default area.
var syncAreaKinds = []blob.AreaKind{blob.AreaPublic, blob.AreaDefault, blob.AreaPrivate}

// areaFromProto checks an area named on the wire.
func areaFromProto(a *p2p.Area) (blob.Area, error) {
	if a == nil {
		return blob.Area{}, fmt.Errorf("area is required")
	}

	space, err := core.DecodePrincipal(a.Space)
	if err != nil {
		return blob.Area{}, fmt.Errorf("invalid area space: %w", err)
	}

	return blob.NewArea(space, a.Name)
}

func areaToProto(a blob.Area) *p2p.Area {
	return &p2p.Area{Space: a.Space.String(), Name: string(a.Kind)}
}

// liveIn reports which of the blobs, by multihash, this node holds live in the
// area, or in an area everyone reads. Profiles are live everywhere their
// space's public area holds them live.
func liveIn(conn *sqlite.Conn, a blob.Area, cids []cid.Cid) (map[cid.Cid]bool, error) {
	out := make(map[cid.Cid]bool, len(cids))

	for _, c := range cids {
		ok, err := sqlitex.QueryOne[int](conn, qLiveInArea(), c.Hash(), string(a.Node()))
		if err != nil {
			return nil, err
		}

		out[c] = ok == 1
	}

	return out, nil
}

var qLiveInArea = dqb.Q(func() string {
	return `
	SELECT EXISTS (
		SELECT 1
		FROM blobs b
		JOIN blob_placements p ON p.blob = b.id AND p.live
		WHERE b.multihash = ?1
		AND (p.area = (SELECT id FROM areas WHERE node = ?2) OR ` + blob.SQLBlobOpen("b.id") + `)
	)`
})

// placedIn reports whether this node holds the blob in the area.
func placedIn(conn *sqlite.Conn, a blob.Area, c cid.Cid) (bool, error) {
	ok, err := sqlitex.QueryOne[int](conn, qPlacedIn(), c.Hash(), string(a.Node()))
	return ok == 1, err
}

var qPlacedIn = dqb.Str(`
	SELECT EXISTS (
		SELECT 1
		FROM blobs b
		JOIN blob_placements p ON p.blob = b.id
		WHERE b.multihash = ?1
		AND p.area = (SELECT id FROM areas WHERE node = ?2)
	)
`)

// liveOpenly reports whether the blob is live on this node in an area everyone
// reads. Under the Move rule, its hash is then enough to place it in any other
// area: anyone, the sender included, could read it already.
func liveOpenly(conn *sqlite.Conn, c cid.Cid) (bool, error) {
	ok, err := sqlitex.QueryOne[int](conn, qLiveOpenly(), c.Hash())
	return ok == 1, err
}

var qLiveOpenly = dqb.Q(func() string {
	return `
	SELECT EXISTS (
		SELECT 1 FROM blobs b WHERE b.multihash = ?1 AND ` + blob.SQLBlobOpen("b.id") + `
	)`
})
