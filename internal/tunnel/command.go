package tunnel

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// LinkUsage is printed for `link` without what it needs; prog is "ayana" or "ayana-cli".
func LinkUsage(prog string) string {
	return prog + ` link -edge ADDRESS -token TOKEN (-tunnel ID | -tag NAME) [-port 3000] [-host 127.0.0.1]

  Send requests that a site's Local tunnel step picks out to this machine.
  -edge    the edge's visitor address, e.g. 127.0.0.1:8080 or https://edge.example.com (or AYANA_EDGE)
  -token   a personal API token from the dashboard, Profile → Personal API tokens (or AYANA_TOKEN)
  -tunnel  the tunnel id on the step (default tun_NAME when -tag is given)
`
}

// LinkCommand runs `link` with args (the words after "link") and returns the exit code. It
// stays linked, reconnecting with growing pauses, until Ctrl+C or the dashboard closes it.
func LinkCommand(prog string, args []string) int {
	fs := flag.NewFlagSet("link", flag.ContinueOnError)
	fs.Usage = func() { fmt.Fprint(os.Stderr, LinkUsage(prog)) }
	edge := fs.String("edge", os.Getenv("AYANA_EDGE"), "")
	token := fs.String("token", os.Getenv("AYANA_TOKEN"), "")
	tag := fs.String("tag", "", "")
	id := fs.String("tunnel", "", "")
	port := fs.Int("port", 3000, "")
	host := fs.String("host", "127.0.0.1", "")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *edge == "" || *token == "" || (*tag == "" && *id == "") {
		fmt.Fprint(os.Stderr, LinkUsage(prog))
		return 2
	}
	tun := strings.ToLower(*id)
	if tun == "" {
		tun = "tun_" + strings.ToLower(*tag)
	}
	target := "http://" + *host + ":" + strconv.Itoa(*port)
	if _, err := ConnectURL(*edge, tun); err != nil {
		fmt.Fprintf(os.Stderr, "%s: %v\n", prog, err)
		return 2
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	fmt.Printf("%s: %s (%s) → %s\n", prog, tun, *edge, target)
	if *tag != "" {
		fmt.Printf("send requests with the header  X-Dev-Route: %s\n", *tag)
	}

	wait := time.Second
	for {
		started := time.Now()
		err := Link(ctx, LinkOptions{
			Edge: *edge, Token: *token, Tunnel: tun, Target: target,
			Log: func(line string) { fmt.Printf("%s  %s\n", time.Now().Format("15:04:05"), line) },
		})
		if ctx.Err() != nil {
			fmt.Printf("%s: unlinked\n", prog)
			return 0
		}
		if errors.Is(err, ErrClosedByEdge) {
			fmt.Printf("%s: %v\n", prog, err)
			return 0
		}
		if err != nil && strings.Contains(err.Error(), "token") {
			fmt.Fprintf(os.Stderr, "%s: %v\n", prog, err)
			return 1
		}
		if err == nil {
			err = errors.New("disconnected")
		}
		if time.Since(started) > time.Minute {
			wait = time.Second // it had been working: start over with short pauses
		}
		fmt.Fprintf(os.Stderr, "%s: %v; trying again in %s\n", prog, err, wait)
		select {
		case <-ctx.Done():
			return 0
		case <-time.After(wait):
		}
		if wait < 30*time.Second {
			wait *= 2
		}
	}
}
