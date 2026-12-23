package blob

import (
	"context"
	"errors"
	"fmt"
	"seed/backend/core"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"
	"time"

	"github.com/ipfs/go-cid"
	cbornode "github.com/ipfs/go-ipld-cbor"
)

// TypeInviteGrant is the type of the InviteGrant blob.
const TypeInviteGrant Type = "InviteGrant"

// InviteStatement is what a space signs to make an invite link: whoever holds
// the invite key may make one account a writer of the whole space. The space's
// server keeps it next to the encrypted invite key until somebody redeems the
// link, so the owner doesn't have to be online when the invitee joins.
type InviteStatement struct {
	Space     core.Principal `refmt:"space"`
	Role      Role           `refmt:"role"`
	InviteKey core.Principal `refmt:"inviteKey"`
	SpaceSig  core.Signature `refmt:"spaceSig"`
}

// InviteGrant makes its delegate a writer of a space, like a writer Capability
// for the space root does. A Capability is signed by the space, which is
// offline when an invitee joins, so the grant carries three signatures instead:
// the space's over the invite, the invite key's over the account that took it,
// and the blob's own, by that account or by a key acting for it. Each one
// covers everything before it.
//
// The invite key only ties the two halves together. It's no principal of its
// own: it holds no authority and nothing is ever checked against it again.
type InviteGrant struct {
	BaseBlob
	Space     core.Principal `refmt:"space"`
	Role      Role           `refmt:"role"`
	InviteKey core.Principal `refmt:"inviteKey"`
	SpaceSig  core.Signature `refmt:"spaceSig"`
	Delegate  core.Principal `refmt:"delegate"`
	InviteSig core.Signature `refmt:"inviteSig"`
}

// inviteStatementPayload is the bytes the space key signs. The type keeps the
// signature from being taken for one over any other blob.
type inviteStatementPayload struct {
	Type      Type           `refmt:"type"`
	Space     core.Principal `refmt:"space"`
	Role      Role           `refmt:"role"`
	InviteKey core.Principal `refmt:"inviteKey"`
}

// inviteDelegationPayload is the bytes the invite key signs: the statement,
// the space's signature over it, and the account the invite goes to.
type inviteDelegationPayload struct {
	Type      Type           `refmt:"type"`
	Space     core.Principal `refmt:"space"`
	Role      Role           `refmt:"role"`
	InviteKey core.Principal `refmt:"inviteKey"`
	SpaceSig  core.Signature `refmt:"spaceSig"`
	Delegate  core.Principal `refmt:"delegate"`
}

// NewInviteStatement signs an invite for the whole space of the given key.
func NewInviteStatement(space *core.KeyPair, inviteKey core.Principal) (InviteStatement, error) {
	st := InviteStatement{
		Space:     space.Principal(),
		Role:      RoleWriter,
		InviteKey: inviteKey,
	}

	data, err := cbornode.DumpObject(st.payload())
	if err != nil {
		return InviteStatement{}, err
	}

	st.SpaceSig, err = space.Sign(data)
	return st, err
}

func (st InviteStatement) payload() inviteStatementPayload {
	return inviteStatementPayload{Type: TypeInviteGrant, Space: st.Space, Role: st.Role, InviteKey: st.InviteKey}
}

// Verify checks that the space signed the statement.
func (st InviteStatement) Verify() error {
	if st.Role != RoleWriter {
		return fmt.Errorf("invite role must be %s, got %q", RoleWriter, st.Role)
	}

	if _, err := st.InviteKey.Parse(); err != nil {
		return fmt.Errorf("bad invite key: %w", err)
	}

	if err := verifyDetached(st.Space, st.payload(), st.SpaceSig); err != nil {
		return fmt.Errorf("bad space signature: %w", err)
	}

	return nil
}

// Encode returns the statement as DAG-CBOR, the form the space's server keeps.
func (st InviteStatement) Encode() ([]byte, error) {
	return cbornode.DumpObject(st)
}

// DecodeInviteStatement reads and verifies an encoded statement.
func DecodeInviteStatement(data []byte) (InviteStatement, error) {
	var st InviteStatement

	if err := cbornode.DecodeInto(data, &st); err != nil {
		return InviteStatement{}, err
	}

	return st, st.Verify()
}

// NewInviteGrant makes delegate a writer of the statement's space. The invite
// key must be the one the statement names. The signer is the delegate's own
// key, or a key acting for it.
func NewInviteGrant(signer core.Signer, invite *core.KeyPair, st InviteStatement, delegate core.Principal, ts time.Time) (eb Encoded[*InviteGrant], err error) {
	if err := st.Verify(); err != nil {
		return eb, err
	}

	if !invite.Principal().Equal(st.InviteKey) {
		return eb, errors.New("invite key doesn't match the statement")
	}

	g := &InviteGrant{
		BaseBlob: BaseBlob{
			Type:   TypeInviteGrant,
			Signer: signer.Principal(),
			Ts:     ts,
		},
		Space:     st.Space,
		Role:      st.Role,
		InviteKey: st.InviteKey,
		SpaceSig:  st.SpaceSig,
		Delegate:  delegate,
	}

	data, err := cbornode.DumpObject(g.delegationPayload())
	if err != nil {
		return eb, err
	}

	if g.InviteSig, err = invite.Sign(data); err != nil {
		return eb, err
	}

	if err := Sign(signer, g, &g.BaseBlob.Sig); err != nil {
		return eb, err
	}

	return encodeBlob(g)
}

// Statement returns the part of the grant the space signed.
func (g *InviteGrant) Statement() InviteStatement {
	return InviteStatement{Space: g.Space, Role: g.Role, InviteKey: g.InviteKey, SpaceSig: g.SpaceSig}
}

func (g *InviteGrant) delegationPayload() inviteDelegationPayload {
	return inviteDelegationPayload{
		Type:      TypeInviteGrant,
		Space:     g.Space,
		Role:      g.Role,
		InviteKey: g.InviteKey,
		SpaceSig:  g.SpaceSig,
		Delegate:  g.Delegate,
	}
}

// verifyInvite checks the space's and the invite key's signatures. The blob's
// own signature is checked like any other blob's.
func (g *InviteGrant) verifyInvite() error {
	if err := g.Statement().Verify(); err != nil {
		return err
	}

	if err := verifyDetached(g.InviteKey, g.delegationPayload(), g.InviteSig); err != nil {
		return fmt.Errorf("bad invite signature: %w", err)
	}

	return nil
}

// verifyDetached checks a signature over the DAG-CBOR encoding of payload.
func verifyDetached(key core.Principal, payload any, sig core.Signature) error {
	pub, err := key.Parse()
	if err != nil {
		return err
	}

	data, err := cbornode.DumpObject(payload)
	if err != nil {
		return err
	}

	return pub.Verify(data, sig)
}

func init() {
	cbornode.RegisterCborType(InviteStatement{})
	cbornode.RegisterCborType(InviteGrant{})
	cbornode.RegisterCborType(inviteStatementPayload{})
	cbornode.RegisterCborType(inviteDelegationPayload{})

	registerIndexer(TypeInviteGrant,
		func(c cid.Cid, data []byte) (eb Encoded[*InviteGrant], err error) {
			v := &InviteGrant{}
			if err := cbornode.DecodeInto(data, v); err != nil {
				return eb, err
			}

			if err := Verify(v.Signer, v, v.Sig); err != nil {
				return eb, err
			}

			if err := v.verifyInvite(); err != nil {
				return eb, err
			}

			eb.CID = c
			eb.Data = data
			eb.Decoded = v
			return eb, nil
		},
		indexInviteGrant,
	)
}

func indexInviteGrant(ictx *indexingCtx, id int64, eb Encoded[*InviteGrant]) error {
	c, v := eb.CID, eb.Decoded

	iri, err := NewIRI(v.Space, "")
	if err != nil {
		return err
	}

	sb := newStructuralBlob(c, v.Type, v.Signer, v.Ts, iri, cid.Undef, v.Space, time.Time{})

	if _, err := ictx.ensurePubKey(v.Space); err != nil {
		return err
	}

	signer, err := ictx.ensurePubKey(v.Signer)
	if err != nil {
		return err
	}

	del, err := ictx.ensurePubKey(v.Delegate)
	if err != nil {
		return err
	}

	// Only the delegate may take the invite: itself, or through a key acting
	// for it, such as a web session key. Until that key's agent Capability
	// arrives the grant waits, like a Comment signed the same way does.
	if !v.Signer.Equal(v.Delegate) {
		valid, err := isValidAgentKey(ictx.conn, del, signer)
		if err != nil {
			return err
		}

		if !valid {
			return stashError{
				Reason:   stashReasonPermissionDenied,
				Metadata: stashMetadata{DeniedSigners: []core.Principal{v.Signer}},
			}
		}
	}

	sb.ExtraAttrs = map[string]any{
		"role": v.Role,
		"del":  del,
	}

	if err := ictx.SaveBlob(sb); err != nil {
		return err
	}

	return projectAuthorityInviteGrant(ictx.conn, ictx.batch, id, c, v)
}

// WalkInviteGrants walks the InviteGrants that apply in a space, oldest first.
// A grant covers the whole space, so it applies to every path in it.
func (idx *Index) WalkInviteGrants(ctx context.Context, space core.Principal, fn func(cid.Cid, *InviteGrant) error) error {
	iri, err := NewIRI(space, "")
	if err != nil {
		return err
	}

	return idx.walkInviteGrants(ctx, qWalkInviteGrants(), string(iri), fn)
}

// WalkInviteGrantsForDelegate walks the InviteGrants that apply for an account, oldest first.
func (idx *Index) WalkInviteGrantsForDelegate(ctx context.Context, delegate core.Principal, fn func(cid.Cid, *InviteGrant) error) error {
	return idx.walkInviteGrants(ctx, qWalkInviteGrantsForDelegate(), delegate, fn)
}

func (idx *Index) walkInviteGrants(ctx context.Context, query string, arg any, fn func(cid.Cid, *InviteGrant) error) error {
	conn, release, err := idx.db.ReadConn(ctx)
	if err != nil {
		return err
	}
	defer release()

	var buf []byte

	return sqlitex.Exec(conn, query, func(stmt *sqlite.Stmt) error {
		c := cid.NewCidV1(uint64(stmt.ColumnInt64(0)), stmt.ColumnBytes(1))

		buf, err = idx.bs.decoder.DecodeAll(stmt.ColumnBytesUnsafe(2), buf[:0])
		if err != nil {
			return err
		}

		v := &InviteGrant{}
		if err := cbornode.DecodeInto(buf, v); err != nil {
			return fmt.Errorf("failed to decode invite grant %s: %w", c, err)
		}

		return fn(c, v)
	}, arg)
}

var qWalkInviteGrants = dqb.Str(`
	SELECT
		b.codec,
		b.multihash,
		b.data
	FROM structural_blobs sb
	JOIN blobs b ON b.id = sb.id
	WHERE sb.type = 'InviteGrant'
	AND sb.resource = (SELECT id FROM resources WHERE iri = :iri)
	ORDER BY sb.ts
`)

// No index holds grants by delegate. They're read through the index by type,
// which holds only the grants, a small share of the structural blobs.
var qWalkInviteGrantsForDelegate = dqb.Str(`
	SELECT
		b.codec,
		b.multihash,
		b.data
	FROM structural_blobs sb
	JOIN blobs b ON b.id = sb.id
	WHERE sb.type = 'InviteGrant'
	AND sb.extra_attrs->>'del' = (SELECT id FROM public_keys WHERE principal = :delegate)
	ORDER BY sb.ts
`)
