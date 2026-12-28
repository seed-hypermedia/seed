package syncing

import (
	"context"

	"seed/backend/core"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// AuthenticateToSite proves the selected account to the site peer. Only
// ordinary discovery requests the document and its space's capabilities.
func (s *Service) AuthenticateToSite(ctx context.Context, account core.Principal, siteURL string) error {
	if s.cfg.NoDiscovery || s.cfg.NoPull {
		return status.Error(codes.FailedPrecondition, "discovery is disabled")
	}
	if s.keyStore == nil {
		return status.Error(codes.FailedPrecondition, "local key store is unavailable")
	}
	ctx, cancel := context.WithTimeout(ctx, s.cfg.TimeoutPerPeer)
	defer cancel()

	keys, err := s.keyStore.ListKeyPairs(ctx)
	if err != nil {
		return err
	}
	var selected *core.KeyPair
	for _, key := range keys {
		if key.KeyPair != nil && key.Principal().Equal(account) {
			selected = key.KeyPair
			break
		}
	}
	if selected == nil {
		return status.Error(codes.NotFound, "selected account key is not available locally")
	}
	site, err := s.index.ResolveSiteURL(ctx, siteURL)
	if err != nil {
		return status.Errorf(codes.Unavailable, "cannot resolve server: %v", err)
	}
	if site.ID == "" || site.ID == s.host.ID() {
		return status.Error(codes.FailedPrecondition, "server must resolve to a remote peer")
	}
	client, err := s.p2pClient(ctx, site.ID, site.Addrs...)
	if err != nil {
		return err
	}
	confirm := s.index.BeginSiteSignIn(site.ID)
	if err := Authenticate(ctx, client, s.host.ID(), site.ID, selected); err != nil {
		return err
	}
	confirm()
	return nil
}
