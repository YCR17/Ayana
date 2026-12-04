// Package geoip answers "which country and network is this address in?" for the country and
// network filter, and decides whether a site lets the visitor in.
//
// The data is the free DB-IP Lite CSV files (https://db-ip.com/db/lite.php, CC BY 4.0):
// dbip-country-lite-YYYY-MM.csv(.gz) with "start,end,country" rows and
// dbip-asn-lite-YYYY-MM.csv(.gz) with "start,end,asn,organisation" rows. Behind Cloudflare the
// visitor's country also arrives in CF-IPCountry, which the router uses first.
package geoip

import (
	"compress/gzip"
	"encoding/csv"
	"errors"
	"fmt"
	"io"
	"net/netip"
	"os"
	"slices"
	"strconv"
	"strings"

	"ayana/pkg/config"
)

type countryRange struct {
	start, end netip.Addr
	cc         [2]byte
}

type asnRange struct {
	start, end netip.Addr
	asn        uint32
}

// DB holds both tables, sorted by start address.
type DB struct {
	countries []countryRange
	asns      []asnRange
}

func open(path string) (io.ReadCloser, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	if !strings.HasSuffix(path, ".gz") {
		return f, nil
	}
	z, err := gzip.NewReader(f)
	if err != nil {
		f.Close()
		return nil, err
	}
	return struct {
		io.Reader
		io.Closer
	}{z, f}, nil
}

// Load reads the country file and, when asnPath is not empty, the ASN file.
func Load(countryPath, asnPath string) (*DB, error) {
	db := &DB{}
	if countryPath != "" {
		r, err := open(countryPath)
		if err != nil {
			return nil, err
		}
		err = db.readCountries(r)
		r.Close()
		if err != nil {
			return nil, fmt.Errorf("%s: %w", countryPath, err)
		}
	}
	if asnPath != "" {
		r, err := open(asnPath)
		if err != nil {
			return nil, err
		}
		err = db.readASNs(r)
		r.Close()
		if err != nil {
			return nil, fmt.Errorf("%s: %w", asnPath, err)
		}
	}
	return db, nil
}

func rows(r io.Reader, fields int, each func([]string) error) error {
	c := csv.NewReader(r)
	c.FieldsPerRecord = -1
	c.ReuseRecord = true
	for {
		rec, err := c.Read()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		if len(rec) < fields {
			continue
		}
		if err := each(rec); err != nil {
			return err
		}
	}
}

func (db *DB) readCountries(r io.Reader) error {
	err := rows(r, 3, func(rec []string) error {
		a, err1 := netip.ParseAddr(rec[0])
		b, err2 := netip.ParseAddr(rec[1])
		if err1 != nil || err2 != nil || len(rec[2]) != 2 {
			return nil // a header line or a row this reader doesn't know: skip it
		}
		db.countries = append(db.countries, countryRange{start: a, end: b, cc: [2]byte{upper(rec[2][0]), upper(rec[2][1])}})
		return nil
	})
	slices.SortFunc(db.countries, func(x, y countryRange) int { return x.start.Compare(y.start) })
	return err
}

func (db *DB) readASNs(r io.Reader) error {
	err := rows(r, 3, func(rec []string) error {
		a, err1 := netip.ParseAddr(rec[0])
		b, err2 := netip.ParseAddr(rec[1])
		n, err3 := strconv.ParseUint(strings.TrimPrefix(strings.ToUpper(rec[2]), "AS"), 10, 32)
		if err1 != nil || err2 != nil || err3 != nil {
			return nil
		}
		db.asns = append(db.asns, asnRange{start: a, end: b, asn: uint32(n)})
		return nil
	})
	slices.SortFunc(db.asns, func(x, y asnRange) int { return x.start.Compare(y.start) })
	return err
}

func upper(b byte) byte {
	if b >= 'a' && b <= 'z' {
		return b - 32
	}
	return b
}

// Lookup returns the two-letter country code and the network as "AS13335", or "" for each
// it doesn't know.
func (db *DB) Lookup(ip string) (country, asn string) {
	if db == nil {
		return "", ""
	}
	a, err := netip.ParseAddr(ip)
	if err != nil {
		return "", ""
	}
	a = a.Unmap()
	if i, ok := find(db.countries, a, func(r countryRange) (netip.Addr, netip.Addr) { return r.start, r.end }); ok {
		country = string(db.countries[i].cc[:])
	}
	if i, ok := find(db.asns, a, func(r asnRange) (netip.Addr, netip.Addr) { return r.start, r.end }); ok {
		asn = "AS" + strconv.FormatUint(uint64(db.asns[i].asn), 10)
	}
	return country, asn
}

// find: the last range starting at or before a, if a is inside it.
func find[T any](list []T, a netip.Addr, bounds func(T) (netip.Addr, netip.Addr)) (int, bool) {
	i, _ := slices.BinarySearchFunc(list, a, func(r T, a netip.Addr) int {
		s, _ := bounds(r)
		return s.Compare(a)
	})
	// BinarySearch gives the insertion point; the candidate is the one at i (exact start) or before it.
	for _, j := range []int{i, i - 1} {
		if j < 0 || j >= len(list) {
			continue
		}
		s, e := bounds(list[j])
		if s.Compare(a) <= 0 && a.Compare(e) <= 0 {
			return j, true
		}
	}
	return 0, false
}

// Ranges reports how many rows were loaded, for the start-up log.
func (db *DB) Ranges() (countries, asns int) {
	if db == nil {
		return 0, 0
	}
	return len(db.countries), len(db.asns)
}

// Decide applies a site's country and network filter. country and asn may be empty when
// unknown: an unknown visitor is never blocked by a country list (fail open), so a missing
// database can't lock everyone out; networks are matched only when known.
func Decide(g config.GeoIP, country, asn string) (block bool, reason string) {
	if !g.Enabled {
		return false, ""
	}
	country = strings.ToUpper(country)
	for _, a := range g.ASN {
		if asn != "" && strings.EqualFold(strings.TrimSpace(a), asn) {
			return true, "network " + asn
		}
	}
	if country == "" {
		return false, ""
	}
	listed := slices.ContainsFunc(g.Country, func(c string) bool { return strings.EqualFold(strings.TrimSpace(c), country) })
	if g.Mode == "allow" {
		if !listed {
			return true, "country " + country + " is not on the allow list"
		}
		return false, ""
	}
	if listed {
		return true, "country " + country
	}
	return false, ""
}
