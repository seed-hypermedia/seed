package syncing

import (
	"testing"

	"seed/backend/core/coretest"
	"seed/backend/storage"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
)

// TestLoadStoredPeers checks the peers table is split by connection and that
// a row that is not a peer ID is left out.
func TestLoadStoredPeers(t *testing.T) {
	t.Parallel()

	db := storage.MakeTestDB(t)
	alice := coretest.NewTester("alice").Device.PeerID()
	bob := coretest.NewTester("bob").Device.PeerID()

	require.NoError(t, db.WithTx(t.Context(), func(conn *sqlite.Conn) error {
		for _, pid := range []string{alice.String(), bob.String(), "not-a-peer"} {
			if err := sqlitex.Exec(conn, `INSERT INTO peers (pid, addresses) VALUES (?, '');`, nil, pid); err != nil {
				return err
			}
		}

		return nil
	}))

	connected, other, err := loadStoredPeers(t.Context(), db, zap.NewNop(), func(pid peer.ID) bool { return pid == alice })
	require.NoError(t, err)
	require.Equal(t, []peer.ID{alice}, connected)
	require.Equal(t, []peer.ID{bob}, other)
}
