#!/usr/bin/env python3
"""Independent checks of the Northern California site data.

Usage: 11_qa_norcal.py FFIEC_TXT SITE_DIR
"""
import re, csv
import glob
import gzip
import json
import os
import sys
import urllib.parse
import urllib.request
from decimal import Decimal, InvalidOperation

import shapely
from shapely.geometry import MultiPolygon, Point, Polygon

FFIEC, SITE = sys.argv[1:3]
D = os.path.join(SITE, "data")
SOCAL = {"025", "029", "037", "059", "065", "071", "073", "079", "083", "111"}
fails = []


def check(name, ok, detail=""):
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f" - {detail}" if detail else ""))
    if not ok:
        fails.append(name)


def band(raw):
    try:
        v = Decimal(raw.strip())
    except (InvalidOperation, AttributeError):
        return 0
    return 0 if v <= 0 else 1 if v <= 80 else 2 if v <= 100 else 3


def dec(s):
    i = x = y = 0
    out = []
    while i < len(s):
        for k in (0, 1):
            sh = r = 0
            while True:
                b = ord(s[i]) - 63
                i += 1
                r |= (b & 31) << sh
                sh += 5
                if b < 32:
                    break
            d = ~(r >> 1) if r & 1 else r >> 1
            if k == 0:
                x += d
            else:
                y += d
        out.append((x / 1e5, y / 1e5))
    return out


def geom(polys):
    ps = []
    for rings in polys:
        ps.append(Polygon(dec(rings[0]), [dec(r) for r in rings[1:]]))
    return ps[0] if len(ps) == 1 else MultiPolygon(ps)


raw = {}
with open(FFIEC, newline="", encoding="utf-8") as f:
    rd = csv.reader(f, delimiter="|")
    ix = {h: i for i, h in enumerate(next(rd))}
    for r in rd:
        if r[ix["State"]] == "06" and r[ix["County"]] not in SOCAL and r[ix["Census Tract"]] != "999999":
            raw["06" + r[ix["County"]] + r[ix["Census Tract"]]] = r[ix["Tract to MSA Income %"]]

print("== 1. Values and colours against the raw FFIEC 2026 file ==")
meta = json.load(open(os.path.join(D, "meta.json")))
over = json.load(open(os.path.join(D, "overview.json")))
check("overview lists every coverage tract once", sorted(r[0] for r in over) == sorted(raw), f"{len(over)} rows, FFIEC {len(raw)}")
bad = [r[0] for r in over if r[2] != band(raw[r[0]]) or (r[1] is None) != (band(raw[r[0]]) == 0)
       or (r[1] is not None and Decimal(str(r[1])) != Decimal(raw[r[0]]))]
check("overview: percent and colour class match FFIEC for every tract", not bad, f"mismatches {bad[:5]}")
county_rows, badc, tracts = 0, [], {}
for p in sorted(glob.glob(os.path.join(D, "county", "*.json"))):
    for r in json.load(open(p)):
        county_rows += 1
        tracts[r[0]] = r
        if r[3] != band(raw[r[0]]) or (r[2] is not None and Decimal(str(r[2])) != Decimal(raw[r[0]])):
            badc.append(r[0])
water_only = meta["water_only"]
check("county files: every tract with land is present, values and colours match", not badc and
      sorted(set(raw) - set(tracts)) == sorted(water_only), f"{county_rows} tracts drawn + {len(water_only)} water-only; mismatches {badc[:5]}")
cnt = {"1": 0, "2": 0, "3": 0, "0": 0}
for v in raw.values():
    cnt[str(band(v))] += 1
check("meta counts equal counts recomputed from FFIEC", cnt == meta["counts"] and meta["n_tracts"] == len(raw), f"{cnt}")
exp = {"06013337201": "65.90", "06013329000": "77.64", "06013335000": "94.11", "06013332000": "96.60", "06013333200": "103.82"}
check("five previously verified values", all(Decimal(str(tracts[g][2])) == Decimal(v) for g, v in exp.items()),
      ", ".join(f"{g[-6:]}={tracts[g][2]}" for g in exp))

print("\n== 2. ZIP and city tables ==")
zips = json.load(open(os.path.join(D, "zips.json")))
zbad = [z for z, v in zips.items() if any(t not in raw or not (0 < s <= 1.0) for t, s in v["t"]) or sum(s for _, s in v["t"]) > 1.02]
check("every ZIP lists real coverage tracts with shares that add up to at most 100%", not zbad, f"{len(zips)} ZIPs; problems {zbad[:5]}")
outl = {}
for p in glob.glob(os.path.join(D, "zip", "*.json")):
    outl.update(json.load(open(p)))
check("every ZIP in the table has an outline file entry", set(zips) <= set(outl), f"{len(outl)} outlines")
places = json.load(open(os.path.join(D, "places.json")))
pbad = [p[0] for p in places if any(t not in raw for t, _ in p[6]) or not p[6]]
check("every city / community lists real coverage tracts", not pbad, f"{len(places)} places; problems {pbad[:5]}")
for z, t in [("94521", "06013333102"), ("95814", "06067000700"), ("93721", "06019000400"), ("96001", "06089012400")]:
    check(f"ZIP {z} contains tract {t}", any(x == t for x, _ in zips[z]["t"]))

print("\n== 3. Census geocoder results land inside the drawn tract polygon ==")
addresses = ["1950 Parkside Dr, Concord, CA 94519", "1315 10th St, Sacramento, CA 95814",
             "2600 Fresno St, Fresno, CA 93721", "777 Cypress Ave, Redding, CA 96001"]
for a in addresses:
    q = urllib.parse.urlencode({"address": a, "benchmark": "Public_AR_Current", "vintage": "Current_Current",
                                "layers": "Census Tracts", "format": "json"})
    try:
        with urllib.request.urlopen("https://geocoding.geo.census.gov/geocoder/geographies/onelineaddress?" + q, timeout=40) as r:
            d = json.load(r)
        m = d["result"]["addressMatches"][0]
        gid = m["geographies"]["Census Tracts"][0]["GEOID"]
        pt = Point(m["coordinates"]["x"], m["coordinates"]["y"])
        inside = geom(tracts[gid][7]).contains(pt)
        others = [g for g, r in tracts.items() if g != gid and g[2:5] == gid[2:5] and geom(r[7]).contains(pt)]
        check(f"{a}", inside and not others, f"GEOID {gid} tract {tracts[gid][1]} {tracts[gid][2]}% - point inside its polygon: {inside}, inside other tracts: {others}")
    except Exception as e:  # network trouble is reported, not hidden
        check(f"{a}", False, f"lookup failed: {e!r}")

print("\n== 4. Site files ==")
size = lambda p: os.path.getsize(os.path.join(SITE, p))
gz = lambda p: len(gzip.compress(open(os.path.join(SITE, p), "rb").read(), 6))
first = ["index.html", "app.css", "app.js", "vendor/maplibre-gl.js", "vendor/maplibre-gl.css", "data/meta.json", "data/overview.json"]
raw_kb, gz_kb = sum(size(p) for p in first) / 1024, sum(gz(p) for p in first) / 1024
check("first view (site files) under 1.5 MB compressed", gz_kb < 1536, f"{raw_kb:.0f} KB raw, about {gz_kb:.0f} KB compressed, plus street-map tiles")
html = open(os.path.join(SITE, "index.html"), encoding="utf-8").read()
js = open(os.path.join(SITE, "app.js"), encoding="utf-8").read()
hosts = sorted(set(__import__("re").findall(r"https://([a-z0-9.\-]+)/", js)))
check("the app talks only to the street map, address suggestions, the Census geocoder and the visit counter", set(hosts) <= {"tiles.openfreemap.org",
      "tile.openstreetmap.org", "geocoding.geo.census.gov", "photon.komoot.io", "www.naca.com", "geomap.ffiec.gov", "www.openstreetmap.org",
      "nacamap.goatcounter.com", "www.zillow.com", "www.google.com"}, f"hosts in app.js: {hosts}")
check("the page never calls RentCast or holds its key (listings come from data/listings.json)",
      "rentcast.io" not in js.lower() and "x-api-key" not in js.lower())
low = js.lower()
ls_keys = re.findall(r"'(nacamap\.[a-z]+\.v1)'", js)
check("no cookies, no third-party analytics script; browser storage only for the opt-out switch and the visitor's own "
      "home filters (versioned nacamap.*.v1 keys, read and written through lsGet/lsSet)",
      "document.cookie" not in low and not any(k in low for k in ("gtag", "google-analytics", "googletagmanager", "gc.zgo.at"))
      and all("'skipgc'" in line or re.search(r"localStorage\.(getItem|setItem|removeItem)\(k[,)]", line)
              for line in js.splitlines() if "localstorage." in line.lower())
      and sorted(ls_keys) == ["nacamap.center.v1", "nacamap.checks.v1", "nacamap.filter.v1", "nacamap.income.v1", "nacamap.links.v1", "nacamap.saved.v1"]
      and all(c.startswith("LS.") for c in re.findall(r"\bls(?:Get|Set)\(([^,)]+)", js) if c not in ("k",)),
      sorted(ls_keys))
total = sum(os.path.getsize(p) for p in glob.glob(os.path.join(SITE, "**", "*"), recursive=True) if os.path.isfile(p))
print(f"   site total {total / 1e6:.1f} MB in {sum(1 for p in glob.glob(os.path.join(SITE, '**', '*'), recursive=True) if os.path.isfile(p))} files")
print("\nRESULT:", "ALL CHECKS PASSED" if not fails else f"{len(fails)} FAILED: {fails}")
sys.exit(1 if fails else 0)
