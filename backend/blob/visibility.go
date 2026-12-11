package blob

// Visibility is the field of a Ref or a Comment that names its area.
type Visibility string

// Visibility values.
const (
	// VisibilityDefault names the space's default area. It's the empty
	// string because all blobs were public when we started.
	VisibilityDefault Visibility = ""
	// VisibilityPrivate names the space's private area.
	VisibilityPrivate Visibility = "Private"
	// VisibilityPublic names the space's public area.
	VisibilityPublic Visibility = "Public"
)
