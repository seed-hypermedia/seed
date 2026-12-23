package blob

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"seed/backend/core/coretest"
	"seed/backend/keyline"
	"seed/backend/storage"
	"seed/backend/util/cclock"
	"seed/backend/util/must"
	"seed/backend/util/sqlite"

	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
)

// A node is the site server of the spaces whose siteUrl resolves to its own
// peer ID, and a service that reads as the site server reads their closed areas
// and no others.
func TestServedDomainsAndReadableAreas(t *testing.T) {
	ctx := t.Context()
	idx := must.Do2(OpenIndex(ctx, storage.MakeTestMemoryDB(t), zap.NewNop()))

	alice := coretest.NewTester("alice")
	bob := coretest.NewTester("bob")
	self := coretest.NewTester("carol").Device.PeerID()
	stranger := coretest.NewTester("david").Device.PeerID()

	clock := cclock.New()
	for _, p := range []struct {
		who  coretest.Tester
		site string
	}{{alice, "https://mine.example"}, {bob, "https://theirs.example"}} {
		profile := must.Do2(NewProfile(p.who.Account, p.who.Account.String(), "", "", ProfileSettings{Private: true, SiteURL: p.site}, clock.MustNow()))
		require.NoError(t, idx.PlaceLocal(ctx, profile))

		// Something in the default area makes the space's areas known.
		require.NoError(t, idx.db.WithTx(ctx, func(conn *sqlite.Conn) error {
			_, err := ensureArea(conn, Area{Space: p.who.Account.Principal(), Kind: AreaDefault})
			return err
		}))
	}

	resolve := func(site string, pid string) {
		idx.sitePeerResolver.cache.Add(site, sitePeerEntry{
			config:    SiteConfigResponse{PeerID: pid},
			expiresAt: time.Now().Add(time.Hour),
		})
	}
	resolve("https://mine.example", self.String())
	resolve("https://theirs.example", stranger.String())
	idx.SetOffline(true)

	domains, err := idx.ServedDomains(ctx)
	require.NoError(t, err)
	require.Empty(t, domains, "a node that doesn't know its own peer ID serves nothing")

	idx.SetSelfPeer(self)
	domains, err = idx.ServedDomains(ctx)
	require.NoError(t, err)
	require.Equal(t, []keyline.Node{DomainNode("mine.example")}, domains)

	// A space that names this node as its site is served at once, not when
	// the last answer expires: its first private blobs are already arriving.
	carol := coretest.NewTester("carol")
	resolve("https://second.example", self.String())
	late := must.Do2(NewProfile(carol.Account, carol.Account.String(), "", "", ProfileSettings{Private: true, SiteURL: "https://second.example"}, clock.MustNow()))
	require.NoError(t, idx.PlaceLocal(ctx, late))

	domains, err = idx.ServedDomains(ctx)
	require.NoError(t, err)
	require.Equal(t, []keyline.Node{DomainNode("mine.example"), DomainNode("second.example")}, domains)

	readable := func(ctx context.Context) (areas []int64) {
		require.NoError(t, idx.db.WithSave(ctx, func(conn *sqlite.Conn) error {
			raw, err := ReadableAreas(ctx, conn, true)
			if err != nil {
				return err
			}

			return json.Unmarshal([]byte(raw.(string)), &areas)
		}))
		return areas
	}

	areaID := func(a Area) (id int64) {
		require.NoError(t, idx.db.WithSave(ctx, func(conn *sqlite.Conn) error {
			var err error

			id, err = ensureArea(conn, a)
			return err
		}))
		return id
	}

	mine := areaID(Area{Space: alice.Account.Principal(), Kind: AreaDefault})
	theirs := areaID(Area{Space: bob.Account.Principal(), Kind: AreaDefault})

	require.Empty(t, readable(ctx), "anonymous callers read no closed area")
	require.Empty(t, readable(WithSiteServerCaller(ctx, nil)), "a server of no space reads no closed area")

	got := readable(WithSiteServerCaller(ctx, domains))
	require.Contains(t, got, mine)
	require.NotContains(t, got, theirs, "another server's space stays closed")

	member := readable(WithAuthenticatedCaller(ctx, bob.Account.Principal()))
	require.Contains(t, member, theirs)
	require.NotContains(t, member, mine)
}
