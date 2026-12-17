package syncing

import (
	"context"
	"errors"
	"fmt"
	"io"
	"time"

	"seed/backend/blob"
	"seed/backend/core"
	p2p "seed/backend/genproto/p2p/v1alpha"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/ipfs/boxo/exchange"
	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	ipld "github.com/ipfs/go-ipld-format"
	"github.com/libp2p/go-libp2p/core/peer"
)

// maxBlockPeers bounds the peers one block fetch asks.
const maxBlockPeers = 8

// blockFetchTimeout caps asking one peer for one block.
const blockFetchTimeout = 15 * time.Second

// FetchBlock gets a block this node lacks from peers of the areas that hold
// it: the areas where something live links to it, such as a claim linking a
// file's root, or a root linking its chunks. It asks the space's site server
// and the connected Seed peers, and only peers that read the area when the
// area is closed. The block is placed in the area it came from. A block that
// nothing live links to is in no area, so nobody is asked and it isn't found.
//
// In server mode, a closed area is asked only for a caller in ctx that reads
// it, so an anonymous request can't make the node fetch private blocks. The
// caller then gets the block through the index's Get, which checks the same.
func (s *Service) FetchBlock(ctx context.Context, c cid.Cid) (blocks.Block, error) {
	blk, err := s.index.Get(ctx, c)
	if err == nil || blob.IsServerModeDenied(err) {
		return blk, err
	}

	areas, err := s.linkingAreas(ctx, c)
	if err != nil {
		return nil, err
	}

	for _, a := range areas {
		open, err := s.index.IsOpen(ctx, a)
		if err != nil {
			return nil, err
		}

		if !open && blob.IsServerMode(ctx) {
			caller, ok := blob.GetAuthenticatedCaller(ctx)
			if !ok {
				continue
			}

			reads, err := s.index.CanRead(ctx, a, blob.KeyNode(caller))
			if err != nil {
				return nil, err
			}

			if !reads {
				continue
			}
		}

		for _, pid := range s.blockPeers(ctx, a.Space) {
			if !open {
				ok, err := s.index.PeerCanRead(ctx, pid, a)
				if err != nil {
					return nil, err
				}

				if !ok {
					continue
				}
			}

			blk, err := s.fetchBlockFrom(ctx, pid, a, c)
			if err != nil || blk == nil {
				continue
			}

			if err := s.index.Place(blob.ContextWithNetworkOrigin(ctx), blob.Send{Area: a, Origin: blob.OriginFetched, Peer: pid}, []blocks.Block{blk}); err != nil {
				return nil, err
			}

			return s.index.Get(ctx, c)
		}
	}

	return nil, ipld.ErrNotFound{Cid: c}
}

// linkingAreas lists the areas where a live blob links to the block by a
// visibility rule, which are the areas the block would be live in. The block
// is missing, so it has no indexed type: its CID's codec types it instead.
func (s *Service) linkingAreas(ctx context.Context, c cid.Cid) ([]blob.Area, error) {
	var out []blob.Area

	err := s.db.WithSave(ctx, func(conn *sqlite.Conn) error {
		return sqlitex.Exec(conn, qLinkingAreas(), func(stmt *sqlite.Stmt) error {
			a, err := blob.NewArea(core.Principal(stmt.ColumnBytes(0)), stmt.ColumnText(1))
			if err != nil {
				return nil
			}

			out = append(out, a)
			return nil
		}, c.Hash())
	})

	return out, err
}

var qLinkingAreas = dqb.Str(`
	SELECT DISTINCT pk.principal, a.kind
	FROM blobs t
	JOIN blob_links bl ON bl.target = t.id
	LEFT JOIN structural_blobs sb ON sb.id = bl.source
	JOIN blob_visibility_rules bvr
		ON (bvr.source_type = COALESCE(sb.type, 'Raw') OR bvr.source_type = '*')
		AND (bvr.link_type = bl.type OR bvr.link_type = '*')
		AND bvr.target_type = CASE t.codec WHEN 85 THEN 'Raw' WHEN 112 THEN 'DagPB' END
	JOIN blob_placements sp ON sp.blob = bl.source AND sp.live
	JOIN areas a ON a.id = sp.area
	JOIN public_keys pk ON pk.id = a.space
	WHERE t.multihash = ?1
	LIMIT 16
`)

// blockPeers are the peers asked for a block of a space: its site server
// first, then connected peers that speak our protocol.
func (s *Service) blockPeers(ctx context.Context, space core.Principal) []peer.ID {
	var out []peer.ID

	self := s.host.Network().LocalPeer()

	if siteURL, err := s.index.GetSiteURL(ctx, space); err == nil && siteURL != "" {
		if info, err := s.index.ResolveSiteURL(ctx, siteURL); err == nil && info.ID != "" && info.ID != self {
			s.host.Peerstore().AddAddrs(info.ID, info.Addrs, time.Hour)
			out = append(out, info.ID)
		}
	}

	for _, pid := range s.host.Network().Peers() {
		if len(out) >= maxBlockPeers {
			break
		}

		if pid == self || (len(out) > 0 && out[0] == pid) {
			continue
		}

		if s.pc.checker != nil {
			protos, err := s.host.Peerstore().GetProtocols(pid)
			if err != nil || len(protos) == 0 || s.pc.checker(ctx, pid, s.pc.version, protos...) != nil {
				continue
			}
		}

		out = append(out, pid)
	}

	return out
}

// fetchBlockFrom asks one peer for one block live in an area. It returns
// nil when the peer doesn't give it.
func (s *Service) fetchBlockFrom(ctx context.Context, pid peer.ID, a blob.Area, c cid.Cid) (blocks.Block, error) {
	ctx, cancel := context.WithTimeout(ctx, blockFetchTimeout)
	defer cancel()

	client, err := s.rbsrClient(ctx, pid)
	if err != nil {
		return nil, err
	}

	stream, err := client.Fetch(ctx, &p2p.FetchRequest{Blocks: []*p2p.Block{{Area: areaToProto(a), Cid: c.Bytes()}}})
	if err != nil {
		return nil, err
	}

	msg, err := stream.Recv()
	if errors.Is(err, io.EOF) {
		return nil, nil
	}

	if err != nil {
		return nil, err
	}

	got, err := cid.Cast(msg.Cid)
	if err != nil || !got.Equals(c) {
		return nil, fmt.Errorf("peer sent a block nobody asked for")
	}

	sum, err := c.Prefix().Sum(msg.Data)
	if err != nil || !sum.Equals(c) {
		return nil, fmt.Errorf("peer sent bytes that don't match %s", c)
	}

	return blocks.NewBlockWithCid(msg.Data, c)
}

// Exchange is the block exchange for local readers of files, such as the
// HTTP file routes: it gets missing blocks with FetchBlock.
func (s *Service) Exchange() exchange.Interface {
	return fileExchange{s: s}
}

type fileExchange struct {
	s *Service
}

func (e fileExchange) GetBlock(ctx context.Context, c cid.Cid) (blocks.Block, error) {
	return e.s.FetchBlock(ctx, c)
}

func (e fileExchange) GetBlocks(ctx context.Context, cids []cid.Cid) (<-chan blocks.Block, error) {
	out := make(chan blocks.Block)

	go func() {
		defer close(out)

		for _, c := range cids {
			blk, err := e.s.FetchBlock(ctx, c)
			if err != nil {
				continue
			}

			select {
			case out <- blk:
			case <-ctx.Done():
				return
			}
		}
	}()

	return out, nil
}

func (fileExchange) NotifyNewBlocks(context.Context, ...blocks.Block) error { return nil }

func (fileExchange) Close() error { return nil }
