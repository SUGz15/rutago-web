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
  /** Distance from p to the line, and how far along the line the closest spot is. */
  function nearest(p, xy, cum) {
    let best = { d: Infinity, s: 0 };
    for (let i = 1; i < xy.length; i++) {
      const a = xy[i - 1], b = xy[i], dx = b[0] - a[0], dy = b[1] - a[1];
      const L2 = dx * dx + dy * dy;
      let u = L2 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L2 : 0;
      u = Math.max(0, Math.min(1, u));
      const d = Math.hypot(p[0] - (a[0] + u * dx), p[1] - (a[1] + u * dy));
      if (d < best.d) best = { d, s: cum[i - 1] + u * Math.sqrt(L2) };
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
   * Returns routes, biggest first.
   */
  function buildRoutes(trips, lineOf) {
    const items = trips.map((t) => ({ t, line: lineOf(t) })).filter((x) => x.line.length >= 2);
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

      const t0 = ref.t;
      routes.push({
        key, mode: t0.mode, signboard: t0.signboard || '', title: t0.signboard || [t0.from, t0.to].filter(Boolean).join(' → ') || t0.title,
        from: t0.from || '', to: t0.to || '',
        trips: members.map((m) => ({ id: m.t.id, title: m.t.title, drawn: !!m.t.drawn, startedAt: m.t.startedAt })),
        mainTripId: t0.id, line: ref.line, lengthM: ref.len,
        fares: [...new Set(members.map((m) => String(m.t.fare || '').replace(/^₱/, '').trim()).filter(Boolean))],
        variants,
        // optional: a rider said not every trip stops here.
        stops: stops.map((s) => ({ lat: s.lat, lon: s.lon, kind: s.kind, label: mostCommon(s.labels), notes: [...new Set(s.notes)], count: s.trips.size, optional: s.sometimes.size > 0 })),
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

  const api = { buildRoutes, routeKey, norm };
  root.RutaGOMerge = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
