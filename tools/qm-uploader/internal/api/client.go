// Package api talks to the Tiger Team Worker. Only the addon routes are used: the
// sync routes of the uploader, and the install routes of the raider installer.
package api

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"tigerteam.gg/qm-uploader/internal/ascii"
)

const (
	maxReply = 8 << 20
	// MaxDownload is the largest file the uploader accepts from /downloads/.
	MaxDownload = 64 << 20
)

// Error is a refusal from the server. Code is the `error` field of the reply.
type Error struct {
	Status     int
	Code       string
	RetryAfter time.Duration
}

func (e *Error) Error() string { return fmt.Sprintf("server said %d %s", e.Status, e.Code) }

// Revoked is true when the token is not valid any more or its member lost the rank.
func (e *Error) Revoked() bool { return e.Status == 401 || e.Status == 403 }

// Retryable is true for errors that can go away by themselves.
func (e *Error) Retryable() bool { return e.Status >= 500 || e.Status == 429 || e.Status == 408 }

// IsRevoked reports whether err is a refusal of the token.
func IsRevoked(err error) bool {
	e, ok := errors.AsType[*Error](err)
	return ok && e.Revoked()
}

// IsTooLarge reports whether err is a 413.
func IsTooLarge(err error) bool {
	e, ok := errors.AsType[*Error](err)
	return ok && e.Status == 413
}

// IsPermanent is true for a refusal that will not change on a retry.
func IsPermanent(err error) bool {
	e, ok := errors.AsType[*Error](err)
	return ok && !e.Retryable()
}

// Client calls the Worker.
type Client struct {
	Base      string
	Token     string
	UserAgent string
	HTTP      *http.Client
	// Attempts is how many times a read or a sync is tried when the network or the server fails. Default 3.
	Attempts int
	// Backoff is the wait before the next attempt. Default 2s, 4s, ...
	Backoff func(attempt int) time.Duration

	mu           sync.Mutex
	unauthorized bool
	// cache holds the ETag, and for most paths the body, of the last 200 of each GET path.
	cache             map[string]cacheEntry
	orderListsRetryAt time.Time
}

// New makes a client. The base must be https, or http on the loopback address (for tests).
func New(base, token, userAgent string) (*Client, error) {
	u, err := url.Parse(base)

	if err != nil || u.Host == "" || (u.Scheme != "https" && !(u.Scheme == "http" && isLoopback(u.Hostname()))) {
		return nil, fmt.Errorf("the server address %q is not allowed", base)
	}

	return &Client{
		Base:      strings.TrimRight(base, "/"),
		Token:     token,
		UserAgent: userAgent,
		HTTP:      &http.Client{CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }},
	}, nil
}

func isLoopback(host string) bool { return host == "127.0.0.1" || host == "localhost" || host == "::1" }

// LinkReply is the answer to a link code.
type LinkReply struct {
	Token  string `json:"token"`
	Member string `json:"member"`
}

// Link request states of a poll.
const (
	LinkPending = "pending"
	LinkLinked  = "linked"
	LinkExpired = "expired"
)

// LinkStartReply is the answer to the start of a browser link: the page to open
// and the secret for the polls.
type LinkStartReply struct {
	RequestID  string `json:"request_id"`
	PollSecret string `json:"poll_secret"`
	URL        string `json:"url"`
	ExpiresIn  int    `json:"expires_in"`
}

// LinkPollReply is the answer to one poll. Token and Member are set only when Status is "linked".
type LinkPollReply struct {
	Status string `json:"status"`
	Token  string `json:"token,omitempty"`
	Member string `json:"member,omitempty"`
}

// SyncReply is the answer to a sync or a state request.
type SyncReply struct {
	AckedSeq    int64           `json:"acked_seq"`
	State       json.RawMessage `json:"state"`
	NotModified bool            `json:"-"`
}

// Asset is one file in the latest manifest.
type Asset struct {
	Version string `json:"version,omitempty"`
	SHA256  string `json:"sha256"`
	Size    int64  `json:"size"`
	Path    string `json:"path"`
}

// Latest is the answer of /api/addon/latest.
type Latest struct {
	Addon    Asset            `json:"addon"`
	Uploader map[string]Asset `json:"-"`
	// UploaderVersion is the version of the uploader build.
	UploaderVersion string `json:"-"`
}

type latestWire struct {
	Addon    Asset                      `json:"addon"`
	Uploader map[string]json.RawMessage `json:"uploader"`
}

// Link trades a one-time code for a device token. It is never retried:
// a code works once, so a lost reply must be fixed with a new code.
func (c *Client) Link(ctx context.Context, code, installName string) (LinkReply, error) {
	body, _ := json.Marshal(map[string]string{"code": code, "install_name": installName})

	var out LinkReply

	err := c.post(ctx, "/api/addon/link", body, 1, &out)
	if err == nil && (out.Token == "" || out.Member == "") {
		err = errors.New("the server sent an empty link reply")
	}

	return out, err
}

const (
	linkPagePrefix    = "/officers/addon/link/"
	installPagePrefix = "/addon/install/"
)

// LinkStart asks for a browser link. The page address comes from the server, so it must be
// the link page of the same site: the uploader opens it in the user's browser.
func (c *Client) LinkStart(ctx context.Context, installName string) (LinkStartReply, error) {
	return c.startGrant(ctx, installName, "/api/addon/link/start", linkPagePrefix, "the server sent a link reply that is not valid")
}

// isSitePage is true for the page at this path on the site that the client talks to.
func (c *Client) isSitePage(raw, path string) bool {
	u, err := url.Parse(raw)

	if err != nil {
		return false
	}

	base, err := url.Parse(c.Base)

	return err == nil && u.Scheme == base.Scheme && u.Host == base.Host && u.User == nil && u.RawQuery == "" && u.Fragment == "" && u.Path == path
}

// LinkPoll asks once for the result of a browser link. It is not retried: the token comes
// once, so the caller decides what a failure means.
func (c *Client) LinkPoll(ctx context.Context, requestID, pollSecret string) (LinkPollReply, error) {
	body, _ := json.Marshal(map[string]string{"request_id": requestID, "poll_secret": pollSecret})

	var out LinkPollReply

	if err := c.post(ctx, "/api/addon/link/poll", body, 1, &out); err != nil {
		return LinkPollReply{}, err
	}

	switch out.Status {
	case LinkPending, LinkExpired:
		return out, nil
	case LinkLinked:
		if ascii.LowerHex(out.Token, 64) && out.Member != "" {
			return out, nil
		}
	}

	return LinkPollReply{}, errors.New("the server sent a link reply that is not valid")
}

// Install request states of a poll. "pending" and "expired" are the same as for a link.
const InstallReady = "ready"

// InstallPollReply is the answer to one poll of an install request. Grant and ExpiresIn are set
// only when Status is "ready". The grant is a short-lived download grant, not a sync token.
// UpdateKey is the long-lived key for later updates; an old server sends none.
type InstallPollReply struct {
	Status    string `json:"status"`
	Grant     string `json:"grant,omitempty"`
	ExpiresIn int    `json:"expires_in,omitempty"`
	UpdateKey string `json:"update_key,omitempty"`
}

// RaiderLatest is the answer of /api/addon/raider-latest: the addon ZIP and the installer builds.
type RaiderLatest struct {
	Addon     Asset
	Installer map[string]Asset
	// InstallerVersion is the version of the installer build.
	InstallerVersion string
}

// InstallStart asks for the browser install of a raider. The page address comes from the server,
// so it must be the install page of the same site: the installer opens it in the user's browser.
func (c *Client) InstallStart(ctx context.Context, installName string) (LinkStartReply, error) {
	return c.startGrant(ctx, installName, "/api/addon/install/start", installPagePrefix, "the server sent an install reply that is not valid")
}

// InstallPoll asks once for the result of a browser install. It is not retried: the grant comes
// once, so the caller decides what a failure means.
func (c *Client) InstallPoll(ctx context.Context, requestID, pollSecret string) (InstallPollReply, error) {
	body, _ := json.Marshal(map[string]string{"request_id": requestID, "poll_secret": pollSecret})

	var out InstallPollReply

	if err := c.post(ctx, "/api/addon/install/poll", body, 1, &out); err != nil {
		return InstallPollReply{}, err
	}

	switch out.Status {
	case LinkPending, LinkExpired:
		return out, nil
	case InstallReady:
		if ascii.LowerHex(out.Grant, 64) && out.ExpiresIn > 0 {
			// A key that is not 64 hex characters is not kept: the install still works, and the next update opens the browser.
			if !ascii.LowerHex(out.UpdateKey, 64) {
				out.UpdateKey = ""
			}

			return out, nil
		}
	}

	return InstallPollReply{}, errors.New("the server sent an install reply that is not valid")
}

// InstallForget deletes the update key that is the client's token on the server. An unknown key is a
// 401 error: the caller can treat it as done.
func (c *Client) InstallForget(ctx context.Context) error {
	return c.post(ctx, "/api/addon/install/forget", []byte("{}"), c.attempts(), nil)
}

// RaiderLatest reads the version and hash of the addon ZIP and the installer builds. The client's
// token is the download grant of the install.
func (c *Client) RaiderLatest(ctx context.Context) (RaiderLatest, error) {
	var wire struct {
		Addon     Asset                      `json:"addon"`
		Installer map[string]json.RawMessage `json:"installer"`
	}

	if _, err := c.doRequest(ctx, http.MethodGet, "/api/addon/raider-latest", nil, c.attempts(), &wire, true); err != nil {
		return RaiderLatest{}, err
	}

	version, assets := releaseAssets(wire.Installer)
	return RaiderLatest{Addon: wire.Addon, InstallerVersion: version, Installer: assets}, nil
}

// Sync posts events (may be empty) and returns the new state.
func (c *Client) Sync(ctx context.Context, installID string, events []json.RawMessage, addonVersion string) (SyncReply, error) {
	if events == nil {
		events = []json.RawMessage{}
	}

	request := map[string]any{"install_id": installID, "events": events}
	if addonVersion != "" {
		request["addon_version"] = addonVersion
	}
	body, err := json.Marshal(request)

	if err != nil {
		return SyncReply{}, err
	}

	var out SyncReply

	err = c.post(ctx, "/api/addon/sync", body, c.attempts(), &out)
	if err == nil {
		c.ClearStateETags()
	}

	return out, err
}

// State reads the state with no upload. An empty installID lets the server pick the install.
func (c *Client) State(ctx context.Context, installID, addonVersion string) (SyncReply, error) {
	path := statePath

	query := url.Values{}
	if installID != "" {
		query.Set("install_id", installID)
	}
	if addonVersion != "" {
		query.Set("addon_version", addonVersion)
	}
	if len(query) > 0 {
		path += "?" + query.Encode()
	}

	var out SyncReply

	notModified, err := c.doRequest(ctx, http.MethodGet, path, nil, c.attempts(), &out, false)
	if err == nil && notModified {
		return SyncReply{NotModified: true}, nil
	}

	return out, err
}

// Latest reads the versions and hashes of the addon and the uploader.
func (c *Client) Latest(ctx context.Context) (Latest, error) {
	var wire latestWire

	if _, err := c.doRequest(ctx, http.MethodGet, "/api/addon/latest", nil, c.attempts(), &wire, true); err != nil {
		return Latest{}, err
	}

	version, assets := releaseAssets(wire.Uploader)
	return Latest{Addon: wire.Addon, UploaderVersion: version, Uploader: assets}, nil
}

func (c *Client) attempts() int {
	if c.Attempts > 0 {
		return c.Attempts
	}

	return 3
}

func (c *Client) wait(ctx context.Context, attempt int) error {
	d := time.Duration(1<<attempt) * time.Second

	if c.Backoff != nil {
		d = c.Backoff(attempt)
	}

	t := time.NewTimer(d)
	defer t.Stop()

	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

const statePath = "/api/addon/state"

type cacheEntry struct {
	etag string
	body []byte
}

func (c *Client) cached(path string) cacheEntry {
	c.mu.Lock()
	defer c.mu.Unlock()

	return c.cache[path]
}

// remember keeps the ETag of a 200. A reply with no ETag clears the entry.
func (c *Client) remember(path string, e cacheEntry) {
	c.mu.Lock()
	defer c.mu.Unlock()

	if e.etag == "" {
		delete(c.cache, path)

		return
	}

	if c.cache == nil {
		c.cache = map[string]cacheEntry{}
	}

	c.cache[path] = e
}

// forget drops the cached replies of every path that starts with prefix. A write calls it.
func (c *Client) forget(prefix string) {
	c.mu.Lock()
	defer c.mu.Unlock()

	for path := range c.cache {
		if strings.HasPrefix(path, prefix) {
			delete(c.cache, path)
		}
	}
}

// ClearStateETags drops cached ETags for /api/addon/state so the next State call gets a full body.
func (c *Client) ClearStateETags() { c.forget(statePath) }

func (c *Client) post(ctx context.Context, path string, body []byte, attempts int, out any) error {
	_, err := c.doRequest(ctx, http.MethodPost, path, body, attempts, out, false)
	return err
}

// doRequest makes the request and decodes the reply into out. A GET is conditional when the path has a
// kept ETag. A 304 returns true, and fills out from the kept body when keep is true. keep is false for a
// reply that the caller does not need again (the state), so only its ETag is kept.
func (c *Client) doRequest(ctx context.Context, method, path string, body []byte, attempts int, out any, keep bool) (bool, error) {
	var sent cacheEntry

	if method == http.MethodGet {
		sent = c.cached(path)
	}

	var last error

	for attempt := 1; attempt <= attempts; attempt++ {
		status, data, etag, retry, err := c.onceConditional(ctx, method, path, body, sent.etag)

		switch {
		case err != nil:
			last = err
		case status == http.StatusNotModified:
			if sent.etag == "" {
				return false, errors.New("the server sent a 304 that was not asked for")
			}

			if keep && out != nil {
				if err := json.Unmarshal(sent.body, out); err != nil {
					return false, fmt.Errorf("the kept reply is not valid: %w", err)
				}
			}

			return true, nil
		case status >= 200 && status < 300:
			if out != nil {
				if err := json.Unmarshal(data, out); err != nil {
					return false, fmt.Errorf("the server sent a reply that is not valid: %w", err)
				}
			}

			if method == http.MethodGet {
				e := cacheEntry{etag: etag}
				if keep {
					e.body = data
				}

				c.remember(path, e)
			}

			return false, nil
		default:
			var wire struct {
				Error string `json:"error"`
			}

			_ = json.Unmarshal(data, &wire)
			last = &Error{Status: status, Code: wire.Error, RetryAfter: retry}

			if !last.(*Error).Retryable() {
				return false, last
			}
		}

		if ctx.Err() != nil {
			return false, ctx.Err()
		}

		if attempt < attempts {
			if err := c.wait(ctx, attempt); err != nil {
				return false, err
			}
		}
	}

	return false, last
}

func gzipAllowed(path string) bool {
	return path == "/api/addon/sync" || path == "/api/addon/crafts/sync" || path == "/api/addon/talents/sync" || path == "/api/addon/gear/sync"
}

var (
	gzipWriterPool = sync.Pool{
		New: func() any { return gzip.NewWriter(io.Discard) },
	}
	replyBufPool = sync.Pool{
		New: func() any {
			b := new(bytes.Buffer)
			b.Grow(4096)
			return b
		},
	}
)

// maybeGzip compresses the body of a sync write. The server accepts gzip on these paths only.
func maybeGzip(path string, body []byte) ([]byte, bool) {
	if !gzipAllowed(path) || len(body) < 1024 {
		return body, false
	}

	buf := replyBufPool.Get().(*bytes.Buffer)
	buf.Reset()
	zw := gzipWriterPool.Get().(*gzip.Writer)
	zw.Reset(buf)
	_, err := zw.Write(body)
	closeErr := zw.Close()
	zw.Reset(io.Discard)
	gzipWriterPool.Put(zw)

	if err != nil || closeErr != nil || buf.Len() >= len(body) {
		if buf.Cap() <= 256*1024 {
			buf.Reset()
			replyBufPool.Put(buf)
		}
		return body, false
	}

	out := make([]byte, buf.Len())
	copy(out, buf.Bytes())
	if buf.Cap() <= 256*1024 {
		buf.Reset()
		replyBufPool.Put(buf)
	}
	return out, true
}

func readReply(body io.Reader, contentLength int64, limit int64) ([]byte, error) {
	if contentLength > 0 && contentLength <= limit {
		raw := make([]byte, contentLength)
		n := 0
		for n < len(raw) {
			k, err := body.Read(raw[n:])
			n += k
			if err != nil {
				if errors.Is(err, io.EOF) {
					return raw[:n], nil
				}
				return raw[:n], err
			}
		}
		var more [1]byte
		for {
			extra, err := body.Read(more[:])
			if extra > 0 {
				// Server sent more than Content-Length; drain remainder up to limit+1.
				buf := bytes.NewBuffer(make([]byte, 0, contentLength+1+int64(extra)))
				buf.Write(raw)
				buf.Write(more[:extra])
				if err != nil {
					if errors.Is(err, io.EOF) {
						return buf.Bytes(), nil
					}
					return buf.Bytes(), err
				}
				rem := limit + 1 - int64(buf.Len())
				if rem > 0 {
					if _, copyErr := io.Copy(buf, io.LimitReader(body, rem)); copyErr != nil {
						return buf.Bytes(), copyErr
					}
				}
				return buf.Bytes(), nil
			}
			if err != nil {
				if errors.Is(err, io.EOF) {
					return raw, nil
				}
				return raw, err
			}
		}
	}

	buf := replyBufPool.Get().(*bytes.Buffer)
	buf.Reset()
	_, err := buf.ReadFrom(io.LimitReader(body, limit+1))
	out := make([]byte, buf.Len())
	copy(out, buf.Bytes())
	if buf.Cap() <= 256*1024 {
		buf.Reset()
		replyBufPool.Put(buf)
	}
	return out, err
}

func (c *Client) postOnce(ctx context.Context, path string, body []byte) (int, []byte, time.Duration, error) {
	status, data, _, retry, err := c.onceConditional(ctx, http.MethodPost, path, body, "")
	return status, data, retry, err
}

func (c *Client) onceConditional(ctx context.Context, method, path string, body []byte, ifNoneMatch string) (int, []byte, string, time.Duration, error) {
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()

	sendBody, compressed := maybeGzip(path, body)
	req, err := http.NewRequestWithContext(ctx, method, c.Base+path, bytes.NewReader(sendBody))

	if err != nil {
		return 0, nil, "", 0, err
	}

	if body != nil {
		req.Header.Set("Content-Type", "application/json")
		if compressed {
			req.Header.Set("Content-Encoding", "gzip")
		}
	}
	if ifNoneMatch != "" {
		req.Header.Set("If-None-Match", ifNoneMatch)
	}

	c.decorate(req)

	resp, err := c.HTTP.Do(req)

	if err != nil {
		return 0, nil, "", 0, err
	}

	defer resp.Body.Close()

	if resp.StatusCode == http.StatusUnauthorized {
		c.mu.Lock()
		c.unauthorized = true
		c.cache = nil
		c.mu.Unlock()
	}
	etag := resp.Header.Get("ETag")
	if resp.StatusCode == http.StatusNotModified {
		return resp.StatusCode, nil, etag, 0, nil
	}

	data, err := readReply(resp.Body, resp.ContentLength, maxReply)

	if len(data) > maxReply {
		err = errors.New("the server reply is too large")
	}

	return resp.StatusCode, data, etag, retryAfter(resp), err
}

func retryAfter(resp *http.Response) time.Duration {
	seconds, err := strconv.ParseUint(resp.Header.Get("Retry-After"), 10, 32)
	if err != nil {
		return 0
	}
	return time.Duration(seconds) * time.Second
}

func (c *Client) decorate(req *http.Request) {
	req.Header.Set("Accept", "application/json")

	if c.UserAgent != "" {
		req.Header.Set("User-Agent", c.UserAgent)
	}

	if c.Token != "" {
		req.Header.Set("Authorization", "Bearer "+c.Token)
	}
}

// Download fetches a file of /downloads/ with the token and checks its size and SHA-256.
// The path comes from the server, so it must stay on /downloads/ of the same host.
func (c *Client) Download(ctx context.Context, a Asset) ([]byte, error) {
	if !strings.HasPrefix(a.Path, "/downloads/") || strings.ContainsAny(a.Path, "?#\\") || strings.Contains(a.Path, "..") || strings.Contains(a.Path, "//") {
		return nil, fmt.Errorf("the download path %q is not allowed", a.Path)
	}

	if a.Size <= 0 || a.Size > MaxDownload {
		return nil, fmt.Errorf("the download size %d is not allowed", a.Size)
	}

	if _, err := hex.DecodeString(a.SHA256); err != nil || len(a.SHA256) != 64 {
		return nil, errors.New("the download hash is not valid")
	}

	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.Base+a.Path, nil)

	if err != nil {
		return nil, err
	}

	c.decorate(req)
	req.Header.Set("Accept", "application/octet-stream")

	resp, err := c.HTTP.Do(req)

	if err != nil {
		return nil, err
	}

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, &Error{Status: resp.StatusCode, Code: "download_failed", RetryAfter: retryAfter(resp)}
	}

	data := make([]byte, a.Size)
	n := 0
	eof := false
	for n < len(data) {
		k, err := resp.Body.Read(data[n:])
		n += k
		if err != nil {
			if errors.Is(err, io.EOF) {
				eof = true
				break
			}
			return nil, err
		}
	}
	if int64(n) != a.Size {
		return nil, fmt.Errorf("the download has %d bytes, not %d", n, a.Size)
	}
	if !eof {
		var more [1]byte
		for {
			extra, readErr := resp.Body.Read(more[:])
			if extra > 0 {
				return nil, fmt.Errorf("the download has %d bytes, not %d", int64(n)+int64(extra), a.Size)
			}
			if readErr != nil {
				if errors.Is(readErr, io.EOF) {
					break
				}
				return nil, readErr
			}
		}
	}

	sum := sha256.Sum256(data)

	if !strings.EqualFold(hex.EncodeToString(sum[:]), a.SHA256) {
		return nil, errors.New("the download hash does not match")
	}

	return data, nil
}

func (c *Client) startGrant(ctx context.Context, installName, path, prefix, invalid string) (LinkStartReply, error) {
	body, _ := json.Marshal(map[string]string{"install_name": installName})
	var out LinkStartReply
	if err := c.post(ctx, path, body, c.attempts(), &out); err != nil {
		return LinkStartReply{}, err
	}
	if !ascii.LowerHex(out.RequestID, 32) || !ascii.LowerHex(out.PollSecret, 64) || out.ExpiresIn <= 0 || !c.isSitePage(out.URL, prefix+out.RequestID) {
		return LinkStartReply{}, errors.New(invalid)
	}
	return out, nil
}

func releaseAssets(files map[string]json.RawMessage) (string, map[string]Asset) {
	var version string
	assets := map[string]Asset{}
	for key, raw := range files {
		if key == "version" {
			_ = json.Unmarshal(raw, &version)
			continue
		}
		var asset Asset
		if json.Unmarshal(raw, &asset) == nil {
			assets[key] = asset
		}
	}
	return version, assets
}

func (c *Client) getDocument(ctx context.Context, path, empty string) (json.RawMessage, error) {
	var reply json.RawMessage
	if _, err := c.doRequest(ctx, http.MethodGet, path, nil, 1, &reply, true); err != nil {
		return nil, err
	}
	if len(reply) == 0 {
		return nil, errors.New(empty)
	}
	return reply, nil
}

// Unauthorized also covers optional requests whose errors do not stop a pass.
func (c *Client) Unauthorized() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.unauthorized
}
