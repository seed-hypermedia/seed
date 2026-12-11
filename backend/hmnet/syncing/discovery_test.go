package syncing

import (
	"strings"
	"testing"

	"seed/backend/blob"

	"github.com/stretchr/testify/require"
)

func TestBlobTypesString(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name string
		in   []string
		want string
	}{
		{"nil is empty", nil, ""},
		{"empty slice is empty", []string{}, ""},
		{"empty strings dropped", []string{"", ""}, ""},
		{"single", []string{"Profile"}, "Profile"},
		{"sorted", []string{"Ref", "Change", "Profile"}, "Change,Profile,Ref"},
		{"deduped", []string{"Profile", "Profile", "Ref"}, "Profile,Ref"},
		{"mixed empty and dupes", []string{"", "Profile", "", "Profile"}, "Profile"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			require.Equal(t, tc.want, BlobTypesString(tc.in))
		})
	}
}

func TestDiscoveryKey_StableMapKey(t *testing.T) {
	t.Parallel()

	a := DiscoveryKey{IRI: blob.IRI("hm://x"), BlobTypes: BlobTypesString([]string{"Ref", "Profile", "Change"})}
	b := DiscoveryKey{IRI: blob.IRI("hm://x"), BlobTypes: BlobTypesString([]string{"Profile", "Change", "Ref"})}
	require.Equal(t, a, b, "BlobTypesString must canonicalize to the same value regardless of input order")

	// And one with a different filter must NOT collide.
	c := DiscoveryKey{IRI: blob.IRI("hm://x"), BlobTypes: BlobTypesString([]string{"Profile"})}
	require.NotEqual(t, a, c)

	// Sanity: a comma-joined string is what we expect.
	require.True(t, strings.Contains(a.BlobTypes, "Profile"))
	require.True(t, strings.Contains(a.BlobTypes, ","))
}
