package geoip

import (
	"compress/gzip"
	"os"
	"path/filepath"
	"testing"

	"ayana/pkg/config"
)

const countriesCSV = `1.0.0.0,1.0.0.255,AU
36.64.0.0,36.95.255.255,ID
103.47.132.0,103.47.135.255,ID
2001:db8::,2001:db8:ffff:ffff:ffff:ffff:ffff:ffff,NL
45.148.10.0,45.148.11.255,ru
`

const asnCSV = `1.0.0.0,1.0.0.255,13335,"Cloudflare, Inc."
45.148.10.0,45.148.11.255,14061,DigitalOcean
`

func write(t *testing.T, name, body string, gz bool) string {
	p := filepath.Join(t.TempDir(), name)
	f, err := os.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if gz {
		z := gzip.NewWriter(f)
		_, _ = z.Write([]byte(body))
		z.Close()
	} else {
		_, _ = f.WriteString(body)
	}
	return p
}

func TestLookup(t *testing.T) {
	db, err := Load(write(t, "c.csv.gz", countriesCSV, true), write(t, "a.csv", asnCSV, false))
	if err != nil {
		t.Fatal(err)
	}
	cases := []struct{ ip, country, asn string }{
		{"1.0.0.1", "AU", "AS13335"},
		{"36.68.201.4", "ID", ""},
		{"103.47.132.18", "ID", ""},
		{"45.148.10.240", "RU", "AS14061"},
		{"2001:db8::42", "NL", ""},
		{"::ffff:1.0.0.9", "AU", "AS13335"},
		{"8.8.8.8", "", ""},
		{"not-an-ip", "", ""},
	}
	for _, c := range cases {
		if cc, asn := db.Lookup(c.ip); cc != c.country || asn != c.asn {
			t.Errorf("%s: got %q %q, want %q %q", c.ip, cc, asn, c.country, c.asn)
		}
	}
}

func TestDecide(t *testing.T) {
	block := config.GeoIP{Enabled: true, Mode: "block", Country: []string{"KP", "ir"}, ASN: []string{"AS14061"}}
	allow := config.GeoIP{Enabled: true, Mode: "allow", Country: []string{"ID", "SG"}}
	cases := []struct {
		g            config.GeoIP
		country, asn string
		want         bool
	}{
		{block, "IR", "", true},
		{block, "ID", "", false},
		{block, "ID", "AS14061", true}, // a data centre is blocked wherever it is
		{block, "", "", false},         // unknown: never locked out by a country list
		{allow, "ID", "", false},
		{allow, "US", "", true},
		{allow, "", "", false},
		{config.GeoIP{Enabled: false, Country: []string{"ID"}}, "ID", "", false},
	}
	for i, c := range cases {
		if got, _ := Decide(c.g, c.country, c.asn); got != c.want {
			t.Errorf("case %d (%s %s): got %v", i, c.country, c.asn, got)
		}
	}
}
