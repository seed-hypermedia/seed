package daemon

import (
	"context"
	"errors"
	"io"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"

	"golang.org/x/net/html/charset"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"seed/backend/blob"
	daemon "seed/backend/genproto/daemon/v1alpha"
)

const maxPublicHTMLBytes = 1 << 20

var (
	publicHTMLSlots  = make(chan struct{}, 8)
	publicHTMLClient = &http.Client{
		Timeout: 8 * time.Second,
		Transport: &http.Transport{
			DialContext:            publicHTMLDialer(net.DefaultResolver.LookupNetIP, (&net.Dialer{Timeout: 3 * time.Second}).DialContext),
			TLSHandshakeTimeout:    3 * time.Second,
			MaxResponseHeaderBytes: 32 << 10,
			DisableKeepAlives:      true,
		},
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) > 4 || len(req.URL.String()) > 4096 || !validPublicHTMLURL(req.URL) {
				return errors.New("redirect not allowed")
			}

			req.Header.Del("Referer")
			return nil
		},
	}
)

// FetchPublicHTML fetches an inert preview payload, not a page to serve or render.
func (srv *Server) FetchPublicHTML(ctx context.Context, req *daemon.FetchPublicHTMLRequest) (*daemon.FetchPublicHTMLResponse, error) {
	if _, ok := blob.GetAuthenticatedCaller(ctx); !ok {
		return nil, status.Error(codes.Unauthenticated, "Sign in to preview a web page")
	}

	select {
	case publicHTMLSlots <- struct{}{}:
		defer func() { <-publicHTMLSlots }()
	default:
		return nil, status.Error(codes.ResourceExhausted, "Web preview is busy")
	}

	return fetchPublicHTML(ctx, publicHTMLClient, req.GetUrl())
}

func validPublicHTMLURL(u *url.URL) bool {
	if u.User != nil || u.Opaque != "" || u.Hostname() == "" {
		return false
	}

	switch u.Scheme {
	case "http":
		return u.Port() == "" || u.Port() == "80"
	case "https":
		return u.Port() == "" || u.Port() == "443"
	default:
		return false
	}
}

// Pin the socket to an admitted DNS answer. Never validate DNS and then hand
// the original name to a second resolver. HTTP Host and TLS SNI remain the URL host.
func publicHTMLDialer(lookup func(context.Context, string, string) ([]netip.Addr, error), dial func(context.Context, string, string) (net.Conn, error)) func(context.Context, string, string) (net.Conn, error) {
	return func(ctx context.Context, network, authority string) (net.Conn, error) {
		ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
		defer cancel()

		host, port, err := net.SplitHostPort(authority)
		if err != nil {
			return nil, err
		}

		var ips []netip.Addr

		if ip, err := netip.ParseAddr(host); err == nil {
			ips = []netip.Addr{ip}
		} else {
			ips, err = lookup(ctx, "ip", host)
			if err != nil {
				return nil, err
			}
		}

		if len(ips) == 0 || len(ips) > 32 {
			return nil, errors.New("unexpected DNS answer size")
		}

		for _, ip := range ips {
			if ip.Zone() != "" || !publicHTMLIP(ip.Unmap()) {
				return nil, errors.New("non-public address")
			}
		}

		for _, ip := range ips {
			conn, err := dial(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
			if err == nil {
				return conn, nil
			}

			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
		}

		return nil, errors.New("could not connect to public address")
	}
}

var publicHTMLSpecialNetworks = [...]netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("2001::/23"),
	netip.MustParsePrefix("2001:db8::/32"),
	netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("3fff::/20"),
}

var publicHTMLGlobalIPv6 = netip.MustParsePrefix("2000::/3")

func publicHTMLIP(ip netip.Addr) bool {
	if !ip.IsGlobalUnicast() || ip.IsPrivate() || (ip.Is6() && !publicHTMLGlobalIPv6.Contains(ip)) {
		return false
	}

	for _, prefix := range publicHTMLSpecialNetworks {
		if prefix.Contains(ip) {
			return false
		}
	}

	return true
}

func fetchPublicHTML(ctx context.Context, client *http.Client, rawURL string) (*daemon.FetchPublicHTMLResponse, error) {
	if len(rawURL) > 4096 {
		return nil, status.Error(codes.InvalidArgument, "Web URL is too long")
	}

	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || !validPublicHTMLURL(u) {
		return nil, status.Error(codes.InvalidArgument, "Expected a public HTTP or HTTPS URL")
	}

	u.Fragment, u.RawFragment = "", ""

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, status.Error(codes.InvalidArgument, "Invalid web URL")
	}

	req.Header.Set("Accept", "text/html, application/xhtml+xml")

	res, err := client.Do(req)
	if err != nil {
		return nil, status.Error(codes.Unavailable, "Failed to fetch web link")
	}

	defer func() { _ = res.Body.Close() }()

	if res.StatusCode != http.StatusOK {
		return nil, status.Error(codes.Unavailable, "Web link did not return a page")
	}

	contentType := res.Header.Get("Content-Type")

	mimeType, _, err := mime.ParseMediaType(contentType)
	if err != nil || (mimeType != "text/html" && mimeType != "application/xhtml+xml") {
		return nil, status.Error(codes.InvalidArgument, "Web link did not return HTML")
	}

	if res.ContentLength > maxPublicHTMLBytes {
		return nil, status.Error(codes.ResourceExhausted, "Web page exceeds the import size limit")
	}

	bounded := &io.LimitedReader{R: res.Body, N: maxPublicHTMLBytes + 1}

	utf8Body, err := charset.NewReader(bounded, contentType)
	if err != nil {
		return nil, status.Error(codes.Unavailable, "Could not decode web page")
	}

	body, err := io.ReadAll(io.LimitReader(utf8Body, maxPublicHTMLBytes+1))
	if err != nil {
		return nil, status.Error(codes.Unavailable, "Could not read web page")
	}

	if bounded.N == 0 || len(body) > maxPublicHTMLBytes {
		return nil, status.Error(codes.ResourceExhausted, "Web page exceeds the import size limit")
	}

	html := strings.ToValidUTF8(string(body), "\uFFFD")
	if len(html) > maxPublicHTMLBytes {
		return nil, status.Error(codes.ResourceExhausted, "Web page exceeds the import size limit")
	}

	return &daemon.FetchPublicHTMLResponse{FinalUrl: res.Request.URL.String(), Html: html}, nil
}
