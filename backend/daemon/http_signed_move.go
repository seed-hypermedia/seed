package daemon

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"net/http"

	"seed/backend/blob"
	"seed/backend/core"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// Signed moves authenticate the exact payload JSON bytes, including all refs,
// against the same identity as the bearer token. The signature is over
// SHA-256("seed:document-move:v1\x00" || payload), not a re-encoded object.
type signedMoveEnvelope struct {
	Payload   json.RawMessage `json:"payload"`
	Signature core.Signature  `json:"signature"`
}

type signedMovePayload struct {
	Space   string                 `json:"space"`
	From    string                 `json:"from"`
	To      string                 `json:"to"`
	Entries []blob.SignedMoveEntry `json:"entries"`
}

func signedMoveDigest(payload []byte) []byte {
	h := sha256.New()
	_, _ = io.WriteString(h, "seed:document-move:v1\x00")
	_, _ = h.Write(payload)
	return h.Sum(nil)
}

func signedMoveHandler(commit func(context.Context, core.Principal, core.Principal, string, string, []blob.SignedMoveEntry) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		caller, ok := blob.GetAuthenticatedCaller(r.Context())
		if !ok {
			w.Header().Set("WWW-Authenticate", "Bearer")
			http.Error(w, "signed move requires bearer authentication", http.StatusUnauthorized)
			return
		}

		// 256 pairs of up to 16 KiB refs (base64 in JSON), plus the envelope.
		const maxBody = 12 << 20

		defer r.Body.Close()
		d := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxBody))
		d.DisallowUnknownFields()
		var envelope signedMoveEnvelope

		err := d.Decode(&envelope)
		if err == nil {
			if err = d.Decode(new(json.RawMessage)); errors.Is(err, io.EOF) {
				err = nil
			} else if err == nil {
				err = errors.New("trailing JSON")
			}
		}

		if err != nil {
			var tooLarge *http.MaxBytesError

			if errors.As(err, &tooLarge) {
				http.Error(w, "signed move is too large", http.StatusRequestEntityTooLarge)
			} else {
				http.Error(w, "invalid signed move envelope", http.StatusBadRequest)
			}

			return
		}

		key, err := caller.Parse()
		if err != nil || key.Verify(signedMoveDigest(envelope.Payload), envelope.Signature) != nil {
			http.Error(w, "invalid signed move signature", http.StatusForbidden)
			return
		}

		var payload signedMovePayload

		if err := json.Unmarshal(envelope.Payload, &payload); err != nil {
			http.Error(w, "invalid signed move payload", http.StatusBadRequest)
			return
		}

		space, err := core.DecodePrincipal(payload.Space)
		if err != nil {
			http.Error(w, "invalid move space", http.StatusBadRequest)
			return
		}

		if err := commit(r.Context(), space, caller, payload.From, payload.To, payload.Entries); err != nil {
			var code int

			switch status.Code(err) {
			case codes.InvalidArgument:
				code = http.StatusBadRequest
			case codes.PermissionDenied:
				code = http.StatusForbidden
			case codes.AlreadyExists:
				code = http.StatusConflict
			case codes.FailedPrecondition:
				code = http.StatusPreconditionFailed
			case codes.Unavailable:
				code = http.StatusServiceUnavailable
			default:
				code = http.StatusInternalServerError
			}

			if code >= 500 {
				http.Error(w, http.StatusText(code), code)
			} else {
				http.Error(w, status.Convert(err).Message(), code)
			}

			return
		}

		w.WriteHeader(http.StatusNoContent)
	}
}
