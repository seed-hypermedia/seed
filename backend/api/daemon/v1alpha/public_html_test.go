package daemon

import (
	"compress/gzip"
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	daemon "seed/backend/genproto/daemon/v1alpha"
)

func TestPublicHTMLNeedsAuthentication(t *testing.T) {
	_, err := (&Server{}).FetchPublicHTML(t.Context(), &daemon.FetchPublicHTMLRequest{Url: "https://example.com"})
	require.Equal(t, codes.Unauthenticated, status.Code(err))
}

func TestPublicHTMLAddressPolicy(t *testing.T) {
	for _, value := range []string{"10.0.0.1", "127.0.0.1", "169.254.1.2", "100.64.0.1", "224.0.0.1", "240.0.0.1", "192.0.2.1", "::1", "::ffff:127.0.0.1", "fc00::1", "fe80::1", "2002::1", "64:ff9b::1"} {
		require.False(t, publicHTMLIP(netip.MustParseAddr(value).Unmap()), value)
	}

	for _, value := range []string{"93.184.216.34", "2606:4700::1111"} {
		require.True(t, publicHTMLIP(netip.MustParseAddr(value)), value)
	}
}

func TestPublicHTMLPinnedDial(t *testing.T) {
	for _, mixed := range []bool{false, true} {
		ips := []netip.Addr{netip.MustParseAddr("93.184.216.34")}
		if mixed {
			ips = append(ips, netip.MustParseAddr("::ffff:10.0.0.1"))
		}

		var dialed []string

		dialer := publicHTMLDialer(func(_ context.Context, network, host string) ([]netip.Addr, error) {
			require.Equal(t, "ip", network)
			require.Equal(t, "example.com", host)
			return ips, nil
		}, func(_ context.Context, network, address string) (net.Conn, error) {
			dialed = append(dialed, address)
			a, b := net.Pipe()
			_ = b.Close()
			return a, nil
		})

		conn, err := dialer(t.Context(), "tcp", "example.com:443")
		if mixed {
			require.Error(t, err)
			require.Empty(t, dialed)
		} else {
			require.NoError(t, err)
			require.NoError(t, conn.Close())
			require.Equal(t, []string{"93.184.216.34:443"}, dialed)
		}
	}
}

func TestFetchPublicHTML(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/start":
			http.Redirect(w, r, "/ok", http.StatusFound)
		case "/loop":
			http.Redirect(w, r, "/loop", http.StatusFound)
		case "/ok":
			w.Header().Set("Content-Type", "text/html; charset=iso-8859-1")
			_, _ = io.WriteString(w, "<title>Caf\xe9</title>")
		case "/big":
			w.Header().Set("Content-Type", "text/html")
			w.Header().Set("Content-Encoding", "gzip")
			gz := gzip.NewWriter(w)
			_, _ = io.WriteString(gz, strings.Repeat("x", maxPublicHTMLBytes+1))
			_ = gz.Close()
		default:
			w.Header().Set("Content-Type", "text/plain")
			_, _ = io.WriteString(w, "not HTML")
		}
	}))
	defer srv.Close()
	// Only the fixture socket is dialed; the fetcher still sees standard URL ports.
	transport := &http.Transport{DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, srv.Listener.Addr().String())
	}}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, CheckRedirect: publicHTMLClient.CheckRedirect}
	ctx := t.Context()
	result, err := fetchPublicHTML(ctx, client, "http://example.com/start#fragment")
	require.NoError(t, err)
	require.Equal(t, "http://example.com/ok", result.GetFinalUrl())
	require.Equal(t, "<title>Café</title>", result.GetHtml())
	_, err = fetchPublicHTML(ctx, client, "http://example.com/big")
	require.Equal(t, codes.ResourceExhausted, status.Code(err))
	_, err = fetchPublicHTML(ctx, client, "http://example.com/loop")
	require.Equal(t, codes.Unavailable, status.Code(err))
	_, err = fetchPublicHTML(ctx, client, "http://example.com/plain")
	require.Equal(t, codes.InvalidArgument, status.Code(err))
}
