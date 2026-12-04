// Command ayana-cli is the developer CLI. Its main job is
//
//	ayana-cli link -edge https://edge.example.com -tunnel tun_budi -port 3000
//
// It opens a tunnel to the edge so that requests a site's Local tunnel step picks out (for
// example "X-Dev-Route: budi") reach the developer's localhost; everyone else keeps the
// everyday route. The token is a personal API token from the dashboard (Profile → Personal API
// tokens), taken from -token or the AYANA_TOKEN environment variable.
//
// `ayana link` does the same, for machines that have the ayana binary only.
package main

import (
	"fmt"
	"os"

	"ayana/internal/tunnel"
)

func main() {
	if len(os.Args) < 2 || os.Args[1] != "link" {
		fmt.Fprint(os.Stderr, "ayana-cli: the Ayana developer tool\n\n  "+tunnel.LinkUsage("ayana-cli"))
		os.Exit(2)
	}
	os.Exit(tunnel.LinkCommand("ayana-cli", os.Args[2:]))
}
