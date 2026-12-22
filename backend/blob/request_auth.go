package blob

import (
	"context"
	"seed/backend/core"
	"seed/backend/keyline"
	"seed/backend/util/ctxkey"
)

var authenticatedCallerCtxKey = ctxkey.New("blob.AuthenticatedCaller", core.Principal(nil))

// WithAuthenticatedCaller adds a verified caller principal to the context.
func WithAuthenticatedCaller(ctx context.Context, caller core.Principal) context.Context {
	return authenticatedCallerCtxKey.WithValue(ctx, caller)
}

// GetAuthenticatedCaller returns the verified caller principal from the context.
func GetAuthenticatedCaller(ctx context.Context) (core.Principal, bool) {
	return authenticatedCallerCtxKey.ValueOk(ctx)
}

var siteServerCallerCtxKey = ctxkey.New("blob.SiteServerCaller", []keyline.Node(nil))

// WithSiteServerCaller marks the caller as a service of this node's own
// deployment, such as the notify service beside a site's daemon. It reads what
// this node reads as a site server: the areas of the spaces whose siteUrl
// names this node. The domains are those spaces' servers, as
// [Index.ServedDomains] lists them, and may be empty.
func WithSiteServerCaller(ctx context.Context, domains []keyline.Node) context.Context {
	if domains == nil {
		domains = []keyline.Node{}
	}

	return siteServerCallerCtxKey.WithValue(ctx, domains)
}

// GetSiteServerCaller returns the domains a site server caller speaks for.
func GetSiteServerCaller(ctx context.Context) ([]keyline.Node, bool) {
	return siteServerCallerCtxKey.ValueOk(ctx)
}

// CallerNodes lists the Keyline principals the caller in ctx speaks for: the
// key of an authenticated account, or the domains of a site server caller.
// It reports false for an anonymous caller.
func CallerNodes(ctx context.Context) ([]keyline.Node, bool) {
	if domains, ok := GetSiteServerCaller(ctx); ok {
		return domains, true
	}

	if caller, ok := GetAuthenticatedCaller(ctx); ok {
		return []keyline.Node{keyNode(caller)}, true
	}

	return nil, false
}
