#!/usr/bin/env python3
"""Build the data files of the Northern California NACA tract map.

Joins the FFIEC 2026 census file to 2025 TIGER/Line tracts for the 48 counties
outside Southern California, clips tracts at the shoreline, and writes:
  data/meta.json           counts, counties, metro areas, sources
  data/overview.json       all tracts, simplified, for zoomed-out views
  data/county/<fips>.json  full-detail tracts per county (loaded on demand)
  data/borders.json        county borders and county label points
  data/zips.json           ZIP area -> centre, bounds, overlapping tracts
  data/zip/<prefix>.json   ZIP area outlines, by first three digits
  data/places.json         cities and communities -> centre, bounds, tracts

Usage: 10_build_norcal.py FFIEC_TXT TRACT_ZIP PLACE_ZIP WATER_DIR ZCTA_ZIP ZCTA_REL COUNTY_REF OUT_DIR
"""
import csv
import glob
import json
import math
import os
import sys
import time
from collections import defaultdict
from decimal import Decimal, InvalidOperation

import geopandas as gpd
import numpy as np
import shapely
from shapely.geometry import MultiPolygon, Polygon
from shapely.ops import linemerge
from shapely.strtree import STRtree

FFIEC, TRACT_ZIP, PLACE_ZIP, WATER_DIR, ZCTA_ZIP, ZCTA_REL, COUNTY_REF, OUT = sys.argv[1:9]
T0 = time.time()
SOCAL = {"025", "029", "037", "059", "065", "071", "073", "079", "083", "111"}
CRS_M = 3310            # California Albers, metres
EXPECTED = {"06013337201": "65.90", "06013329000": "77.64", "06013335000": "94.11",
            "06013332000": "96.60", "06013333200": "103.82"}


def log(*a):
    print(f"[{time.time() - T0:6.1f}s]", *a, flush=True)


# ------------------------------------------------------------------ helpers
def enc_num(v, out):
    v = ~(v << 1) if v < 0 else (v << 1)
    while v >= 0x20:
        out.append(chr((0x20 | (v & 0x1F)) + 63))
        v >>= 5
    out.append(chr(v + 63))


def encode(coords):
    """Polyline encoding, precision 5, (lon, lat) order."""
    out, px, py, first = [], 0, 0, True
    n = 0
    for x, y in coords:
        ix, iy = int(round(x * 1e5)), int(round(y * 1e5))
        if not first and ix == px and iy == py:
            continue
        enc_num(ix - px, out)
        enc_num(iy - py, out)
        px, py, first = ix, iy, False
        n += 1
    return "".join(out), n


def polys_only(geom):
    if geom is None or geom.is_empty:
        return []
    return [p for p in shapely.get_parts(geom) if p.geom_type == "Polygon" and not p.is_empty]


def clean(geom, min_part, min_hole, keep_largest=True):
    parts = polys_only(geom)
    if not parts:
        return None
    big = max(parts, key=lambda p: p.area)
    out = []
    for p in parts:
        if p.area < min_part and not (keep_largest and p is big):
            continue
        holes = [r for r in p.interiors if Polygon(r).area >= min_hole]
        out.append(Polygon(p.exterior, holes))
    if not out:
        return None
    return out[0] if len(out) == 1 else MultiPolygon(out)


def encode_geom(geom4326):
    polys = []
    for p in polys_only(geom4326):
        rings = []
        for i, ring in enumerate([p.exterior] + list(p.interiors)):
            s, n = encode(ring.coords)
            if n >= 4:
                rings.append(s)
            elif i == 0:
                rings = []
                break
        if rings:
            polys.append(rings)
    return polys


def to_wgs(geoms):
    return list(gpd.GeoSeries(geoms, crs=CRS_M).to_crs(4326).values)


def pole(geom, tol=None):
    """Visual centre (pole of inaccessibility) of the largest part, metres CRS."""
    parts = polys_only(geom)
    if not parts:
        return None
    big = max(parts, key=lambda p: p.area)
    t = tol or max(3.0, math.sqrt(big.area) / 250.0)
    return shapely.maximum_inscribed_circle(big, tolerance=t).coords[0]


def bbox4(geom4326):
    w, s, e, n = geom4326.bounds
    return [round(w, 5), round(s, 5), round(e, 5), round(n, 5)]


def lonlat(pt_m):
    p = gpd.GeoSeries([shapely.Point(pt_m)], crs=CRS_M).to_crs(4326).values[0]
    return [round(p.x, 5), round(p.y, 5)]


def band_of(raw):
    try:
        v = Decimal(raw.strip())
    except (InvalidOperation, AttributeError):
        return 0, None
    if v <= 0:
        return 0, None
    if v <= 80:
        return 1, v
    if v <= 100:
        return 2, v
    return 3, v


def write_json(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(obj, f, separators=(",", ":"), ensure_ascii=False)
    return os.path.getsize(path)


# ------------------------------------------------------------- 1. counties
county_name = {}
with open(COUNTY_REF, encoding="utf-8-sig") as f:
    for r in csv.DictReader(f, delimiter="|"):
        county_name[r["COUNTYFP"]] = r["COUNTYNAME"].replace(" County", "")
NORCAL = sorted(c for c in county_name if c not in SOCAL)
assert len(county_name) == 58 and len(NORCAL) == 48, (len(county_name), len(NORCAL))
log("counties:", len(NORCAL), "of", len(county_name))

# ---------------------------------------------------------------- 2. FFIEC
ff, msas, years = {}, {}, set()
with open(FFIEC, newline="", encoding="utf-8") as f:
    rd = csv.reader(f, delimiter="|")
    hdr = next(rd)
    ix = {h: i for i, h in enumerate(hdr)}
    for r in rd:
        if r[ix["State"]] != "06":
            continue
        if r[ix["Census Tract"]] == "999999":
            continue        # FFIEC county-remainder row for small counties, not a census tract
        years.add(r[ix["Collection Year"]])
        gid = "06" + r[ix["County"]] + r[ix["Census Tract"]].zfill(6)
        raw = r[ix["Tract to MSA Income %"]]
        band, val = band_of(raw)
        msa = r[ix["MSA/MD"]]
        ff[gid] = {"raw": raw, "band": band, "pct": None if val is None else float(val), "msa": msa}
        if msa not in msas:
            name = r[ix["MSA/MD Name"]].strip() or "California non-metropolitan area"
            msas[msa] = {"name": name, "mfi": int(r[ix["FFIEC Median Family Income"]] or 0)}
log("FFIEC years:", sorted(years), "| CA rows:", len(ff))

# ---------------------------------------------------------------- 3. TIGER
where = "COUNTYFP IN (" + ",".join(f"'{c}'" for c in sorted(county_name)) + ")"
tr_all = gpd.read_file(TRACT_ZIP, where=where).to_crs(CRS_M)
tr_all = tr_all[["GEOID", "COUNTYFP", "NAME", "geometry"]].sort_values("GEOID").reset_index(drop=True)
tr = tr_all[tr_all.COUNTYFP.isin(NORCAL)].reset_index(drop=True)
ff_nc = {g: v for g, v in ff.items() if g[2:5] in NORCAL}
only_t = sorted(set(tr.GEOID) - set(ff_nc))
only_f = sorted(set(ff_nc) - set(tr.GEOID))
log("TIGER tracts in coverage:", len(tr), "| FFIEC tracts in coverage:", len(ff_nc),
    "| only TIGER:", only_t[:10], "| only FFIEC:", only_f[:10])

cov_ok = bool(shapely.coverage_is_valid(tr_all.geometry.values))
log("statewide TIGER tracts form a valid coverage:", cov_ok)

# coverage-consistent simplification of the raw tracts (shared edges stay shared)
simp_detail = shapely.coverage_simplify(tr_all.geometry.values, 1.5) if cov_ok else tr_all.geometry.simplify(1.5).values
simp_over = shapely.coverage_simplify(tr_all.geometry.values, 140.0) if cov_ok else tr_all.geometry.simplify(140).values
tr_all["g_detail"] = simp_detail
tr_all["g_over"] = simp_over
tr = tr_all[tr_all.COUNTYFP.isin(NORCAL)].reset_index(drop=True)
log("simplified (1.5 m detail, 140 m overview)")

# ---------------------------------------------------------------- 4. water
wl = []
for z in sorted(glob.glob(os.path.join(WATER_DIR, "*.zip"))):
    w = gpd.read_file(z).to_crs(CRS_M)
    w = w[w.geometry.notna()]
    w["geometry"] = shapely.make_valid(w.geometry.values)
    wl.append(w[["geometry"]])
water = gpd.GeoDataFrame(pd_concat := __import__("pandas").concat(wl, ignore_index=True), crs=CRS_M)
water = water[water.area >= 50_000].reset_index(drop=True)
wgeoms = water.geometry.values
wtree = STRtree(wgeoms)
big_water = shapely.union_all([g.simplify(40) for g in wgeoms if g.area >= 1_000_000])
log("water polygons >= 5 ha:", len(water), "| >= 1 km2 used for overview")

# ------------------------------------------------- 5. land geometry per tract
land, over = {}, {}
for gid, gd, go in zip(tr.GEOID, tr.g_detail, tr.g_over):
    g = shapely.make_valid(gd)
    idx = wtree.query(g, predicate="intersects")
    if len(idx):
        g = g.difference(shapely.union_all(wgeoms[idx]))
    g = clean(g, 300, 1500)
    if g is None:
        continue
    land[gid] = g
    o = shapely.make_valid(go)
    if not big_water.is_empty and o.intersects(big_water):
        o = o.difference(big_water)
    o = clean(o, 25_000, 400_000)
    over[gid] = o if o is not None else g.simplify(140)
dropped = sorted(set(tr.GEOID) - set(land))
log("tracts with land:", len(land), "| water-only (no polygon drawn):", dropped)

# ------------------------------------------------------------- 6. places
pl = gpd.read_file(PLACE_ZIP).to_crs(CRS_M)[["GEOID", "NAME", "LSAD", "geometry"]]
pl["geometry"] = shapely.make_valid(pl.geometry.values)
lgdf = gpd.GeoDataFrame({"GEOID": list(land)}, geometry=list(land.values()), crs=CRS_M)
ov = gpd.overlay(lgdf, pl.rename(columns={"GEOID": "PGEOID"}), how="intersection", keep_geom_type=True)
ov["a"] = ov.area
tract_area = {g: geom.area for g, geom in land.items()}
place_label = {}
best = ov.sort_values("a", ascending=False).groupby("GEOID").first()
for gid in land:
    if gid in best.index:
        sh = best.loc[gid, "a"] / tract_area[gid]
        nm = best.loc[gid, "NAME"]
        place_label[gid] = nm if sh >= 0.30 else (f"Unincorporated, near {nm}" if sh >= 0.05 else "Unincorporated")
    else:
        place_label[gid] = "Unincorporated"

place_tracts = defaultdict(list)
for pg, grp in ov.groupby("PGEOID"):
    tot = grp.a.sum()
    for gid, a in zip(grp.GEOID, grp.a):
        if a / tot >= 0.01:
            place_tracts[pg].append([gid, round(a / tot, 3)])
pl_in = pl[pl.GEOID.isin(place_tracts)].copy()
pl_full_area = dict(zip(pl.GEOID, pl.area))
log("places overlapping coverage tracts:", len(pl_in))

# ------------------------------------------------------ 7. write county files
os.makedirs(os.path.join(OUT, "county"), exist_ok=True)
gids = list(land)
land_w = dict(zip(gids, to_wgs([land[g] for g in gids])))
over_w = dict(zip(gids, to_wgs([over[g] for g in gids])))
lp_m = {g: pole(land[g]) for g in gids}
lp_w = dict(zip(gids, to_wgs([shapely.Point(lp_m[g]) for g in gids])))
name_of = dict(zip(tr.GEOID, tr.NAME))

county_meta, sizes = {}, {}
for c in NORCAL:
    cg = [g for g in gids if g[2:5] == c]
    rows = []
    for g in cg:
        f = ff_nc.get(g)
        p = lp_w[g]
        rows.append([g, name_of[g], None if f is None or f["pct"] is None else f["pct"],
                     0 if f is None else f["band"], place_label[g], "" if f is None else f["msa"],
                     [round(p.x, 5), round(p.y, 5)], encode_geom(land_w[g])])
    sizes[c] = write_json(os.path.join(OUT, "county", f"{c}.json"), rows)
    cu = shapely.union_all([over_w[g] for g in cg]) if cg else None
    county_meta[c] = {"name": county_name[c], "n": len([g for g in ff_nc if g[2:5] == c]),
                      "bbox": bbox4(shapely.union_all([land_w[g] for g in cg])) if cg else None,
                      "m": next((f["msa"] for g, f in ff_nc.items() if g[2:5] == c), "")}   # FFIEC MSA/MD code
log("county files:", len(sizes), f"total {sum(sizes.values()) / 1e6:.2f} MB, largest",
    max(sizes, key=sizes.get), f"{max(sizes.values()) / 1e6:.2f} MB")

# --------------------------------------------------------------- 8. overview
orows = []
for g in sorted(ff_nc):
    f = ff_nc[g]
    geom = encode_geom(over_w[g]) if g in over_w else []
    orows.append([g, f["pct"], f["band"], geom])
over_size = write_json(os.path.join(OUT, "overview.json"), orows)
log(f"overview.json: {over_size / 1e6:.2f} MB, {len(orows)} tracts")

# ----------------------------------------------------- 9. county borders
cpoly = {c: shapely.coverage_union_all(tr_all[tr_all.COUNTYFP == c].geometry.values) for c in county_name}
ctree_keys = list(cpoly)
ctree = STRtree([cpoly[c] for c in ctree_keys])
lines = []
for c in NORCAL:
    b = cpoly[c].boundary
    for j in ctree.query(cpoly[c], predicate="touches"):
        o = ctree_keys[j]
        if o == c or (o in NORCAL and o < c):
            continue
        seg = b.intersection(cpoly[o].boundary)
        for part in shapely.get_parts(seg):
            if part.geom_type in ("LineString", "MultiLineString"):
                lines.append(part)
merged = linemerge(shapely.union_all(lines)) if lines else None
merged = shapely.simplify(merged, 30) if merged is not None else None
mw = to_wgs([merged])[0] if merged is not None else None
border_enc = [encode(l.coords)[0] for l in shapely.get_parts(mw) if l.geom_type == "LineString"] if mw is not None else []
clabels = []
for c in NORCAL:
    cg = [over[g] for g in gids if g[2:5] == c]
    if not cg:
        continue
    lp = pole(shapely.union_all(cg))
    ll = lonlat(lp)
    clabels.append([c, county_name[c], ll[0], ll[1]])
    county_meta[c]["lp"] = ll
bsize = write_json(os.path.join(OUT, "borders.json"), {"lines": border_enc, "labels": clabels})
log(f"borders.json: {bsize / 1e3:.0f} KB, {len(border_enc)} lines")

# ------------------------------------------------------------------ 10. ZIP
rel = defaultdict(list)
zland = {}
unknown_tracts = set()
with open(ZCTA_REL, encoding="utf-8-sig", newline="") as f:
    for r in csv.DictReader(f, delimiter="|"):
        z, t = r["GEOID_ZCTA5_20"], r["GEOID_TRACT_20"]
        if not z or not t.startswith("06") or t[2:5] not in NORCAL:
            continue
        if t not in ff_nc:
            unknown_tracts.add(t)
            continue
        zland[z] = int(r["AREALAND_ZCTA5_20"] or 0)
        rel[z].append((t, int(r["AREALAND_PART"] or 0)))
zips = {}
for z, parts in rel.items():
    if zland[z] <= 0:
        continue
    lst = [[t, round(a / zland[z], 3)] for t, a in parts if a / zland[z] >= 0.002]
    if not lst or sum(s for _, s in lst) < 0.02:
        continue
    lst.sort(key=lambda x: -x[1])
    zips[z] = {"t": lst, "cov": round(min(1.0, sum(s for _, s in lst)), 3)}
log("ZIP areas touching coverage:", len(zips), "| relationship tracts not in FFIEC set:", sorted(unknown_tracts)[:8])

zc = gpd.read_file(ZCTA_ZIP, columns=["ZCTA5CE20"])
zc = zc[zc.ZCTA5CE20.isin(zips)].to_crs(CRS_M).reset_index(drop=True)
zc["geometry"] = shapely.make_valid(zc.geometry.values)
zc["g"] = zc.geometry.simplify(10, preserve_topology=True)
zc_w = to_wgs(list(zc.g.values))
zc_pole = to_wgs([shapely.Point(pole(g)) for g in zc.geometry.values])
by_prefix = defaultdict(dict)
for z, gw, pw in zip(zc.ZCTA5CE20, zc_w, zc_pole):
    zips[z]["c"] = [round(pw.x, 5), round(pw.y, 5)]
    zips[z]["b"] = bbox4(gw)
    by_prefix[z[:3]][z] = encode_geom(gw)
missing_outline = sorted(z for z in zips if "c" not in zips[z])
for z in missing_outline:
    del zips[z]
zsize = write_json(os.path.join(OUT, "zips.json"), zips)
zp_sizes = [write_json(os.path.join(OUT, "zip", f"{p}.json"), d) for p, d in sorted(by_prefix.items())]
log(f"zips.json: {zsize / 1e3:.0f} KB for {len(zips)} ZIPs | outline files: {len(zp_sizes)}, {sum(zp_sizes) / 1e6:.2f} MB"
    f" | ZIPs without outline (dropped): {missing_outline[:8]}")

# --------------------------------------------------------------- 11. places
KIND = {"25": "city", "43": "town", "57": "cdp"}
pl_in["g4326"] = to_wgs(list(pl_in.geometry.values))
pl_poles = to_wgs([shapely.Point(pole(g)) for g in pl_in.geometry.values])
places = []
for (pg, nm, lsad, gw), pw in zip(pl_in[["GEOID", "NAME", "LSAD", "g4326"]].itertuples(index=False), pl_poles):
    lst = sorted(place_tracts[pg], key=lambda x: -x[1])
    cnty = defaultdict(float)
    for t, s in lst:
        cnty[t[2:5]] += s
    main_c = max(cnty, key=cnty.get)
    places.append([nm, KIND.get(lsad, "place"), county_name[main_c], round(pw.x, 5), round(pw.y, 5), bbox4(gw), lst])
places.sort(key=lambda p: (p[0], p[2]))
psize = write_json(os.path.join(OUT, "places.json"), places)
log(f"places.json: {psize / 1e3:.0f} KB, {len(places)} places")

# ----------------------------------------------------------------- 12. meta
counts = {"1": 0, "2": 0, "3": 0, "0": 0}
for f in ff_nc.values():
    counts[str(f["band"])] += 1
msas_used = sorted({f["msa"] for f in ff_nc.values()})
meta = {
    "built": time.strftime("%Y-%m-%d"), "ffiec_year": int(sorted(years)[-1]), "tiger_year": 2025,
    "n_tracts": len(ff_nc), "counts": counts, "water_only": dropped,
    "counties": county_meta,
    "msas": {m: msas[m] for m in msas_used},
}
msize = write_json(os.path.join(OUT, "meta.json"), meta)
log(f"meta.json: {msize / 1e3:.1f} KB")

# ------------------------------------------------------------------- 13. QA
print("\n=== QA ===")
print("tracts in coverage:", len(ff_nc), "(expected 3662)")
print("bands  <=80:", counts["1"], " 80-100:", counts["2"], " >100:", counts["3"], " no data:", counts["0"],
      "(expected 1101 / 741 / 1745 / 75)")
ok = all(ff_nc[g]["raw"].strip() and Decimal(ff_nc[g]["raw"]) == Decimal(v) for g, v in EXPECTED.items())
print("validation values:", "ALL FIVE MATCH" if ok else "MISMATCH",
      {g: ff_nc[g]["raw"] for g in EXPECTED})
print("unmatched GEOIDs: only TIGER", only_t, "| only FFIEC", only_f)
total = sum(os.path.getsize(p) for p in glob.glob(os.path.join(OUT, "**", "*.json"), recursive=True))
print(f"data folder total: {total / 1e6:.2f} MB")
