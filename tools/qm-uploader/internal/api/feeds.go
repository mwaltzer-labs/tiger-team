package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"unicode/utf8"
)

// The caller commits the cursor and tag only after all clients have the files.
type Bundle struct {
	Unavailable []string                   `json:"unavailable"`
	Schema      int                        `json:"schema"`
	Seq         int64                      `json:"seq"`
	Slices      map[string]json.RawMessage `json:"slices"`
	ETag        string                     `json:"-"`
}

func (c *Client) SyncBundle(ctx context.Context, seq int64, tag string) (*Bundle, error) {
	path := fmt.Sprintf("/api/addon/sync-bundle?seq=%d", seq)
	status, raw, etag, retry, err := c.onceConditional(ctx, http.MethodGet, path, nil, tag)
	if err != nil {
		return nil, err
	}
	if status == http.StatusNotModified && tag != "" {
		return nil, nil
	}
	if status != http.StatusOK {
		return nil, &Error{Status: status, RetryAfter: retry}
	}
	b := Bundle{ETag: etag}
	if !utf8.Valid(raw) || json.Unmarshal(raw, &b) != nil || b.Schema != 1 || b.Seq < 1 || b.Seq > 1<<53-1 || b.Slices == nil {
		return nil, errors.New("invalid sync bundle")
	}
	for _, name := range b.Unavailable {
		if _, ok := b.Slices[name]; ok {
			return nil, errors.New("conflicting sync bundle status")
		}
	}
	// The ETag includes the query cursor. A new cursor needs its own tag.
	if b.Seq != seq {
		b.ETag = ""
	}
	return &b, nil
}

func (c *Client) FeedAction(ctx context.Context, path string, body []byte) (string, error) {
	status, raw, retry, err := c.postOnce(ctx, path, body)
	if err != nil {
		return "", err
	}
	switch status {
	case 200:
		var reply struct {
			OK bool `json:"ok"`
		}
		if json.Unmarshal(raw, &reply) != nil || !reply.OK {
			return "", errors.New("invalid command receipt")
		}
		return "applied", nil
	case 400, 403, 409:
		// An old officer scan can temporarily prevent lockout ownership checks.
		if path == "/api/addon/lockouts" && status == http.StatusForbidden {
			return "", &Error{Status: status, RetryAfter: retry}
		}
		return "refused", nil
	default:
		return "", &Error{Status: status, RetryAfter: retry}
	}
}
