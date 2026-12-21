// zyy-palette v7 (LOCAL ONLY - not uploaded; v5 is live, v6 unverified and NOT included)
// v7 vs v5, three targeted bug fixes (scoped by local evidence, see below):
//  1. roles bound persistently to unit id (assigned once by sorted id), not alive-list index;
//     if the flank hull dies the highest-id survivor is promoted once. With 2 survivors the
//     split is preserved when centre is held (1 centre / 1 flank); unconditional 2-hull split
//     tested catastrophically worse (h2h 38%) because centre weight 4 beats flank 1-2, so
//     when centre is open both survivors fight for centre instead.
//  2. flank allocation includes already-held flanks and is sticky in the centre-held phase:
//     the flank hull returns to / stays on its held flank instead of leaving it for a nearer
//     unheld one. Permanent flank defence with 3 alive also tested much worse (bench 91.5%,
//     h2h 36%): roaming to the far flank / helping centre while centre is open is kept.
//  3. escape: probe all 16 directions scored by distance-field gradient + passability +
//     hull-width clearance + open ground at probe end + separation, drive (fwd or reverse)
//     toward the best heading until displaced >2 tiles (max 55 ticks, re-probe if still
//     blocked); long no-progress (300 ticks) blacklists the tile ahead (cost penalty) and
//     recomputes the distance fields.
//  - local: bench400 house v5 92.8% -> v7 94.5%; bench2-400 v5 90.8% -> v7 94.0%;
//    h2h200 v7 vs v5 98-100-2 (tie). Live seed 1421075125 counterfactual (opponent orders
//    replayed): third hull game1 blocked 326 -> 29, x-reversals 35 -> 8, in-objective
//    67.3% -> 89.7% of alive ticks.
// v5 vs v4, from v4 first live set replay audit (2026-12-22 00:24, baz-combined-arms, 1-1):
//  - squad goal excluded held objectives: once centre was held, main hulls abandoned it to
//    chase a flank, centre went empty, goal flipped back. Game 1 centre held only 1852/4800
//    ticks despite killing 3 of 4 enemies; enemy APC on flank scores 2x capture = 2/tick vs
//    our ~1.85/tick, lost 7907-8896. Third hull captured flank (held 472 ticks) then left
//    and wandered (439-tile path, 0 shots).
//  - fix (conditional, unconditional defend tested much worse vs house bots): only when the
//    heaviest objective is held by us, main hulls defend it and third hull goes/stays on the
//    nearest flank; otherwise v4 roaming logic unchanged.
//  - local: bench400 house v4 92.3% -> v5 92.8%; h2h200 v5 vs v4 107-73-20 (53.5%).
// v4 vs v3, from v3 first live set replay audit (2026-12-21 23:55, ledger-apex):
//  - stuck detection false-fired: hist included the canMove=false deployment window, so every
//    unit escaped at tick 40; the forest-spawn unit then looped escape->slow turn->escape and
//    never left spawn in either game (~56% of ticks reversing/spinning). Fix: hist only while
//    canMove, grace period, longer window, escape cooldown, no escape while holding an objective.
//  - centre contested with no contact (forest LOS): v3 shuffled/spun on the west edge for 4800
//    ticks, 0-0 draw, zero shots. Fix: hold still when we own the objective; when contested and
//    no contact, push across the centre toward the enemy side to force contact/clear the contest.
//  - all 3 hulls went to one objective; flanks (score from tick 0, centre opens tick 500) were
//    ignored. Fix: third hull takes the best flank objective until it is held, then rejoins.
// Fixes vs v2, which had no pathfinding: greedy heading + single-point probe 2.5 tiles ahead,
// all 3 MBTs driving at the exact same objective point (unit-collision deadlock), a memoryless
// "reverse + steer full right" blocked handler that ping-pongs, no stuck detection, and no
// handling of finite MBT ammo (18 rounds in s3: after that v2 just sits there with a dead gun).
// v3: Dijkstra distance fields from every objective + own spawn computed in hello() (terrain-cost
// aware, clearance penalty next to impassable tiles), gradient-following movement with friendly
// separation and per-unit formation offsets, stuck detection with timed escape manoeuvre,
// squad-level sticky objective + shared focus target, ammo resupply trips, friendly-fire hold.

const FP = 65536;
const FULL = 4096;

let rules, map, side, hill, spawn, spawnTile, objPoints, fields, unitState, stickyGoal, stickyFlank, costGrid, blacklist, lastFieldRecompute;

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function tilePassable(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  return (rules.terrainSpeed[map.terrain[ty * map.width + tx]] ?? 0) > 0;
}
function passable(x, y) { return tilePassable(Math.floor(x / FP), Math.floor(y / FP)); }

// Dijkstra from a goal tile; cost = terrain slowness + clearance penalty beside impassable tiles,
// so routes prefer street centres / ford middles over wall-hugging lines that snag hull corners.
function distanceField(gx, gy) {
  const W = map.width, H = map.height, N = W * H;
  const field = new Float32Array(N).fill(Infinity);
  // snap goal to nearest passable tile (objective centres can sit on a monument/building tile)
  let sx = Math.max(0, Math.min(W - 1, gx)), sy = Math.max(0, Math.min(H - 1, gy));
  if (!tilePassable(sx, sy)) {
    outer: for (let r = 1; r < 12; r++)
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++)
        if (tilePassable(sx + dx, sy + dy)) { sx += dx; sy += dy; break outer; }
  }
  const heap = [sy * W + sx]; field[sy * W + sx] = 0;
  const push = (i) => { heap.push(i); let c = heap.length - 1; while (c > 0) { const p = (c - 1) >> 1; if (field[heap[p]] <= field[heap[c]]) break; [heap[p], heap[c]] = [heap[c], heap[p]]; c = p; } };
  const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let c = 0; for (;;) { const l = 2 * c + 1, r = l + 1; let m = c; if (l < heap.length && field[heap[l]] < field[heap[m]]) m = l; if (r < heap.length && field[heap[r]] < field[heap[m]]) m = r; if (m === c) break; [heap[m], heap[c]] = [heap[c], heap[m]]; c = m; } } return top; };
  while (heap.length) {
    const i = pop(), x = i % W, y = (i - x) / W, base = field[i];
    for (let k = 0; k < 4; k++) {
      const nx = x + (k === 0 ? 1 : k === 1 ? -1 : 0), ny = y + (k === 2 ? 1 : k === 3 ? -1 : 0);
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      const ni = ny * W + nx, cost = costGrid[ni];
      if (!isFinite(cost)) continue;
      const nv = base + cost;
      if (nv < field[ni] - 1e-6) { field[ni] = nv; push(ni); }
    }
  }
  return field;
}
function fieldAt(field, x, y) {
  const tx = Math.max(0, Math.min(map.width - 1, Math.floor(x / FP)));
  const ty = Math.max(0, Math.min(map.height - 1, Math.floor(y / FP)));
  return field[ty * map.width + tx];
}


function recomputeFields() {
  fields = { objectives: objPoints.map(o => distanceField(Math.floor(o[0] / FP), Math.floor(o[1] / FP))),
             spawn: distanceField(spawnTile[0], spawnTile[1]),
             hill: objPoints.length ? null : distanceField(map.width >> 1, map.height >> 1) };
}
// v7 escape: probe all 16 directions; score by distance-field gradient at 3 tiles (lower =
// closer to goal along a real route), passability along the whole probe, turn cost and
// friendly separation. Returns best heading or -1 if every direction is walled.
function probeEscapeHeading(u, field, alive, avoidHeading) {
  let best = -1, bestScore = Infinity;
  for (let k = 0; k < 16; k++) {
    const a = k * 256, rad = (a / FULL) * 2 * Math.PI;
    let ok = true;
    for (const r of [0.75, 1.5, 2.25, 3]) if (!passable(u.x + Math.cos(rad) * FP * r, u.y + Math.sin(rad) * FP * r)) { ok = false; break; }
    if (!ok) continue;
    const px = u.x + Math.cos(rad) * FP * 3, py = u.y + Math.sin(rad) * FP * 3;
    let score = field ? fieldAt(field, px, py) : 0;
    if (!isFinite(score)) score = 400;
    score += Math.abs(angDiff(u.heading, a)) / FULL * 6; // prefer not turning the hull around
    for (const off of [-0.9, 0.9]) // hull-width clearance: corner-clipping was the top blocked reason
      if (!passable(u.x + Math.cos(rad) * FP * 1.5 - Math.sin(rad) * FP * off, u.y + Math.sin(rad) * FP * 1.5 + Math.cos(rad) * FP * off)) score += 7;
    for (const [ox, oy] of [[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]])
      if (!passable(px + ox * FP, py + oy * FP)) score += 3; // prefer open ground at probe end
    if (avoidHeading >= 0 && Math.abs(angDiff(avoidHeading, a)) <= 256) score += 25; // last try failed
    for (const v of alive) {
      if (v.id === u.id) continue;
      const d = dist(px, py, v.x, v.y);
      if (d < FP * 3) score += (FP * 3 - d) / FP * 2.5;
    }
    if (score < bestScore) { bestScore = score; best = a; }
  }
  return best;
}
function startEscape(u, st, field, alive, tick) {
  const h = probeEscapeHeading(u, field, alive, st.escapeHeading ?? -1);
  st.escapeHeading = h >= 0 ? h : (u.heading + FULL / 2) & (FULL - 1);
  st.escapeStartTick = tick; st.escapeStartX = u.x; st.escapeStartY = u.y;
  st.escapeUntil = tick + 55; st.escapeReprobeAt = tick + 15;
  st.hist.length = 0; st.blockedRun = 0;
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["mbt", "mbt", "mbt"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },

  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    hill = [Math.floor(map.width / 2) * FP + FP / 2, Math.floor(map.height / 2) * FP + FP / 2];
    const sp = map.spawns[side];
    spawn = [sp[0] * FP + FP / 2, sp[1] * FP + FP / 2];
    costGrid = new Float32Array(map.width * map.height);
    for (let y = 0; y < map.height; y++) for (let x = 0; x < map.width; x++) {
      if (!tilePassable(x, y)) { costGrid[y * map.width + x] = Infinity; continue; }
      const sp = rules.terrainSpeed[map.terrain[y * map.width + x]] || FP;
      let c = 1 / Math.min(1.6, sp / FP);
      if (!tilePassable(x + 1, y) || !tilePassable(x - 1, y) || !tilePassable(x, y + 1) || !tilePassable(x, y - 1)) c += 0.55;
      costGrid[y * map.width + x] = c;
    }
    spawnTile = [sp[0], sp[1]];
    objPoints = (h.objectives || []).map(o => [o.x, o.y]);
    recomputeFields();
    unitState = new Map(); stickyGoal = -1; stickyFlank = -1;
    blacklist = new Set(); lastFieldRecompute = -9999;
  },

  tick(o) {
    const alive = o.units.filter(u => u.alive);
    if (!alive.length) return { units: [] };
    const cx = alive.reduce((s, u) => s + u.x, 0) / alive.length;
    const cy = alive.reduce((s, u) => s + u.y, 0) / alive.length;

    // squad objective: sticky, weight over path distance; drop it once we hold it and another is open
    const objs = o.objectives || [];
    let goalIdx = -1, goalScore = -1;
    objs.forEach((ob, i) => {
      if (ob.owner === side && ob.state === "held") return;
      const d = fieldAt(fields.objectives[i], cx, cy);
      const s = ob.weight / (1 + (isFinite(d) ? d : 200));
      if (s > goalScore) { goalScore = s; goalIdx = i; }
    });
    if (stickyGoal >= 0 && objs[stickyGoal] && !(objs[stickyGoal].owner === side && objs[stickyGoal].state === "held")
        && goalIdx >= 0 && goalScore < 1.6 * (objs[stickyGoal].weight / (1 + Math.min(200, fieldAt(fields.objectives[stickyGoal], cx, cy))))) {
      goalIdx = stickyGoal; // don't flip-flop between objectives on small score changes
    }
    stickyGoal = goalIdx;
    // all objectives held: defend the heaviest one instead of wandering to map centre
    let defendIdx = -1;
    if (goalIdx < 0 && objs.length) { defendIdx = objs.reduce((b, ob, i) => ob.weight > objs[b].weight ? i : b, 0); }
    // v7 roles: bound persistently to unit id, assigned once (sorted ids: last = flank),
    // never derived from alive-list index. If the flank hull dies, promote the highest-id
    // survivor once, so 2 survivors still split 1 centre / 1 flank.
    for (const u of alive) if (!unitState.has(u.id))
      unitState.set(u.id, { hist: [], escapeUntil: -1, escapeHeading: -1, blockedRun: 0, escapeCooldownUntil: -1, role: null, progress: null });
    if (alive.some(u => unitState.get(u.id).role === null) && ![...unitState.values()].some(st => st.role)) {
      const ids = alive.map(u => u.id).sort((a, b) => a - b);
      ids.forEach((id, k) => { unitState.get(id).role = k === ids.length - 1 && ids.length >= 2 ? "flank" : "main"; });
    }
    for (const u of alive) { const st = unitState.get(u.id); if (!st.role) st.role = "main"; }
    if (alive.length >= 2 && !alive.some(u => unitState.get(u.id).role === "flank")) {
      const promote = alive.reduce((b, u) => u.id > b.id ? u : b, alive[0]);
      unitState.get(promote.id).role = "flank";
    }

    let centreIdx = -1;
    if (objs.length) centreIdx = objs.reduce((b, ob, i) => ob.weight > objs[b].weight ? i : b, 0);
    const centreHeld = centreIdx >= 0 && objs[centreIdx].owner === side && objs[centreIdx].state === "held";
    if (centreHeld) { goalIdx = centreIdx; stickyGoal = centreIdx; }

    // v7 flank allocation: v5 roaming while centre is open (capture flanks, then help centre),
    // but allocation includes already-held flanks and is sticky once centre is held: the flank
    // hull returns to / stays on its held flank instead of leaving it for a nearer unheld one.
    let flankIdx = -1, flankScore = -1;
    objs.forEach((ob, i) => {
      if (i === goalIdx || (ob.owner === side && ob.state === "held")) return;
      const d = fieldAt(fields.objectives[i], cx, cy);
      const sc = ob.weight / (1 + (isFinite(d) ? d : 200));
      if (sc > flankScore) { flankScore = sc; flankIdx = i; }
    });
    if (centreHeld) {
      if (stickyFlank >= 0 && stickyFlank !== centreIdx && objs[stickyFlank] && objs[stickyFlank].owner === side && objs[stickyFlank].state === "held")
        flankIdx = stickyFlank;
      else {
        let bestD = Infinity;
        objs.forEach((ob, i) => { if (i === centreIdx) return; const d = fieldAt(fields.objectives[i], spawn[0], spawn[1]); if (d < bestD) { bestD = d; flankIdx = i; } });
      }
    }
    if (flankIdx >= 0) stickyFlank = flankIdx;

    // shared focus target: weakest contact any of us can shoot, else nearest to squad centre
    let focus = null, focusScore = Infinity;
    for (const c of o.contacts) {
      const inRange = alive.some(u => dist(u.x, u.y, c.x, c.y) <= (rules.units[u.kind].gun.maxRange || 0));
      const s = inRange ? c.hpFrac : FP * 2 + dist(cx, cy, c.x, c.y) / FP;
      if (s < focusScore) { focusScore = s; focus = c; }
    }

    const units = [];
    alive.forEach((u, idx) => {
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      let st = unitState.get(u.id);
      if (!st) { st = { hist: [], escapeUntil: -1, escapeHeading: -1, blockedRun: 0, escapeCooldownUntil: -1, role: "main", progress: null }; unitState.set(u.id, st); }

      const target = focus;
      const best = target ? dist(u.x, u.y, target.x, target.y) : Infinity;
      let aim = target ? [target.x, target.y] : null;
      if (target && target.speed) {
        const rad = (target.heading / FULL) * 2 * Math.PI;
        const flight = Math.max(4, best / (spec.gun.shellSpeed || FP));
        aim = [Math.round(target.x + Math.cos(rad) * target.speed * flight), Math.round(target.y + Math.sin(rad) * target.speed * flight)];
      }

      // --- decide movement goal ---
      const outOfAmmo = u.ammo === 0;
      const inFight = target && best < spec.gun.maxRange * 0.75 && u.kind !== "scout" && !outOfAmmo;
      let field = null, goalPoint = null;
      if (outOfAmmo) { field = fields.spawn; goalPoint = spawn; }
      else if (!inFight) {
        const myIdx = (st.role === "flank" && flankIdx >= 0 && (alive.length >= 3 || centreHeld || (objs[flankIdx].owner === side && objs[flankIdx].state === "held"))) ? flankIdx : goalIdx; st.myIdx = myIdx;
        if (myIdx >= 0) { field = fields.objectives[myIdx]; goalPoint = [objs[myIdx].x, objs[myIdx].y]; }
        else if (defendIdx >= 0) { field = fields.objectives[defendIdx]; goalPoint = [objs[defendIdx].x, objs[defendIdx].y]; }
        else { field = fields.hill; goalPoint = hill; }
      }
      if (u.kind === "artillery") { field = null; goalPoint = target && best < spec.gun.minRange * 1.5 ? [u.x * 2 - target.x, u.y * 2 - target.y] : null; }

      // formation offset so the three hulls don't converge on one point and deadlock
      const slotAng = ((u.id % 3) / 3) * 2 * Math.PI + (side ? Math.PI : 0);
      const slotR = goalPoint && dist(u.x, u.y, goalPoint[0], goalPoint[1]) < FP * 14 ? FP * 3.2 : FP * 1.6;

      // holding: inside our objective radius and we own it -> sit still (accuracy, no jitter)
      const myObj = (st.myIdx >= 0 && objs[st.myIdx]) ? objs[st.myIdx] : null;
      const inMyObj = myObj && dist(u.x, u.y, myObj.x, myObj.y) < (myObj.radius || FP * 5) * 0.85;
      const holding = inMyObj && myObj.owner === side && myObj.state === "held" && !outOfAmmo;
      // contested but no contact (forest LOS stalemate): push across centre toward enemy side
      if (inMyObj && myObj.state === "contested" && !target && !outOfAmmo && field) {
        goalPoint = [myObj.x + (side === 0 ? FP * 4 : -FP * 4), myObj.y];
      }
      // stuck detection: hist only while canMove (deployment window caused tick-40 false escape
      // for every unit in v3's first live set); grace + cooldown stop the escape loop.
      if (o.canMove) { st.hist.push([o.tick, u.x, u.y]); if (st.hist.length > 45) st.hist.shift(); }
      else st.hist.length = 0;
      const old = st.hist[0] || [o.tick, u.x, u.y];
      const wantsMove = !!field && o.canMove && !inFight && !holding;
      // v7: escape ends once displaced >2 tiles from where it started (or 55-tick cap)
      if (o.tick <= st.escapeUntil && dist(u.x, u.y, st.escapeStartX ?? u.x, st.escapeStartY ?? u.y) > FP * 2) {
        st.escapeUntil = -1; st.escapeCooldownUntil = o.tick + 70; st.hist.length = 0; st.progress = null;
      }
      let escaping = o.tick <= st.escapeUntil && wantsMove;
      const canEscape = wantsMove && !escaping && o.tick > 120 && o.tick > st.escapeCooldownUntil;
      st.blockedRun = u.blocked ? st.blockedRun + 1 : 0;
      if (canEscape && ((o.tick - old[0] >= 40 && dist(u.x, u.y, old[1], old[2]) < FP * 0.5) || st.blockedRun >= 12))
        startEscape(u, st, field, alive, o.tick);
      // v7 long no-progress: field value not improving and barely displaced for 300 ticks ->
      // blacklist the tile ahead (heavy cost penalty) and recompute distance fields so the
      // route bends around whatever the hull keeps snagging on; then escape.
      if (wantsMove && !escaping && o.tick > st.escapeUntil) {
        const fv = fieldAt(field, u.x, u.y);
        if (!st.progress || st.progress.idx !== st.myIdx || fv < st.progress.fv - 2 || dist(u.x, u.y, st.progress.x, st.progress.y) > FP * 3)
          st.progress = { tick: o.tick, x: u.x, y: u.y, fv, idx: st.myIdx };
        else if (o.tick - st.progress.tick >= 300) {
          const rad = (u.heading / FULL) * 2 * Math.PI;
          const tx = Math.floor((u.x + Math.cos(rad) * FP * 1.5) / FP), ty = Math.floor((u.y + Math.sin(rad) * FP * 1.5) / FP);
          const ti = ty * map.width + tx;
          if (tx >= 0 && ty >= 0 && tx < map.width && ty < map.height && !blacklist.has(ti) && isFinite(costGrid[ti])) {
            blacklist.add(ti); costGrid[ti] += 14;
            if (o.tick - lastFieldRecompute >= 200) { recomputeFields(); lastFieldRecompute = o.tick; field = st.myIdx >= 0 ? fields.objectives[st.myIdx] : fields.spawn; }
          }
          st.progress = null;
          if (o.tick > 120) startEscape(u, st, field, alive, o.tick);
        }
      } else if (!wantsMove) st.progress = null;
      escaping = o.tick <= st.escapeUntil && wantsMove;
      // still blocked mid-escape: re-probe, avoiding the heading that just failed
      if (escaping && o.tick >= (st.escapeReprobeAt ?? Infinity) && (st.blockedRun >= 8 || dist(u.x, u.y, st.escapeStartX, st.escapeStartY) < FP * 0.5)) {
        const h = probeEscapeHeading(u, field, alive, st.escapeHeading);
        if (h >= 0) st.escapeHeading = h;
        st.escapeReprobeAt = o.tick + 20; st.blockedRun = 0;
      }

      if (holding && o.canMove) { order.throttle = 0; order.steer = 0; }
      else if (escaping) {
        // v7 escape: drive toward the probed heading, forward if it is in the front half,
        // reverse (rear-first) if behind; steer aligns hull/rear to that heading.
        const d = angDiff(u.heading, st.escapeHeading);
        if (Math.abs(d) <= FULL / 4) {
          order.steer = Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP)));
          order.throttle = Math.abs(d) > 512 ? Math.round(FP * 0.35) : FP;
        } else {
          const rd = angDiff((u.heading + FULL / 2) & (FULL - 1), st.escapeHeading);
          order.steer = Math.max(-FP, Math.min(FP, Math.round((rd / spec.turnRate) * FP)));
          order.throttle = -FP;
        }
      } else if (field && o.canMove) {
        // desired point = goal + formation slot; heading scored by distance-field gradient at a
        // 3-tile probe plus deviation penalty, so we route around rivers/buildings, not into them
        const gx = goalPoint[0] + Math.cos(slotAng) * slotR, gy = goalPoint[1] + Math.sin(slotAng) * slotR;
        const nearGoal = dist(u.x, u.y, gx, gy) < FP * 1.2;
        if (!nearGoal) {
          const want0 = angleTo(u.x, u.y, gx, gy);
          let want = want0, bestScore = Infinity;
          for (let k = -8; k <= 8; k++) {
            const a = (want0 + k * 128) & (FULL - 1); // fan +-90 deg in 11.25 deg steps
            const rad = (a / FULL) * 2 * Math.PI;
            const px = u.x + Math.cos(rad) * FP * 3, py = u.y + Math.sin(rad) * FP * 3;
            if (!passable(px, py) || !passable(u.x + Math.cos(rad) * FP * 1.5, u.y + Math.sin(rad) * FP * 1.5)) continue;
            let score = fieldAt(field, px, py) + Math.abs(k) * 0.35;
            // friendly separation: don't steer into a squadmate
            for (const v of alive) {
              if (v.id === u.id) continue;
              const d = dist(px, py, v.x, v.y);
              if (d < FP * 3) score += (FP * 3 - d) / FP * 2.5;
            }
            if (score < bestScore) { bestScore = score; want = a; }
          }
          const d = angDiff(u.heading, want);
          order.steer = Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP)));
          order.throttle = Math.abs(d) > 512 ? Math.round(FP * 0.35) : FP;
        }
      } else if (goalPoint && o.canMove && u.kind === "artillery") {
        const want = angleTo(u.x, u.y, goalPoint[0], goalPoint[1]);
        const d = angDiff(u.heading, want);
        order.steer = Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP)));
        order.throttle = FP;
      }

      // --- weapons ---
      if (target && !outOfAmmo) {
        if (spec.gun.mode === "none") {
          if (spec.secondary && u.reload2 === 0 && best <= spec.secondary.maxRange) order.fire = true;
        } else if (spec.gun.mode === "direct") {
          order.aimAt = aim;
          const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, aim[0], aim[1]))) <= spec.gun.aimTolerance;
          // friendly fire (s3): hold if a squadmate stands in the firing lane
          let laneBlocked = false;
          if (rules.friendlyFire) for (const v of alive) {
            if (v.id === u.id) continue;
            const vx = v.x - u.x, vy = v.y - u.y, tx = aim[0] - u.x, ty = aim[1] - u.y;
            const t2 = tx * tx + ty * ty; if (!t2) continue;
            const t = (vx * tx + vy * ty) / t2;
            if (t > 0.05 && t < 0.95 && Math.hypot(vx - tx * t, vy - ty * t) < FP * 1.1) { laneBlocked = true; break; }
          }
          if (u.reload === 0 && aimed && best <= spec.gun.maxRange && !laneBlocked) order.fire = true;
        } else if (u.reload === 0 && best >= spec.gun.minRange && best <= spec.gun.maxRange) {
          order.fire = [target.x, target.y];
        }
      }
      units.push(order);
    });
    return { units };
  },
};
