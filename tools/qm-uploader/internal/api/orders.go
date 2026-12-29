package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"time"

	"tigerteam.gg/qm-uploader/internal/orders"
)

const orderListsCooldown = 30 * time.Minute

// The work order routes of the Worker. The paths are fixed here and never come
// from a saved file or a reply.
var (
	orderCreatePath = "/api/addon/orders"
	orderOwnerPath  = "/api/addon/orders/owner"
	orderActionPath = map[orders.Op]string{
		orders.OpClaim:    "/api/addon/orders/claim",
		orders.OpReady:    "/api/addon/orders/ready",
		orders.OpComplete: "/api/addon/orders/complete",
		orders.OpCancel:   "/api/addon/orders/cancel",
		orders.OpRelease:  "/api/addon/orders/release",
	}
	// orderListsPath answers the three lists in one reply. A Worker from before it answers 404, and the old routes below stay.
	orderListsPath = "/api/addon/orders/lists"
	orderListPath  = map[orders.List]string{
		orders.ListAvailable: "/api/addon/orders/available",
		orders.ListMine:      "/api/addon/orders/mine",
		orders.ListRequested: "/api/addon/orders/requested",
	}
)

// OrderRefusal is a work order write that the server refused with a named
// business reason. Every other failure is an *Error, so a caller can tell a
// refusal of the order from a refusal of the key, a rate limit or a bad reply.
type OrderRefusal struct {
	Status     int
	Reason     string
	Candidates []string
}

func (r *OrderRefusal) Error() string {
	return fmt.Sprintf("the server refused the work order: %d %s", r.Status, r.Reason)
}

// IsOrderRefusal reports whether err is a refusal that names an order reason.
func IsOrderRefusal(err error) bool {
	var refusal *OrderRefusal
	return errors.As(err, &refusal)
}

var orderReasons = map[string]bool{
	"not_a_member": true, "target_not_a_member": true, "cannot_target_self": true,
	"recipe_not_found": true, "recipe_ambiguous": true, "key_conflict": true,
	"unknown_order": true, "not_visible": true, "stale": true, "already_claimed": true,
	"cannot_claim_own": true, "not_the_crafter": true, "not_the_requester": true, "wrong_state": true,
	"not_owned": true,
}

// CreateOrder starts one order. The body is the same for every replay of a
// command, so the request key returns the order that an earlier attempt made.
func (c *Client) CreateOrder(ctx context.Context, body orders.CreateBody) (orders.Order, error) {
	raw, err := json.Marshal(body)
	if err != nil {
		return orders.Order{}, err
	}
	if len(raw) > orders.MaxBody {
		return orders.Order{}, errors.New("the work order request exceeds its limit")
	}
	var reply struct {
		Order   *orders.Order `json:"order"`
		Created *bool         `json:"created"`
	}
	if err := c.postOrder(ctx, orderCreatePath, raw, &reply); err != nil {
		return orders.Order{}, err
	}
	if reply.Order == nil || reply.Created == nil {
		return orders.Order{}, errors.New("the server sent a work order reply that is not valid")
	}
	if err := reply.Order.Validate(); err != nil {
		return orders.Order{}, err
	}
	c.forget(orderCreatePath)
	return *reply.Order, nil
}

// OwnsCharacter asks whether the character is an active guild character of the
// member that the key belongs to. A false answer is the answer of the server:
// the character is not the member's, or is not a character of the roster.
func (c *Client) OwnsCharacter(ctx context.Context, name string) (bool, error) {
	raw, err := json.Marshal(struct {
		Character string `json:"character"`
	}{name})
	if err != nil {
		return false, err
	}
	var reply struct {
		Owned *bool `json:"owned"`
	}
	err = c.postOrder(ctx, orderOwnerPath, raw, &reply)
	var refusal *OrderRefusal
	switch {
	case errors.As(err, &refusal) && refusal.Reason == "not_owned":
		return false, nil
	case err != nil:
		return false, err
	case reply.Owned == nil || !*reply.Owned:
		return false, errors.New("the server sent an ownership reply that is not valid")
	}
	return true, nil
}

// OrderAction runs one guarded write of the server. The command id goes with
// the request: the server records the result with the write, so a retry of a
// lost reply returns the first result and never a refusal of its own success.
func (c *Client) OrderAction(ctx context.Context, op orders.Op, orderID, commandID string) (orders.Order, error) {
	path, ok := orderActionPath[op]
	if !ok {
		return orders.Order{}, errors.New("unknown work order action")
	}
	raw, err := json.Marshal(struct {
		OrderID   string `json:"order_id"`
		CommandID string `json:"command_id"`
	}{orderID, commandID})
	if err != nil {
		return orders.Order{}, err
	}
	var reply struct {
		Order *orders.Order `json:"order"`
	}
	if err := c.postOrder(ctx, path, raw, &reply); err != nil {
		return orders.Order{}, err
	}
	if reply.Order == nil {
		return orders.Order{}, errors.New("the server sent a work order reply that is not valid")
	}
	if err := reply.Order.Validate(); err != nil {
		return orders.Order{}, err
	}
	c.forget(orderCreatePath)
	return *reply.Order, nil
}

// ErrOrderListsUnsupported says that the Worker has no combined work order route, so the caller reads the three lists one by one.
var ErrOrderListsUnsupported = errors.New("the server has no combined work order route")

// OrderLists is the three lists of one member.
type OrderLists struct {
	Available, Mine, Requested []orders.Order
}

// ReadOrderLists reads the three lists of the member in one request. The Worker
// reads the lists to compute the ETag. A 304 lets the client reuse the saved body.
// A 404 returns ErrOrderListsUnsupported and starts a 30-minute cooldown.
func (c *Client) ReadOrderLists(ctx context.Context, limit int, now time.Time) (OrderLists, error) {
	c.mu.Lock()
	waiting := now.Before(c.orderListsRetryAt)
	c.mu.Unlock()
	if waiting {
		return OrderLists{}, ErrOrderListsUnsupported
	}
	fullPath := orderListsPath + "?limit=" + strconv.Itoa(clampOrderLimit(limit))
	sent := c.cached(fullPath)

	status, data, etag, err := c.orderRequest(ctx, http.MethodGet, fullPath, nil, sent.etag)
	var refusal *Error
	if errors.As(err, &refusal) && refusal.Status == http.StatusNotFound {
		c.mu.Lock()
		c.orderListsRetryAt = now.Add(orderListsCooldown)
		c.mu.Unlock()
		return OrderLists{}, ErrOrderListsUnsupported
	}
	if err != nil {
		return OrderLists{}, err
	}
	if status == http.StatusNotModified {
		if sent.etag == "" {
			return OrderLists{}, errors.New("the server sent an unexpected 304 for work orders")
		}
		data = sent.body
	}

	lists, err := ParseOrderLists(data)
	if err != nil {
		return OrderLists{}, err
	}
	if status != http.StatusNotModified {
		c.remember(fullPath, cacheEntry{etag: etag, body: data})
	}
	return lists, nil
}

func ParseOrderLists(data []byte) (OrderLists, error) {
	var reply struct {
		Available *[]orders.Order `json:"available"`
		Mine      *[]orders.Order `json:"mine"`
		Requested *[]orders.Order `json:"requested"`
	}
	if err := json.Unmarshal(data, &reply); err != nil {
		return OrderLists{}, fmt.Errorf("the server sent a reply that is not valid: %w", err)
	}
	if reply.Available == nil || reply.Mine == nil || reply.Requested == nil {
		return OrderLists{}, errors.New("the server sent a work order reply that is not valid")
	}
	for _, list := range [][]orders.Order{*reply.Available, *reply.Mine, *reply.Requested} {
		if err := validateOrderList(list); err != nil {
			return OrderLists{}, err
		}
	}
	return OrderLists{Available: *reply.Available, Mine: *reply.Mine, Requested: *reply.Requested}, nil
}

func clampOrderLimit(limit int) int {
	if limit < 1 {
		return 1
	}
	if limit > orders.MaxRead {
		return orders.MaxRead
	}
	return limit
}

// validateOrderList checks one list of a reply: at most orders.MaxRead orders, each of them valid.
func validateOrderList(list []orders.Order) error {
	if len(list) > orders.MaxRead {
		return errors.New("the server sent a work order reply that is not valid")
	}
	for _, order := range list {
		if err := order.Validate(); err != nil {
			return err
		}
	}
	return nil
}

// ReadOrders reads one list of the member. It returns at most orders.MaxRead.
func (c *Client) ReadOrders(ctx context.Context, list orders.List, limit int) ([]orders.Order, error) {
	path, ok := orderListPath[list]
	if !ok {
		return nil, errors.New("unknown work order list")
	}
	fullPath := path + "?limit=" + strconv.Itoa(clampOrderLimit(limit))
	sent := c.cached(fullPath)

	status, data, etag, err := c.orderRequest(ctx, http.MethodGet, fullPath, nil, sent.etag)
	if err != nil {
		return nil, err
	}
	if status == http.StatusNotModified {
		if sent.etag == "" {
			return nil, errors.New("the server sent an unexpected 304 for work orders")
		}
		data = sent.body
	}

	var reply struct {
		Orders *[]orders.Order `json:"orders"`
	}
	if err := json.Unmarshal(data, &reply); err != nil {
		return nil, fmt.Errorf("the server sent a reply that is not valid: %w", err)
	}
	if reply.Orders == nil {
		return nil, errors.New("the server sent a work order reply that is not valid")
	}
	if err := validateOrderList(*reply.Orders); err != nil {
		return nil, err
	}
	if status != http.StatusNotModified {
		c.remember(fullPath, cacheEntry{etag: etag, body: data})
	}
	return *reply.Orders, nil
}

// postOrder makes one attempt. The caller owns the retry time, so a lost reply is
// never followed by a second attempt inside the same call.
func (c *Client) postOrder(ctx context.Context, path string, body []byte, out any) error {
	_, data, _, err := c.orderRequest(ctx, http.MethodPost, path, body, "")
	if err != nil {
		return err
	}
	if err := json.Unmarshal(data, out); err != nil {
		return fmt.Errorf("the server sent a reply that is not valid: %w", err)
	}
	return nil
}

// orderRequest makes one attempt and returns the status, the body and the ETag of a 2xx or 304.
// A refusal of the server is an *OrderRefusal when a valid body names an order reason with a final 4xx status,
// and an *Error if not.
func (c *Client) orderRequest(ctx context.Context, method, path string, body []byte, ifNoneMatch string) (int, []byte, string, error) {
	status, data, etag, retry, err := c.onceConditional(ctx, method, path, body, ifNoneMatch)
	if err != nil {
		return 0, nil, "", err
	}
	if status == http.StatusNotModified || (status >= 200 && status < 300) {
		return status, data, etag, nil
	}
	var wire struct {
		Error      string          `json:"error"`
		Candidates []orders.Recipe `json:"candidates"`
	}
	decodeErr := json.Unmarshal(data, &wire)
	failure := &Error{Status: status, Code: wire.Error, RetryAfter: retry}
	if decodeErr != nil || !orderReasons[wire.Error] || status < 400 || status >= 500 || failure.Retryable() {
		return 0, nil, "", failure
	}
	refusal := &OrderRefusal{Status: status, Reason: wire.Error}
	for _, candidate := range wire.Candidates {
		if len(refusal.Candidates) == 5 {
			break
		}
		if err := candidate.Validate(); err != nil {
			return 0, nil, "", err
		}
		refusal.Candidates = append(refusal.Candidates, candidate.Ref())
	}
	return 0, nil, "", refusal
}
