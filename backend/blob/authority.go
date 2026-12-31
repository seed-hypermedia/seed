package blob

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"seed/backend/blob/keylinesqlite"
	"seed/backend/core"
	"seed/backend/keyline"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"
	"slices"
	"strconv"
	"strings"

	"github.com/ipfs/go-cid"
	"go.uber.org/zap"
)

// keyline.md describes this projection; keep it in step with this file.
// For certflow and rain notation see ../keyline/README.md#reading-authority-diagrams.
// Draw each projected delegation separately, even when they share a blob.

// Account authority composes through delegates. A signing key is a leaf:
// granting it space membership does not grant it to the account's delegates.
const (
	authorityKeyPrefix      = "key:"
	authorityAccountPrefix  = "account:"
	authoritySpacePrefix    = "space:"
	authorityResourcePrefix = "resource:"
)

// AccountNode names the delegable identity of an account.
func AccountNode(p core.Principal) keyline.Node {
	return keyline.Node(authorityAccountPrefix + p.String())
}

// keyNode names the actual signing key.
func keyNode(p core.Principal) keyline.Node {
	return keyline.Node(authorityKeyPrefix + p.String())
}

func resourceOwner(iri IRI, account keyline.Node) keyline.Delegation {
	n := resourceNode(iri)
	return keyline.Delegation{ID: keyline.ID("owner:" + string(iri)), Issuer: n, Subject: n, Audience: account, Power: keyline.Admin}
}

// resourceNode names the document scope, including the root document.
func resourceNode(iri IRI) keyline.Node {
	return keyline.Node(authorityResourcePrefix + strings.TrimPrefix(string(iri), "hm://"))
}

// sqlAuthorityNode is resourceNode in SQL, for an expression holding an hm:// IRI.
func sqlAuthorityNode(iriExpr string) string {
	return `'` + authorityResourcePrefix + `' || substr(` + iriExpr + `, 6)`
}

// authorityScopes lists the document scopes that cover resource, even before
// it exists. The root supplies the owner's account through the graph.
func authorityScopes(resource IRI) []keyline.Node {
	breadcrumbs := resource.Breadcrumbs()
	nodes := make([]keyline.Node, 0, len(breadcrumbs))
	for _, iri := range breadcrumbs {
		nodes = append(nodes, resourceNode(iri))
	}

	return nodes
}

// sqlAuthorityCanWrite is an SQL expression that is true when the key named by
// the SQL expression member holds Write over any node named in the SQL
// expression list scopes.
func sqlAuthorityCanWrite(scopes, member string) string {
	return keylinesqlite.SQLReaches(scopes, member, strconv.Itoa(int(keyline.Write)))
}

func sqlAccountNode(principal string) string {
	return `'` + authorityAccountPrefix + `z' || base58btc_encode(` + principal + `)`
}

func sqlKeyNode(principal string) string {
	return `'` + authorityKeyPrefix + `z' || base58btc_encode(` + principal + `)`
}

// SQLCanReadPrivateByOwnerID checks Read on the private area for the bound caller.
func SQLCanReadPrivateByOwnerID(ownerIDExpr string) string {
	area := `'` + areaNodePrefix + `z' || base58btc_encode(owner.principal) || '/` + string(AreaPrivate) + `'`
	return `EXISTS (
	SELECT 1
	FROM public_keys caller, public_keys owner
	WHERE caller.principal = ?
	AND owner.id = ` + ownerIDExpr + `
	AND ` + keylinesqlite.SQLReaches(area, sqlKeyNode("caller.principal"), strconv.Itoa(int(keyline.Read))) + `
)`
}

// projectAuthorityCapability runs after checkClaimPlacement has established
// the signer's and delegate's spaces, including their ownership grants.
//
// A root WRITER grants both document authority to an account and space
// membership to its signing key. Both facts cite the same signed blob.
// AGENT grants compose between accounts, never out of a signing key.
func projectAuthorityCapability(conn *sqlite.Conn, batch *indexBatch, blobID int64, c cid.Cid, capability *Capability) error {
	issuer := AccountNode(capability.Signer)
	delegate := AccountNode(capability.Delegate)
	id := c.String()
	var facts []keyline.Delegation

	switch capability.Role {
	case RoleAgent:
		facts = append(facts, keyline.Delegation{
			ID: keyline.ID(id), Issuer: issuer, Audience: delegate, Subject: issuer, Power: keyline.Write, BlobID: blobID,
		})
	case RoleWriter:
		iri, err := NewIRI(capability.Space(), capability.Path)
		if err != nil {
			return err
		}

		facts = append(facts, keyline.Delegation{
			ID: keyline.ID(id), Issuer: issuer, Audience: delegate, Subject: resourceNode(iri), Power: keyline.Write, BlobID: blobID,
		})
		if capability.Path != "" {
			facts = append(facts, resourceOwner(iri, AccountNode(capability.Space())))
		} else {
			facts = append(facts, keyline.Delegation{
				ID: keyline.ID("member:" + id), Issuer: keyNode(capability.Signer), Audience: keyNode(capability.Delegate),
				Subject: SpaceNode(capability.Space()), Power: keyline.Write, BlobID: blobID,
			})
		}
	default:
		// Older indexes retained unknown roles without granting them authority.
		return nil
	}

	changed, err := (keylinesqlite.Tx{Conn: conn}).Apply(context.Background(), keyline.Batch{Delegations: facts})
	if err != nil || !changed {
		return err
	}

	batch.authorityDelegates[delegate] = true
	return nil
}

// flushAuthority retries blobs denied to the batch's new delegates and to keys
// acting for them. Applying a capability already updated the stored edges
// that answer authority checks. Retried blobs may index more capabilities, so
// it repeats until nothing is pending.
func (b *indexBatch) flushAuthority(opts indexOpts, conn *sqlite.Conn, bs *blockStore, log *zap.Logger) error {
	ctx := context.Background()
	tx := keylinesqlite.Tx{Conn: conn}

	for len(b.authorityDelegates) > 0 {
		delegates := slices.Sorted(maps.Keys(b.authorityDelegates))
		clear(b.authorityDelegates)
		clear(b.writers)

		// The stored edges were updated with the capabilities, so they answer
		// who acts for the delegates without evaluating the graph.
		members, err := tx.Reachable(ctx, delegates)
		if err != nil {
			return err
		}

		signers := make(map[string]bool)
		for _, member := range members {
			if principal, ok := strings.CutPrefix(string(member), authorityKeyPrefix); ok {
				signers[principal] = true
			}
		}

		for _, signer := range slices.Sorted(maps.Keys(signers)) {
			if err := reindexStashedBlobs(opts, conn, stashReasonPermissionDenied, signer, bs, log, b); err != nil {
				return err
			}
		}
	}

	return nil
}

// Parse only the authority, not the signed path. Legacy NewIRI accepts
// literal percent characters that are not URL escapes.
func authoritySpace(resource IRI) (core.Principal, error) {
	rest, ok := strings.CutPrefix(string(resource), "hm://")
	if !ok {
		return nil, fmt.Errorf("invalid authority resource: %q", resource)
	}

	space, _, _ := strings.Cut(rest, "/")
	return core.DecodePrincipal(space)
}

// AuthorityBlobIDs selects existing signed blobs needed to evaluate authority
// over any of resources. It includes ancestor grants and transitive AGENT
// capabilities, even when a requested resource has no local record yet. The
// returned IDs are local to conn, sorted, and distinct.
//
// Only Capability blobs need transferring. Implied delegations, such as root
// edges, have no blob: receivers derive them locally from names and settings.
//
// The selection is keyline.Closure over every authorityScopes node of
// resources, answered from the stored edges in one query.
func AuthorityBlobIDs(ctx context.Context, conn *sqlite.Conn, resources ...IRI) (ids []int64, err error) {
	nodes := make(map[keyline.Node]struct{})
	for _, resource := range resources {
		if _, err := authoritySpace(resource); err != nil {
			return nil, err
		}

		for _, n := range authorityScopes(resource) {
			nodes[n] = struct{}{}
		}
	}

	return DelegationBlobIDs(ctx, conn, slices.Collect(maps.Keys(nodes)))
}

// DelegationBlobIDs returns the signed grants in the authority closure of
// subjects. Starting at an account follows its AGENT grants without including
// the WRITER grants of any of its documents.
func DelegationBlobIDs(ctx context.Context, conn *sqlite.Conn, subjects []keyline.Node) (ids []int64, err error) {
	if len(subjects) == 0 {
		return nil, nil
	}

	// TODO(revocations): the stored edges drop revoked delegations, which
	// Closure still walks (see keylinesqlite.SQLClosureBlobIDs). Seed's
	// projection never stores revocations, so finding one means that changed
	// without teaching this selection about them.
	revoked, err := keylinesqlite.HasRevocations(conn)
	if err != nil {
		return nil, err
	}

	if revoked {
		panic("BUG: AuthorityBlobIDs selects closures from live edges and can't handle stored Keyline revocations")
	}

	names, err := json.Marshal(subjects)
	if err != nil {
		return nil, err
	}

	if err := sqlitex.Exec(conn, qAuthorityBlobIDs(), func(stmt *sqlite.Stmt) error {
		ids = append(ids, stmt.ColumnInt64(0))
		return nil
	}, string(names)); err != nil {
		return nil, err
	}

	return ids, ctx.Err()
}

var qAuthorityBlobIDs = dqb.Q(func() string {
	return keylinesqlite.SQLClosureBlobIDs("SELECT value FROM json_each(:nodes)") + "\n\t\tORDER BY 1"
})
