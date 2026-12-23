package blob

import (
	"fmt"
	"net/url"
	"seed/backend/core"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"
	"time"

	"github.com/ipfs/go-cid"
	cbornode "github.com/ipfs/go-ipld-cbor"
)

const (
	maxProfileDescriptionLen = 512
)

// TypeProfile is the type of the Profile blob.
const TypeProfile Type = "Profile"

func init() {
	cbornode.RegisterCborType(Profile{})
}

// URI is a named type for a URI string.
type URI string

// Profile is a blob that represents a user profile.
// It has snapshot-like behavior similar to Refs,
// i.e. only last version is kept per key.
type Profile struct {
	BaseBlob

	// Alias can point to another key, which acts as an "identity redirect".
	// There has to be a valid AGENT capability for the alias to be valid.
	// If alias is specified, all the other fields should be ignored (ideally unset, but we don't validate that now).
	Alias core.Principal `refmt:"alias,omitempty"`

	// The following fields may not have the best names,
	// but we left them to be consistent with the fields on the root document
	// we used to use for profile data.

	// Name for the profile.
	Name string `refmt:"name,omitempty"`

	// Icon or avatar for the profile.
	Icon URI `refmt:"avatar,omitempty"`

	// Description is a short text describing the profile.
	Description string `refmt:"description,omitempty"`

	// Account was once set by agent keys that edited the profile of the
	// account they act for. Only the space's own key signs its Profile now,
	// so a Profile that sets it is refused.
	Account core.Principal `refmt:"account,omitempty"`

	// Private says the space is private: only its private members read its default
	// area. Once any Profile of a space says so, the space stays private.
	Private bool `refmt:"private,omitempty"`

	// SiteURL names the server the space syncs with. The newest Profile that
	// names one decides, and gives that server's domain Read over the space's
	// areas that aren't open.
	SiteURL string `refmt:"siteUrl,omitempty"`
}

// NewProfileAlias creates a new alias Profile blob.
func NewProfileAlias(kp *core.KeyPair, alias core.Principal, ts time.Time) (eb Encoded[*Profile], err error) {
	p := &Profile{
		BaseBlob: BaseBlob{
			Type:   TypeProfile,
			Signer: kp.Principal(),
			Ts:     ts,
		},
		Alias: alias,
	}

	if err := Sign(kp, p, &p.Sig); err != nil {
		return eb, err
	}

	return encodeBlob(p)
}

// ProfileSettings are the space-wide settings a Profile carries.
type ProfileSettings struct {
	Private bool
	SiteURL string
}

// NewProfile creates a new Profile blob, signed by the space's own key.
func NewProfile(kp *core.KeyPair, name string, icon URI, description string, settings ProfileSettings, ts time.Time) (eb Encoded[*Profile], err error) {
	p := &Profile{
		BaseBlob: BaseBlob{
			Type:   TypeProfile,
			Signer: kp.Principal(),
			Ts:     ts,
		},
		Name:        name,
		Icon:        icon,
		Description: description,
		Private:     settings.Private,
		SiteURL:     settings.SiteURL,
	}

	if err := Sign(kp, p, &p.Sig); err != nil {
		return eb, err
	}

	return encodeBlob(p)
}

func init() {
	registerIndexer(TypeProfile,
		func(c cid.Cid, data []byte) (eb Encoded[*Profile], err error) {
			v := &Profile{}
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
		indexProfile,
	)
}

func indexProfile(ictx *indexingCtx, id int64, eb Encoded[*Profile]) error {
	c, v := eb.CID, eb.Decoded

	iri, err := NewIRI(v.Signer, "")
	if err != nil {
		return err
	}

	// Only the space's own key signs its Profile. Agent keys, such as web
	// session keys, can't.
	if v.Account != nil {
		return stashError{
			Reason:   stashReasonBadData,
			Metadata: stashMetadata{Details: "Profiles are signed only by the space's own key"},
		}
	}

	owner := v.Signer

	// Profile blobs have public visibility, so no visibility spaces.
	sb := newStructuralBlob(c, v.Type, v.Signer, v.Ts, iri, cid.Undef, owner, time.Time{})

	signer, err := ictx.ensurePubKey(v.Signer)
	if err != nil {
		return err
	}

	// TODO(burdiyan): improve these validations to make them more declarative and easier to understand.
	// Possibly we should validate during unmarshaling with some custom unmarshaler.
	const ftsType = "profile"
	var ftsContent string
	if v.Alias == nil {
		if v.Name == "" {
			return fmt.Errorf("non-alias profiles must have a name")
		}

		meta := map[string]string{
			"name": v.Name,
		}
		sb.ExtraAttrs = meta

		if v.Icon != "" {
			u, err := url.Parse(string(v.Icon))
			if err != nil {
				return fmt.Errorf("profile icon must be a valid URI: %w", err)
			}

			if u.Scheme != "ipfs" {
				return fmt.Errorf("profile icon must be an IPFS URI")
			}

			c, err := cid.Decode(u.Host)
			if err != nil {
				return fmt.Errorf("profile icon URI must be a valid IPFS CID: %w", err)
			}

			sb.AddBlobLink("profile/icon", c)

			meta["icon"] = string(v.Icon)
		}

		if v.Description != "" {
			if len(v.Description) == maxProfileDescriptionLen {
				return fmt.Errorf("profile description must be less than %d characters", maxProfileDescriptionLen)
			}

			meta["description"] = v.Description
		}

		if v.Private {
			meta["private"] = "true"
		}

		if v.SiteURL != "" {
			u, err := url.Parse(v.SiteURL)
			if err != nil || u.Hostname() == "" {
				return fmt.Errorf("profile siteUrl must be an absolute URL: %q", v.SiteURL)
			}

			meta["siteUrl"] = v.SiteURL
		}

		ftsContent = v.Name
	} else {
		v.Alias, err = core.DecodePrincipal([]byte(v.Alias))
		if err != nil {
			return err
		}

		if v.Name != "" {
			return fmt.Errorf("profile name must be absent when alias is defined")
		}

		if v.Icon != "" {
			return fmt.Errorf("profile icon must be absent when alias is defined")
		}

		if v.Description != "" {
			return fmt.Errorf("profile description must be absent when alias is defined")
		}

		if v.Private || v.SiteURL != "" {
			return fmt.Errorf("profile settings must be absent when alias is defined")
		}

		alias, err := ictx.ensurePubKey(v.Alias)
		if err != nil {
			return err
		}

		ok, err := isValidAgentKey(ictx.conn, alias, signer)
		if err != nil {
			return err
		}

		if !ok {
			return stashError{
				Reason: stashReasonPermissionDenied,
				Metadata: stashMetadata{
					DeniedSigners: []core.Principal{v.Signer},
				},
			}
		}

		sb.ExtraAttrs = map[string]any{
			"alias": alias,
		}
	}

	if err := sqlitex.Exec(ictx.conn, "INSERT OR IGNORE INTO SPACES (id) VALUES (?)", nil, owner.String()); err != nil {
		return fmt.Errorf("failed to insert space: %w", err)
	}
	if err := ictx.SaveBlob(sb); err != nil {
		return fmt.Errorf("failed to save structural blob: %w", err)
	}

	if err := applyProfileSettings(ictx.conn, owner, c, v); err != nil {
		return err
	}

	//if ftsContent != "" {
	if err := dbFTSInsertOrReplace(ictx.conn, ftsContent, ftsType, id, "", sb.CID.String(), sb.Ts, sb.GenesisBlob.Hash().String()); err != nil {
		return fmt.Errorf("failed to insert record in fts table: %w", err)
	}
	//}
	return nil
}

// applyProfileSettings records what a Profile says about its space, and
// re-derives who reads the space's areas. Private is sticky, and the siteUrl
// comes from the newest Profile that names one, ordered by timestamp and then
// CID, so the result doesn't depend on the order Profiles arrive in.
func applyProfileSettings(conn *sqlite.Conn, space core.Principal, c cid.Cid, v *Profile) error {
	if !v.Private && v.SiteURL == "" {
		return nil
	}

	// The spaces this node is the server of may be about to change.
	closedSpacesGen.Add(1)

	if v.Private {
		if err := sqlitex.Exec(conn, qSetSpacePrivate(), nil, space.String()); err != nil {
			return err
		}
	}

	if v.SiteURL != "" {
		if err := sqlitex.Exec(conn, qSetSpaceSiteURL(), nil, space.String(), v.SiteURL, v.Ts.UnixMilli(), c.String()); err != nil {
			return err
		}
	}

	return applySpaceReaders(conn, space, nil)
}

var qSetSpacePrivate = dqb.Str(`UPDATE spaces SET private = 1 WHERE id = ?1`)

var qSetSpaceSiteURL = dqb.Str(`
	UPDATE spaces SET site_url = ?2, site_url_ts = ?3, site_url_profile = ?4
	WHERE id = ?1
	AND (site_url_ts < ?3 OR (site_url_ts = ?3 AND site_url_profile < ?4))
`)
