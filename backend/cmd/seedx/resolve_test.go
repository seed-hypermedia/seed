package main

import (
	"context"
	"errors"
	"testing"

	"seed/backend/blob"
	"seed/backend/core/coretest"

	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/multiformats/go-multiaddr"
	"github.com/stretchr/testify/require"
)

func TestParseResource(t *testing.T) {
	uid := coretest.NewTester("alice").Account.Principal().String()
	other := coretest.NewTester("bob").Account.Principal().String()

	// Sites serve bob's space, except the gateway, which serves none.
	var asked []string

	siteConfig := func(_ context.Context, site string) (blob.SiteConfigResponse, error) {
		asked = append(asked, site)

		switch site {
		case "https://site.example":
			return blob.SiteConfigResponse{RegisteredAccountUID: other}, nil
		case "https://gateway.example":
			return blob.SiteConfigResponse{IsGateway: true}, nil
		default:
			return blob.SiteConfigResponse{}, errors.New("no such site")
		}
	}

	tests := []struct {
		url   string
		want  resource
		asked []string
	}{
		{url: "hm://" + uid + "/a/b", want: resource{iri: blob.IRI("hm://" + uid + "/a/b")}},
		{url: "hm://" + uid, want: resource{iri: blob.IRI("hm://" + uid)}},
		{
			url:  "hm://" + uid + "/a/:comments/" + other + "/z1?v=bafy&l#blk[1:2]",
			want: resource{iri: blob.IRI("hm://" + uid + "/a"), rest: "/:comments/" + other + "/z1?v=bafy&l#blk[1:2]"},
		},
		{
			url:  "https://gateway.example/hm/" + uid + "/a/b",
			want: resource{iri: blob.IRI("hm://" + uid + "/a/b"), site: "https://gateway.example"},
		},
		{
			url:  "https://gateway.example/hm/" + uid,
			want: resource{iri: blob.IRI("hm://" + uid), site: "https://gateway.example"},
		},
		{
			url:   "https://site.example/a/b/",
			want:  resource{iri: blob.IRI("hm://" + other + "/a/b"), site: "https://site.example"},
			asked: []string{"https://site.example"},
		},
		{
			url:   "https://site.example",
			want:  resource{iri: blob.IRI("hm://" + other), site: "https://site.example"},
			asked: []string{"https://site.example"},
		},
		{
			url:   "hm://site.example/a/:directory",
			want:  resource{iri: blob.IRI("hm://" + other + "/a"), rest: "/:directory", site: "https://site.example"},
			asked: []string{"https://site.example"},
		},
	}

	for _, tt := range tests {
		asked = nil

		got, err := parseResource(t.Context(), tt.url, siteConfig)
		require.NoError(t, err, tt.url)
		require.Equal(t, tt.want, got, tt.url)
		require.Equal(t, tt.asked, asked, "%s: only a URL without an account may ask its site", tt.url)
	}

	_, err := parseResource(t.Context(), "https://gateway.example/a", siteConfig)
	require.ErrorContains(t, err, "/hm/<account>/path", "a gateway serves no space of its own")

	_, err = parseResource(t.Context(), "ftp://"+uid+"/a", siteConfig)
	require.Error(t, err)
}

func TestResolvePeerDropsRelayedAddresses(t *testing.T) {
	pid := coretest.NewTester("alice").Device.PeerID()
	relay := coretest.NewTester("bob").Device.PeerID()

	direct := multiaddr.StringCast("/ip4/127.0.0.1/tcp/4002")
	relayed := multiaddr.StringCast("/ip4/1.2.3.4/tcp/4002/p2p/" + relay.String() + "/p2p-circuit")

	stored := func(context.Context, peer.ID) ([]multiaddr.Multiaddr, error) {
		return []multiaddr.Multiaddr{relayed, direct}, nil
	}

	info, err := resolvePeer(t.Context(), pid.String(), nil, stored)
	require.NoError(t, err)
	require.Equal(t, []multiaddr.Multiaddr{direct}, info.Addrs, "the dialer has no relay transport")

	_, err = resolvePeer(t.Context(), relayed.String()+"/p2p/"+pid.String(), nil, nil)
	require.ErrorContains(t, err, "no direct address known for peer "+pid.String())
}

func TestResolve(t *testing.T) {
	clearSeedEnv(t)

	uid := coretest.NewTester("alice").Account.Principal().String()

	_, out, _, err := runSeedx(t, []string{"resolve", "http://gateway.example/hm/" + uid + "/a/:comments", "hm://" + uid + "/b?v=bafy"})
	require.NoError(t, err, out)
	require.Equal(t, "hm://"+uid+"/a/:comments\nhm://"+uid+"/b?v=bafy\n", out)
}
