package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/url"
	"slices"
	"strings"

	"seed/backend/blob"
	"seed/backend/hmnet/netutil"

	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/multiformats/go-multiaddr"
	"github.com/urfave/cli/v3"
)

// urlHelp says which URLs name a resource.
const urlHelp = `A URL is a Seed URL, such as hm://<account>/path, or hm://<site>/path, which the site resolves to its account; or a web URL of a document: https://<gateway>/hm/<account>/path, or https://<site>/path, whose site names its account.`

// newResolveCmd creates the resolve command.
func newResolveCmd() *cli.Command {
	return &cli.Command{
		Name:      "resolve",
		Usage:     "Print the hm:// URL of each URL",
		ArgsUsage: "URL...",
		Description: `Prints the hm:// URL that names the same resource as each URL, one per line, in the order given. ` +
			`It keeps what follows the document's path, such as a view like /:comments, a version after ?, or a block after #.

` + urlHelp,
		OnUsageError: usageError,
		Action: func(ctx context.Context, cmd *cli.Command) error {
			if !cmd.Args().Present() {
				return errors.New("resolve: name at least one URL")
			}

			return runResolve(ctx, cmd.Root().Writer, cmd.Args().Slice())
		},
	}
}

// runResolve implements the resolve command. It prints to out.
func runResolve(ctx context.Context, out io.Writer, args []string) error {
	for _, arg := range args {
		r, err := parseResource(ctx, arg, blob.FetchSiteConfig)
		if err != nil {
			return fmt.Errorf("resolve: %w", err)
		}

		fmt.Fprintln(out, string(r.iri)+r.rest)
	}

	return nil
}

// resource is a resource named by a URL.
type resource struct {
	// iri names the document, or the comment, the URL names: hm://<account>/path.
	iri blob.IRI
	// rest is what followed the document's path in the URL: a view such as /:comments, ?query, #fragment.
	rest string
	// site is the web site the URL names, such as https://example.com, which may serve the resource.
	site string
}

// parseResource parses a URL that names a resource. siteConfig asks a site for its config, which names the site's
// account when the URL doesn't.
func parseResource(ctx context.Context, arg string, siteConfig func(context.Context, string) (blob.SiteConfigResponse, error)) (resource, error) {
	u, err := url.Parse(arg)
	if err != nil {
		return resource{}, fmt.Errorf("bad URL %q: %w", arg, err)
	}

	var r resource

	account, path := u.Host, u.Path

	switch u.Scheme {
	case "hm":
		if account == "" {
			return resource{}, fmt.Errorf("%q names no account", arg)
		}

		// hm://example.com/path names a space by the site that serves it.
		if strings.Contains(account, ".") {
			r.site = "https://" + account
			account = ""
		}
	case "http", "https":
		r.site = u.Scheme + "://" + u.Host
		account = ""

		// A gateway names the account in the path.
		if rest, ok := strings.CutPrefix(path, "/hm/"); ok {
			account, path, _ = strings.Cut(rest, "/")
			path = "/" + path
		}
	default:
		return resource{}, fmt.Errorf("%q is neither an hm:// URL nor a web URL", arg)
	}

	if account == "" {
		cfg, err := siteConfig(ctx, r.site)
		if err != nil {
			return resource{}, fmt.Errorf("failed to ask %s which account it serves: %w", r.site, err)
		}

		if cfg.RegisteredAccountUID == "" {
			return resource{}, fmt.Errorf("%s serves no account of its own, so %q names no space: a gateway names it as /hm/<account>/path", r.site, arg)
		}

		account = cfg.RegisteredAccountUID
	}

	// No document's path has a segment that starts with a colon, so the first one starts a view.
	if i := strings.Index(path, "/:"); i >= 0 {
		path, r.rest = path[:i], path[i:]
	}

	if u.RawQuery != "" {
		r.rest += "?" + u.RawQuery
	}

	if u.Fragment != "" {
		r.rest += "#" + u.Fragment
	}

	r.iri = blob.IRI("hm://" + account + strings.TrimSuffix(path, "/"))
	if _, _, err := r.iri.SpacePath(); err != nil {
		return resource{}, fmt.Errorf("bad URL %q: %w", arg, err)
	}

	return r, nil
}

// parseResources parses the URLs of resources, and returns their IRIs, once each, and the sites the URLs name.
// With space, each URL stands for the whole space of its resource.
func parseResources(ctx context.Context, args []string, siteConfig func(context.Context, string) (blob.SiteConfigResponse, error), space bool) (iris []blob.IRI, sites []string, err error) {
	for _, arg := range args {
		r, err := parseResource(ctx, arg, siteConfig)
		if err != nil {
			return nil, nil, err
		}

		iri := r.iri
		if space {
			s, _, err := iri.SpacePath()
			if err != nil {
				return nil, nil, err
			}

			iri = blob.IRI("hm://" + s.String())
		}

		if !slices.Contains(iris, iri) {
			iris = append(iris, iri)
		}

		if r.site != "" && !slices.Contains(sites, r.site) {
			sites = append(sites, r.site)
		}
	}

	return iris, sites, nil
}

// peerHelp says how a peer is named on the command line.
const peerHelp = `a site URL, such as https://example.com, which resolves to the site's server; a multiaddr that ends with /p2p/<peer-id>; or a peer ID, which is dialed at the addresses the data directory stores for it. Only direct addresses work: the command listens on no port, so it can't join the hole punch that reaches a peer behind NAT through a relay`

// resolvePeer turns a peer named on the command line into the addresses to dial it at. The forms are in peerHelp.
// resolveSite resolves a site URL to its server. stored returns the addresses stored for a peer, and may be nil.
func resolvePeer(ctx context.Context, arg string, resolveSite func(context.Context, string) (peer.AddrInfo, error), stored func(context.Context, peer.ID) ([]multiaddr.Multiaddr, error)) (peer.AddrInfo, error) {
	switch {
	case strings.HasPrefix(arg, "http://") || strings.HasPrefix(arg, "https://"):
		info, err := resolveSite(ctx, arg)
		if err != nil {
			return peer.AddrInfo{}, fmt.Errorf("failed to resolve site %s: %w", arg, err)
		}

		return directOnly(info)
	case strings.HasPrefix(arg, "/"):
		info, err := netutil.AddrInfoFromStrings(arg)
		if err != nil {
			return peer.AddrInfo{}, fmt.Errorf("bad multiaddr %q: %w", arg, err)
		}

		return directOnly(info)
	}

	pid, err := peer.Decode(arg)
	if err != nil {
		return peer.AddrInfo{}, fmt.Errorf("%q is neither a site URL, a multiaddr nor a peer ID", arg)
	}

	info := peer.AddrInfo{ID: pid}

	if stored != nil {
		info.Addrs, err = stored(ctx, pid)
		if err != nil {
			return peer.AddrInfo{}, err
		}
	}

	return directOnly(info)
}

// directOnly drops the relayed addresses of a peer, which the dialer can't
// use, and fails when none is left.
func directOnly(info peer.AddrInfo) (peer.AddrInfo, error) {
	var direct []multiaddr.Multiaddr

	for _, a := range info.Addrs {
		if _, err := a.ValueForProtocol(multiaddr.P_CIRCUIT); err != nil {
			direct = append(direct, a)
		}
	}

	if len(direct) == 0 {
		return peer.AddrInfo{}, fmt.Errorf("no direct address known for peer %s: seedx doesn't connect through relays, so give an address the peer listens on", info.ID)
	}

	info.Addrs = direct

	return info, nil
}
