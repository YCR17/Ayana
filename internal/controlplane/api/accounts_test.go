package api

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
)

const pw = "correct horse battery"

func signup(e *env) string {
	e.t.Helper()
	rec, body := e.do("POST", "/v1/auth/setup", map[string]string{"name": "Ratna", "username": "ratna", "email": "ratna@example.com", "password": pw})
	if rec.Code != 201 {
		e.t.Fatalf("setup: %d %s", rec.Code, rec.Body.String())
	}
	return body["token"].(string)
}

func login(e *env, who, password string) (int, string) {
	e.t.Helper()
	rec, body := e.do("POST", "/v1/auth/login", map[string]string{"login": who, "password": password})
	tok, _ := body["token"].(string)
	return rec.Code, tok
}

func TestFirstRunThenSignIn(t *testing.T) {
	e := newEnv(t, "")

	// Before anyone exists the API is open, as it always was, and says setup is needed.
	if rec, _ := e.do("GET", "/v1/domains", nil); rec.Code != 200 {
		t.Fatalf("open before setup: %d", rec.Code)
	}
	if _, body := e.do("GET", "/v1/auth/status", nil); body["setup_needed"] != true {
		t.Fatalf("status: %v", body)
	}
	if rec, _ := e.do("POST", "/v1/auth/setup", map[string]string{"name": "R", "username": "R!", "email": "r@example.com", "password": pw}); rec.Code != 422 {
		t.Fatalf("bad username must be refused: %d", rec.Code)
	}

	owner := signup(e)
	if rec, _ := e.do("POST", "/v1/auth/setup", map[string]string{"name": "X", "username": "xx", "email": "x@example.com", "password": pw}); rec.Code != 409 {
		t.Fatalf("second setup must be refused: %d", rec.Code)
	}

	// Now every call needs a person.
	if rec, _ := e.do("GET", "/v1/domains", nil); rec.Code != 401 {
		t.Fatalf("closed after setup: %d", rec.Code)
	}
	if rec, _ := e.do("GET", "/v1/domains", nil, owner); rec.Code != 200 {
		t.Fatalf("session token: %d", rec.Code)
	}

	// Username or email, any case.
	if code, _ := login(e, "ratna", "wrong password!"); code != 401 {
		t.Fatalf("wrong password: %d", code)
	}
	if code, _ := login(e, "RATNA@example.com", pw); code != 200 {
		t.Fatalf("login by email: %d", code)
	}
	code, second := login(e, "Ratna", pw)
	if code != 200 || second == "" {
		t.Fatalf("login by username: %d", code)
	}

	// The timeline names the person who made a change.
	e.do("POST", "/v1/domains", map[string]any{"host": "shop.example.com"}, owner)
	snaps, _ := e.store.ListEdgeSnapshots(context.Background(), 1)
	if snaps[0].Author != "Ratna" {
		t.Fatalf("author: %q", snaps[0].Author)
	}

	// Logging out ends that session only.
	e.do("POST", "/v1/auth/logout", nil, second)
	if rec, _ := e.do("GET", "/v1/me", nil, second); rec.Code != 401 {
		t.Fatalf("after logout: %d", rec.Code)
	}
	if rec, _ := e.do("GET", "/v1/me", nil, owner); rec.Code != 200 {
		t.Fatalf("other session must stay: %d", rec.Code)
	}

	// Responses never carry the password hash.
	rec, _ := e.do("GET", "/v1/users", nil, owner)
	if strings.Contains(rec.Body.String(), "$2a$") || strings.Contains(rec.Body.String(), "hash") {
		t.Fatalf("users leaked a hash: %s", rec.Body.String())
	}
}

func TestManageUsers(t *testing.T) {
	e := newEnv(t, "")
	me := signup(e)

	rec, body := e.do("POST", "/v1/users", map[string]string{"name": "Budi", "username": "budi", "email": "budi@example.com", "password": pw}, me)
	if rec.Code != 201 {
		t.Fatalf("add: %d %s", rec.Code, rec.Body.String())
	}
	budiID := body["id"].(string)
	if rec, _ := e.do("POST", "/v1/users", map[string]string{"name": "B2", "username": "budi", "email": "other@example.com", "password": pw}, me); rec.Code != 409 {
		t.Fatalf("taken username: %d", rec.Code)
	}
	_, budi := login(e, "budi", pw)

	// A new password set for someone signs them out everywhere.
	if rec, _ := e.do("PUT", "/v1/users/"+budiID, map[string]string{"name": "Budi S", "password": "a whole new password"}, me); rec.Code != 200 {
		t.Fatalf("update: %d", rec.Code)
	}
	if rec, _ := e.do("GET", "/v1/me", nil, budi); rec.Code != 401 {
		t.Fatalf("reset must sign them out: %d", rec.Code)
	}
	if code, _ := login(e, "budi", "a whole new password"); code != 200 {
		t.Fatalf("login with the new password: %d", code)
	}

	// Nobody removes themselves, and the last user stays.
	_, mine := e.do("GET", "/v1/me", nil, me)
	if rec, _ := e.do("DELETE", "/v1/users/"+mine["id"].(string), nil, me); rec.Code != 403 {
		t.Fatalf("remove self: %d", rec.Code)
	}
	if rec, _ := e.do("DELETE", "/v1/users/"+budiID, nil, me); rec.Code != 204 {
		t.Fatalf("remove budi: %d", rec.Code)
	}
	if code, _ := login(e, "budi", "a whole new password"); code != 401 {
		t.Fatalf("removed user can't sign in: %d", code)
	}
}

func TestProfilePasswordSessionsAndTokens(t *testing.T) {
	e := newEnv(t, "")
	me := signup(e)
	_, other := login(e, "ratna", pw)

	// Changing the username asks for the password.
	if rec, _ := e.do("PUT", "/v1/me", map[string]string{"username": "rat"}, me); rec.Code != 422 {
		t.Fatalf("username without password: %d", rec.Code)
	}
	if rec, _ := e.do("PUT", "/v1/me", map[string]string{"username": "rat", "name": "Ratna S", "password": pw}, me); rec.Code != 200 {
		t.Fatalf("profile: %d %s", rec.Code, rec.Body.String())
	}

	rec, body := e.do("POST", "/v1/me/tokens", map[string]string{"label": "CI"}, me)
	if rec.Code != 201 || !strings.HasPrefix(body["token"].(string), "ayt_") {
		t.Fatalf("token: %d %s", rec.Code, rec.Body.String())
	}
	ci := body["token"].(string)
	if rec, _ := e.do("GET", "/v1/domains", nil, ci); rec.Code != 200 {
		t.Fatalf("personal token works: %d", rec.Code)
	}

	// Sessions: this one is marked, the others can be ended.
	var sessions []map[string]any
	rec, _ = e.do("GET", "/v1/me/sessions", nil, me)
	_ = jsonInto(rec.Body.String(), &sessions)
	current := 0
	for _, s := range sessions {
		if s["current"] == true {
			current++
		}
	}
	if len(sessions) != 2 || current != 1 {
		t.Fatalf("sessions: %s", rec.Body.String())
	}
	if rec, _ := e.do("POST", "/v1/me/sessions/end-others", nil, me); rec.Code != 204 {
		t.Fatalf("end others: %d", rec.Code)
	}
	if rec, _ := e.do("GET", "/v1/me", nil, other); rec.Code != 401 {
		t.Fatalf("other session must end: %d", rec.Code)
	}

	// A new password keeps this session and the personal tokens.
	if rec, _ := e.do("POST", "/v1/me/password", map[string]string{"current": "nope", "next": "brand new password"}, me); rec.Code != 422 {
		t.Fatalf("wrong current password: %d", rec.Code)
	}
	if rec, _ := e.do("POST", "/v1/me/password", map[string]string{"current": pw, "next": "brand new password"}, me); rec.Code != 204 {
		t.Fatalf("change password: %d", rec.Code)
	}
	if rec, _ := e.do("GET", "/v1/me", nil, me); rec.Code != 200 {
		t.Fatalf("this session must stay: %d", rec.Code)
	}

	var list []map[string]any
	rec, _ = e.do("GET", "/v1/me/tokens", nil, me)
	_ = jsonInto(rec.Body.String(), &list)
	if rec, _ := e.do("DELETE", "/v1/me/tokens/"+list[0]["id"].(string), nil, me); rec.Code != 204 {
		t.Fatalf("delete token: %d", rec.Code)
	}
	if rec, _ := e.do("GET", "/v1/domains", nil, ci); rec.Code != 401 {
		t.Fatalf("deleted token must stop working: %d", rec.Code)
	}
}

func TestMasterKeyStillWorks(t *testing.T) {
	e := newEnv(t, "s3cret")
	signup(e)
	if rec, _ := e.do("GET", "/v1/domains", nil, "s3cret"); rec.Code != 200 {
		t.Fatalf("master key: %d", rec.Code)
	}
}

func jsonInto(s string, v any) error { return json.Unmarshal([]byte(s), v) }
