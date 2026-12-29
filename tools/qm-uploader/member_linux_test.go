package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/app"
	"tigerteam.gg/qm-uploader/internal/config"
)

type memberTransport func(*http.Request) (*http.Response, error)

func (f memberTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestMemberCommands(t *testing.T) {
	if app.Running() || app.MemberControl.Running() {
		t.Skip("a live watcher uses the control port")
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("PATH", home)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, ".config"))
	t.Setenv("XDG_DATA_HOME", filepath.Join(home, ".local", "share"))
	a, err := newApp()
	if err != nil {
		t.Fatal(err)
	}
	client := filepath.Join(home, "_classic_beta_")
	if err := os.MkdirAll(filepath.Join(client, "Interface", "AddOns"), 0755); err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{WoWPath: client, InstallName: "pc", Token: "officer"}
	if err := a.Store.SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}
	key := strings.Repeat("a", 64)
	id := strings.Repeat("b", 32)
	forgets := 0
	original := http.DefaultTransport
	defer func() { http.DefaultTransport = original }()
	http.DefaultTransport = memberTransport(func(r *http.Request) (*http.Response, error) {
		var body string
		switch r.URL.Path {
		case "/api/addon/install/start":
			body = fmt.Sprintf(`{"request_id":"%[1]s","url":"https://tigerteam.gg/addon/install/%[1]s","poll_secret":"%[2]s","expires_in":600}`, id, strings.Repeat("c", 64))
		case "/api/addon/install/poll":
			ctx, cancel := context.WithTimeout(t.Context(), 200*time.Millisecond)
			defer cancel()
			if release, err := a.Store.LockInstaller(ctx); err != nil {
				t.Error("the browser poll blocked officer sync")
			} else {
				defer release()
			}
			body = fmt.Sprintf(`{"status":"ready","grant":"%s","update_key":"%s","expires_in":600}`, strings.Repeat("d", 64), key)
		case "/api/addon/install/forget":
			if r.Header.Get("Authorization") != "Bearer "+key {
				t.Fatal("forget used the wrong key")
			}
			forgets++
			body = `{"ok":true}`
		default:
			t.Fatalf("unexpected request to %s", r.URL.Path)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
	})
	run := func(args ...string) string {
		t.Helper()
		out, err := os.CreateTemp(home, "stdout")
		if err != nil {
			t.Fatal(err)
		}
		defer out.Close()
		stdout := os.Stdout
		defer func() { os.Stdout = stdout }()
		os.Stdout = out
		if code := realMain(args); code != 0 {
			t.Fatalf("%v returned %d", args, code)
		}
		data, err := os.ReadFile(out.Name())
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	run("member", "link")
	saved, err := a.Store.LoadInstaller()
	if err != nil || !saved.WithUploader || saved.UpdateKey != key || saved.WoWPath != client {
		t.Fatal("link did not save the member key for this client")
	}
	if msg := run("member", "forget"); !strings.Contains(msg, "Member sync removed") {
		t.Errorf("unexpected confirmation %q", msg)
	}
	if _, err := a.Store.LoadInstaller(); !errors.Is(err, config.ErrNoKey) || forgets != 1 {
		t.Fatal("forget did not revoke and remove the key")
	}
	if _, err := a.Store.LoadConfig(); err != nil {
		t.Fatal("member forget removed the officer link")
	}
	saved.WithUploader = false
	if err := a.Store.SaveInstaller(saved); err != nil {
		t.Fatal(err)
	}
	run("member", "enable")
	if enabled, err := a.Store.LoadInstaller(); err != nil || !enabled.WithUploader || enabled.UpdateKey != key {
		t.Fatal("enable did not reuse the member key")
	}
	run("uninstall", "--forget")
	if _, err := a.Store.LoadInstaller(); !errors.Is(err, config.ErrNoKey) || forgets != 2 {
		t.Fatal("uninstall did not revoke and remove the member key")
	}
	if _, err := a.Store.LoadConfig(); !errors.Is(err, config.ErrNotLinked) {
		t.Fatal("uninstall kept the officer link")
	}
}
