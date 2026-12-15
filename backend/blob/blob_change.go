package blob

import (
	"cmp"
	"fmt"
	"iter"
	"net/url"
	"seed/backend/core"
	"slices"
	"strings"
	"time"

	"github.com/ipfs/go-cid"
	cbornode "github.com/ipfs/go-ipld-cbor"
	"github.com/polydawn/refmt/obj/atlas"
	"go.uber.org/zap"
)

// TypeChange is the type for Change blobs.
const TypeChange Type = "Change"

// Change is an atomic change to a document.
// The linked DAG of Changes represents the state of a document over time.
type Change struct {
	BaseBlob
	Genesis cid.Cid    `refmt:"genesis,omitempty"`
	Deps    []cid.Cid  `refmt:"deps,omitempty"`
	Depth   int        `refmt:"depth,omitempty"`
	Body    ChangeBody `refmt:"body,omitempty"`
	// Message is an optional human-readable description of the change, like a commit message.
	Message string `refmt:"message,omitempty"`
}

// ChangeBody is the body of a Change.
type ChangeBody struct {
	// OpCount is the number of "logical" operations in the change.
	// Some op items in the list may be run-length encoded,
	// such that one physical item represents multiple logical ops.
	// This field is provided as a hint to the consumer of the change.
	OpCount int `refmt:"opCount,omitempty"`

	// Ops is a list of operations that make up the change.
	// Some ops may be run-length encoded.
	Ops []OpMap `refmt:"ops,omitempty"`
}

// ChangeOption sets an optional field of a Change.
type ChangeOption func(*Change)

// WithMessage sets a human-readable description of the change, like a commit message.
func WithMessage(msg string) ChangeOption {
	return func(c *Change) {
		c.Message = msg
	}
}

// NewChange creates a new Change.
func NewChange(signer core.Signer, genesis cid.Cid, deps []cid.Cid, depth int, body ChangeBody, ts time.Time, opts ...ChangeOption) (eb Encoded[*Change], err error) {
	if !slices.IsSortedFunc(deps, func(a, b cid.Cid) int {
		return cmp.Compare(a.KeyString(), b.KeyString())
	}) {
		panic("BUG: deps are not sorted")
	}

	cc := &Change{
		BaseBlob: BaseBlob{
			Type:   TypeChange,
			Signer: signer.Principal(),
			Ts:     ts,
		},
		Genesis: genesis,
		Deps:    deps,
		Depth:   depth,
		Body:    body,
	}

	for _, opt := range opts {
		opt(cc)
	}

	if err := Sign(signer, cc, &cc.BaseBlob.Sig); err != nil {
		return eb, err
	}

	return encodeBlob(cc)
}

// Ops is an iterator over the ops in the change.
// We don't expose the underlying slice of Ops,
// because eventually some data will be run-length encoded in there.
func (c *Change) Ops() iter.Seq2[Op, error] {
	return func(yield func(Op, error) bool) {
		for _, v := range c.Body.Ops {
			if !yield(v.ToOp()) {
				break
			}
		}
	}
}

func init() {
	cbornode.RegisterCborType(Change{})
	cbornode.RegisterCborType(ChangeBody{})
	cbornode.RegisterCborType(OpSetKey{})
	cbornode.RegisterCborType(OpReplaceBlock{})
	cbornode.RegisterCborType(OpMoveBlocks{})
	cbornode.RegisterCborType(OpDeleteBlocks{})
	cbornode.RegisterCborType(OpSetAttributes{})
	cbornode.RegisterCborType(KeyValue{})

	// We decided to encode our union types with type-specific fields inlined.
	// It's really painful in Go, so we need to do this crazy hackery
	// to make it work for Blocks and Annotations,
	// because we don't even know all the possible fields in advance on the backend.
	// I (burdiyan) hope we won't regret this decision.

	cbornode.RegisterCborType(atlas.BuildEntry(Block{}).Transform().
		TransformMarshal(atlas.MakeMarshalTransformFunc(func(in Block) (map[string]any, error) {
			var v map[string]any
			if err := mapstruct(in, &v); err != nil {
				return nil, err
			}

			return v, nil
		})).
		TransformUnmarshal(atlas.MakeUnmarshalTransformFunc(func(in map[string]any) (Block, error) {
			var v Block
			if err := mapstruct(in, &v); err != nil {
				return v, err
			}
			return v, nil
		})).
		Complete(),
	)

	cbornode.RegisterCborType(atlas.BuildEntry(Annotation{}).Transform().
		TransformMarshal(atlas.MakeMarshalTransformFunc(func(in Annotation) (map[string]any, error) {
			var v map[string]any
			if err := mapstruct(in, &v); err != nil {
				return nil, err
			}
			return v, nil
		})).
		TransformUnmarshal(atlas.MakeUnmarshalTransformFunc(func(in map[string]any) (Annotation, error) {
			var v Annotation
			if err := mapstruct(in, &v); err != nil {
				return v, err
			}
			return v, nil
		})).
		Complete(),
	)
}

// OpType is a type for operation types.
type OpType string

// OpMap is a map representation of op data.
// TODO(burdiyan): find something reasonable to work with union types.
type OpMap map[string]any

// ToOp converts the map into a concrete op type, checking the discriminator field.
//
// See blob_change_ops.go for how the per-variant conversion works, and why it
// no longer goes through the CBOR codec.
func (o OpMap) ToOp() (Op, error) {
	switch ot := o["type"].(type) {
	case nil:
		return nil, fmt.Errorf("missing op type field")
	case string:
		switch OpType(ot) {
		case OpTypeSetKey:
			return opSetKeyFromMap(o)
		case OpTypeMoveBlocks:
			return opMoveBlocksFromMap(o)
		case OpTypeReplaceBlock:
			return opReplaceBlockFromMap(o)
		case OpTypeDeleteBlocks:
			return opDeleteBlocksFromMap(o)
		case OpTypeSetAttributes:
			return opSetAttributesFromMap(o)
		default:
			return nil, fmt.Errorf("unsupported op type %s", ot)
		}
	default:
		return nil, fmt.Errorf("invalid op type type %T", ot)
	}
}

// Supported op types.
const (
	OpTypeSetKey        OpType = "SetKey" // Deprecated.
	OpTypeSetAttributes OpType = "SetAttributes"
	OpTypeMoveBlocks    OpType = "MoveBlocks"
	OpTypeReplaceBlock  OpType = "ReplaceBlock"
	OpTypeDeleteBlocks  OpType = "DeleteBlocks"
)

// Op a common interface implemented by all ops.
type Op interface {
	isOp()
}

// baseOp is the common attributes for all ops.
type baseOp struct {
	Type OpType `refmt:"type"`
}

func (o baseOp) isOp() {}

// OpSetKey represents the op to set a key in the document attributes.
type OpSetKey struct {
	baseOp
	Key string `refmt:"key"`
	// Value must be a scalar supported by documentAttributeValue: nil, string,
	// bool, or an integral number. It is any because CBOR has no scalar union.
	Value any `refmt:"value"`
}

const maxJSInt = 1<<53 - 1

// NewOpSetKey creates the corresponding op.
func NewOpSetKey(key string, value any) (OpMap, error) {
	var number int64

	switch vv := value.(type) {
	case string, bool, nil:
	// OK.
	case int:
		number = int64(vv)
	case int64:
		number = vv
	default:
		panic(fmt.Sprintf("unsupported metadata value type: %T", value))
	}

	if number > maxJSInt {
		return OpMap{}, fmt.Errorf("numeric value %v is greater than JS max safe int %v", value, maxJSInt)
	}

	op := OpSetKey{
		baseOp: baseOp{
			Type: OpTypeSetKey,
		},
		Key:   key,
		Value: value,
	}

	return cborToMap(op), nil
}

// OpSetAttributes represents the op to set a set of attributes to a given block or the document itself.
type OpSetAttributes struct {
	baseOp
	Block string     `refmt:"block,omitempty"`
	Attrs []KeyValue `refmt:"attrs,omitempty"`
}

// KeyValue is a pair representing the nested attribute.
type KeyValue struct {
	Key []string `refmt:"key,omitempty"`
	// Value is any because CBOR has no scalar union. The document attribute
	// index ignores values it cannot represent as a scalar.
	Value any `refmt:"value"`
}

// NewOpSetAttributes creates a new op that sets some attributes on a block.
func NewOpSetAttributes(block string, attrs []KeyValue) OpMap {
	op := OpSetAttributes{
		baseOp: baseOp{
			Type: OpTypeSetAttributes,
		},
		Block: block,
		Attrs: attrs,
	}

	return cborToMap(op)
}

// OpMoveBlocks represents the op to move a contiguous sequence of blocks under a parent block in a ref position.
type OpMoveBlocks struct {
	baseOp
	Parent string   `refmt:"parent,omitempty"` // Empty parent means root block.
	Blocks []string `refmt:"blocks"`           // Contiguous sequence of blocks to position under parent after ref position.
	Ref    []uint64 `refmt:"ref,omitempty"`    // RGA CRDT Ref ID. Empty means start of the list.
}

// NewOpMoveBlocks creates the corresponding op.
func NewOpMoveBlocks(parent string, blocks []string, ref []uint64) OpMap {
	op := OpMoveBlocks{
		baseOp: baseOp{
			Type: OpTypeMoveBlocks,
		},
		Parent: parent,
		Blocks: blocks,
		Ref:    ref,
	}

	return cborToMap(op)
}

// OpReplaceBlock represents the op to replace the state of a given block.
type OpReplaceBlock struct {
	baseOp
	Block Block `refmt:"block"`
}

// NewOpReplaceBlock creates the corresponding op.
func NewOpReplaceBlock(state Block) OpMap {
	op := OpReplaceBlock{
		baseOp: baseOp{
			Type: OpTypeReplaceBlock,
		},
		Block: state,
	}

	return cborToMap(op)
}

// OpDeleteBlocks represents the op to delete a set of blocks.
type OpDeleteBlocks struct {
	baseOp
	Blocks []string `refmt:"blocks"`
}

// NewOpDeleteBlocks creates the corresponding op.
func NewOpDeleteBlocks(blocks []string) OpMap {
	op := OpDeleteBlocks{
		baseOp: baseOp{
			Type: OpTypeDeleteBlocks,
		},
		Blocks: blocks,
	}

	return cborToMap(op)
}

func init() {
	registerIndexer(TypeChange,
		func(c cid.Cid, data []byte) (eb Encoded[*Change], err error) {
			v := &Change{}
			if err := cbornode.DecodeInto(data, v); err != nil {
				return eb, err
			}

			if err := Verify(v.Signer, v, v.Sig); err != nil {
				return eb, err
			}

			eb.CID = c
			eb.Data = data
			eb.Decoded = v
			return eb, nil
		},
		indexChange,
	)
}

func indexChange(ictx *indexingCtx, id int64, eb Encoded[*Change]) error {
	c, v := eb.CID, eb.Decoded

	author := v.Signer

	switch {
	case v.Genesis.Defined() && len(v.Deps) > 0 && v.Depth > 0:
		// Non-genesis change.
	case !v.Genesis.Defined() && len(v.Deps) == 0 && v.Depth == 0:
		// Genesis change.
	default:
		// Everything else is invalid.
		return fmt.Errorf("invalid change causality invariants: cid=%s genesis=%s deps=%v depth=%v", c, v.Genesis, v.Deps, v.Depth)
	}
	var sb structuralBlob
	{
		var resourceTime time.Time
		// Change with no deps is the genesis change.
		if len(v.Deps) == 0 {
			resourceTime = v.Ts
		}

		// By default changes are private, owned by the signer.
		// They stay private until referenced by a public Ref, at least transitively.
		sb = newStructuralBlob(c, eb.Decoded.Type, author, v.Ts, "", v.Genesis, author, resourceTime)
	}

	if v.Genesis.Defined() {
		sb.GenesisBlob = v.Genesis
	}

	// Dependencies must be older, shallower indexed Changes of the same
	// document. Refs rely on it: they check only their heads, and the history
	// below is then indexed and consistent. See crossLinkRefMaybe.
	if len(v.Deps) > 0 {
		genesis, err := ictx.ensureBlob(v.Genesis)
		if err != nil {
			return err
		}

		for _, dep := range v.Deps {
			depChange, err := ictx.indexedChange(dep)
			if err != nil {
				return err
			}

			if depChange.ID == 0 {
				return stashError{
					Reason: stashReasonFailedPrecondition,
					Metadata: stashMetadata{
						MissingBlobs: []cid.Cid{dep},
					},
				}
			}

			if !depChange.IsChange || depChange.Genesis != genesis {
				return stashError{
					Reason: stashReasonBadData,
					Metadata: stashMetadata{
						Details: fmt.Sprintf("dependency %s is not a Change of genesis %s", dep, v.Genesis),
					},
				}
			}

			// Replay rejects a Change that isn't newer and deeper than its
			// dependencies, and timestamp order is then causal, which applying
			// Refs relies on.
			if v.Ts.UnixMilli() <= depChange.Ts {
				return stashError{
					Reason: stashReasonBadData,
					Metadata: stashMetadata{
						Details: fmt.Sprintf("change is not newer than its dependency %s", dep),
					},
				}
			}

			if v.Depth <= depChange.Depth {
				return stashError{
					Reason: stashReasonBadData,
					Metadata: stashMetadata{
						Details: fmt.Sprintf("change is not deeper than its dependency %s", dep),
					},
				}
			}

			sb.AddBlobLink("change/dep", dep)
		}
	}

	extra := changeIndexedAttrs{Actor: uint64(author.ActorID()), Depth: v.Depth}
	opIndex := -1

	// Each block gets at most one fts row per change.
	//
	// A change can list the same block in MoveBlocks ops many times over: the
	// block tree's Commit yields a subtree once per historical position of its
	// ancestors (older writers batched those repeats into a single op, and prod
	// has one op moving the same block 1962 times), and frontend clients build
	// MoveBlocks ops directly without going through docmodel. Indexing every
	// entry used to look up the block's previous content (a scan over every fts
	// row the block already had) and insert yet another copy, which made the
	// reindex quadratic in the number of moves. Moves are therefore only
	// collected here and resolved after the loop, and only for blocks that the
	// change doesn't also replace or delete: those ops write the block's final
	// content for this version themselves, so a move row would be a stale
	// duplicate at the same version.
	ftsWritten := map[string]struct{}{}
	movedSeen := map[string]struct{}{}
	var movedBlocks []string
	deletedBlocks := map[string]struct{}{}

	for op, err := range v.Ops() {
		opIndex++
		if err != nil {
			return err
		}
		switch op := op.(type) {
		case OpSetKey:
			k, v := op.Key, op.Value
			if _, _, err := documentAttributeValue(v); err != nil {
				continue
			}

			extra.Attributes = append(extra.Attributes, indexedAttributeChange{Key: k, Value: v, Operation: opIndex})

			vs, ok := v.(string)
			if !ok {
				continue
			}
			ftsType := "meta"
			// TODO(hm24): index other relevant metadata for list response and so on.
			if k == "title" || k == "name" || k == "alias" {
				extra.Title = vs
				ftsType = "title"
			}
			if err := dbFTSInsertOrReplace(ictx.conn, vs, ftsType, id, "", sb.CID.String(), sb.Ts, sb.GenesisBlob.Hash().String()); err != nil {
				return fmt.Errorf("failed to insert record in fts table: %w", err)
			}
			indexMetadataValue(&sb, ictx.log, k, vs)
		case OpSetAttributes:
			if op.Block != "" {
				continue
			}

			for i, kv := range op.Attrs {
				opIndex += i
				k := strings.Join(kv.Key, ".")
				if _, _, err := documentAttributeValue(kv.Value); err != nil {
					continue
				}
				extra.Attributes = append(extra.Attributes, indexedAttributeChange{Key: k, Value: kv.Value, Operation: opIndex})

				vs, isStr := kv.Value.(string)
				ftsKey := "meta"
				if len(kv.Key) == 1 && isStr {
					k := kv.Key[0]

					// TODO(hm24): index other relevant metadata for list response and so on.
					if k == "title" || k == "name" || k == "alias" {
						extra.Title = vs
						ftsKey = "title"
					}
				}
				if err := dbFTSInsertOrReplace(ictx.conn, vs, ftsKey, id, "", sb.CID.String(), sb.Ts, sb.GenesisBlob.Hash().String()); err != nil {
					return fmt.Errorf("failed to insert record in fts table: %w", err)
				}

				if isStr {
					indexMetadataValue(&sb, ictx.log, k, vs)
				}
			}
		case OpReplaceBlock:
			blk := op.Block
			if err := indexURL(&sb, ictx.log, blk.ID(), "doc/"+blk.Type, blk.Link); err != nil {
				return err
			}

			for _, ann := range blk.Annotations {
				if err := indexURL(&sb, ictx.log, blk.ID(), "doc/"+ann.Type, ann.Link); err != nil {
					return err
				}
			}
			if err := dbFTSInsertOrReplace(ictx.conn, blk.Text, "document", id, blk.ID(), sb.CID.String(), sb.Ts, sb.GenesisBlob.Hash().String()); err != nil {
				return fmt.Errorf("failed to insert record in fts table: %w", err)
			}
			ftsWritten[blk.ID()] = struct{}{}
		case OpMoveBlocks:
			for _, blk := range op.Blocks {
				delete(deletedBlocks, blk)
				if _, seen := movedSeen[blk]; seen {
					continue
				}
				movedSeen[blk] = struct{}{}
				movedBlocks = append(movedBlocks, blk)
			}

		case OpDeleteBlocks:
			for _, blk := range op.Blocks {
				deletedBlocks[blk] = struct{}{}
				if _, done := ftsWritten[blk]; done {
					continue
				}
				if err := dbFTSInsertOrReplace(ictx.conn, "", "document", id, blk, sb.CID.String(), sb.Ts, sb.GenesisBlob.Hash().String()); err != nil {
					return fmt.Errorf("failed to insert record in fts table: %w", err)
				}
				ftsWritten[blk] = struct{}{}
			}

		}
	}

	// A replacement changes content, not placement. A block whose final
	// placement in this Change is deleted cannot be opened at this revision.
	if len(deletedBlocks) != 0 {
		sb.ResourceLinks = slices.DeleteFunc(sb.ResourceLinks, func(link resourceLink) bool {
			meta, ok := link.Meta.(DocLinkMeta)
			if !ok {
				return false
			}

			_, deleted := deletedBlocks[meta.Anchor]
			return deleted
		})
	}

	// Blocks that were only moved keep their latest indexed text, recorded as an
	// occurrence under this change's version so search can point at it. The
	// text itself is not indexed again.
	for _, blk := range movedBlocks {
		if _, done := ftsWritten[blk]; done {
			continue
		}

		text, err := dbFTSLatestText(ictx.conn, id, blk, sb.GenesisBlob.Hash().String())
		if err != nil {
			return fmt.Errorf("failed to get latest text for block %s: %w", blk, err)
		}

		if text == 0 {
			continue
		}

		if err := dbFTSInsertOccurrence(ictx.conn, text, "document", id, blk, sb.CID.String(), sb.Ts, sb.GenesisBlob.Hash().String()); err != nil {
			return fmt.Errorf("failed to insert record in fts table: %w", err)
		}
		ftsWritten[blk] = struct{}{}
	}

	if extra.Title != "" || len(extra.Metadata) > 0 || len(extra.Attributes) > 0 || extra.Depth > 0 {
		sb.ExtraAttrs = extra
	}

	if err := ictx.SaveBlob(sb); err != nil {
		return err
	}

	if err := reindexStashedBlobs(ictx.childOpts(), ictx.conn, stashReasonFailedPrecondition, c.String(), ictx.blockStore, ictx.log, ictx.batch); err != nil {
		return err
	}

	return nil
}

// MetadataLinkType is the resource link type of an hm:// reference held in document metadata:
// an account (a bare z6Mk… id, its hm://<uid> home URL or a :profile URL) or a document URL set
// as an attribute value, such as an `owner` field. The link's anchor is the attribute key, where
// a block link carries the block id. Readers treat an account reference as a mention of that
// account, so setting someone as the owner of a document notifies them and fires their mention
// triggers, and the reference shows up among the citations of the account and the document.
const MetadataLinkType = "metadata/Link"

// indexMetadataValue records the links a string metadata value carries. An ipfs:// value is a
// blob link typed by its key (icons, covers, schema blobs); an account id or an hm:// URL whose
// authority is an account is a MetadataLinkType resource link anchored at the key. Everything
// else (plain text, http URLs, hm://hyper.media/page-style type URLs) carries no link. Values
// are user-typed, so a malformed reference is skipped rather than failing the whole change.
func indexMetadataValue(sb *structuralBlob, log *zap.Logger, key, value string) {
	if value == "" {
		return
	}

	if p, err := core.DecodePrincipal(value); err == nil {
		sb.AddResourceLink(MetadataLinkType, IRI("hm://"+p.String()), false, DocLinkMeta{Anchor: key})
		return
	}

	u, err := url.Parse(value)
	if err != nil {
		return
	}

	switch u.Scheme {
	case "ipfs":
		c, err := cid.Decode(u.Host)
		if err != nil {
			return
		}

		sb.AddBlobLink("metadata/"+key, c)
	case "hm":
		if _, err := core.DecodePrincipal(u.Host); err != nil {
			return
		}

		if err := indexURL(sb, log, key, MetadataLinkType, value); err != nil {
			log.Warn("FailedToIndexMetadataLink",
				zap.String("key", key),
				zap.String("value", value),
				zap.String("blobCID", sb.CID.String()),
				zap.Error(err),
			)
		}
	}
}

type changeIndexedAttrs struct {
	Title      string                   `json:"title"` // Deprecated. TODO(burdiyan): remove this in favor of metadata.
	Metadata   map[string]any           `json:"metadata,omitempty"`
	Attributes []indexedAttributeChange `json:"attributes,omitempty"`
	Actor      uint64                   `json:"actor,omitempty"`
	// Depth is the Change's depth, which Changes depending on it must exceed.
	Depth int `json:"depth,omitempty"`
}

type indexedAttributeChange struct {
	Key       string `json:"key"`
	Value     any    `json:"value"`
	Operation int    `json:"operation"`
}

type decodedBlob[T any] struct {
	ID    int64
	CID   cid.Cid
	Value T
}

// Block is a block of text with annotations.
type Block struct {
	ID_Good string `mapstructure:"id,omitempty"` // Omitempty when used in Documents.

	// We messed up the encoding of blocks in some comment early on,
	// so we have to be able to support the format forever.
	// In the old encoding the ID field was encoded as "iD",
	// and attributes that should be inlined with the top-level map
	// were encoded as a map inside of an "attributes" field.
	ID_Bad         string         `mapstructure:"iD,omitempty"`
	Attributes_Old map[string]any `mapstructure:"attributes,omitempty"`

	Type              string         `mapstructure:"type,omitempty"`
	Text              string         `mapstructure:"text,omitempty"`
	Link              string         `mapstructure:"link,omitempty"`
	InlineAttributes_ map[string]any `mapstructure:",remain"`
	Annotations       []Annotation   `mapstructure:"annotations,omitempty"`
}

// ID returns the ID of the block, respecting the old and new field names.
func (b Block) ID() string {
	if b.ID_Good != "" {
		return b.ID_Good
	}

	return b.ID_Bad
}

// Attributes returns the attributes of the block, respecting the old and new field names.
func (b Block) Attributes() map[string]any {
	if len(b.Attributes_Old) > 0 {
		return b.Attributes_Old
	}

	return b.InlineAttributes_
}

// Annotation is a range of text that has a type and attributes.
type Annotation struct {
	Type string `mapstructure:"type"`
	Link string `mapstructure:"link,omitempty"`

	// We messed up the encoding of blocks in some comment early on,
	// so we have to be able to support the format forever.
	// In the old encoding the ID field was encoded as "iD",
	// and attributes that should be inlined with the top-level map
	// were encoded as a map inside of an "attributes" field.
	Attributes_Old    map[string]any `mapstructure:"attributes,omitempty"`
	InlineAttributes_ map[string]any `mapstructure:",remain"`

	Starts []int32 `mapstructure:"starts,omitempty"`
	Ends   []int32 `mapstructure:"ends,omitempty"`
}

// Attributes returns the attributes of the annotation, respecting the old and new field names.
func (a Annotation) Attributes() map[string]any {
	if len(a.Attributes_Old) > 0 {
		return a.Attributes_Old
	}

	return a.InlineAttributes_
}
