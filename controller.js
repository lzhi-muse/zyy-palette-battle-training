// zyy-palette v3 (STANDBY - do not upload until the v2 100-set promotedby count is done)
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

let rules, map, side, hill, spawn, fields, unitState, stickyGoal, costGrid;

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
    fields = { objectives: (h.objectives || []).map(o => distanceField(Math.floor(o.x / FP), Math.floor(o.y / FP))),
               spawn: distanceField(sp[0], sp[1]), hill: (h.objectives || []).length ? null : distanceField(map.width >> 1, map.height >> 1) };
    unitState = new Map(); stickyGoal = -1;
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
      if (!st) { st = { hist: [], escapeUntil: -1, escapeDir: 1, blockedRun: 0 }; unitState.set(u.id, st); }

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
        if (goalIdx >= 0) { field = fields.objectives[goalIdx]; goalPoint = [objs[goalIdx].x, objs[goalIdx].y]; }
        else if (defendIdx >= 0) { field = fields.objectives[defendIdx]; goalPoint = [objs[defendIdx].x, objs[defendIdx].y]; }
        else { field = fields.hill; goalPoint = hill; }
      }
      if (u.kind === "artillery") { field = null; goalPoint = target && best < spec.gun.minRange * 1.5 ? [u.x * 2 - target.x, u.y * 2 - target.y] : null; }

      // formation offset so the three hulls don't converge on one point and deadlock
      const slotAng = (idx / Math.max(1, alive.length)) * 2 * Math.PI + (side ? Math.PI : 0);
      const slotR = goalPoint && dist(u.x, u.y, goalPoint[0], goalPoint[1]) < FP * 14 ? FP * 3.2 : FP * 1.6;

      // stuck detection: intended to move but barely displaced over the last 2 s
      st.hist.push([o.tick, u.x, u.y]); if (st.hist.length > 45) st.hist.shift();
      const old = st.hist[0];
      const wantsMove = !!field && o.canMove && !inFight;
      if (wantsMove && o.tick - old[0] >= 40 && dist(u.x, u.y, old[1], old[2]) < FP * 0.5 && o.tick > st.escapeUntil) {
        st.escapeUntil = o.tick + 22; st.escapeDir = -st.escapeDir; st.hist.length = 0;
      }
      st.blockedRun = u.blocked ? st.blockedRun + 1 : 0;
      if (wantsMove && st.blockedRun >= 12 && o.tick > st.escapeUntil) {
        st.escapeUntil = o.tick + 22; st.escapeDir = -st.escapeDir; st.blockedRun = 0;
      }

      if (o.canMove && o.tick <= st.escapeUntil && wantsMove) {
        // escape: reverse while turning toward the more open side, timed, then resume gradient
        order.throttle = -FP;
        order.steer = st.escapeDir * FP;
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
