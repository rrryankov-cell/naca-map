#!/usr/bin/env python3
"""Fetch homes for sale from RentCast and write data/listings.json for the map.

Runs in GitHub Actions (.github/workflows/listings.yml). The RentCast API key comes only from the
RENTCAST_API_KEY environment variable, filled from a GitHub repository secret. It is never written
to a file or printed.

Area:   a circle of RADIUS_MI miles around Clayton City Hall (6000 Heritage Trail, Clayton, CA).
Budget: at most LISTINGS_MONTHLY_CAP RentCast requests per RentCast billing period (the free plan
        includes 50). The plan renews on the 12th, late in the day Pacific time, so the count resets
        at 00:00 UTC on the 13th. Fetches are spread over the period so the data stays as fresh as
        the budget allows. A run that would go over the cap fetches nothing.

Usage:  python3 tools/20_fetch_listings.py SITE_DIR
Env:    RENTCAST_API_KEY       required to fetch
        FORCE=1                manual run: skip the pacing check (never the cap)
        LISTINGS_MONTHLY_CAP   optional, default 45
"""
import datetime as dt
import json
import math
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

API = "https://api.rentcast.io/v1/listings/sale"
CENTER = (37.94255, -121.93665)            # latitude, longitude of Clayton City Hall (a public building)
CENTER_LABEL = "Clayton City Hall"
RADIUS_MI = 12
TYPES = "Single Family|Condo|Townhouse|Multi-Family|Manufactured"
PAGE = 500                                 # RentCast's maximum page size
MAX_PAGES = 6
DEFAULT_CAP = 45
PERIOD_START_DAY = 13                      # RentCast renews on the 12th (Pacific evening); count from 00:00 UTC on the 13th
MIN_HOURS = 20                             # never fetch more often than this, even with spare budget
FIELDS = ["lon", "lat", "price", "beds", "baths", "sqft", "lot", "year", "type", "hoa", "listed", "dom",
          "kind", "address", "office", "tract", "band", "pct",
          "id", "city", "zip", "status", "seen"]          # added Dec 2026; the app reads fields by name
MIN_KEEP_SHARE = 0.4                       # a refresh with fewer than 40% of the previous homes is treated as a failure


class FetchError(Exception):
    pass


# ---------------------------------------------------------------- site data: tracts

def decode_line(s):
    """Decode one ring of the site's polyline encoding (precision 5, longitude first)."""
    i = x = y = 0
    out = []
    while i < len(s):
        for axis in (0, 1):
            shift = result = 0
            while True:
                b = ord(s[i]) - 63
                i += 1
                result |= (b & 31) << shift
                shift += 5
                if b < 32:
                    break
            d = ~(result >> 1) if result & 1 else result >> 1
            if axis == 0:
                x += d
            else:
                y += d
        out.append((x / 1e5, y / 1e5))
    return out


def in_ring(lon, lat, ring):
    inside = False
    j = len(ring) - 1
    for i in range(len(ring)):
        xi, yi = ring[i]
        xj, yj = ring[j]
        if (yi > lat) != (yj > lat) and lon < (xj - xi) * (lat - yi) / (yj - yi) + xi:
            inside = not inside
        j = i
    return inside


def miles(lat1, lon1, lat2, lon2):
    r = 3958.7613
    p1, p2 = math.radians(lat1), math.radians(lat2)
    a = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(math.radians(lon2 - lon1) / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def area_bbox():
    dlat = RADIUS_MI / 69.05
    dlon = RADIUS_MI / (69.17 * math.cos(math.radians(CENTER[0])))
    return CENTER[1] - dlon, CENTER[0] - dlat, CENTER[1] + dlon, CENTER[0] + dlat


def load_tracts(site):
    """Tracts of the counties that overlap the listings area: list of (geoid, band, pct, bbox, polygons)."""
    meta = json.load(open(os.path.join(site, "data", "meta.json"), encoding="utf-8"))
    w, s, e, n = area_bbox()
    tracts = []
    for fips, c in sorted(meta["counties"].items()):
        b = c.get("bbox")
        if not b or b[0] > e or b[2] < w or b[1] > n or b[3] < s:
            continue
        for row in json.load(open(os.path.join(site, "data", "county", fips + ".json"), encoding="utf-8")):
            polys = [[decode_line(ring) for ring in poly] for poly in row[7]]
            xs = [p[0] for poly in polys for p in poly[0]]
            ys = [p[1] for poly in polys for p in poly[0]]
            tracts.append((row[0], row[3], row[2], (min(xs), min(ys), max(xs), max(ys)), polys))
    return tracts


def find_tract(tracts, lon, lat):
    for gid, band, pct, bb, polys in tracts:
        if not (bb[0] <= lon <= bb[2] and bb[1] <= lat <= bb[3]):
            continue
        for poly in polys:
            if in_ring(lon, lat, poly[0]) and not any(in_ring(lon, lat, hole) for hole in poly[1:]):
                return gid, band, pct
    return "", None, None


# ---------------------------------------------------------------- budget

def parse_time(s):
    try:
        return dt.datetime.fromisoformat(s.replace("Z", "+00:00")) if s else None
    except ValueError:
        return None


def period_bounds(now):
    """Start and end of the billing period that contains `now` (UTC), each at 00:00 on PERIOD_START_DAY."""
    if now.day >= PERIOD_START_DAY:
        y, m = now.year, now.month
    else:
        y, m = (now.year, now.month - 1) if now.month > 1 else (now.year - 1, 12)
    start = dt.datetime(y, m, PERIOD_START_DAY, tzinfo=dt.timezone.utc)
    end = dt.datetime(y + (m == 12), m % 12 + 1, PERIOD_START_DAY, tzinfo=dt.timezone.utc)
    return start, end


def decide(usage, now, cap, force):
    """Return (fetch?, reason, usage) under the billing-period cap and the pacing rule."""
    start, end = period_bounds(now)
    period = start.strftime("%Y-%m-%d")
    usage = dict(usage or {})
    usage.pop("month", None)
    if usage.get("period") != period:
        usage.update(period=period, requests=0)
    usage["cap"] = cap
    remaining = cap - int(usage.get("requests") or 0)
    est = max(1, int(usage.get("last_pages") or 3))
    if remaining < est:
        return False, f"budget nearly used ({usage['requests']} of {cap} requests in the billing period that began {period})", usage
    tries = [t for t in (parse_time(usage.get("last_fetch")), parse_time(usage.get("last_attempt"))) if t]
    last = max(tries) if tries else None             # a failed attempt waits as long as a successful fetch
    if not force and last:
        hours = (now - last).total_seconds() / 3600
        days_left = (end - now).total_seconds() / 86400
        interval = max(MIN_HOURS, 24 * days_left / max(1, remaining // est))
        if hours < interval - 2:
            return False, f"last try {hours:.0f} hours ago; the budget allows one about every {interval:.0f} hours", usage
    return True, "", usage


# ---------------------------------------------------------------- RentCast

def request_page(key, offset, opener, total=False):
    q = {"latitude": CENTER[0], "longitude": CENTER[1], "radius": RADIUS_MI, "status": "Active",
         "propertyType": TYPES, "limit": PAGE, "offset": offset}
    if total:
        q["includeTotalCount"] = "true"
    url = API + "?" + urllib.parse.urlencode(q, safe="|", quote_via=urllib.parse.quote)
    req = urllib.request.Request(url, headers={"Accept": "application/json", "X-Api-Key": key,
                                               "User-Agent": "naca-map-listings/1.0"})
    try:
        with opener(req, timeout=60) as r:
            body = r.read().decode("utf-8")
            hdr = {k.lower(): v for k, v in r.headers.items()}
    except urllib.error.HTTPError as e:
        text = e.read().decode("utf-8", "replace")
        try:
            msg = json.loads(text).get("message") or text[:200]
        except ValueError:
            msg = text[:200]
        raise FetchError(f"RentCast answered {e.code}: {msg}")
    except urllib.error.URLError as e:
        raise FetchError(f"could not reach RentCast: {e.reason}")
    data = json.loads(body)
    if not isinstance(data, list):
        raise FetchError("unexpected answer from RentCast (not a list of listings)")
    return data, hdr


def num(v, nd=None):
    if v is None or v == "":
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    if nd is None:
        return int(round(f))
    f = round(f, nd)
    return int(f) if f == int(f) else f


def to_row(x, tracts):
    lat, lon = num(x.get("latitude"), 5), num(x.get("longitude"), 5)
    price = num(x.get("price"))
    if lat is None or lon is None or not price or price <= 0:
        return None
    if miles(CENTER[0], CENTER[1], lat, lon) > RADIUS_MI + 0.25:
        return None
    gid, band, pct = find_tract(tracts, lon, lat)
    addr = (x.get("formattedAddress") or ", ".join(p for p in (x.get("addressLine1"), x.get("city"),
            ((x.get("state") or "") + " " + (x.get("zipCode") or "")).strip()) if p)).strip()
    kind = x.get("listingType") or ""
    return [lon, lat, price, num(x.get("bedrooms"), 1), num(x.get("bathrooms"), 1), num(x.get("squareFootage")),
            num(x.get("lotSize")), num(x.get("yearBuilt")), x.get("propertyType") or "",
            num((x.get("hoa") or {}).get("fee")), (x.get("listedDate") or "")[:10], num(x.get("daysOnMarket")),
            "" if kind == "Standard" else kind, addr, ((x.get("listingOffice") or {}).get("name") or "").strip(),
            gid, band, pct,
            x.get("id") or "", (x.get("city") or "").strip(), (x.get("zipCode") or "").strip(),
            x.get("status") or "", (x.get("lastSeenDate") or "")[:10]]


def fetch_all(key, cap, usage, opener, sleep=time.sleep):
    """Fetch every page; returns (listings, pages_needed). Counts every request in usage."""
    out, offset, pages_needed, done = [], 0, None, 0
    for page in range(MAX_PAGES):
        if usage["requests"] >= cap:
            raise FetchError(f"stopped at the cap of {cap} requests for this billing period; the previous listings are kept")
        attempt = 0
        while True:
            attempt += 1
            usage["requests"] += 1
            try:
                data, hdr = request_page(key, offset, opener, total=(page == 0))
                break
            except FetchError as e:
                retry = any(f" {c}:" in str(e) for c in (429, 500, 502, 503, 504)) or "could not reach" in str(e)
                if not retry or attempt >= 2 or usage["requests"] >= cap:
                    raise
                sleep(3)
        if page == 0:
            try:
                total = int(hdr.get("x-total-count", ""))
                pages_needed = min(MAX_PAGES, max(1, math.ceil(total / PAGE)))
            except ValueError:
                pages_needed = None
            if pages_needed and usage["requests"] + pages_needed - 1 > cap:
                usage["last_pages"] = pages_needed
                raise FetchError(f"{total} listings need {pages_needed} requests, more than this billing period's remaining budget")
        out.extend(data)
        done += 1
        if len(data) < PAGE:
            break
        offset += PAGE
        if done == MAX_PAGES:
            print(f"Note: stopped after {MAX_PAGES} pages ({len(out)} listings); some listings in the area are not included.")
        sleep(0.3)
    return out, (pages_needed or done)


# ---------------------------------------------------------------- main

def load_json(path, default):
    try:
        return json.load(open(path, encoding="utf-8"))
    except (OSError, ValueError):
        return default


def write_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))
        f.write("\n")
    os.replace(tmp, path)


def main(argv, env=None, opener=urllib.request.urlopen, now=None, sleep=time.sleep):
    env = os.environ if env is None else env
    site = argv[1] if len(argv) > 1 else "."
    key = (env.get("RENTCAST_API_KEY") or "").strip()
    force = (env.get("FORCE") or "").lower() in ("1", "true", "yes")
    cap = int(env.get("LISTINGS_MONTHLY_CAP") or DEFAULT_CAP)
    now = now or dt.datetime.now(dt.timezone.utc)
    usage_path = os.path.join(site, "data", "listings-usage.json")
    out_path = os.path.join(site, "data", "listings.json")

    if not key:
        print("No RENTCAST_API_KEY secret yet, so nothing was fetched. Add it under the repository's "
              "Settings > Secrets and variables > Actions.")
        return 1 if force else 0
    ok, why, usage = decide(load_json(usage_path, {}), now, cap, force)
    if not ok:
        print("Skipping this run:", why)
        return 0

    tracts = load_tracts(site)
    stamp = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    try:
        raw, pages = fetch_all(key, cap, usage, opener, sleep)
    except FetchError as e:
        usage["last_error"] = f"{stamp} {e}"
        usage["last_attempt"] = stamp
        write_json(usage_path, usage)
        print("Listings were not updated:", e)
        print(f"Requests used this billing period (began {usage['period']}): {usage['requests']} of {cap}")
        return 1

    rows, seen = [], set()
    for x in sorted(raw, key=lambda x: x.get("listedDate") or "", reverse=True):
        r = to_row(x, tracts)
        if not r:
            continue
        k = r[13].lower()
        if k in seen:
            continue
        seen.add(k)
        rows.append(r)
    rows.sort(key=lambda r: (r[13].lower(), r[2]))
    prev = load_json(out_path, {})
    prev_n = len(prev.get("rows") or [])
    if not rows or (prev_n >= 100 and len(rows) < prev_n * MIN_KEEP_SHARE):
        why = (f"RentCast returned {len(rows)} homes (the last snapshot had {prev_n}); "
               "kept the last snapshot instead of publishing an apparently empty market")
        usage["last_error"] = f"{stamp} {why}"
        usage["last_attempt"] = stamp
        write_json(usage_path, usage)
        print("Listings were not updated:", why)
        return 1
    write_json(out_path, {
        "v": 1, "updated": stamp, "source": "RentCast",
        "area": {"label": f"within {RADIUS_MI} miles of {CENTER_LABEL}", "center": [CENTER[1], CENTER[0]], "radius_mi": RADIUS_MI},
        "fields": FIELDS, "rows": rows})
    usage.update(last_fetch=stamp, last_attempt=stamp, last_pages=pages, last_count=len(rows), last_error=None)
    write_json(usage_path, usage)
    in_tract = sum(1 for r in rows if r[15])
    print(f"Saved {len(rows)} homes for sale ({in_tract} matched to a census tract) from {len(raw)} RentCast "
          f"listings in {pages} request(s). Requests used this billing period (began {usage['period']}): {usage['requests']} of {cap}.")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
