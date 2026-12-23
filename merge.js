// RutaGO: merge trips that are the same route.
// Trips with the same vehicle and signboard become one route. One trip is the main line;
// every other trip is compared with it, and the differences are written up as variants:
// a different road for a stretch, continuing past the end, starting earlier, the opposite direction.
// Nothing is changed or deleted: this only reads the trips.
(function (root) {
  const OFF_M = 80;        // further than this from the main line = not on it
  const MIN_STRETCH_M = 250; // shorter detours are GPS noise
  const NEAR_END_M = 150;

  function norm(s) {
    return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  }
  /** Same vehicle + same signboard (or same From → To when there is no signboard) = same route. */
  function routeKey(t) {
    const sign = norm(t.signboard) || `${norm(t.from)} > ${norm(t.to)}`;
    return `${t.mode || 'other'}|${sign}`;
  }
  function projector(lat0) {
    const kx = Math.cos((lat0 * Math.PI) / 180) * 111320, ky = 110540;
    return (p) => [p[1] * kx, p[0] * ky];
  }
  function cumulative(xy) {
    const c = [0];
    for (let i = 1; i < xy.length; i++) c.push(c[i - 1] + Math.hypot(xy[i][0] - xy[i - 1][0], xy[i][1] - xy[i - 1][1]));
    return c;
  }
  /**
   * Distance from p to the line, and how far along the line the closest spot is.
   * Also returns the segment (i = index of its end point) and how far along it (u, 0..1).
   * from/to limit the search to segments ending at indexes from..to (for "after where I got on").
   */
  function nearest(p, xy, cum, from = 1, to = xy.length - 1) {
    let best = { d: Infinity, s: 0, i: Math.max(1, from), u: 0 };
    for (let i = Math.max(1, from); i <= to; i++) {
      const a = xy[i - 1], b = xy[i], dx = b[0] - a[0], dy = b[1] - a[1];
      const L2 = dx * dx + dy * dy;
      let u = L2 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L2 : 0;
      u = Math.max(0, Math.min(1, u));
      const d = Math.hypot(p[0] - (a[0] + u * dx), p[1] - (a[1] + u * dy));
      if (d < best.d) best = { d, s: cum[i - 1] + u * Math.sqrt(L2), i, u };
    }
    return best;
  }
  function km(m) {
    return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m / 10) * 10} m`;
  }

  /** Compares one trip's line with the main line. */
  function compare(ref, line, P) {
    const xy = line.map(P), cum = cumulative(xy);
    const near = xy.map((p) => nearest(p, ref.xy, ref.cum));
    const on = near.map((n) => n.d <= OFF_M);
    const onCount = on.filter(Boolean).length;
    // Off-the-line runs, measured along this trip.
    const stretches = [];
    for (let i = 0; i < xy.length; ) {
      if (on[i]) { i++; continue; }
      let j = i;
      while (j + 1 < xy.length && !on[j + 1]) j++;
      const from = Math.max(0, i - 1), to = Math.min(xy.length - 1, j + 1); // include the on-line ends so the stretch joins up
      const len = cum[to] - cum[from];
      if (len >= MIN_STRETCH_M) {
        const where = i === 0 ? 'start' : j === xy.length - 1 ? 'end' : 'middle';
        stretches.push({ where, len, line: line.slice(from, to + 1), mid: line[Math.floor((i + j) / 2)] });
      }
      i = j + 1;
    }
    // Direction: does this trip move forward or backward along the main line?
    const ss = near.filter((n, k) => on[k]).map((n) => n.s);
    let direction = 'unknown';
    if (ss.length >= 4) {
      const q = Math.max(1, Math.floor(ss.length / 4));
      const head = ss.slice(0, q).reduce((a, b) => a + b, 0) / q, tail = ss.slice(-q).reduce((a, b) => a + b, 0) / q;
      if (Math.abs(tail - head) > 300) direction = tail > head ? 'same' : 'opposite';
    }
    const covered = ss.length ? Math.max(...ss) - Math.min(...ss) : 0;
    return {
      onFrac: xy.length ? onCount / xy.length : 0, stretches, direction, covered, length: cum[cum.length - 1],
      startGap: Math.hypot(xy[0][0] - ref.xy[ref.xy.length - 1][0], xy[0][1] - ref.xy[ref.xy.length - 1][1]),
      endGap: Math.hypot(xy[xy.length - 1][0] - ref.xy[0][0], xy[xy.length - 1][1] - ref.xy[0][1]),
    };
  }

  /**
   * trips: viewer trips. lineOf(t) -> [[lat, lon], ...] (cleaned).
   * pointsOf(t) -> [{lat, lon, t}, ...] (cleaned, with times): optional, needed for ride times and search.
   * Returns routes, biggest first.
   */
  function buildRoutes(trips, lineOf, pointsOf) {
    const items = trips.map((t) => ({ t, line: lineOf(t), pts: pointsOf ? pointsOf(t) : null })).filter((x) => x.line.length >= 2);
    const groups = new Map();
    items.forEach((x) => {
      const k = routeKey(x.t);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(x);
    });

    const routes = [];
    groups.forEach((members, key) => {
      const P = projector(members[0].line[0][0]);
      members.forEach((m) => { m.xy = m.line.map(P); m.cum = cumulative(m.xy); m.len = m.cum[m.cum.length - 1]; });
      // Main line: the recorded ride that agrees most with the others (a real ride beats a drawing),
      // so one odd detour doesn't become "the route". Ties go to the longer ride.
      const recorded = members.filter((m) => !m.t.drawn);
      const pool = (recorded.length ? recorded : members).slice(0, 30);
      const score = (c) => members.reduce((sum, m) => {
        if (m === c) return sum;
        const k = compare(c, m.line, P);
        return sum + (k.direction === 'opposite' ? 0 : k.onFrac);
      }, 0);
      const ref = pool.length === 1 ? pool[0] : pool.map((c) => ({ c, s: score(c) })).sort((a, b) => b.s - a.s || b.c.len - a.c.len)[0].c;
      const allMarks = members.flatMap((m) => (m.t.marks || []).filter((k) => k.lat != null).map((k) => ({ ...k, trip: m.t.id })));
      const named = allMarks.filter((k) => k.label);
      const placeNear = (ll, within) => {
        const p = P(ll);
        let best = null, bd = within;
        named.forEach((k) => { const d = Math.hypot(P([k.lat, k.lon])[0] - p[0], P([k.lat, k.lon])[1] - p[1]); if (d < bd) { bd = d; best = k.label; } });
        return best;
      };

      const variants = [];
      members.forEach((m) => {
        if (m === ref) return;
        const c = compare(ref, m.line, P);
        const notes = [], lines = [];
        const tag = m.t.drawn ? ' (drawn, not ridden yet)' : '';
        if (c.onFrac < 0.15) {
          if (c.startGap <= NEAR_END_M) notes.push(`Continues ${km(c.length)} past the end${m.t.to ? ` to ${m.t.to}` : ''}${tag}.`);
          else if (c.endGap <= NEAR_END_M) notes.push(`Starts ${km(c.length)} before the main line${m.t.from ? `, at ${m.t.from}` : ''}${tag}.`);
          else notes.push(`Doesn't share any road with the main line. Check the signboard, it may be a different route.`);
          lines.push(m.line);
        } else {
          if (c.direction === 'opposite') notes.push('Goes the opposite way: this is the return trip.');
          c.stretches.forEach((s) => {
            lines.push(s.line);
            if (s.where === 'end') notes.push(`Continues ${km(s.len)} past where the main line ends${m.t.to ? `, to ${m.t.to}` : ''}${tag}.`);
            else if (s.where === 'start') notes.push(`Starts ${km(s.len)} earlier${m.t.from ? `, at ${m.t.from}` : ''}${tag}.`);
            else {
              const place = placeNear(s.mid, 500);
              notes.push(`Takes a different road for ${km(s.len)}${place ? ` near ${place}` : ''}.`);
            }
          });
          if (c.covered < ref.len * 0.85 && !c.stretches.some((s) => s.where === 'end')) {
            notes.push(`Covers ${km(c.covered)} of the main line's ${km(ref.len)} (got on later or off earlier).`);
          }
        }
        if (!notes.length) notes.push('Same road as the main line.');
        variants.push({ tripId: m.t.id, title: m.t.title, via: m.t.via || '', drawn: !!m.t.drawn, notes, lines });
      });

      // Stops: every rider's stop and terminal marks, merged when they are within 120 m along the line.
      const stops = [];
      allMarks.filter((k) => k.kind === 'stop' || k.kind === 'terminal').forEach((k) => {
        const n = nearest(P([k.lat, k.lon]), ref.xy, ref.cum);
        const along = n.d <= 300 ? n.s : n.s + n.d; // off-line stops (on an extension) sort after the line
        const hit = stops.find((s) => Math.abs(s.along - along) < 120 && Math.hypot(P([s.lat, s.lon])[0] - P([k.lat, k.lon])[0], P([s.lat, s.lon])[1] - P([k.lat, k.lon])[1]) < 200);
        if (hit) { hit.trips.add(k.trip); if (k.optional) hit.sometimes.add(k.trip); if (k.label) hit.labels.push(k.label); if (k.note) hit.notes.push(k.note); }
        else stops.push({ lat: k.lat, lon: k.lon, along, kind: k.kind, trips: new Set([k.trip]), sometimes: new Set(k.optional ? [k.trip] : []), labels: k.label ? [k.label] : [], notes: k.note ? [k.note] : [] });
      });
      stops.sort((a, b) => a.along - b.along);
      const mostCommon = (arr) => { const c = {}; arr.forEach((x) => (c[x] = (c[x] || 0) + 1)); return Object.keys(c).sort((a, b) => c[b] - c[a])[0] || ''; };

      // Ride times: recorded rides that go the main line's way and cover most of it.
      const rides = [];
      members.forEach((m) => {
        if (m.t.drawn || !m.pts || m.pts.length < 2) return;
        const c = m === ref ? { direction: 'same', covered: ref.len } : compare(ref, m.line, P);
        if (c.direction === 'opposite' || c.covered < ref.len * 0.7) return;
        const first = m.pts[0];
        const depart = m.pts.find((p) => Math.hypot(...[0, 1].map((k) => P([p.lat, p.lon])[k] - P([first.lat, first.lon])[k])) >= 150) || first;
        const arrive = m.pts[m.pts.length - 1];
        if (arrive.t > depart.t) rides.push({ tripId: m.t.id, startedAt: m.t.startedAt, departAt: depart.t, rideMs: arrive.t - depart.t });
      });
      const ridden = members.filter((m) => !m.t.drawn).map((m) => m.t.startedAt);

      const t0 = ref.t;
      routes.push({
        key, mode: t0.mode, signboard: t0.signboard || '', title: t0.signboard || [t0.from, t0.to].filter(Boolean).join(' → ') || t0.title,
        from: t0.from || '', to: t0.to || '',
        trips: members.map((m) => ({ id: m.t.id, title: m.t.title, drawn: !!m.t.drawn, startedAt: m.t.startedAt })),
        mainTripId: t0.id, line: ref.line, lengthM: ref.len,
        fares: [...new Set(members.map((m) => String(m.t.fare || '').replace(/^₱/, '').trim()).filter(Boolean))],
        variants,
        // optional: a rider said not every trip stops here.
        stops: stops.map((s) => ({ lat: s.lat, lon: s.lon, kind: s.kind, label: mostCommon(s.labels), notes: [...new Set(s.notes)], count: s.trips.size, optional: s.sometimes.size > 0, along: s.along })),
        vias: [...new Set(members.map((m) => m.t.via).filter(Boolean))],
        lastRidden: ridden.length ? Math.max(...ridden) : null,
        rides,
        // Every member's own line with times, for search (each ride keeps its real direction).
        members: members.map((m) => ({ tripId: m.t.id, title: m.t.title, drawn: !!m.t.drawn, pts: m.pts || m.line.map(([lat, lon]) => ({ lat, lon, t: null })) })),
        hints: [],
      });
    });

    // Different signboards, same road: probably one route typed two ways.
    for (let i = 0; i < routes.length; i++) {
      for (let j = i + 1; j < routes.length; j++) {
        const a = routes[i], b = routes[j];
        if (a.mode !== b.mode) continue;
        const P = projector(a.line[0][0]);
        const axy = a.line.map(P), bxy = b.line.map(P);
        const ref = { xy: axy, cum: cumulative(axy) };
        const c = compare(ref, b.line, P);
        if (c.onFrac >= 0.7 && c.length > 1000) {
          a.hints.push(`Most of it is the same road as "${b.title}". If they are the same route, use the same signboard text on both.`);
          b.hints.push(`Most of it is the same road as "${a.title}". If they are the same route, use the same signboard text on both.`);
        }
      }
    }
    return routes.sort((a, b) => b.trips.length - a.trips.length || a.title.localeCompare(b.title));
  }

  // ---------------------------------------------------------------------------
  // Ride time by time of day (Philippine time).
  // ---------------------------------------------------------------------------
  const BANDS = [
    { key: 'early', label: 'Early morning (4–7 AM)', from: 4, to: 7 },
    { key: 'am', label: 'Morning rush (7–10 AM)', from: 7, to: 10 },
    { key: 'mid', label: 'Midday (10 AM–4 PM)', from: 10, to: 16 },
    { key: 'pm', label: 'Evening rush (4–8 PM)', from: 16, to: 20 },
    { key: 'night', label: 'Night (8 PM–4 AM)', from: 20, to: 28 },
  ];
  const phHour = (t) => (new Date(t).getUTCHours() + 8) % 24;
  /** Groups a route's rides by when they left: [{ key, label, count, minMs, maxMs, medianMs }] for bands with rides. */
  function timeBands(rides) {
    return BANDS.map((b) => {
      const ms = rides
        .filter((r) => { const h = phHour(r.departAt); const hh = h < 4 ? h + 24 : h; return hh >= b.from && hh < b.to; })
        .map((r) => r.rideMs).sort((a, c) => a - c);
      if (!ms.length) return null;
      return { key: b.key, label: b.label, count: ms.length, minMs: ms[0], maxMs: ms[ms.length - 1], medianMs: ms[Math.floor((ms.length - 1) / 2)] };
    }).filter(Boolean);
  }

  // ---------------------------------------------------------------------------
  // Rider search: from A to B, direct or with one transfer.
  // Uses every recorded ride and drawn route as it really went, so direction is right.
  // Times come from the recorded rides themselves; drawn routes assume 15 km/h.
  // ---------------------------------------------------------------------------
  const WALK_MAX_M = 800;      // furthest walk to get on or after getting off
  const TRANSFER_MAX_M = 400;  // furthest walk between two rides
  const MIN_RIDE_M = 300;      // shorter rides aren't worth it
  const WALK_MPS = 1.2, WALK_DETOUR = 1.3, DRAWN_MPS = 15 / 3.6, TRANSFER_WAIT_MS = 5 * 60000;
  const walkMs = (m) => ((m * WALK_DETOUR) / WALK_MPS) * 1000; // milliseconds

  function thin(arr, max) {
    if (arr.length <= max) return arr;
    const step = (arr.length - 1) / (max - 1), out = [];
    for (let i = 0; i < max; i++) out.push(arr[Math.round(i * step)]);
    return out;
  }
  function lerp(line, n) {
    const a = line.pts[n.i - 1], b = line.pts[n.i];
    return { lat: a.lat + n.u * (b.lat - a.lat), lon: a.lon + n.u * (b.lon - a.lon), t: a.t != null && b.t != null ? a.t + n.u * (b.t - a.t) : null };
  }
  /** Time at a spot. Before the vehicle pulls out (filling up at the terminal), count from when it left. */
  function timeAt(line, n) {
    const p = lerp(line, n);
    if (p.t == null) return null;
    const dep = line.depIdx;
    if (n.s < line.cum[dep]) return line.pts[dep].t - (line.cum[dep] - n.s) / 8;
    return p.t;
  }
  function rideTime(line, n1, n2) {
    const a = timeAt(line, n1), b = timeAt(line, n2);
    if (a != null && b != null && b > a) return b - a;
    return ((n2.s - n1.s) / DRAWN_MPS) * 1000; // milliseconds
  }
  /** The part of the line between two spots, as [[lat, lon]...]. */
  function piece(line, n1, n2) {
    const a = lerp(line, n1), b = lerp(line, n2);
    return [[a.lat, a.lon], ...line.pts.slice(n1.i, n2.i).map((p) => [p.lat, p.lon]), [b.lat, b.lon]];
  }
  const xyAt = (L, n) => { const a = L.xy[n.i - 1], b = L.xy[n.i]; return [a[0] + n.u * (b[0] - a[0]), a[1] + n.u * (b[1] - a[1])]; };
  const gap = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);

  /** A name for a spot on a route: a marked stop within 250 m, or the route's own start/end. */
  function placeName(L, P, ll) {
    const here = P(ll);
    let best = null, bd = 250;
    (L.route.stops || []).forEach((st) => {
      if (!st.label) return;
      const d = gap(P([st.lat, st.lon]), here);
      if (d < bd) { bd = d; best = st.label; }
    });
    if (best) return best;
    if (L.fromName && gap(L.xy[0], here) < 300) return L.fromName;
    if (L.toName && gap(L.xy[L.xy.length - 1], here) < 300) return L.toName;
    return null;
  }

  // Jeepneys pick up and drop off anywhere along the road. Buses and UV Express only at
  // a marked stop or terminal, or at the start and end of the ride.
  const anywhere = (L) => L.route.mode === 'jeepney' || L.route.mode === 'other';
  function fixedStops(L, P) {
    const out = [{ d: 0, s: 0, i: 1, u: 0 }];
    (L.route.stops || []).forEach((st) => {
      const n = nearest(P([st.lat, st.lon]), L.xy, L.cum);
      if (n.d <= 150) out.push(n);
    });
    const last = L.xy.length - 1;
    out.push({ d: 0, s: L.cum[last], i: last, u: 1 });
    return out.sort((a, b) => a.s - b.s);
  }
  /** Ways to get on near pt (before segment toI): [{ n, walk }]. */
  function boardsNear(L, pt, maxWalk, toI = L.xy.length - 1) {
    if (anywhere(L)) { const n = nearest(pt, L.xy, L.cum, 1, toI); return n.d <= maxWalk ? [{ n, walk: n.d }] : []; }
    return L.stops.filter((n) => n.i <= toI).map((n) => ({ n, walk: gap(pt, xyAt(L, n)) })).filter((o) => o.walk <= maxWalk);
  }
  /** Ways to get off near pt, at least MIN_RIDE_M after `after`: [{ n, walk }]. */
  function alightsNear(L, pt, maxWalk, after) {
    if (anywhere(L)) {
      const n = nearest(pt, L.xy, L.cum, after.i);
      return n.d <= maxWalk && n.s - after.s >= MIN_RIDE_M ? [{ n, walk: n.d }] : [];
    }
    return L.stops.filter((n) => n.s - after.s >= MIN_RIDE_M).map((n) => ({ n, walk: gap(pt, xyAt(L, n)) })).filter((o) => o.walk <= maxWalk);
  }
  /** Places along the line after `after` where a rider could get off to change rides. */
  function exitsAfter(L, after) {
    if (!anywhere(L)) return L.stops.filter((n) => n.s - after.s >= MIN_RIDE_M);
    const out = [], step = Math.max(1, Math.floor((L.xy.length - after.i) / 250));
    for (let j = after.i; j < L.xy.length; j += step) if (L.cum[j] - after.s >= MIN_RIDE_M) out.push({ d: 0, s: L.cum[j], i: Math.max(1, j), u: 1 });
    return out;
  }

  /**
   * from, to: { lat, lon }. Returns up to `max` options, quickest first:
   * { kind: 'direct'|'transfer', totalMs, walkM, legs: [{ routeKey, title, mode, signboard, fares, path, board, alight, boardName, alightName, rideM, rideMs, drawn, tripTitle }],
   *   walks: [{ from:{lat,lon}, to:{lat,lon}, m }] }
   */
  function search(routes, from, to, max = 6) {
    const P = projector(from.lat);
    const A = P([from.lat, from.lon]), B = P([to.lat, to.lon]);
    const lines = [];
    const addLine = (r, m, pts, extra) => {
      const xy = pts.map((p) => P([p.lat, p.lon]));
      const cum = cumulative(xy);
      let depIdx = cum.findIndex((c) => c >= 150);
      if (depIdx < 1) depIdx = 1;
      const L = { route: r, member: m, pts, xy, cum, depIdx, fromName: r.from, toName: r.to, ...extra };
      L.stops = fixedStops(L, P);
      lines.push(L);
    };
    routes.forEach((r) => (r.members || []).forEach((m) => {
      const pts = thin(m.pts.filter((p) => p && p.lat != null), 900);
      if (pts.length < 2) return;
      const first = P([pts[0].lat, pts[0].lon]), last = P([pts[pts.length - 1].lat, pts[pts.length - 1].lon]);
      let len = 0;
      for (let i = 1; i < pts.length; i++) len += Math.hypot(...[0, 1].map((k) => P([pts[i].lat, pts[i].lon])[k] - P([pts[i - 1].lat, pts[i - 1].lon])[k]));
      if (gap(first, last) < 150 && len > 1000) {
        // A loop (like UP Ikot): go round twice so a ride can pass the starting point. Same direction only.
        const period = pts[0].t != null && pts[pts.length - 1].t != null ? pts[pts.length - 1].t - pts[0].t : null;
        const twice = pts.concat(pts.slice(1).map((p) => ({ ...p, t: period != null && p.t != null ? p.t + period : null })));
        addLine(r, m, twice, { loop: true });
        return;
      }
      addLine(r, m, pts, {});
      // The same road the other way, as an estimate until someone records the return trip.
      // Times are the forward ride's, mirrored, so traffic along the way is roughly kept.
      const tEnd = pts[pts.length - 1].t;
      const back = pts.slice().reverse().map((p) => ({ ...p, t: p.t != null && tEnd != null ? tEnd - p.t : null }));
      addLine(r, m, back, { estimate: true, fromName: r.to, toName: r.from });
    }));
    const leg = (L, n1, n2) => {
      const board = lerp(L, n1), alight = lerp(L, n2);
      return {
        routeKey: L.route.key, title: L.route.title, mode: L.route.mode, signboard: L.route.signboard, fares: L.route.fares,
        path: piece(L, n1, n2), board: { lat: board.lat, lon: board.lon }, alight: { lat: alight.lat, lon: alight.lon },
        boardName: placeName(L, P, [board.lat, board.lon]), alightName: placeName(L, P, [alight.lat, alight.lon]),
        rideM: n2.s - n1.s, rideMs: rideTime(L, n1, n2), drawn: L.member.drawn, tripTitle: L.member.title,
        estimate: !!L.estimate, // the route used backwards: nobody has recorded this direction yet
      };
    };
    const best = new Map(); // one option per route (or route pair), the quickest
    const offer = (key, opt) => {
      opt.estimate = opt.legs.some((g) => g.estimate);
      const o = best.get(key);
      if (!o || (o.estimate && !opt.estimate) || (o.estimate === opt.estimate && opt.totalMs < o.totalMs)) best.set(key, opt);
    };

    // Direct rides.
    lines.forEach((L) => {
      let top = null;
      boardsNear(L, A, WALK_MAX_M).forEach((b) => alightsNear(L, B, WALK_MAX_M, b.n).forEach((a) => {
        const t = walkMs(b.walk) + rideTime(L, b.n, a.n) + walkMs(a.walk);
        if (!top || t < top.t) top = { t, b, a };
      }));
      if (!top) return;
      const g = leg(L, top.b.n, top.a.n);
      offer(`d|${L.route.key}`, {
        kind: 'direct', legs: [g], walkM: top.b.walk + top.a.walk,
        walks: [{ from, to: g.board, m: top.b.walk }, { from: g.alight, to, m: top.a.walk }],
        totalMs: top.t,
      });
    });

    // One transfer: ride L1 from near A, walk up to 400 m, ride L2 to near B.
    lines.forEach((L1) => {
      const boards1 = boardsNear(L1, A, WALK_MAX_M);
      if (!boards1.length) return;
      lines.forEach((L2) => {
        if (L2.route.key === L1.route.key) return;
        // Where L2 could drop the rider near B: the earliest such spot limits where to get on.
        const farB = anywhere(L2) ? nearest(B, L2.xy, L2.cum) : null;
        if (anywhere(L2) ? farB.d > WALK_MAX_M : !L2.stops.some((n) => gap(B, xyAt(L2, n)) <= WALK_MAX_M)) return;
        let top = null;
        boards1.forEach((b1) => exitsAfter(L1, b1.n).forEach((x1) => {
          const X = xyAt(L1, x1);
          const t1 = walkMs(b1.walk) + rideTime(L1, b1.n, x1);
          if (top && t1 >= top.t) return;
          boardsNear(L2, X, TRANSFER_MAX_M).forEach((b2) => alightsNear(L2, B, WALK_MAX_M, b2.n).forEach((a2) => {
            const t = t1 + walkMs(b2.walk) + TRANSFER_WAIT_MS + rideTime(L2, b2.n, a2.n) + walkMs(a2.walk);
            if (!top || t < top.t) top = { t, b1, x1, b2, a2 };
          }));
        }));
        if (!top) return;
        const g1 = leg(L1, top.b1.n, top.x1), g2 = leg(L2, top.b2.n, top.a2.n);
        offer(`t|${L1.route.key}|${L2.route.key}`, {
          kind: 'transfer', legs: [g1, g2], walkM: top.b1.walk + top.b2.walk + top.a2.walk,
          walks: [{ from, to: g1.board, m: top.b1.walk }, { from: g1.alight, to: g2.board, m: top.b2.walk }, { from: g2.alight, to, m: top.a2.walk }],
          totalMs: top.t,
        });
      });
    });

    // A transfer that is barely different from a direct ride on the same first route isn't worth showing.
    // Quickest first, but an estimate (a direction nobody has ridden) needs to be 5 minutes quicker to come first.
    const rank = (o) => o.totalMs + (o.estimate ? 5 * 60000 : 0);
    const opts = [...best.values()].sort((a, b) => rank(a) - rank(b));
    const direct = new Map(opts.filter((o) => o.kind === 'direct').map((o) => [o.legs[0].routeKey, o]));
    return opts.filter((o) => o.kind === 'direct' || !(direct.has(o.legs[0].routeKey) && direct.get(o.legs[0].routeKey).totalMs <= o.totalMs + 3 * 60000)).slice(0, max);
  }

  /** Named places riders can pick: marked stops and route ends. [{ name, lat, lon }] */
  function places(routes) {
    const out = new Map();
    const add = (name, lat, lon) => { const k = norm(name); if (name && k && !out.has(k)) out.set(k, { name, lat, lon }); };
    routes.forEach((r) => {
      r.stops.forEach((s) => add(s.label, s.lat, s.lon));
      if (r.line.length) { add(r.from, r.line[0][0], r.line[0][1]); add(r.to, r.line[r.line.length - 1][0], r.line[r.line.length - 1][1]); }
    });
    return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  const api = { buildRoutes, routeKey, norm, timeBands, search, places, BANDS };
  root.RutaGOMerge = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
