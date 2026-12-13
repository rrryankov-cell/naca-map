/* NACA Tract Map – Northern California.
   A static site: no server code, no accounts, no cookies.
   Data: FFIEC 2026 census file; U.S. Census Bureau 2025 TIGER/Line tracts and 2020 ZCTAs.
   Street map: OpenFreeMap (OpenStreetMap data). Address lookup: U.S. Census Bureau geocoder.
   Visit counts: GoatCounter, sent by the small function below (never search text, addresses or coordinates). */
(function () {
  'use strict';

  var CFG = {
    styleUrl: 'https://tiles.openfreemap.org/styles/positron',
    osmTiles: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    geocoder: 'https://geocoding.geo.census.gov/geocoder/geographies/onelineaddress',
    suggestUrl: 'https://photon.komoot.io/api/',
    suggestBbox: '-124.6,35.6,-117.6,42.1',
    coverage: [[-124.45, 35.75], [-117.75, 42.05]],
    maxBounds: [[-129.5, 32.5], [-112.5, 44.5]],
    detailZoom: 8.4,
    labelZoom: 11.2,
    homesZoom: 12,
    homesPriceZoom: 14,
    nacaUrl: 'https://www.naca.com/area-eligibility/',
    ffiecUrl: 'https://geomap.ffiec.gov/ffiecgeomap/',
    statsUrl: 'https://nacamap.goatcounter.com/count',
    counterUrl: 'https://nacamap.goatcounter.com/counter/'
  };
  var BASE = location.origin + location.pathname.replace(/[^/]*$/, '');

  var BANDS = {
    1: { label: 'Priority Area', short: '80% or below', color: '#16a34a', ink: '#0b5a2a',
      meaning: 'Every NACA member gets the Priority Rate here, whatever the household income.' },
    2: { label: 'Eligible Area', short: 'above 80% to 100%', color: '#2b7de9', ink: '#123f8a',
      meaning: 'Members whose household income is at or below the area median get the Priority Rate here. Higher-income members can buy here at NACA’s standard rate.' },
    3: { label: 'Above 100%', short: 'above 100%', color: '#9aa0a6', ink: '#474b50',
      meaning: 'Members whose household income is at or below 120% of the area median can buy here: at or below 100% gets the Priority Rate, above 100% through 120% gets NACA’s standard rate. Above 120%, NACA can’t be used here.' },
    0: { label: 'No income data', short: 'no FFIEC figure', color: '#f5871f', ink: '#8a4700',
      meaning: 'The FFIEC publishes no income figure for this tract (often a park, airport, campus or prison). Members whose household income is at or below 120% of the area median can still buy here (Priority Rate at or below 100%). Otherwise, ask your NACA counselor.' }
  };
  var ORDER = [1, 2, 3, 0];
  var COLOR = ['match', ['get', 'b'], 1, BANDS[1].color, 2, BANDS[2].color, 3, BANDS[3].color, BANDS[0].color];
  var INK = ['match', ['get', 'b'], 1, BANDS[1].ink, 2, BANDS[2].ink, 3, BANDS[3].ink, BANDS[0].ink];

  var map = null, META = null, ZIPS = null, PLACES = null;
  var fallback = false, FONT = ['Noto Sans Bold'];
  var overviewById = new Map(), tractById = new Map();
  var loaded = new Set(), pending = new Map(), zipOutlines = {};
  var detailFC = { type: 'FeatureCollection', features: [] };
  var labelFC = { type: 'FeatureCollection', features: [] };
  var overviewFC = { type: 'FeatureCollection', features: [] };
  var visible = { 1: true, 2: true, 3: true, 0: true };
  var selectedId = null, pinMarker = null, pinLL = null, radiusMi = 0, mainView = null;
  var resolveReady, ready = new Promise(function (r) { resolveReady = r; });

  /* ------------------------------------------------------------ helpers */
  function $(id) { return document.getElementById(id); }
  function h(tag, attrs) {
    var e = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v == null || v === false) return;
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else if (k === 'svg') e.innerHTML = v;            /* static icon markup only */
      else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v === true ? '' : v);
    });
    for (var i = 2; i < arguments.length; i++) add(e, arguments[i]);
    return e;
  }
  function add(e, kid) {
    if (kid == null || kid === false) return;
    if (Array.isArray(kid)) { kid.forEach(function (k) { add(e, k); }); return; }
    e.appendChild(typeof kid === 'string' ? document.createTextNode(kid) : kid);
  }
  function fmtPct(p) { return p == null ? 'no data' : p.toFixed(2) + '%'; }
  function fmtShare(s) { return s >= 0.995 ? 'all' : (s < 0.01 ? '<1%' : Math.round(s * 100) + '%'); }
  function tractName(id) {
    var t = id.slice(5), a = parseInt(t.slice(0, 4), 10), b = t.slice(4);
    return b === '00' ? String(a) : a + '.' + b;
  }
  function money(n) { return '$' + Number(n).toLocaleString('en-US'); }
  function fetchJSON(url) {
    return fetch(url).then(function (r) { if (!r.ok) throw new Error(url + ' ' + r.status); return r.json(); });
  }
  function decodeLine(s) {
    var i = 0, x = 0, y = 0, out = [], b, sh, r;
    while (i < s.length) {
      sh = 0; r = 0;
      do { b = s.charCodeAt(i++) - 63; r |= (b & 31) << sh; sh += 5; } while (b >= 32);
      x += (r & 1) ? ~(r >> 1) : (r >> 1);
      sh = 0; r = 0;
      do { b = s.charCodeAt(i++) - 63; r |= (b & 31) << sh; sh += 5; } while (b >= 32);
      y += (r & 1) ? ~(r >> 1) : (r >> 1);
      out.push([x / 1e5, y / 1e5]);
    }
    return out;
  }
  function decode(s) {
    var out = decodeLine(s), a = out[0], z = out[out.length - 1];
    if (a && (a[0] !== z[0] || a[1] !== z[1])) out.push([a[0], a[1]]);
    return out;
  }
  function geomOf(polys) {
    var p = polys.map(function (rings) { return rings.map(decode); });
    return p.length === 1 ? { type: 'Polygon', coordinates: p[0] } : { type: 'MultiPolygon', coordinates: p };
  }
  function polysOf(geom) { return geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates; }
  function bboxOf(geom) {
    var w = 180, s = 90, e = -180, n = -90;
    polysOf(geom).forEach(function (p) { p[0].forEach(function (c) {
      if (c[0] < w) w = c[0]; if (c[0] > e) e = c[0]; if (c[1] < s) s = c[1]; if (c[1] > n) n = c[1];
    }); });
    return [w, s, e, n];
  }
  function areaOf(geom) {
    var a = 0;
    polysOf(geom).forEach(function (p) {
      var r = p[0];
      for (var i = 0, j = r.length - 1; i < r.length; j = i++) a += (r[j][0] - r[i][0]) * (r[j][1] + r[i][1]);
    });
    return Math.abs(a / 2);
  }
  function inRing(x, y, r) {
    var inside = false;
    for (var i = 0, j = r.length - 1; i < r.length; j = i++) {
      var xi = r[i][0], yi = r[i][1], xj = r[j][0], yj = r[j][1];
      if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) inside = !inside;
    }
    return inside;
  }
  function contains(geom, lon, lat) {
    return polysOf(geom).some(function (p) {
      if (!inRing(lon, lat, p[0])) return false;
      for (var k = 1; k < p.length; k++) if (inRing(lon, lat, p[k])) return false;
      return true;
    });
  }
  function setUrlQuery(q) {
    try { history.replaceState(null, '', location.pathname + (q ? '?q=' + encodeURIComponent(q) : '')); } catch (e) { /* ignore */ }
  }
  function linkFor(q) { return BASE + '?q=' + encodeURIComponent(q); }
  function copyText(text, btn) {
    var done = function () { var t = btn.textContent; btn.textContent = 'Copied'; setTimeout(function () { btn.textContent = t; }, 1600); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () { window.prompt('Copy this:', text); });
    } else { window.prompt('Copy this:', text); }
  }

  /* ------------------------------------------------------------ visit counting (GoatCounter)
     Each hit carries only: this page's path or an event name built from a county, city or ZIP name,
     the screen width and the referring site. Never the search text, an address, coordinates or the ?q= link. */
  var GC = { path: location.pathname.replace(/index\.html$/, '').replace(/\/+$/, '') || '/', once: {} };
  function gcLocal() {
    if (window.NACA_GC_ALLOW_LOCAL) return false;                     /* set only by the test scripts */
    return location.protocol === 'file:' ||
      /(^localhost$|\.localhost$|^127\.|^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^0\.0\.0\.0$|^\[::1\]$)/.test(location.hostname);
  }
  function gcSkipped() {
    if (gcLocal()) return true;
    try { return localStorage.getItem('skipgc') === 't'; } catch (e) { return false; }
  }
  function gcSend(d) {
    try {
      if (gcSkipped()) return;
      d.s = window.screen ? window.screen.width : '';
      if (navigator.webdriver) d.b = 153;                              /* GoatCounter's own bot flag */
      d.rnd = Math.random().toString(36).slice(2, 7);
      var url = CFG.statsUrl + '?' + Object.keys(d).filter(function (k) { return d[k] !== '' && d[k] != null; })
        .map(function (k) { return k + '=' + encodeURIComponent(d[k]); }).join('&');
      if (navigator.sendBeacon && navigator.sendBeacon(url)) return;
      new Image().src = url;
    } catch (e) { /* counting must never get in the way of the map */ }
  }
  function track(name, title, once) {
    if (once) { if (GC.once[name]) return; GC.once[name] = 1; }
    gcSend({ p: name, t: title || name, e: 'true' });
  }
  function slug(s) {
    s = String(s || '').toLowerCase();
    if (s.normalize) s = s.normalize('NFD').replace(/[̀-ͯ]/g, '');
    return s.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  }
  function gcPageview() {
    var r = '';
    try {
      if (document.referrer) {
        var u = new URL(document.referrer);
        if (u.origin !== location.origin) r = u.origin + u.pathname;   /* the referring site, never its query string */
      }
    } catch (e) { /* ignore */ }
    var send = function () { gcSend({ p: GC.path, t: 'NACA Tract Map', r: r }); };
    if (!('visibilityState' in document) || document.visibilityState === 'visible') { send(); return; }
    var f = function () {
      if (document.visibilityState !== 'visible') return;
      document.removeEventListener('visibilitychange', f);
      send();
    };
    document.addEventListener('visibilitychange', f);
  }
  function showVisits() {
    var els = document.querySelectorAll('[data-visits]');
    if (!els.length || !window.fetch || gcLocal()) return;
    fetch(CFG.counterUrl + encodeURIComponent(GC.path) + '.json').then(function (r) {
      if (!r.ok) throw new Error('counter ' + r.status);
      return r.json();
    }).then(function (d) {
      var n = String((d && (d.count || d.count_unique)) || '').trim(), num = parseInt(n.replace(/\D/g, ''), 10);
      if (!num) return;
      Array.prototype.forEach.call(els, function (el) { el.textContent = n + (num === 1 ? ' visit' : ' visits'); el.hidden = false; });
    }).catch(function () { /* counter switched off in GoatCounter or unreachable: stay hidden */ });
  }
  /* The site owner opens the page with #toggle-goatcounter to stop (or restart) counting his own visits. */
  function gcToggle() {
    if (location.hash !== '#toggle-goatcounter') return '';
    var off;
    try {
      off = localStorage.getItem('skipgc') !== 't';
      if (off) localStorage.setItem('skipgc', 't'); else localStorage.removeItem('skipgc');
    } catch (e) { return ''; }
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* ignore */ }
    return off ? 'off' : 'on';
  }
  var INPUT_TITLE = { typed: 'Search typed and submitted', link: 'Opened from a shared link', example: 'Example search tapped',
    'picked-address': 'Address picked from suggestions', 'picked-street': 'Street picked from suggestions',
    'picked-city': 'City picked from suggestions', 'picked-zip': 'ZIP code picked from suggestions' };
  var EV_TITLE = { 'search/address': 'Address search', 'search/geoid': 'Tract number search', 'search/coords': 'Coordinates search',
    'search/street': 'Street picked without a house number', 'search/approx': 'House number not matched, street location used',
    'search/osm-fallback': 'Census geocoder missed, OpenStreetMap location used' };
  function trackTract(t, ev) {
    if (!ev) return;
    var cn = META.counties[t.c].name;
    if (ev === 'tap') { track('map/tap-tract/' + slug(cn), 'Tract tapped on the map · ' + cn + ' County'); return; }
    if (ev === 'list') { track('tool/list-tract', 'Tract opened from a ZIP or city list'); return; }
    track(ev + '/' + slug(cn), (EV_TITLE[ev] || ev) + ' · ' + cn + ' County');
    track('band/' + slug(BANDS[t.b].label), 'Search result: ' + BANDS[t.b].label);
  }

  /* ------------------------------------------------------------ panel */
  function openPanel(node) {
    HOMES.cardFor = -1;
    var body = $('panel-body');
    body.replaceChildren(node);
    $('panel').hidden = false;
    document.body.classList.add('has-panel');
    $('panel').scrollTop = 0;
  }
  function closePanel() {
    $('panel').hidden = true;
    document.body.classList.remove('has-panel');
    setSelected(null); clearPin(); clearRadius(); clearZip(); selHome(-1);
    mainView = null; setUrlQuery('');
  }
  function busy(text) { openPanel(h('div', { class: 'busy' }, h('span', { class: 'spin', 'aria-hidden': 'true' }), text)); }
  function message(title, text, extra) {
    openPanel(h('div', { class: 'msg' }, h('h3', { text: title }), h('p', { text: text }), extra || null));
  }
  function pads() {
    var narrow = window.innerWidth < 700;
    var top = $('top').getBoundingClientRect().bottom + 12;
    if (narrow && !$('legend').classList.contains('closed')) top = Math.max(top, $('legend').getBoundingClientRect().bottom + 12);
    var p = { top: top, bottom: 40, left: 40, right: 60 };
    var panel = $('panel');
    if (!panel.hidden) {
      var r = panel.getBoundingClientRect();
      if (narrow) p.bottom = Math.max(40, window.innerHeight - r.top + 12);
      else p.left = r.right + 20;
    }
    if (!narrow && panel.hidden) p.left = 40;
    var maxV = Math.max(0, window.innerHeight - 120), maxH = Math.max(0, window.innerWidth - 80);
    if (p.top + p.bottom > maxV) { var k = maxV / (p.top + p.bottom); p.top *= k; p.bottom *= k; }
    if (p.left + p.right > maxH) { var k2 = maxH / (p.left + p.right); p.left *= k2; p.right *= k2; }
    return p;
  }
  function fitTo(b, maxZoom) {
    map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: pads(), maxZoom: maxZoom || 14, duration: 700 });
  }
  function flyTo(ll, zoom) {
    var p = pads();
    map.easeTo({ center: ll, zoom: zoom, offset: [(p.left - p.right) / 2, (p.top - p.bottom) / 2], duration: 700 });
  }
  function ensureVisible(ll) {
    var p = pads(), pt = map.project(ll);
    if (pt.x < p.left || pt.x > window.innerWidth - p.right || pt.y < p.top || pt.y > window.innerHeight - p.bottom) {
      flyTo(ll, map.getZoom());
    }
  }

  /* ------------------------------------------------------------ data */
  function buildOverview(rows) {
    rows.forEach(function (r) {
      overviewById.set(r[0], { p: r[1], b: r[2] });
      if (r[3].length) overviewFC.features.push({ type: 'Feature', properties: { id: r[0], b: r[2], c: r[0].slice(2, 5) }, geometry: geomOf(r[3]) });
    });
  }
  function ensureCounty(c) {
    if (loaded.has(c)) return Promise.resolve();
    if (pending.has(c)) return pending.get(c);
    var pr = fetchJSON('data/county/' + c + '.json').then(function (rows) {
      rows.forEach(function (r) {
        var geom = geomOf(r[7]);
        var t = { id: r[0], t: r[1], p: r[2], b: r[3], pl: r[4], m: r[5], c: c, lp: r[6], geom: geom, bbox: bboxOf(geom) };
        tractById.set(t.id, t);
        detailFC.features.push({ type: 'Feature', properties: { id: t.id, b: t.b }, geometry: geom });
        labelFC.features.push({ type: 'Feature', properties: { id: t.id, b: t.b, t: t.t, pc: fmtPct(t.p), k: -areaOf(geom) },
          geometry: { type: 'Point', coordinates: t.lp } });
      });
      loaded.add(c); pending.delete(c);
      refreshSoon();
    }, function (err) { pending.delete(c); throw err; });
    pending.set(c, pr);
    return pr;
  }
  var refreshQueued = false;
  function refreshSoon() {
    if (refreshQueued || !map) return;
    refreshQueued = true;
    requestAnimationFrame(function () {
      refreshQueued = false;
      if (!map.getSource('detail')) return;
      map.getSource('detail').setData(detailFC);
      map.getSource('labels').setData(labelFC);
      applyFilters();
    });
  }
  function countiesIn(w, s, e, n) {
    return Object.keys(META.counties).filter(function (c) {
      var b = META.counties[c].bbox;
      return b && b[0] <= e && b[2] >= w && b[1] <= n && b[3] >= s;
    });
  }
  function loadVisible() {
    if (!map || !META || map.getZoom() < CFG.detailZoom) return;
    var b = map.getBounds();
    countiesIn(b.getWest(), b.getSouth(), b.getEast(), b.getNorth()).forEach(function (c) { ensureCounty(c).catch(function () {}); });
  }
  function loadZips() { return ZIPS ? Promise.resolve(ZIPS) : fetchJSON('data/zips.json').then(function (z) { ZIPS = z; return z; }); }
  function loadPlaces() { return PLACES ? Promise.resolve(PLACES) : fetchJSON('data/places.json').then(function (p) { PLACES = p; return p; }); }

  /* ------------------------------------------------------------ map */
  function fallbackStyle() {
    fallback = true; FONT = ['OpenSansBold'];
    return {
      version: 8, glyphs: BASE + 'fonts/{fontstack}/{range}.pbf',
      sources: { osm: { type: 'raster', tiles: [CFG.osmTiles], tileSize: 256, maxzoom: 19,
        attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors' } },
      layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#f2efe9' } }, { id: 'osm', type: 'raster', source: 'osm' }]
    };
  }
  function loadStyle() {
    var ctl = window.AbortController ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctl) ctl.abort(); }, 9000);
    return fetch(CFG.styleUrl, ctl ? { signal: ctl.signal } : {}).then(function (r) {
      clearTimeout(timer);
      if (!r.ok) throw new Error('style ' + r.status);
      return r.json();
    }).catch(function () { clearTimeout(timer); return fallbackStyle(); });
  }
  function fillOpacity() {
    var k = fallback ? 0.8 : 1;
    var at = function (pri, std, nod) { return ['*', k, ['match', ['get', 'b'], 3, std, 0, nod, pri]]; };
    return ['interpolate', ['linear'], ['zoom'], 6, at(0.62, 0.45, 0.62), 11, at(0.46, 0.34, 0.5), 15, at(0.34, 0.25, 0.4), 17, at(0.26, 0.2, 0.32)];
  }
  function addLayers() {
    var layers = map.getStyle().layers;
    var firstRoad = (layers.find(function (l) { return /^(tunnel|bridge|road|highway|aeroway|railway)/.test(l.id); }) || {}).id;
    var firstSym = (layers.find(function (l) { return l.type === 'symbol'; }) || {}).id;
    var empty = { type: 'FeatureCollection', features: [] };
    map.addSource('over', { type: 'geojson', data: overviewFC, tolerance: 0.6 });
    map.addSource('detail', { type: 'geojson', data: detailFC, tolerance: 0.3 });
    map.addSource('labels', { type: 'geojson', data: labelFC });
    map.addSource('borders', { type: 'geojson', data: empty });
    map.addSource('clabels', { type: 'geojson', data: empty });
    map.addSource('zip', { type: 'geojson', data: empty });
    map.addSource('ring', { type: 'geojson', data: empty });

    var sel = ['==', ['get', 'id'], ''];
    map.addLayer({ id: 'over-fill', type: 'fill', source: 'over', paint: { 'fill-color': COLOR, 'fill-opacity': fillOpacity() } }, firstRoad);
    map.addLayer({ id: 'tract-fill', type: 'fill', source: 'detail', paint: { 'fill-color': COLOR, 'fill-opacity': fillOpacity() } }, firstRoad);
    map.addLayer({ id: 'sel-fill', type: 'fill', source: 'detail', filter: sel, paint: { 'fill-color': COLOR, 'fill-opacity': 0.28 } }, firstRoad);
    map.addLayer({ id: 'over-line', type: 'line', source: 'over', paint: {
      'line-color': '#2f3b46', 'line-width': ['interpolate', ['linear'], ['zoom'], 5, 0.15, 8, 0.4, 10, 0.7],
      'line-opacity': ['interpolate', ['linear'], ['zoom'], 5, 0.35, 9, 0.6] } }, firstSym);
    map.addLayer({ id: 'tract-line', type: 'line', source: 'detail', layout: { 'line-join': 'round' }, paint: {
      'line-color': '#2f3b46', 'line-width': ['interpolate', ['linear'], ['zoom'], 7, 0.3, 10, 0.7, 13, 1.3, 16, 2.2],
      'line-opacity': ['interpolate', ['linear'], ['zoom'], 7, 0.45, 11, 0.65, 14, 0.8] } }, firstSym);
    map.addLayer({ id: 'county-line', type: 'line', source: 'borders', layout: { 'line-join': 'round' }, paint: {
      'line-color': '#4b5563', 'line-width': ['interpolate', ['linear'], ['zoom'], 5, 0.7, 10, 1.4, 14, 2.2],
      'line-dasharray': [4, 2.5], 'line-opacity': 0.75 } }, firstSym);
    map.addLayer({ id: 'zip-halo', type: 'line', source: 'zip', paint: { 'line-color': '#ffffff', 'line-width': 5.5, 'line-opacity': 0.85 } }, firstSym);
    map.addLayer({ id: 'zip-line', type: 'line', source: 'zip', paint: { 'line-color': '#7c3aed', 'line-width': 2.6, 'line-dasharray': [2.2, 1.4] } }, firstSym);
    map.addLayer({ id: 'ring-halo', type: 'line', source: 'ring', paint: { 'line-color': '#ffffff', 'line-width': 5, 'line-opacity': 0.85 } }, firstSym);
    map.addLayer({ id: 'ring-line', type: 'line', source: 'ring', paint: { 'line-color': '#111827', 'line-width': 2.2, 'line-dasharray': [3, 2.2] } }, firstSym);
    map.addLayer({ id: 'sel-line', type: 'line', source: 'detail', filter: sel, layout: { 'line-join': 'round' },
      paint: { 'line-color': '#111827', 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 2.2, 14, 4] } }, firstSym);
    map.addLayer({ id: 'county-label', type: 'symbol', source: 'clabels', minzoom: 6.2, maxzoom: 10.5, layout: {
      'text-field': ['upcase', ['get', 'n']], 'text-font': FONT, 'text-size': ['interpolate', ['linear'], ['zoom'], 6.2, 9.5, 10, 12.5],
      'text-letter-spacing': 0.12, 'text-max-width': 8, 'text-padding': 6 },
      paint: { 'text-color': '#4b5563', 'text-halo-color': 'rgba(255,255,255,0.92)', 'text-halo-width': 1.6 } });
    map.addLayer({ id: 'ring-label', type: 'symbol', source: 'ring', layout: {
      'symbol-placement': 'line', 'symbol-spacing': 420, 'text-field': ['get', 'label'], 'text-font': FONT, 'text-size': 11,
      'text-letter-spacing': 0.12, 'text-offset': [0, -0.9], 'text-keep-upright': true },
      paint: { 'text-color': '#111827', 'text-halo-color': 'rgba(255,255,255,0.95)', 'text-halo-width': 1.6 } });
    map.addLayer({ id: 'tract-label', type: 'symbol', source: 'labels', minzoom: CFG.labelZoom, layout: {
      'text-field': ['format', ['get', 't'], {}, '\n', {}, ['get', 'pc'], { 'font-scale': 0.92 }],
      'text-font': FONT, 'text-size': ['interpolate', ['linear'], ['zoom'], CFG.labelZoom, 10.5, 14, 13, 17, 16],
      'text-line-height': 1.12, 'text-padding': 3, 'symbol-sort-key': ['get', 'k'] },
      paint: { 'text-color': INK, 'text-halo-color': 'rgba(255,255,255,0.96)', 'text-halo-width': 1.8 } });
    addHomeLayers();
    applyFilters();
  }
  function setF(id, f) { if (map && map.getLayer(id)) map.setFilter(id, f); }
  function applyFilters() {
    if (!map || !map.getLayer('over-fill')) return;
    var vis = ORDER.filter(function (b) { return visible[b]; });
    var band = ['in', ['get', 'b'], ['literal', vis]];
    var over = ['all', band, ['!', ['in', ['get', 'c'], ['literal', Array.from(loaded)]]]];
    setF('over-fill', over); setF('over-line', over);
    setF('tract-fill', band); setF('tract-line', band); setF('tract-label', band);
    var homes = ['any', ['==', ['get', 'b'], -1], band];          /* houses follow the legend colors; unmatched ones always show */
    setF('homes-pin', homes); setF('homes-price', homes);
  }
  function setSelected(id) {
    selectedId = id;
    if (!map) return;
    var f = ['==', ['get', 'id'], id || ''];
    setF('sel-line', f); setF('sel-fill', f);
  }
  function loadBorders() {
    fetchJSON('data/borders.json').then(function (d) {
      map.getSource('borders').setData({ type: 'FeatureCollection', features: d.lines.map(function (s) {
        return { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: decodeLine(s) } };
      }) });
      map.getSource('clabels').setData({ type: 'FeatureCollection', features: d.labels.map(function (l) {
        return { type: 'Feature', properties: { n: l[1] + ' County' }, geometry: { type: 'Point', coordinates: [l[2], l[3]] } };
      }) });
    }).catch(function () { /* borders are decoration only */ });
  }

  /* ------------------------------------------------------------ pin, ZIP outline, radius */
  var PIN_SVG = '<svg class="pin" viewBox="0 0 34 44" aria-hidden="true"><path d="M17 1.5C8.4 1.5 1.5 8.3 1.5 16.8 1.5 28.4 17 42.5 17 42.5S32.5 28.4 32.5 16.8C32.5 8.3 25.6 1.5 17 1.5Z" fill="#dc2626" stroke="#7f1d1d" stroke-width="2"/><circle cx="17" cy="16.5" r="5.6" fill="#fff"/></svg>';
  function placePin(ll) {
    clearPin();
    var el = h('div', { svg: PIN_SVG, 'aria-label': 'Searched location' });
    pinMarker = new maplibregl.Marker({ element: el, anchor: 'bottom' }).setLngLat(ll).addTo(map);
    pinLL = ll;
  }
  function clearPin() { if (pinMarker) pinMarker.remove(); pinMarker = null; pinLL = null; }
  function clearZip() { if (map && map.getSource('zip')) map.getSource('zip').setData({ type: 'FeatureCollection', features: [] }); }
  function drawZip(z) {
    var pre = z.slice(0, 3);
    var p = zipOutlines[pre] ? Promise.resolve(zipOutlines[pre]) : fetchJSON('data/zip/' + pre + '.json').then(function (d) { zipOutlines[pre] = d; return d; });
    return p.then(function (d) {
      if (!d[z]) return;
      map.getSource('zip').setData({ type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: geomOf(d[z]) }] });
    }).catch(function () {});
  }
  function ringCoords(c, mi) {
    var R = 6371008.8, d = mi * 1609.344 / R, lon0 = c[0] * Math.PI / 180, lat0 = c[1] * Math.PI / 180, out = [];
    for (var i = 0; i <= 192; i++) {
      var br = i / 192 * 2 * Math.PI;
      var lat = Math.asin(Math.sin(lat0) * Math.cos(d) + Math.cos(lat0) * Math.sin(d) * Math.cos(br));
      var lon = lon0 + Math.atan2(Math.sin(br) * Math.sin(d) * Math.cos(lat0), Math.cos(d) - Math.sin(lat0) * Math.sin(lat));
      out.push([lon * 180 / Math.PI, lat * 180 / Math.PI]);
    }
    return out;
  }
  function clearRadius() {
    radiusMi = 0;
    if (map && map.getSource('ring')) map.getSource('ring').setData({ type: 'FeatureCollection', features: [] });
  }
  function touchesCircle(t, c, rm) {
    var kx = 111320 * Math.cos(c[1] * Math.PI / 180), ky = 110574;
    var b = t.bbox, dx = rm / kx, dy = rm / ky;
    if (b[0] > c[0] + dx || b[2] < c[0] - dx || b[1] > c[1] + dy || b[3] < c[1] - dy) return false;
    if (contains(t.geom, c[0], c[1])) return true;
    var r2 = rm * rm;
    return polysOf(t.geom).some(function (p) {
      return p.some(function (ring) {
        for (var i = 1; i < ring.length; i++) {
          var x1 = (ring[i - 1][0] - c[0]) * kx, y1 = (ring[i - 1][1] - c[1]) * ky, x2 = (ring[i][0] - c[0]) * kx, y2 = (ring[i][1] - c[1]) * ky;
          var ex = x2 - x1, ey = y2 - y1, l2 = ex * ex + ey * ey, u = l2 ? -(x1 * ex + y1 * ey) / l2 : 0;
          u = u < 0 ? 0 : (u > 1 ? 1 : u);
          var px = x1 + u * ex, py = y1 + u * ey;
          if (px * px + py * py <= r2) return true;
        }
        return false;
      });
    });
  }
  function setRadius(mi, out) {
    radiusMi = mi;
    if (!mi || !pinLL) { clearRadius(); out.textContent = ''; return; }
    var ring = ringCoords(pinLL, mi), w = 180, s = 90, e = -180, n = -90;
    ring.forEach(function (p) { w = Math.min(w, p[0]); e = Math.max(e, p[0]); s = Math.min(s, p[1]); n = Math.max(n, p[1]); });
    map.getSource('ring').setData({ type: 'FeatureCollection', features: [{ type: 'Feature',
      properties: { label: mi + (mi === 1 ? ' MILE' : ' MILES') }, geometry: { type: 'LineString', coordinates: ring } }] });
    fitTo([w, s, e, n], 15);
    out.textContent = 'Counting tracts…';
    var center = pinLL, want = mi;
    Promise.all(countiesIn(w, s, e, n).map(ensureCounty)).then(function () {
      if (radiusMi !== want || pinLL !== center) return;
      var cnt = { 1: 0, 2: 0, 3: 0, 0: 0 }, total = 0, rm = mi * 1609.344;
      tractById.forEach(function (t) { if (touchesCircle(t, center, rm)) { cnt[t.b]++; total++; } });
      out.replaceChildren();
      add(out, [h('b', { text: total + ' tracts touch the ' + mi + '-mile radius' }), h('br'),
        ORDER.filter(function (b) { return cnt[b]; }).map(function (b, i) {
          return [i ? ' · ' : '', h('span', { class: 'dot', style: 'background:' + BANDS[b].color }), cnt[b] + ' ' + BANDS[b].label];
        })]);
      if (out.scrollIntoView) out.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }).catch(function () { out.textContent = 'Could not load the tracts for this radius.'; });
  }

  /* ------------------------------------------------------------ homes for sale
     data/listings.json is refreshed by a GitHub Action from RentCast (tools/20_fetch_listings.py).
     First tap on a house shows its summary; a second tap opens it on Zillow. */
  var HOMES = { rows: [], byTract: new Map(), loading: null, on: true, sel: -1, cardFor: -1, area: null, updated: '' };
  var HF = {};
  var HOME_SVG = '<svg viewBox="0 0 26 26" width="20" height="20" aria-hidden="true"><circle cx="13" cy="13" r="11.5" fill="#1f2937" stroke="#fff" stroke-width="2"/><path d="M13 6.2 19.6 12.6H17.6V19.4H8.4V12.6H6.4Z" fill="#fff"/><rect x="11.6" y="14.6" width="2.8" height="4.8" fill="#1f2937"/></svg>';
  function homeIcon(fill, size) {
    var r = (window.devicePixelRatio || 1) > 1 ? 2 : 1, s = size * r, k = size / 26, m = size / 2;
    var c = document.createElement('canvas'); c.width = c.height = s;
    var g = c.getContext('2d');
    g.scale(r, r);
    g.beginPath(); g.arc(m, m, m - 1.5, 0, Math.PI * 2); g.fillStyle = fill; g.fill();
    g.lineWidth = 2; g.strokeStyle = '#ffffff'; g.stroke();
    g.beginPath(); g.moveTo(m, 6.2 * k); g.lineTo(19.6 * k, 12.6 * k); g.lineTo(17.6 * k, 12.6 * k); g.lineTo(17.6 * k, 19.4 * k);
    g.lineTo(8.4 * k, 19.4 * k); g.lineTo(8.4 * k, 12.6 * k); g.lineTo(6.4 * k, 12.6 * k); g.closePath(); g.fillStyle = '#ffffff'; g.fill();
    g.fillStyle = fill; g.fillRect(11.6 * k, 14.6 * k, 2.8 * k, 4.8 * k);
    return { img: g.getImageData(0, 0, s, s), pixelRatio: r };
  }
  function addHomeLayers() {
    var a = homeIcon('#1f2937', 26), b = homeIcon('#dc2626', 34);
    map.addImage('home', a.img, { pixelRatio: a.pixelRatio });
    map.addImage('home-sel', b.img, { pixelRatio: b.pixelRatio });
    map.addSource('homes', { type: 'geojson', data: homesFC() });
    map.addLayer({ id: 'homes-pin', type: 'symbol', source: 'homes', minzoom: CFG.homesZoom, layout: {
      'icon-image': 'home', 'icon-size': ['interpolate', ['linear'], ['zoom'], CFG.homesZoom, 0.8, 15, 1],
      'icon-allow-overlap': true, 'icon-ignore-placement': true } });
    map.addLayer({ id: 'homes-price', type: 'symbol', source: 'homes', minzoom: CFG.homesPriceZoom, layout: {
      'text-field': ['get', 'pl'], 'text-font': FONT, 'text-size': 11, 'text-anchor': 'top', 'text-offset': [0, 1.15], 'text-padding': 1 },
      paint: { 'text-color': '#111827', 'text-halo-color': 'rgba(255,255,255,0.95)', 'text-halo-width': 1.6 } });
    map.addLayer({ id: 'homes-sel', type: 'symbol', source: 'homes', filter: ['==', ['get', 'i'], -1], layout: {
      'icon-image': 'home-sel', 'icon-allow-overlap': true, 'icon-ignore-placement': true } });
    homesVisibility();
  }
  function priceLabel(p) {
    if (p >= 1e6) return '$' + (p / 1e6).toFixed(p >= 1e7 ? 0 : 2).replace(/\.?0+$/, '') + 'M';
    return '$' + Math.round(p / 1000) + 'K';
  }
  function homesFC() {
    return { type: 'FeatureCollection', features: HOMES.rows.map(function (r, i) {
      var b = r[HF.band];
      return { type: 'Feature', properties: { i: i, b: b == null ? -1 : b, pl: priceLabel(r[HF.price]) },
        geometry: { type: 'Point', coordinates: [r[HF.lon], r[HF.lat]] } };
    }) };
  }
  function loadHomes() {
    if (HOMES.loading) return HOMES.loading;
    HOMES.loading = fetch('data/listings.json', { cache: 'no-cache' }).then(function (r) {
      if (!r.ok) return null;                                  /* not published yet (404) or unavailable */
      return r.json();
    }).then(function (d) {
      if (!d || !Array.isArray(d.rows) || !Array.isArray(d.fields)) return HOMES;
      HF = {}; d.fields.forEach(function (f, i) { HF[f] = i; });
      HOMES.rows = d.rows; HOMES.area = d.area || null; HOMES.updated = d.updated || '';
      HOMES.byTract = new Map();
      d.rows.forEach(function (r, i) {
        var t = r[HF.tract];
        if (!t) return;
        if (!HOMES.byTract.has(t)) HOMES.byTract.set(t, []);
        HOMES.byTract.get(t).push(i);
      });
      if (map && map.getSource('homes')) map.getSource('homes').setData(homesFC());
      var row = $('lg-homes');
      if (row && HOMES.rows.length) {
        row.hidden = false;
        $('lg-homes-sub').textContent = HOMES.rows.length + ' around Concord and Clayton';
      }
      return HOMES;
    }).catch(function () { return HOMES; });
    return HOMES.loading;
  }
  function homesVisibility() {
    if (!map) return;
    ['homes-pin', 'homes-price', 'homes-sel'].forEach(function (id) {
      if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', HOMES.on ? 'visible' : 'none');
    });
  }
  function selHome(i) { HOMES.sel = i; if (map) setF('homes-sel', ['==', ['get', 'i'], i]); }
  function homeAt(pt) {
    if (!HOMES.on || !map.getLayer('homes-pin') || map.getZoom() < CFG.homesZoom) return -1;
    var pad = 14, fs = map.queryRenderedFeatures([[pt.x - pad, pt.y - pad], [pt.x + pad, pt.y + pad]], { layers: ['homes-sel', 'homes-pin'] });
    var best = -1, bd = Infinity;
    fs.forEach(function (f) {
      var p = map.project(f.geometry.coordinates), d = (p.x - pt.x) * (p.x - pt.x) + (p.y - pt.y) * (p.y - pt.y);
      if (d < bd) { bd = d; best = f.properties.i; }
    });
    return best;
  }
  function zillowUrl(addr) {
    return 'https://www.zillow.com/homes/' + encodeURIComponent(addr.replace(/[#,]/g, ' ').trim().replace(/\s+/g, '-')) + '_rb/';
  }
  function redfinUrl(addr) { return 'https://www.google.com/search?q=' + encodeURIComponent('site:redfin.com ' + addr); }
  function fmtDate(iso) {
    var d = new Date(String(iso).slice(0, 10) + 'T00:00:00Z');
    return isNaN(d) ? '' : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  }
  function homeFacts(r) {
    var f = function (k) { return r[HF[k]]; };
    return [f('beds') != null ? f('beds') + ' bd' : null, f('baths') != null ? f('baths') + ' ba' : null,
      f('sqft') ? Number(f('sqft')).toLocaleString('en-US') + ' sq ft' : null].filter(Boolean).join(' · ');
  }
  function tapHome(i, back) {
    if (HOMES.sel === i && HOMES.cardFor === i) {             /* second tap on the same house */
      track('homes/second-tap', 'Home opened on Zillow with a second tap');
      window.open(zillowUrl(HOMES.rows[i][HF.address]), '_blank', 'noopener');
      return;
    }
    showHome(i, { back: back });
  }
  function showHome(i, o) {
    o = o || {};
    var r = HOMES.rows[i];
    if (!r) return;
    var f = function (k) { return r[HF[k]]; };
    var b = f('band'), addr = f('address'), ll = [f('lon'), f('lat')];
    var tractBtn = f('tract')
      ? h('button', { class: 'home-tract', type: 'button', onclick: function () {
          showTract(f('tract'), { click: ll, eyebrow: 'Census tract of this home', back: { label: 'Back to the home', fn: function () { showHome(i, o); } } });
        } }, b != null ? chip(b) : null, h('span', { text: 'Tract ' + tractName(f('tract')) + (f('pct') != null ? ' · ' + fmtPct(f('pct')) : '') + ' ›' }))
      : h('p', { class: 'note', text: 'Census tract not matched. Check the address in the FFIEC geocoder.' });
    var node = h('div', { class: 'home' },
      o.back ? h('button', { class: 'back', type: 'button', onclick: o.back.fn }, '← ' + o.back.label) : null,
      h('div', { class: 'eyebrow', text: 'For sale · ' + [f('type') || 'Home', f('kind')].filter(Boolean).join(' · ') }),
      h('div', { class: 'home-price', text: money(f('price')) }),
      h('div', { class: 'home-facts', text: homeFacts(r) }),
      h('div', { class: 'home-addr', text: addr }),
      tractBtn,
      h('dl', { class: 'facts' },
        f('year') ? [h('dt', { text: 'Year built' }), h('dd', { text: String(f('year')) })] : null,
        f('lot') ? [h('dt', { text: 'Lot' }), h('dd', { text: Number(f('lot')).toLocaleString('en-US') + ' sq ft' })] : null,
        f('hoa') ? [h('dt', { text: 'HOA' }), h('dd', { text: money(f('hoa')) + ' a month' })] : null,
        f('listed') ? [h('dt', { text: 'Listed' }), h('dd', { text: fmtDate(f('listed')) + (f('dom') != null ? ' (' + f('dom') + ' days on market)' : '') })] : null,
        f('office') ? [h('dt', { text: 'Listed by' }), h('dd', { text: f('office') })] : null),
      h('div', { class: 'actions' },
        h('a', { class: 'btn-main', href: zillowUrl(addr), target: '_blank', rel: 'noopener', text: 'Open on Zillow ↗' }),
        h('a', { href: redfinUrl(addr), target: '_blank', rel: 'noopener', text: 'Find on Redfin ↗' })),
      h('p', { class: 'note', text: 'Tap the house again to open it on Zillow. Listing details come from RentCast' +
        (HOMES.updated ? ', updated ' + fmtDate(HOMES.updated) : '') + ', and can be a day or two behind. Confirm with the listing agent.' }));
    selHome(i);
    openPanel(node);
    HOMES.cardFor = i;
    if (o.fly) flyTo(ll, Math.max(map.getZoom(), 15.2)); else ensureVisible(ll);
    track('homes/open', 'Home for sale opened');
  }
  function inHomesArea(t) {
    var a = HOMES.area;
    if (!a || !a.center || !t.lp) return false;
    var kx = 69.17 * Math.cos(a.center[1] * Math.PI / 180), dx = (t.lp[0] - a.center[0]) * kx, dy = (t.lp[1] - a.center[1]) * 69.05;
    return Math.sqrt(dx * dx + dy * dy) <= (a.radius_mi || 0) + 0.5;
  }
  function fillHomes(box, t, reopen) {
    loadHomes().then(function () {
      if (!box.isConnected || !HOMES.rows.length || !inHomesArea(t)) return;
      var ids = (HOMES.byTract.get(t.id) || []).slice().sort(function (a, b) { return HOMES.rows[a][HF.price] - HOMES.rows[b][HF.price]; });
      var back = { label: 'Back to tract ' + t.t, fn: reopen };
      box.replaceChildren(h('div', { class: 'homes' },
        h('div', { class: 'homes-h' }, h('span', { svg: HOME_SVG }), ids.length ? 'Homes for sale in this tract (' + ids.length + ')' : 'Homes for sale in this tract'),
        ids.length ? ids.slice(0, 8).map(function (i) {
          var r = HOMES.rows[i];
          return h('button', { class: 'home-row', type: 'button', onclick: function () {
            track('homes/from-tract', 'Home opened from a tract card');
            showHome(i, { fly: true, back: back });
          } }, h('b', { text: priceLabel(r[HF.price]) }), h('span', { text: homeFacts(r) }), h('small', { text: r[HF.address].split(',')[0] }));
        }) : h('p', { class: 'note', text: 'No homes for sale are listed in this tract right now.' }),
        ids.length > 8 ? h('p', { class: 'note', text: 'Zoom in to see all ' + ids.length + ' on the map.' }) : null));
    });
  }

  /* ------------------------------------------------------------ views */
  function chip(b) {
    return h('span', { class: 'chip', style: 'background:' + BANDS[b].ink }, h('i'), BANDS[b].label);
  }
  function tractCard(t, o) {
    o = o || {};
    var B = BANDS[t.b], msa = META.msas[t.m] || null, county = META.counties[t.c].name + ' County';
    var gidCopy = h('button', { class: 'copy', type: 'button', text: 'Copy' });
    gidCopy.addEventListener('click', function () { copyText(t.id, gidCopy); track('tool/copy-geoid', 'Tract number copied'); });
    var shareBtn = h('button', { type: 'button', text: 'Copy link' });
    shareBtn.addEventListener('click', function () { copyText(linkFor(o.query || t.id), shareBtn); track('tool/copy-link', 'Share link copied'); });
    var homesBox = h('div', { class: 'homes-box' });
    var node = h('div', null,
      o.back ? h('button', { class: 'back', type: 'button', onclick: o.back.fn }, '← ' + o.back.label) : null,
      o.address ? h('div', { class: 'addr' },
        h('span', { svg: '<svg viewBox="0 0 24 24" width="18" height="18"><path d="M12 2C7.6 2 4 5.5 4 9.9 4 15.8 12 22 12 22s8-6.2 8-12.1C20 5.5 16.4 2 12 2Z" fill="#dc2626"/><circle cx="12" cy="9.8" r="3" fill="#fff"/></svg>' }),
        h('div', null, o.address, h('small', { text: o.addressNote || 'Located by the U.S. Census Bureau geocoder' }))) : (o.eyebrow ? h('div', { class: 'eyebrow', text: o.eyebrow }) : null),
      chip(t.b),
      h('h2', { class: 'tt', text: 'Census tract ' + t.t }),
      h('div', { class: 'where', text: t.pl + ' · ' + county }),
      h('div', { class: 'pct' }, h('b', { style: 'color:' + B.ink, text: t.p == null ? 'No data' : fmtPct(t.p) }),
        h('span', { text: t.p == null ? 'FFIEC tract income figure' : 'tract income vs. area median' })),
      h('p', { class: 'meaning', text: B.meaning }),
      h('dl', { class: 'facts' },
        h('dt', { text: 'Metro area' }), h('dd', { text: msa ? msa.name : '—' }),
        msa && msa.mfi ? [h('dt', { text: 'Area median' }), h('dd', { text: money(msa.mfi) + ' family income (FFIEC 2026 estimate)' })] : null,
        h('dt', { text: 'GEOID' }), h('dd', null, t.id, gidCopy)),
      homesBox,
      o.radius ? radiusBlock() : null,
      h('div', { class: 'actions' }, shareBtn,
        h('a', { href: CFG.ffiecUrl, target: '_blank', rel: 'noopener', text: 'FFIEC geocoder ↗' }),
        h('a', { href: CFG.nacaUrl, target: '_blank', rel: 'noopener', text: 'NACA area rules ↗' })),
      h('p', { class: 'note', text: 'Unofficial. Confirm the tract in the FFIEC geocoder and with your NACA counselor before signing a purchase contract.' }));
    fillHomes(homesBox, t, function () { setSelected(t.id); openPanel(node); });
    return node;
  }
  function radiusBlock() {
    var out = h('div', { class: 'rsum' });
    var seg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Radius around this address' });
    [0, 1, 3, 6, 10].forEach(function (mi) {
      var b = h('button', { type: 'button', 'aria-pressed': String(mi === radiusMi), text: mi ? mi + ' mi' : 'Off' });
      b.addEventListener('click', function () {
        Array.prototype.forEach.call(seg.children, function (x) { x.setAttribute('aria-pressed', String(x === b)); });
        setRadius(mi, out);
        if (mi) track('tool/radius-' + mi + 'mi', 'Radius ' + mi + (mi === 1 ? ' mile' : ' miles'));
      });
      seg.appendChild(b);
    });
    return h('div', { class: 'radius' }, h('div', { class: 'lbl', text: 'Show a radius around this address' }), seg, out);
  }

  function showTract(id, o) {
    o = o || {};
    var c = id.slice(2, 5);
    if (!META.counties[c]) { message('Outside coverage', 'Census tract ' + id + ' is not in this map’s 48 counties.'); return Promise.resolve(); }
    return ensureCounty(c).then(function () {
      var t = tractById.get(id);
      if (!t) { message('No land area', 'Census tract ' + tractName(id) + ' is water only, so it is not drawn.'); return; }
      setSelected(id);
      var node = tractCard(t, o);
      openPanel(node);
      trackTract(t, o.ev);
      if (o.address) mainView = { label: 'Back to the address', show: function () { setSelected(id); openPanel(node); } };
      if (o.point) flyTo(o.point, Math.max(map.getZoom(), 14.2));
      else if (o.fit) fitTo(t.bbox, 14.5);
      else if (o.click) ensureVisible(o.click);
    });
  }

  function showList(o) {
    var items = o.items.map(function (x) {
      var v = overviewById.get(x[0]) || { p: null, b: 0 };
      return { id: x[0], share: x[1], p: v.p, b: v.b };
    }).filter(function (x) { return overviewById.has(x.id); });
    var sum = { 1: 0, 2: 0, 3: 0, 0: 0 }, cnt = { 1: 0, 2: 0, 3: 0, 0: 0 }, tot = 0;
    items.forEach(function (x) { sum[x.b] += x.share; cnt[x.b]++; tot += x.share; });
    items.sort(function (a, b) { return ORDER.indexOf(a.b) - ORDER.indexOf(b.b) || b.share - a.share; });
    var bar = h('div', { class: 'sumbar', role: 'img', 'aria-label': 'Share of the area in each category' },
      ORDER.filter(function (b) { return sum[b] > 0; }).map(function (b) {
        return h('span', { style: 'width:' + (100 * sum[b] / (tot || 1)).toFixed(2) + '%;background:' + BANDS[b].color });
      }));
    var leg = h('div', { class: 'sumleg' }, ORDER.filter(function (b) { return cnt[b]; }).map(function (b) {
      return h('span', null, h('span', { class: 'dot', style: 'background:' + BANDS[b].color }),
        BANDS[b].label + ': ' + Math.round(100 * sum[b] / (tot || 1)) + '% (' + cnt[b] + ')');
    }));
    var rows = h('div', { class: 'rows' });
    var lastB = null;
    items.forEach(function (x) {
      if (x.b !== lastB) { rows.appendChild(h('div', { class: 'grp', text: BANDS[x.b].label + ' — ' + BANDS[x.b].short })); lastB = x.b; }
      var r = h('button', { class: 'row', type: 'button' },
        h('span', { class: 'sw', style: '--c:' + BANDS[x.b].color }),
        h('span', { class: 'tn' }, 'Tract ' + tractName(x.id), h('small', { text: META.counties[x.id.slice(2, 5)] ? META.counties[x.id.slice(2, 5)].name + ' County' : '' })),
        h('span', { class: 'pv', style: 'color:' + BANDS[x.b].ink, text: fmtPct(x.p) }),
        h('span', { class: 'sh', text: fmtShare(x.share) + ' ' + o.unit }));
      r.addEventListener('click', function () {
        showTract(x.id, { fit: true, query: o.query, ev: 'list', back: { label: 'Back to ' + o.title, fn: function () { render(false); } } });
      });
      rows.appendChild(r);
    });
    var shareBtn = h('button', { type: 'button', text: 'Copy link' });
    shareBtn.addEventListener('click', function () { copyText(linkFor(o.query), shareBtn); track('tool/copy-link', 'Share link copied'); });
    var node = h('div', null,
      h('div', { class: 'eyebrow', text: o.kind }),
      h('div', { class: 'lh', text: o.title }),
      h('div', { class: 'lsub', text: o.note }),
      bar, leg, rows,
      h('div', { class: 'actions' }, shareBtn),
      h('p', { class: 'note', text: 'Percentages after each tract show how much of the ' + o.unitLong + ' it covers. Tap a tract for details.' }));
    function render(refit) { setSelected(null); openPanel(node); if (refit && o.bbox) requestAnimationFrame(function () { fitTo(o.bbox, o.maxZoom || 13.5); }); }
    mainView = { label: 'Back to ' + o.title, show: function () { render(false); } };
    render(true);
  }

  /* ------------------------------------------------------------ search */
  var JS_N = 0;
  function geocode(address) {
    return new Promise(function (resolve, reject) {
      var cb = '__nacaGeo' + (++JS_N) + '_' + Date.now();
      var s = document.createElement('script');
      var finished = false;
      function done(fn, v) {
        if (finished) return; finished = true;
        clearTimeout(timer); window[cb] = function () {}; s.remove(); fn(v);
      }
      var timer = setTimeout(function () { done(reject, new Error('timeout')); }, 15000);
      window[cb] = function (data) { done(resolve, data); };
      s.onerror = function () { done(reject, new Error('network')); };
      s.src = CFG.geocoder + '?address=' + encodeURIComponent(address) + '&benchmark=Public_AR_Current&vintage=Current_Current' +
        '&layers=' + encodeURIComponent('Census Tracts') + '&format=jsonp&callback=' + cb;
      document.head.appendChild(s);
    });
  }
  function normName(s) {
    return s.toLowerCase().replace(/\./g, '').replace(/,?\s*(ca|calif|california)$/, '').replace(/^city of\s+/, '')
      .replace(/^saint\s+/, 'st ').replace(/\s+/g, ' ').trim();
  }
  function rankPlace(a, b) {
    var k = function (p) { return p[1] === 'cdp' ? 1 : 0; };
    var ar = function (p) { return (p[5][2] - p[5][0]) * (p[5][3] - p[5][1]); };
    return k(a) - k(b) || ar(b) - ar(a);
  }
  function parseLatLon(q) {
    var m = q.match(/^\s*(-?\d{1,2}\.\d+)\s*[, ]\s*(-?\d{1,3}\.\d+)\s*$/);
    if (!m) return null;
    var lat = parseFloat(m[1]), lon = parseFloat(m[2]);
    if (lat < 0 && lon > 0) { var t = lat; lat = lon; lon = t; }
    return (lat > 30 && lat < 45 && lon < -110 && lon > -130) ? [lon, lat] : null;
  }

  /* hint (from the address picker): { place } | { ll, label, street } | { ll, label, approx }
     src: how the search started, for the visit stats (typed, link, example, picked-...) */
  function search(raw, hint, src) {
    var q = (raw || '').trim().replace(/\s+/g, ' ');
    if (!q) return;
    clearTimeout(SUG.timer);
    hideSug();
    SUG.seq++;
    $('q').value = q;
    $('q').blur();
    setUrlQuery(q);
    src = INPUT_TITLE[src] ? src : 'typed';
    track('input/' + src, INPUT_TITLE[src]);
    clearPin(); clearRadius(); clearZip(); setSelected(null); mainView = null;
    ready.then(function () { return route(q, hint); }).catch(function (e) {
      if (window.console) console.error(e);
      message('Something went wrong', 'Please try again. If it keeps happening, search by ZIP code.');
    });
  }
  function route(q, hint) {
    if (hint && hint.place) return showPlace(hint.place, q, []);
    if (hint && hint.street) return searchPoint(hint.ll, q, { label: hint.label, note: 'Street location from OpenStreetMap. Add a house number for the exact tract.', ev: 'search/street' });
    if (/^\d{5}(-\d{4})?$/.test(q)) return searchZip(q.slice(0, 5));
    var g = q.replace(/\s/g, '');
    if (/^\d{11}$/.test(g)) return showTract(g, { fit: true, query: g, ev: 'search/geoid' });
    var ll = parseLatLon(q);
    if (ll) return searchPoint(ll, q, { ev: 'search/coords' });
    if (!/\d/.test(q)) return searchPlace(q);
    return searchAddress(q, hint);
  }
  function searchZip(z) {
    busy('Finding ZIP ' + z + '…');
    return loadZips().then(function (Z) {
      var info = Z[z];
      if (!info) {
        var n = parseInt(z, 10);
        var why = (n >= 90000 && n <= 93599) ? 'That ZIP code is in Southern California, outside this map.' : 'That ZIP code is not in the 48 Northern and Central California counties this map covers.';
        track('search/zip-outside/' + z, 'ZIP outside the map · ' + z);
        return message('ZIP ' + z + ' not found', why);
      }
      track('search/zip/' + z, 'ZIP search · ' + z);
      drawZip(z);
      showList({ kind: 'ZIP code area', title: 'ZIP ' + z, query: z, items: info.t, bbox: info.b, unit: 'of ZIP', unitLong: 'ZIP area',
        note: 'Approximate ZIP area (Census ZIP Code Tabulation Area).' + (info.cov < 0.98 ? ' Part of this ZIP lies outside the map’s counties.' : '') });
    });
  }
  function searchPlace(q) {
    busy('Finding ' + q + '…');
    return loadPlaces().then(function (P) {
      var n = normName(q);
      var hits = P.filter(function (p) { return normName(p[0]) === n; }).sort(rankPlace);
      if (hits.length) return showPlace(hits[0], q, hits.slice(1));
      var sugg = n.length >= 2 ? P.filter(function (p) { return normName(p[0]).indexOf(n) === 0; }).sort(rankPlace).slice(0, 8) : [];
      if (!sugg.length && n.length >= 4) sugg = P.filter(function (p) { return normName(p[0]).indexOf(n) > 0; }).sort(rankPlace).slice(0, 6);
      if (sugg.length) {
        track('search/did-you-mean', 'City name not exact, choices shown');
        return message('Did you mean…', 'No city or community is named exactly “' + q + '”. Choose one:',
          h('div', { class: 'examples' }, sugg.map(function (p) {
            return h('button', { type: 'button', onclick: function () { $('q').value = p[0]; setUrlQuery(p[0]); showPlace(p, p[0], []); } },
              p[0] + ', ' + p[2] + ' County');
          })));
      }
      track('search/not-found/city', 'City or community not found');
      return message('Not found', 'No city or community named “' + q + '” is in this map. Try a ZIP code or a full street address, such as 1950 Parkside Dr, Concord, CA.');
    });
  }
  function showPlace(p, q, others) {
    var kind = p[1] === 'cdp' ? 'Community (unincorporated)' : (p[1] === 'town' ? 'Town' : 'City');
    track('search/city/' + slug(p[2]) + '/' + slug(p[0]), 'City search · ' + p[0] + ', ' + p[2] + ' County');
    showList({ kind: kind + ' · ' + p[2] + ' County', title: p[0], query: q || p[0], items: p[6], bbox: p[5], unit: 'of area', unitLong: 'place',
      note: 'Census tracts that overlap ' + p[0] + '.' + (others && others.length ? ' Also named ' + p[0] + ': ' + others.map(function (x) { return x[2] + ' County'; }).join(', ') + '.' : '') });
  }
  function searchPoint(ll, q, o) {
    o = o || {};
    busy('Finding the census tract…');
    placePin(ll);
    var cs = countiesIn(ll[0], ll[1], ll[0], ll[1]);
    return Promise.all(cs.map(ensureCounty)).then(function () {
      var hit = null;
      tractById.forEach(function (t) {
        if (!hit && t.bbox[0] <= ll[0] && t.bbox[2] >= ll[0] && t.bbox[1] <= ll[1] && t.bbox[3] >= ll[1] && contains(t.geom, ll[0], ll[1])) hit = t;
      });
      if (!hit) {
        flyTo(ll, 12);
        track('search/no-tract', 'Point outside the map or on water');
        return message('No tract here', 'That point is outside the map’s counties or on water.');
      }
      return showTract(hit.id, { address: o.label || (ll[1].toFixed(5) + ', ' + ll[0].toFixed(5)), addressNote: o.note || 'Coordinates you entered',
        point: ll, radius: true, query: q, ev: o.ev });
    });
  }
  function fallbackToPoint(q, hint) {
    return searchPoint(hint.ll, q, { label: hint.label, ev: hint.approx ? 'search/approx' : 'search/osm-fallback', note: hint.approx
      ? 'Approximate: the Census Bureau could not match this house number, so the map used the street location from OpenStreetMap.'
      : 'Located with OpenStreetMap data because the Census Bureau geocoder returned no match. Confirm in the FFIEC geocoder.' });
  }
  function searchAddress(q, hint) {
    busy('Looking up the address…');
    return geocode(q).then(function (data) {
      var m = (data && data.result && data.result.addressMatches) || [];
      if (!m.length) {
        if (hint && hint.ll) return fallbackToPoint(q, hint);
        track('search/not-found/address', 'Address not matched by the Census geocoder');
        return message('Address not found', 'The U.S. Census Bureau could not match “' + q + '”. Add the city and ZIP code, check the spelling, or search by ZIP code.');
      }
      var a = m[0], ll = [a.coordinates.x, a.coordinates.y];
      var tr = ((a.geographies || {})['Census Tracts'] || [])[0];
      var gid = tr && tr.GEOID;
      placePin(ll);
      if (!gid || gid.slice(0, 2) !== '06' || !META.counties[gid.slice(2, 5)]) {
        flyTo(ll, 11);
        track('search/outside/address', 'Address outside the map');
        return message('Outside coverage', a.matchedAddress + ' is outside this map, which covers 48 counties of Northern and Central California.');
      }
      return showTract(gid, { address: a.matchedAddress, point: ll, radius: true, query: q, ev: 'search/address' });
    }, function () {
      track('error/census-geocoder', 'Census geocoder did not answer', true);
      if (hint && hint.ll) return fallbackToPoint(q, hint);
      message('Address service unavailable', 'The U.S. Census Bureau address service did not answer. Please try again in a moment, or search by ZIP code.');
    });
  }

  /* ------------------------------------------------------------ address picker (type-ahead) */
  var SUG = { items: [], index: -1, timer: null, ctl: null, seq: 0, cache: new Map(), noLayer: false };
  var SUG_ICON = {
    addr: '<svg viewBox="0 0 24 24" width="20" height="20"><path d="M12 2C7.6 2 4 5.5 4 9.9 4 15.8 12 22 12 22s8-6.2 8-12.1C20 5.5 16.4 2 12 2Z" fill="#dc2626"/><circle cx="12" cy="9.8" r="3" fill="#fff"/></svg>',
    street: '<svg viewBox="0 0 24 24" width="20" height="20"><path d="M8.5 3 5 21M15.5 3 19 21" stroke="#6b7280" stroke-width="2" fill="none" stroke-linecap="round"/><path d="M12 4v3M12 10.5v3M12 17v3" stroke="#6b7280" stroke-width="2" stroke-linecap="round"/></svg>',
    place: '<svg viewBox="0 0 24 24" width="20" height="20"><path d="M3 21h18M5 21V10l5-3v14M10 21V4l9 4v13" stroke="#16a34a" stroke-width="2" fill="none" stroke-linejoin="round"/></svg>',
    zip: '<svg viewBox="0 0 24 24" width="20" height="20"><rect x="3" y="6" width="18" height="12" rx="2" stroke="#7c3aed" stroke-width="2" fill="none"/><path d="M7 10h4M7 14h7" stroke="#7c3aed" stroke-width="2" stroke-linecap="round"/></svg>'
  };
  function hideSug() {
    var b = $('sug');
    if (!b) return;
    b.hidden = true; SUG.index = -1;
    $('q').setAttribute('aria-expanded', 'false');
    $('q').removeAttribute('aria-activedescendant');
  }
  function renderSug(items, loading) {
    var b = $('sug');
    SUG.items = items; SUG.index = -1;
    b.replaceChildren();
    items.forEach(function (it, i) {
      var li = h('li', { id: 'sug-' + i, role: 'option', class: 'sug-item', 'aria-selected': 'false' },
        h('span', { class: 'sug-ic', svg: SUG_ICON[it.kind] }),
        h('span', { class: 'sug-tx' }, h('b', { text: it.label }), it.sub ? h('small', { text: it.sub }) : null));
      li.addEventListener('mousedown', function (e) { e.preventDefault(); });
      li.addEventListener('click', function () { pickSug(it); });
      b.appendChild(li);
    });
    if (loading) b.appendChild(h('li', { class: 'sug-note', role: 'presentation' }, h('span', { class: 'spin sm', 'aria-hidden': 'true' }), 'Looking up addresses…'));
    else if (!items.length) b.appendChild(h('li', { class: 'sug-note', role: 'presentation', text: 'No suggestions. Press Search to look up what you typed.' }));
    if (items.some(function (it) { return it.kind === 'addr' || it.kind === 'street'; })) {
      b.appendChild(h('li', { class: 'sug-foot', role: 'presentation', text: 'Address suggestions: Photon by Komoot · © OpenStreetMap contributors' }));
    }
    b.hidden = false;
    $('q').setAttribute('aria-expanded', 'true');
  }
  function moveSug(d) {
    var n = SUG.items.length, b = $('sug');
    if (!n || b.hidden) return;
    var i = SUG.index + d;
    if (i >= n) i = -1; else if (i < -1) i = n - 1;
    SUG.index = i;
    Array.prototype.forEach.call(b.querySelectorAll('.sug-item'), function (li, k) { li.setAttribute('aria-selected', String(k === i)); });
    if (i >= 0) {
      $('q').setAttribute('aria-activedescendant', 'sug-' + i);
      var el = $('sug-' + i); if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
    } else $('q').removeAttribute('aria-activedescendant');
  }
  function localSug(v) {
    var out = [];
    if (/^\d{3,5}$/.test(v) && ZIPS) {
      Object.keys(ZIPS).filter(function (z) { return z.indexOf(v) === 0; }).sort().slice(0, 6).forEach(function (z) {
        var t = ZIPS[z].t[0], c = t && META && META.counties[t[0].slice(2, 5)];
        out.push({ kind: 'zip', label: 'ZIP ' + z, sub: 'ZIP code area' + (c ? ' · ' + c.name + ' County' : ''), zip: z });
      });
    } else if (!/\d/.test(v) && PLACES) {
      var n = normName(v);
      if (n.length < 2) return out;
      var starts = function (p) { var m = normName(p[0]); return m.indexOf(n) === 0 ? 0 : (m.indexOf(' ' + n) > 0 ? 1 : 2); };
      PLACES.filter(function (p) { return starts(p) < 2; })
        .sort(function (a, b) { return starts(a) - starts(b) || rankPlace(a, b); })
        .slice(0, 3).forEach(function (p) {
          out.push({ kind: 'place', label: p[0], sub: (p[1] === 'cdp' ? 'Community' : (p[1] === 'town' ? 'Town' : 'City')) + ' · ' + p[2] + ' County', place: p });
        });
    }
    return out;
  }
  function parsePhoton(d) {
    var out = [], seen = {};
    ((d && d.features) || []).forEach(function (f) {
      var p = f.properties || {};
      if (p.countrycode && String(p.countrycode).toUpperCase() !== 'US') return;
      if (p.state && p.state !== 'California') return;
      var type = p.type || '';
      var street = p.street || (type === 'street' ? p.name : null);
      if (!street || !f.geometry || !f.geometry.coordinates) return;
      if (SUG.noLayer && !(p.housenumber || type === 'street')) return;
      var num = p.housenumber || '';
      var city = p.city || p.town || p.village || p.locality || p.district || p.county || '';
      var zip = p.postcode || '';
      var label = (num ? num + ' ' : '') + street;
      var sub = [city, ('CA ' + zip).trim()].filter(Boolean).join(', ');
      var k = (label + '|' + city + '|' + zip).toLowerCase();
      if (seen[k]) return;
      seen[k] = 1;
      out.push({ kind: num ? 'addr' : 'street', label: label, sub: sub, num: num, street: street, ll: f.geometry.coordinates.slice(0, 2) });
    });
    return out.slice(0, 6);
  }
  function photon(v) {
    var key = v.toLowerCase();
    if (SUG.cache.has(key)) return Promise.resolve(SUG.cache.get(key));
    if (SUG.ctl) SUG.ctl.abort();
    var ctl = window.AbortController ? new AbortController() : null;
    SUG.ctl = ctl;
    var c = map ? map.getCenter() : { lng: -121.6, lat: 38.4 };
    var url = CFG.suggestUrl + '?q=' + encodeURIComponent(v) + '&limit=12&lang=en&bbox=' + CFG.suggestBbox +
      '&lat=' + c.lat.toFixed(3) + '&lon=' + c.lng.toFixed(3) + (SUG.noLayer ? '' : '&layer=house&layer=street');
    return fetch(url, ctl ? { signal: ctl.signal } : {}).then(function (r) {
      if (!r.ok) {
        if (r.status === 400 && !SUG.noLayer) { SUG.noLayer = true; return photon(v); }
        throw new Error('suggestions ' + r.status);
      }
      return r.json().then(function (d) {
        var res = parsePhoton(d);
        if (SUG.cache.size > 80) SUG.cache.clear();
        SUG.cache.set(key, res);
        return res;
      });
    });
  }
  function suggest(v) {
    var seq = ++SUG.seq;
    Promise.all([loadZips().catch(function () {}), loadPlaces().catch(function () {})]).then(function () {
      if (seq !== SUG.seq || document.activeElement !== $('q')) return;
      var local = localSug(v);
      if (/^\d{1,5}$/.test(v)) {               /* digits only: ZIP codes (or a house number still being typed) */
        if (local.length) renderSug(local, false); else hideSug();
        return;
      }
      renderSug(local, true);
      photon(v).then(function (remote) {
        if (seq !== SUG.seq || document.activeElement !== $('q')) return;
        renderSug(local.concat(remote), false);
      }, function (e) {
        if (seq !== SUG.seq || (e && e.name === 'AbortError')) return;
        track('error/suggestions', 'Address suggestions did not load', true);
        if (local.length) renderSug(local, false); else hideSug();
      });
    });
  }
  function pickSug(it) {
    hideSug();
    if (it.kind === 'zip') return search(it.zip, null, 'picked-zip');
    if (it.kind === 'place') return search(it.place[0], { place: it.place }, 'picked-city');
    var tail = it.sub ? ', ' + it.sub : '';
    var typedNum = ($('q').value.match(/^\s*(\d+[A-Za-z]?)\s+\S/) || [])[1];
    if (it.kind === 'addr') return search(it.label + tail, { ll: it.ll, label: it.label + tail }, 'picked-address');
    if (typedNum) return search(typedNum + ' ' + it.street + tail, { ll: it.ll, label: it.street + tail, approx: true }, 'picked-street');
    return search(it.label + tail, { ll: it.ll, label: it.label + tail, street: true }, 'picked-street');
  }
  function setupSuggest() {
    var input = $('q');
    input.addEventListener('input', function () {
      var v = input.value.trim().replace(/\s+/g, ' ');
      clearTimeout(SUG.timer);
      if (v.length < 3) { SUG.seq++; hideSug(); return; }
      SUG.timer = setTimeout(function () { suggest(v); }, 220);
    });
    input.addEventListener('keydown', function (e) {
      if ($('sug').hidden) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); moveSug(1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); moveSug(-1); }
      else if (e.key === 'Escape') { e.preventDefault(); hideSug(); }
      else if (e.key === 'Enter' && SUG.index >= 0) { e.preventDefault(); pickSug(SUG.items[SUG.index]); }
    });
    input.addEventListener('blur', function () { setTimeout(hideSug, 200); });
    input.addEventListener('focus', function () {
      if (input.value.trim().length >= 3 && SUG.items.length) renderSug(SUG.items, false);
    });
  }

  /* ------------------------------------------------------------ legend and UI */
  function buildLegend() {
    var body = $('lg-body');
    ORDER.forEach(function (b) {
      var B = BANDS[b];
      var row = h('button', { class: 'lg-row', type: 'button', 'aria-pressed': 'true' },
        h('span', { class: 'sw', style: '--c:' + B.color }),
        h('span', { class: 'lg-tx' }, h('b', { text: B.label }), h('small', { text: B.short })));
      row.addEventListener('click', function () {
        visible[b] = !visible[b];
        row.classList.toggle('off', !visible[b]);
        row.setAttribute('aria-pressed', String(visible[b]));
        applyFilters();
        track('tool/legend-filter', 'Legend color hidden or shown');
      });
      body.appendChild(row);
    });
    var hrow = h('button', { id: 'lg-homes', class: 'lg-row lg-homes', type: 'button', 'aria-pressed': 'true', hidden: true },
      h('span', { class: 'sw-home', svg: HOME_SVG }),
      h('span', { class: 'lg-tx' }, h('b', { text: 'Homes for sale' }), h('small', { id: 'lg-homes-sub', text: '' })));
    hrow.addEventListener('click', function () {
      HOMES.on = !HOMES.on;
      hrow.classList.toggle('off', !HOMES.on);
      hrow.setAttribute('aria-pressed', String(HOMES.on));
      homesVisibility();
      track('tool/homes-toggle', 'Homes for sale shown or hidden');
    });
    body.appendChild(hrow);
    $('lg-head').addEventListener('click', function () {
      var closed = $('legend').classList.toggle('closed');
      $('lg-head').setAttribute('aria-expanded', String(!closed));
    });
  }
  function welcome() {
    openPanel(h('div', { class: 'msg' },
      h('h3', { text: 'Find NACA areas' }),
      h('p', { text: 'Start typing a ZIP code, a city or a street address and pick it from the list. Green tracts are NACA Priority Areas, blue are Eligible Areas.' }),
      h('div', { class: 'examples' }, ['95814', 'Walnut Creek', '1950 Parkside Dr, Concord, CA'].map(function (x) {
        return h('button', { type: 'button', onclick: function () { search(x, null, 'example'); } }, x);
      }))));
  }
  function webglOK() {
    try { var c = document.createElement('canvas'); return !!(c.getContext('webgl2') || c.getContext('webgl')); } catch (e) { return false; }
  }
  function setTopH() {
    document.documentElement.style.setProperty('--topH', $('top').offsetHeight + 'px');
  }

  function start() {
    var counting = new URLSearchParams(location.search).get('counting');   /* ?counting=off: the owner's Home Screen shortcut */
    try { if (counting === 'off') localStorage.setItem('skipgc', 't'); else if (counting === 'on') localStorage.removeItem('skipgc'); } catch (e) { /* storage blocked */ }
    var tog = gcToggle();
    if (!tog) gcPageview();
    showVisits();
    buildLegend();
    setTopH();
    window.addEventListener('resize', setTopH);
    if (window.innerWidth < 700) { $('legend').classList.add('closed'); $('lg-head').setAttribute('aria-expanded', 'false'); }
    $('search').addEventListener('submit', function (e) { e.preventDefault(); search($('q').value, null, 'typed'); });
    setupSuggest();
    $('panel-x').addEventListener('click', closePanel);
    $('about-btn').addEventListener('click', function () {
      var d = $('about');
      if (d.showModal) d.showModal(); else d.setAttribute('open', '');
      track('tool/about', 'About page opened');
    });
    $('about').addEventListener('click', function (e) {     /* a tap on the dimmed area around the box closes it */
      if (e.target === this && this.close) this.close();
    });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !$('panel').hidden && !$('about').open) closePanel(); });
    document.addEventListener('click', function (e) {
      var a = e.target && e.target.closest ? e.target.closest('a[href^="http"]') : null;
      if (!a || a.host === location.host) return;
      var site = a.hostname.replace(/^www\./, '');
      track('out/' + site, 'Link opened: ' + site);
    }, true);

    var toggled = function (t) {
      message(t === 'off' ? 'Visit counting is off' : 'Visit counting is on', t === 'off'
        ? 'Visits from this browser are no longer counted. Open the same link again to count them again.'
        : 'Visits from this browser are counted again.');
    };
    window.addEventListener('hashchange', function () { var t = gcToggle(); if (t) toggled(t); });   /* link opened on an open page */

    var q0 = new URLSearchParams(location.search).get('q');
    if (tog) toggled(tog);
    else if (q0) { $('q').value = q0; busy('Loading the map…'); } else welcome();

    if (!window.maplibregl || !webglOK()) {
      track('error/no-webgl', 'Browser cannot draw the map', true);
      message('Map cannot start', 'This browser cannot draw the map (WebGL is off or unavailable). Please open the page in Safari, Chrome or Edge.');
      return;
    }
    Promise.all([loadStyle(), fetchJSON('data/meta.json'), fetchJSON('data/overview.json')]).then(function (res) {
      META = res[1];
      buildOverview(res[2]);
      map = new maplibregl.Map({
        container: 'map', style: res[0], bounds: CFG.coverage, fitBoundsOptions: { padding: pads() },
        maxBounds: CFG.maxBounds, minZoom: 4.5, maxZoom: 18.5, dragRotate: false, pitchWithRotate: false, touchPitch: false,
        attributionControl: false, renderWorldCopies: false, fadeDuration: 150
      });
      window.__map = map;
      map.touchZoomRotate.disableRotation();
      map.keyboard.disableRotation();
      map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
      map.addControl(new maplibregl.AttributionControl({ compact: true,
        customAttribution: 'U.S. Census Bureau · FFIEC 2026' }), 'bottom-right');
      map.addControl(new maplibregl.ScaleControl({ unit: 'imperial', maxWidth: 100 }), 'bottom-right');
      map.on('error', function (e) { if (window.console) console.warn('map:', e && e.error ? e.error.message : e); });
      map.on('load', function () {
        addLayers();
        loadBorders();
        map.on('moveend', loadVisible);
        map.on('moveend', function () { if (map.getZoom() >= CFG.homesZoom - 1) loadHomes(); });
        loadVisible();
        setTimeout(loadHomes, 2500);                           /* small file; shows the legend row once listings exist */
        map.on('click', function (e) {
          var hi = homeAt(e.point);
          if (hi >= 0) { var mvh = mainView; tapHome(hi, mvh ? { label: mvh.label, fn: mvh.show } : null); return; }
          var fs = map.queryRenderedFeatures(e.point, { layers: ['tract-fill', 'over-fill'] });
          if (!fs.length) return;
          fs.sort(function (a, b) { return (a.layer.id === 'tract-fill' ? 0 : 1) - (b.layer.id === 'tract-fill' ? 0 : 1); });
          var ll = [e.lngLat.lng, e.lngLat.lat];
          var mv = mainView;
          showTract(fs[0].properties.id, { click: ll, eyebrow: 'Selected on the map', ev: 'tap', back: mv ? { label: mv.label, fn: mv.show } : null });
        });
        map.on('mouseenter', 'tract-fill', function () { map.getCanvas().style.cursor = 'pointer'; });
        map.on('mouseleave', 'tract-fill', function () { map.getCanvas().style.cursor = ''; });
        map.on('mouseenter', 'over-fill', function () { map.getCanvas().style.cursor = 'pointer'; });
        map.on('mouseleave', 'over-fill', function () { map.getCanvas().style.cursor = ''; });
        window.__ready = true;
        resolveReady();
        if (q0 && !tog) search(q0, null, 'link');
      });
    }).catch(function (e) {
      if (window.console) console.error(e);
      track('error/map-data', 'Map data did not load', true);
      message('Map data did not load', 'Please check the connection and reload the page.');
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
