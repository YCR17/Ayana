package validate

import (
	"testing"

	"ayana/pkg/config"
)

// Every one-way step, set up right, can be saved: the router's tests don't go through here.
func TestNewStepsAreKnown(t *testing.T) {
	cert, _ := SelfSigned(t, "our ca")
	for _, step := range []config.Node{
		{Kind: config.NodeAllow, AllowIPs: []string{"192.0.2.0/24"}},
		{Kind: config.NodeQuery, RemoveQuery: []string{"utm_*"}},
		{Kind: config.NodeSigned, Secret: "0123456789abcdef"},
		{Kind: config.NodeWebhook, Secret: "k", Scheme: "github"},
		{Kind: config.NodeQueue, MaxActive: 5},
		{Kind: config.NodeForwardAuth, Address: "http://auth:9000/check"},
		{Kind: config.NodeClientCert, CAPEM: cert},
		{Kind: config.NodeTap},
		{Kind: config.NodeAlert, Address: "https://hooks.example.com/x"},
		{Kind: config.NodeBotCheck},
		{Kind: config.NodeImages, WebP: true},
	} {
		step.ID = "new"
		d := base()
		d.Routes.Nodes = append(d.Routes.Nodes, step)
		to := d.Routes.Edges[0].To
		d.Routes.Edges[0].To = "new"
		d.Routes.Edges = append(d.Routes.Edges, config.Edge{ID: "e9", From: "new", To: to})
		if ps := Domain(d, services); len(ps) != 0 {
			t.Errorf("%s: %v", step.Kind, ps)
		}
	}
}
