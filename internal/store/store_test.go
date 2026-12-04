package store

import (
	"context"
	"errors"
	"testing"

	"ayana/pkg/config"
)

func open(t *testing.T) *Store {
	t.Helper()
	s, err := Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

func TestServices(t *testing.T) {
	ctx := context.Background()
	s := open(t)
	a := config.Service{ID: "svc_a", Name: "backend-abc", URL: "http://10.0.0.5:8080"}
	if _, err := s.PutService(ctx, a); err != nil {
		t.Fatal(err)
	}
	dup := config.Service{ID: "svc_b", Name: "backend-abc", URL: "http://10.0.0.6"}
	if _, err := s.PutService(ctx, dup); !errors.Is(err, ErrConflict) {
		t.Fatalf("want conflict on duplicate name, got %v", err)
	}
	list, _ := s.ListServices(ctx)
	if len(list) != 1 || list[0].URL != a.URL {
		t.Fatalf("unexpected list %+v", list)
	}
	if err := s.DeleteService(ctx, "svc_a"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.GetService(ctx, "svc_a"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("want not found, got %v", err)
	}
}

func TestApplyKeepsHistory(t *testing.T) {
	ctx := context.Background()
	s := open(t)
	d := config.Domain{ID: "app", Host: "app.example.com"}
	d.Defaults()

	v1, err := s.ApplyDomain(ctx, d, "rina", "Create")
	if err != nil || v1.Version != 1 {
		t.Fatalf("v1: %v %d", err, v1.Version)
	}
	d.Placeholder.Kind = "404"
	v2, err := s.ApplyDomain(ctx, d, "budi", "Show 404 until routed")
	if err != nil || v2.Version != 2 {
		t.Fatalf("v2: %v %d", err, v2.Version)
	}

	snaps, _ := s.ListSnapshots(ctx, "app", 10)
	if len(snaps) != 2 || snaps[0].Version != 2 || snaps[1].Config.Placeholder.Kind != "soon" {
		t.Fatalf("unexpected history %+v", snaps)
	}
	got, _ := s.GetDomain(ctx, "app")
	if got.Version != 2 || got.Placeholder.Kind != "404" {
		t.Fatalf("unexpected live domain %+v", got)
	}

	other := config.Domain{ID: "other", Host: "app.example.com"}
	if _, err := s.ApplyDomain(ctx, other, "rina", "dup"); !errors.Is(err, ErrConflict) {
		t.Fatalf("want host conflict, got %v", err)
	}
}
