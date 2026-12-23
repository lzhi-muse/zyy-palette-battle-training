// zyy-palette v11: v10 + centre-rush early warning/flank recall, rear-arc for any MBT at 5 tiles,
//  hpFrac unit fix (contacts report 0..65536, v10 facing/finish compared vs 0..1 = dead code),
//  focus = weakest+distance, centre delay when outnumbered, missile shoot-and-scoot,
//  endgame single-missile decision (press/kite/point/drag by hp/ammo/score/time, committed 200t).
 // v10 = v9 (front armor + push into enemy-held objective) + situation branches:
 //  rear: flank MBT, when a main hull engages the focus target, drives to 7 tiles behind
 //    it (rear armor 4 vs front 20; shell 41 vs 25 dmg). s3 only (centre weight>=4):
 //    in urban equal points leaving the far point loses the game (33% h2h ungated).
 //  support: hurt teammate (<55%) with enemy within 16 tiles -> that enemy becomes our
 //    target; if we cannot shoot it yet, drive to 11 tiles from it (fast support).
 //    s3 only for the same urban reason.
 //  swap: hurt hull (<38%) falls back INSIDE the objective, healthy mate fronts
 //    (not retreat-to-spawn, which conceded the point at 40% in v6 tests).
 //  dodge: step aside from incoming artillery landing within 4 tiles.
 //  comp: draft by objective weights - s3 (centre w4): 2 MBT + 1 missile (cost 12);
 //    urban: 3 MBT. Missile kites 22-36 band, stages 13 tiles behind objective toward
 //    spawn when no contact, locks/fires focus, resupplies at spawn when empty.
 // Ablation vs v9, s3 100g each (baseline mirror 46W): rear-only 65, support-only 55,
 //  swap 46, cover-slot 43 (REJECTED - moving to forest/high slot inside objective),
 //  facing-target 47, crossfire slots 47, dodge 46, finish-push 46. Rear dist 7 > 9 > 12.
 // Validation: 3MBT v10 vs v9 s3 fresh 200g 69%; house400 s3 97.0% (v9 96.8%);
 //  urban vs v9 200g 44% (many draws, mirror 42%); vs local missile bot 67%.
 // Comp (s3, house200 / vs v9-3MBT 200g): 3MBT 98.0% / 58%; 2MBT+missile 94.5% / 64%;
 //  2drone+2missile (missile bot) 65.5% / 41.5%. 2MBT+missile vs 3MBT-v10 200g 55%,
 //  vs missile bot 79.5%. 2MBT+drone+missile = 14 > budget 12, illegal.
 //  Urban 2MBT+missile vs v9 only 20% -> draft gate keeps 3MBT there.
 // Flip-flops up vs v9 (s3 ~1.1/game, blocked ~6.5%) - price of rear/support movement,
 //  win rate still strongly positive.
const FP = 65536;
const V10 = { rear:1, support:1, swap:1, cover:0, facing:1, cross:0, dodge:1, finish:1 };
const FULL = 4096;

let rules, map, side, hill, spawn, spawnTile, objPoints, fields, unitState, flankPhase, mainBadSince, mainHeldSince, costGrid, blacklist, lastFieldRecompute;

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function tilePassable(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  return (rules.terrainSpeed[map.terrain[ty * map.width + tx]] ?? 0) > 0;
}
function passable(x, y) { return tilePassable(Math.floor(x / FP), Math.floor(y / FP)); }
function terrainAt(x,y){ const tx=Math.floor(x/FP),ty=Math.floor(y/FP); if(tx<0||ty<0||tx>=map.width||ty>=map.height) return -1; return map.terrain[ty*map.width+tx]; }
function heightAt(x,y){ const tx=Math.max(0,Math.min(map.width-1,Math.floor(x/FP))),ty=Math.max(0,Math.min(map.height-1,Math.floor(y/FP))); return (map.heights&&map.heights[ty*map.width+tx])||0; }
// expected MBT shell damage by target facing toward us: front 25 / side 35 / rear 41
function facingDamage(u,c){ const d=Math.abs(angDiff(c.heading??0, angleTo(c.x,c.y,u.x,u.y))); return d<=683?25:(d>=2731?41:35); }
function coverScore(x,y,enemy){ let sc=0; const t=terrainAt(x,y); if(t===1)sc+=3; if(t===5)sc-=1;
  sc+=Math.min(3,heightAt(x,y)/40);
  if(enemy){ const dx=enemy.x-x,dy=enemy.y-y,L=Math.hypot(dx,dy)||1;
    for(const r of [1.5,2.5]) if(!passable(x+dx/L*FP*r,y+dy/L*FP*r)) sc+=2.5; }
  return sc; }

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
    const pick = (h.objectives||[]).some(o=>o.weight>=4) ? ["mbt","mbt","missile"] : ["mbt","mbt","mbt"];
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
    unitState = new Map(); flankPhase = "flank"; mainBadSince = -1; mainHeldSince = -1;
    blacklist = new Set(); lastFieldRecompute = -9999;
  },

  tick(o) {
    const alive = o.units.filter(u => u.alive);
    if (!alive.length) return { units: [] };
    const cx = alive.reduce((s, u) => s + u.x, 0) / alive.length;
    const cy = alive.reduce((s, u) => s + u.y, 0) / alive.length;

    // v8 sticky objective assignment, computed from static weights + spawn distance only,
    // NEVER excluding held objectives: capturing a point must not flip the goal away from
    // it (that exclusion was the urban in/out flip-flop). Main hulls defend the heaviest
    // objective, tie-break nearest to spawn (urban equal weight-3 pair: near point).
    // Flank hull takes the heaviest other objective; when its weight >= main weight the
    // tie-break is farthest from spawn (urban: grab/contest the far weight-3 point),
    // otherwise best weight/distance from spawn (s3 flank).
    const objs = o.objectives || [];
    let mainIdx = -1, flankIdx = -1;
    if (objs.length) {
      let bestKey = null;
      objs.forEach((ob, i) => {
        const d = fieldAt(fields.objectives[i], spawn[0], spawn[1]);
        const key = [ob.weight, -(isFinite(d) ? d : 999)];
        if (!bestKey || key[0] > bestKey[0] || (key[0] === bestKey[0] && key[1] > bestKey[1])) { bestKey = key; mainIdx = i; }
      });
      let flankKey = null;
      objs.forEach((ob, i) => {
        if (i === mainIdx) return;
        const d = fieldAt(fields.objectives[i], spawn[0], spawn[1]);
        const dd = isFinite(d) ? d : 999;
        // equal-or-heavier flank (urban): far point. Lighter flank (s3): near/best value.
        const key = ob.weight >= objs[mainIdx].weight ? [ob.weight, dd] : [ob.weight / (1 + dd), 0];
        if (!flankKey || key[0] > flankKey[0] || (key[0] === flankKey[0] && key[1] > flankKey[1])) { flankKey = key; flankIdx = i; }
      });
    }
    const goalIdx = mainIdx;
    const defendIdx = mainIdx;
    const heldByUs = i => i >= 0 && objs[i] && objs[i].owner === side && objs[i].state === "held";
    const mainHeld = heldByUs(mainIdx), flankHeld = heldByUs(flankIdx);
    // Flank help phase (s3 only, main strictly heavier): leave a held flank to help main,
    // sticky until main is held so the vacated flank flipping to empty cannot turn the
    // hull back midway. Equal-weight urban: never leave the far point for the near one.
    // Hysteresis: main state flickers held/contested as enemies step in/out of the
    // circle; without sustained-state gates the flank hull ping-pongs between flank
    // and main, arriving at neither (s3 seed 1401181143: 20 flip-flops). Enter help
    // only after main is contested/enemy-held for 100 ticks; leave help only after
    // main is held for 200 ticks.
    const nearMain = mainIdx>=0 ? o.contacts.filter(c=>dist(c.x,c.y,objs[mainIdx].x,objs[mainIdx].y)<FP*20).length : 0;
    const mainBad = mainIdx >= 0 && (!mainHeld
      && (objs[mainIdx].state === "contested" || (objs[mainIdx].owner !== null && objs[mainIdx].owner !== side)) || nearMain>=2);
    if (mainBad) { if (mainBadSince < 0) mainBadSince = o.tick; } else mainBadSince = -1;
    if (mainHeld) { if (mainHeldSince < 0) mainHeldSince = o.tick; } else mainHeldSince = -1;
    if (flankPhase === "flank" && flankIdx >= 0
        && objs[mainIdx].weight > objs[flankIdx].weight
        && mainBadSince >= 0 && o.tick - mainBadSince >= 40) flankPhase = "help";
    else if (flankPhase === "help" && (flankIdx < 0
        || (mainHeldSince >= 0 && o.tick - mainHeldSince >= 200))) flankPhase = "flank";

    // v7 roles: bound persistently to unit id, assigned once (sorted ids: last = flank),
    // never derived from alive-list index. If the flank hull dies, promote the highest-id
    // survivor once, so 2 survivors still split 1 main / 1 flank.
    for (const u of alive) if (!unitState.has(u.id))
      unitState.set(u.id, { hist: [], escapeUntil: -1, escapeHeading: -1, blockedRun: 0, escapeCooldownUntil: -1, role: null, progress: null, fight: null });
    if (alive.some(u => unitState.get(u.id).role === null) && ![...unitState.values()].some(st => st.role)) {
      const ids = alive.filter(u=>u.kind==="mbt"||u.kind==="scout"||u.kind==="apc").map(u => u.id).sort((a, b) => a - b);
      ids.forEach((id, k) => { unitState.get(id).role = k === ids.length - 1 && ids.length >= 2 ? "flank" : "main"; });
      for (const u of alive) if (u.kind==="missile"||u.kind==="drone") unitState.get(u.id).role = "support";
    }
    for (const u of alive) { const st = unitState.get(u.id); if (!st.role) st.role = "main"; }
    if (alive.length >= 2 && !alive.some(u => unitState.get(u.id).role === "flank")) {
      const caps = alive.filter(u=>u.kind==="mbt"||u.kind==="scout"||u.kind==="apc");
      const promote = caps.length>=2 ? caps.reduce((b, u) => u.id > b.id ? u : b, caps[0]) : null;
      if (promote)
      unitState.get(promote.id).role = "flank";
    }

    // shared focus target: weakest contact any of us can shoot, else nearest to squad centre
    let focus = null, focusScore = Infinity;
    for (const c of o.contacts) {
      const inRange = alive.some(u => dist(u.x, u.y, c.x, c.y) <= (rules.units[u.kind].gun.maxRange || 0));
      const s = inRange ? c.hpFrac/FP + dist(cx, cy, c.x, c.y)/FP/60 : FP * 2 + dist(cx, cy, c.x, c.y) / FP;
      if (s < focusScore) { focusScore = s; focus = c; }
    }

    const units = [];
    alive.forEach((u, idx) => {
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      let st = unitState.get(u.id);
      if (!st) { st = { hist: [], escapeUntil: -1, escapeHeading: -1, blockedRun: 0, escapeCooldownUntil: -1, role: "main", progress: null }; unitState.set(u.id, st); }

      let target = focus;
      // v10 facing: prefer a contact exposing side/rear to THIS hull (expected damage),
      // but only among contacts in our range and not much healthier than focus.
      if (V10.facing && o.contacts.length>1) {
        let bs=Infinity;
        for (const c of o.contacts) { const d=dist(u.x,u.y,c.x,c.y); if(d>spec.gun.maxRange) continue;
          const sc=(c.hpFrac/FP)*1.6-(facingDamage(u,c)-25)/28+d/FP/90;
          if(sc<bs){bs=sc;target=c;} }
      }
      // v10 support: teammate hurt and an enemy is close to them -> that enemy is our
      // target (support fire), whoever it is. Fast support, not flank recall to a point.
      let supportContact=null, supportMate=null;
      if (V10.support && mainIdx>=0 && objs[mainIdx].weight>=4) for (const v of alive) { if(v.id===u.id) continue;
        const foes=o.contacts.filter(c=>dist(v.x,v.y,c.x,c.y)<FP*16);
        const hpF=v.hp/v.maxHp;
        if(dist(u.x,u.y,v.x,v.y)>FP*36 && hpF<0.40) continue; // cannot arrive in time: keep point/trade instead
        if(!foes.length || !(hpF<0.55 || (hpF<0.78 && foes.length>=2))) continue;
        supportContact=foes[0]; supportMate=v; break; }
      if (supportContact) target=supportContact;
      const best = target ? dist(u.x, u.y, target.x, target.y) : Infinity;
      let aim = target ? [target.x, target.y] : null;
      if (target && target.speed) {
        const rad = (target.heading / FULL) * 2 * Math.PI;
        const flight = Math.max(4, best / (spec.gun.shellSpeed || FP));
        aim = [Math.round(target.x + Math.cos(rad) * target.speed * flight), Math.round(target.y + Math.sin(rad) * target.speed * flight)];
      }

      // --- decide movement goal ---
      const outOfAmmo = u.ammo === 0;
      // assigned objective (v8 sticky): flank hull to flankIdx in flank phase, subject to
      // survivor split rules; everyone else to mainIdx. Split is preserved with 2 alive
      // when main is held (s3) or flank weight >= main weight (urban equal points).
      const splitOk = alive.length >= 3 || mainHeld || flankHeld
        || (flankIdx >= 0 && objs[flankIdx].weight >= objs[mainIdx].weight);
      const myIdx = (st.role === "flank" && flankIdx >= 0 && flankPhase === "flank" && alive.length >= 2 && splitOk && (objs[mainIdx].weight<4 || (o.tick>900 && mainHeld)))
        ? flankIdx : goalIdx;
      st.myIdx = myIdx;
      // v8 inFight timeout: track shots + focus hp; long zero-damage freeze (e.g. firing
      // into a building) breaks the movement freeze for 240 ticks. Weapons stay free.
      const inFightRaw = target && best < spec.gun.maxRange * 0.75 && !(myIdx>=0 && objs[myIdx] && dist(u.x,u.y,objs[myIdx].x,objs[myIdx].y) >= (objs[myIdx].radius||FP*5)*1.3 && objs[myIdx].owner===1-side && objs[myIdx].state==="held") && u.kind !== "scout" && u.kind !== "missile" && u.kind !== "drone" && !outOfAmmo;
      if (target) {
        if (!st.fight || st.fight.targetId !== target.id || o.tick - st.fight.lastSeen > 60)
          st.fight = { targetId: target.id, since: o.tick, lastSeen: o.tick, lastHp: target.hpFrac,
                       lastDamageTick: o.tick, shots: 0, breakUntil: -1, breaks: 0, reposPoint: null };
        const f = st.fight;
        if (target.hpFrac < f.lastHp) { f.lastDamageTick = o.tick; f.shots = 0; f.since = o.tick; }
        f.lastHp = Math.min(f.lastHp, target.hpFrac);
        f.lastSeen = o.tick;
        if (inFightRaw && o.tick > f.breakUntil
            && ((f.shots >= 3 && o.tick - f.lastDamageTick >= 160)
                || (o.tick - f.since >= 420 && o.tick - f.lastDamageTick >= 300))) {
          f.breakUntil = o.tick + 240; f.breaks++;
          f.shots = 0; f.since = o.tick; f.lastDamageTick = o.tick;
          // reposition point: if already inside the assigned objective, shift across it
          // (perpendicular to the target bearing) to change the firing angle without
          // leaving the circle; otherwise movement to the objective is the reposition.
          f.reposPoint = null;
          const ob = myIdx >= 0 ? objs[myIdx] : null;
          if (ob && dist(u.x, u.y, ob.x, ob.y) < (ob.radius || FP * 5)) {
            const dir = Math.atan2(target.y - u.y, target.x - u.x) + (f.breaks % 2 ? Math.PI / 2 : -Math.PI / 2);
            const rr = (ob.radius || FP * 5) * 0.55;
            f.reposPoint = [Math.round(ob.x + Math.cos(dir) * rr), Math.round(ob.y + Math.sin(dir) * rr)];
          }
        }
      } else if (st.fight && o.tick - st.fight.lastSeen > 60) st.fight = null;
      const fightBreak = !!(st.fight && o.tick <= st.fight.breakUntil);
      const inFight = inFightRaw && !fightBreak;
      let field = null, goalPoint = null, directGoal = false;
      if (outOfAmmo) { field = fields.spawn; goalPoint = spawn; }
      else if (!inFight) {
        if (myIdx >= 0) { field = fields.objectives[myIdx]; goalPoint = [objs[myIdx].x, objs[myIdx].y]; }
        else if (defendIdx >= 0) { field = fields.objectives[defendIdx]; goalPoint = [objs[defendIdx].x, objs[defendIdx].y]; }
        else { field = fields.hill; goalPoint = hill; }
        if (fightBreak && st.fight.reposPoint) goalPoint = st.fight.reposPoint;
      }
      if (u.kind === "artillery") { field = null; goalPoint = target && best < spec.gun.minRange * 1.5 ? [u.x * 2 - target.x, u.y * 2 - target.y] : null; }

      // formation offset so the three hulls don't converge on one point and deadlock
      const slotAng = ((u.id % 3) / 3) * 2 * Math.PI + (side ? Math.PI : 0);
      const goalHeld = myIdx >= 0 && heldByUs(myIdx) && !fightBreak;
      const slotR = directGoal ? 0 : fightBreak && st.fight.reposPoint ? 0
        : goalPoint && dist(u.x, u.y, goalPoint[0], goalPoint[1]) < FP * 14 ? FP * (goalHeld ? (V10.cross?3.4:2.2) : 3.2) : FP * 1.6;

      // holding (v8, any held objective): inside our assigned objective and we own it ->
      // sit still (accuracy, no jitter, no in/out). Also: sole friendly occupant of ANY
      // held objective at least as heavy as the assigned one holds instead of leaving it
      // to flip empty. Fight-break reposition overrides holding.
      const myObj = (st.myIdx >= 0 && objs[st.myIdx]) ? objs[st.myIdx] : null;
      const inMyObj = myObj && dist(u.x, u.y, myObj.x, myObj.y) < (myObj.radius || FP * 5) * 0.9;
      let holding = inMyObj && myObj.owner === side && myObj.state === "held" && !outOfAmmo && !fightBreak;
      if (!holding && !outOfAmmo && !fightBreak) {
        for (let i = 0; i < objs.length; i++) {
          const ob = objs[i];
          if (!heldByUs(i) || ob.weight < (myObj ? myObj.weight : 0)) continue;
          if (dist(u.x, u.y, ob.x, ob.y) >= (ob.radius || FP * 5) * 0.9) continue;
          const othersInside = alive.some(v => v.id !== u.id && dist(v.x, v.y, ob.x, ob.y) < (ob.radius || FP * 5));
          if (!othersInside) { holding = true; break; }
        }
      }
      // ---- v10 situation branches ----
      const hpFrac = u.hp/u.maxHp;
      const soleHolder = holding && myObj && !alive.some(v=>v.id!==u.id&&dist(v.x,v.y,myObj.x,myObj.y)<(myObj.radius||FP*5));
      // dodge artillery: incoming landing near us -> step aside (direct goal), keep in obj if possible
      if (V10.dodge && o.incoming) for (const inc of o.incoming) {
        if (dist(u.x,u.y,inc.x,inc.y)<FP*4) { const a=Math.atan2(u.y-inc.y,u.x-inc.x);
          goalPoint=[Math.round(u.x+Math.cos(a)*FP*5),Math.round(u.y+Math.sin(a)*FP*5)];
          field=field||fields.spawn; directGoal=true; holding=false; break; } }
      // swap: hurt hull falls back INSIDE the objective (not retreat=concede), healthy mate fronts
      if (V10.swap && hpFrac<0.38 && inMyObj && !soleHolder && target && !directGoal) {
        const a=Math.atan2(u.y-target.y,u.x-target.x), rr=(myObj.radius||FP*5)*0.62;
        const gx=myObj.x+Math.cos(a)*rr, gy=myObj.y+Math.sin(a)*rr;
        if (passable(gx,gy) && dist(u.x,u.y,gx,gy)>FP*2.2) { goalPoint=[Math.round(gx),Math.round(gy)]; directGoal=true; holding=false; }
      }
      // cover: holding hull picks forest/high/covered slot inside objective
      if (V10.cover && holding && myObj && !directGoal && (u.reload>25||!target)) {
        let bestP=null,bestS=coverScore(u.x,u.y,target)+1.6;
        for(let k=0;k<16;k++){ const a=k/16*2*Math.PI;
          for(const rr of [0.35,0.65]){ const gx=myObj.x+Math.cos(a)*(myObj.radius||FP*5)*rr, gy=myObj.y+Math.sin(a)*(myObj.radius||FP*5)*rr;
            if(!passable(gx,gy)) continue;
            if(alive.some(v=>v.id!==u.id&&dist(v.x,v.y,gx,gy)<FP*3)) continue;
            const sc=coverScore(gx,gy,target)-dist(u.x,u.y,gx,gy)/FP*0.22;
            if(sc>bestS){bestS=sc;bestP=[Math.round(gx),Math.round(gy)];} } }
        if(bestP){goalPoint=bestP;directGoal=true;holding=false;}
      }
      // rear: flank hull, target engaged by a main hull in range -> drive to rear arc
      let rearGoal=false;
      if (V10.rear && mainIdx>=0 && flankIdx>=0 && objs[mainIdx].weight>=4 && target && alive.length>=2 && !soleHolder && !outOfAmmo) {
        const engaged=alive.some(v=>v.id!==u.id&&dist(v.x,v.y,target.x,target.y)<spec.gun.maxRange*0.85);
        const dT=dist(u.x,u.y,target.x,target.y);
        if (engaged && dT<spec.gun.maxRange*1.15 && facingDamage(u,target)<41) {
          const rad=((target.heading??0)/FULL)*2*Math.PI;
          const gx=target.x-Math.cos(rad)*FP*5, gy=target.y-Math.sin(rad)*FP*5;
          if(passable(gx,gy)){goalPoint=[Math.round(gx),Math.round(gy)];field=field||fields.spawn;directGoal=true;rearGoal=true;holding=false;}
        }
      }
      // support move: hurt mate, we cannot shoot the attacker yet, not sole holder -> go to mate
      if (V10.support && mainIdx>=0 && objs[mainIdx].weight>=4 && supportContact && supportMate && !soleHolder && !rearGoal
          && dist(u.x,u.y,supportContact.x,supportContact.y)>spec.gun.maxRange*0.8) {
        const a=Math.atan2(u.y-supportContact.y,u.x-supportContact.x);
        goalPoint=[Math.round(supportContact.x+Math.cos(a)*FP*11),Math.round(supportContact.y+Math.sin(a)*FP*11)];
        field=field||fields.spawn; directGoal=true; holding=false;
      }
      // v11 delay: outnumbered at centre while flank is away -> spawn-side edge, no frontal freeze
      if (u.kind==="mbt" && mainIdx>=0 && objs[mainIdx].weight>=4 && st.role==="main" && target && !directGoal && !soleHolder) {
        const foes=o.contacts.filter(c=>dist(c.x,c.y,objs[mainIdx].x,objs[mainIdx].y)<FP*22).length;
        const mates=alive.filter(v=>v.kind==="mbt"&&dist(v.x,v.y,objs[mainIdx].x,objs[mainIdx].y)<FP*22).length;
        if (foes>mates && dist(u.x,u.y,objs[mainIdx].x,objs[mainIdx].y)<FP*16) {
          const a=Math.atan2(spawn[1]-objs[mainIdx].y,spawn[0]-objs[mainIdx].x);
          const gx=objs[mainIdx].x+Math.cos(a)*(objs[mainIdx].radius||FP*5)*0.85;
          const gy=objs[mainIdx].y+Math.sin(a)*(objs[mainIdx].radius||FP*5)*0.85;
          if(passable(gx,gy)&&dist(u.x,u.y,gx,gy)>FP*2){goalPoint=[Math.round(gx),Math.round(gy)];directGoal=true;holding=false;}
        }
      }
      // finish: target nearly dead and we outnumber contacts -> close in, no freeze at range
      const finishPush = V10.finish && target && target.hpFrac/FP<0.30 && alive.length>=2 && o.contacts.length<=alive.length-1;
      if ((rearGoal||finishPush||(directGoal&&supportContact)) && inFight) { /* unfreeze below via wantsMove */ }
      st.v10Unfreeze = !!(rearGoal||finishPush||directGoal);
      // contested but no contact (forest LOS stalemate): push across centre toward enemy side
      if (inMyObj && myObj.state === "contested" && !target && !outOfAmmo && field) {
        goalPoint = [myObj.x + (side === 0 ? FP * 4 : -FP * 4), myObj.y];
      }
      // stuck detection: hist only while canMove (deployment window caused tick-40 false escape
      // for every unit in v3's first live set); grace + cooldown stop the escape loop.
      if (o.canMove) { st.hist.push([o.tick, u.x, u.y]); if (st.hist.length > 45) st.hist.shift(); }
      else st.hist.length = 0;
      const old = st.hist[0] || [o.tick, u.x, u.y];
      const wantsMove = !!field && o.canMove && (!inFight || st.v10Unfreeze) && !holding;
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

      if ((holding || (inFight && !st.v10Unfreeze)) && o.canMove && !escaping) {
        order.throttle = 0;
        if (target && u.reload > 15) {
          const d = angDiff(u.heading, angleTo(u.x, u.y, target.x, target.y));
          order.steer = Math.abs(d) > 256 ? Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP))) : 0;
        } else order.steer = 0;
      }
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
          for (let k = -16; k <= 16; k++) {
            const a = (want0 + k * 128) & (FULL - 1); // v8: full-circle fan in 11.25 deg steps.
            // v7's +-90 deg fan could not follow the distance-field gradient when the
            // route around an obstacle bends behind the hull: it circled at the objective
            // edge for thousands of ticks (s3 seed 1401181143: 47 transitions).
            const rad = (a / FULL) * 2 * Math.PI;
            const px = u.x + Math.cos(rad) * FP * 3, py = u.y + Math.sin(rad) * FP * 3;
            if (!passable(px, py) || !passable(u.x + Math.cos(rad) * FP * 1.5, u.y + Math.sin(rad) * FP * 1.5)) continue;
            let score = (directGoal || (fightBreak && st.fight.reposPoint) ? dist(px,py,goalPoint[0],goalPoint[1])/FP : fieldAt(field, px, py)) + Math.abs(k) * 0.35;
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

      // v11 missile endgame: alone vs (usually) one tank. Decide by hp/ammo/score/time and
      // COMMIT for 200 ticks (hesitation/flip-flop is the worst option). Sensor is 18 tiles,
      // so a lock alone needs closing to ~16; MBT outranges/outruns us, so press only when
      // the kill is actually on (shots needed <= ammo, <=2) or the score forces it.
      let endGoal=null;
      if (u.kind==="missile" && alive.length===1 && o.canMove && !escaping && mainIdx>=0) {
        const remain=(rules.maxTicks||4800)-o.tick;
        const lead=(o.score?o.score[side]-o.score[1-side]:0);
        const eHp=target?target.hpFrac/FP:null;
        const shots=eHp!==null?Math.max(1,Math.ceil(eHp*160/58)):99;
        if (!st.endMode || o.tick>=st.endUntil) {
          let mode;
          if (u.ammo===0) mode=(remain>800&&lead>=-400)?"resupply":"point";
          else if (target && shots<=u.ammo && shots===1) mode="press";
          else if (target && shots<=u.ammo && shots===2 && (hpFrac>0.55||lead<0)) mode="press";
          else if (lead>0 && remain<1000) mode="drag";
          else if (lead<=0) mode="point";
          else mode=target?"kite":"point";
          st.endMode=mode; st.endUntil=o.tick+200;
        }
        const mode=st.endMode, ob=objs[mainIdx];
        if (mode==="press" && target) {
          const d=dist(u.x,u.y,target.x,target.y)/FP, a=Math.atan2(u.y-target.y,u.x-target.x);
          // close to lock range; while reloading back off to 24 (kite), re-enter when ready
          const want=(u.reload>60&&d<24)?24:16;
          endGoal=[Math.round(target.x+Math.cos(a)*FP*want),Math.round(target.y+Math.sin(a)*FP*want)];
        } else if (mode==="kite" && target) {
          const d=dist(u.x,u.y,target.x,target.y)/FP, a=Math.atan2(u.y-target.y,u.x-target.x);
          if (d<24||d>34) endGoal=[Math.round(target.x+Math.cos(a)*FP*29),Math.round(target.y+Math.sin(a)*FP*29)];
          else endGoal=[u.x,u.y];
        } else if (mode==="drag") {
          // hold the flank point nearest spawn; if the tank closes in, fall back toward spawn
          const fo=flankIdx>=0?objs[flankIdx]:ob;
          endGoal=[fo.x,fo.y];
          if (target && dist(u.x,u.y,target.x,target.y)<FP*22) endGoal=[Math.round(spawn[0]),Math.round(spawn[1])];
        } else if (mode==="resupply") endGoal=[Math.round(spawn[0]),Math.round(spawn[1])];
        else endGoal=[ob.x,ob.y]; // point: contest centre, stop their scoring, no staging outside
        if (endGoal) {
          if (dist(u.x,u.y,endGoal[0],endGoal[1])>FP*1.5) {
            const want=angleTo(u.x,u.y,endGoal[0],endGoal[1]); const dd=angDiff(u.heading,want);
            order.steer=Math.max(-FP,Math.min(FP,Math.round((dd/spec.turnRate)*FP)));
            order.throttle=Math.abs(dd)>512?Math.round(FP*0.35):FP;
          } else { order.throttle=0; order.steer=0; }
        }
      }
      // v10 comp support: missile carrier kites in 22-36 band; v11 shoot-and-scoot after firing
      if (u.kind==="missile" && o.canMove && !escaping && !endGoal) {
        if (st.prevReload!==undefined && u.reload>st.prevReload+50 && target) {
          const a=Math.atan2(u.y-target.y,u.x-target.x)+(u.id%2?Math.PI/2:-Math.PI/2);
          st.scootUntil=o.tick+140; st.scootGoal=[Math.round(u.x+Math.cos(a)*FP*9),Math.round(u.y+Math.sin(a)*FP*9)];
        }
        st.prevReload=u.reload;
        if (st.scootGoal && o.tick<=st.scootUntil && !outOfAmmo) {
          const want=angleTo(u.x,u.y,st.scootGoal[0],st.scootGoal[1]); const dd=angDiff(u.heading,want);
          order.steer=Math.max(-FP,Math.min(FP,Math.round((dd/spec.turnRate)*FP)));
          order.throttle=dist(u.x,u.y,st.scootGoal[0],st.scootGoal[1])<FP*1.5?0:(Math.abs(dd)>512?Math.round(FP*0.35):FP);
        } else
        if (outOfAmmo) { /* field=spawn already */ }
        else if (!target && myObj) { const a=Math.atan2(spawn[1]-myObj.y,spawn[0]-myObj.x);
          const gx=myObj.x+Math.cos(a)*FP*13, gy=myObj.y+Math.sin(a)*FP*13;
          if(dist(u.x,u.y,gx,gy)>FP*2){ const want=angleTo(u.x,u.y,gx,gy); const dd=angDiff(u.heading,want);
            order.steer=Math.max(-FP,Math.min(FP,Math.round((dd/spec.turnRate)*FP)));
            order.throttle=Math.abs(dd)>512?Math.round(FP*0.35):FP; } else {order.throttle=0;order.steer=0;} }
        else if (target) { const d=dist(u.x,u.y,target.x,target.y)/FP;
          if (d>36||d<22){ const a=Math.atan2(u.y-target.y,u.x-target.x);
            goalPoint=[Math.round(target.x+Math.cos(a)*FP*31),Math.round(target.y+Math.sin(a)*FP*31)];
            field=fields.spawn; directGoal=true; holding=false; st.v10Unfreeze=true;
            const want=angleTo(u.x,u.y,goalPoint[0],goalPoint[1]); const dd=angDiff(u.heading,want);
            order.steer=Math.max(-FP,Math.min(FP,Math.round((dd/spec.turnRate)*FP)));
            order.throttle=Math.abs(dd)>512?Math.round(FP*0.35):FP;
          } else { order.throttle=0; order.steer=0; }
        }
      }
      if (u.kind==="drone" && o.canMove) {
        const anchor = target ? [target.x,target.y] : (myObj?[myObj.x,myObj.y]:hill);
        const base=Math.atan2(u.y-anchor[1],u.x-anchor[0])+0.6+Math.sin(o.tick/90)*0.25;
        const gx=anchor[0]+Math.cos(base)*FP*28, gy=anchor[1]+Math.sin(base)*FP*28;
        const dd=angDiff(u.heading,angleTo(u.x,u.y,gx,gy));
        order.steer=Math.max(-FP,Math.min(FP,Math.round((dd/spec.turnRate)*FP)));
        order.throttle=dist(u.x,u.y,gx,gy)<FP*2?0:FP;
      }
      // --- weapons ---
      if (target && !outOfAmmo) {
        if (spec.gun.mode === "none") {
          if (spec.secondary && u.reload2 === 0 && best <= spec.secondary.maxRange) { order.fire = true; if (st.fight) st.fight.shots++; }
        } else if (spec.gun.lockTicks) {
          order.target = target.id; order.aimAt = aim;
          if (u.reload===0 && u.lockTarget===target.id && u.lockTicks>=spec.gun.lockTicks
              && best>=spec.gun.minRange && best<=spec.gun.maxRange) { order.fire=true; if(st.fight)st.fight.shots++; }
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
          if (u.reload === 0 && aimed && best <= spec.gun.maxRange && !laneBlocked) { order.fire = true; if (st.fight) st.fight.shots++; }
        } else if (u.reload === 0 && best >= spec.gun.minRange && best <= spec.gun.maxRange) {
          order.fire = [target.x, target.y]; if (st.fight) st.fight.shots++;
        }
      }
      units.push(order);
    });
    return { units };
  },
};
