// Turns raw Warcraft Logs events into the stats shown on each tab.
// Abilities are grouped by name, so different ranks/IDs of the same spell count together.

const BUFF_TYPES = new Set(['applybuff', 'removebuff', 'refreshbuff', 'applybuffstack', 'removebuffstack']);
const DEBUFF_TYPES = new Set(['applydebuff', 'removedebuff', 'refreshdebuff', 'applydebuffstack', 'removedebuffstack']);
const CLASS_ORDER = ['Warrior', 'Paladin', 'Hunter', 'Rogue', 'Priest', 'Shaman', 'Mage', 'Warlock', 'Druid'];

export const dur = f => Math.max(1, f.endTime - f.startTime);

// Returns a function info -> index of the first matching entry in list, or -1.
// Entries are ability names (case-insensitive) or numeric spell IDs.
export function makeMatcher(list) {
  const ids = new Map();
  const names = new Map();
  (list || []).forEach((e, i) => {
    if (typeof e === 'number') { if (!ids.has(e)) ids.set(e, i); }
    else if (typeof e === 'string') { const k = e.trim().toLowerCase(); if (!names.has(k)) names.set(k, i); }
  });
  return info => {
    let best = names.has(info.key) ? names.get(info.key) : -1;
    for (const id of info.ids) {
      if (ids.has(id) && (best < 0 || ids.get(id) < best)) best = ids.get(id);
    }
    return best;
  };
}

const clamp = (t, a, b) => Math.min(b, Math.max(a, t));

function bump(m, a, b, n) {
  let x = m.get(a);
  if (!x) { x = new Map(); m.set(a, x); }
  x.set(b, (x.get(b) || 0) + n);
}

function seen(m, info, pid, n) {
  let s = m.get(info.key);
  if (!s) { s = { info, n: 0, players: new Set() }; m.set(info.key, s); }
  s.n += n;
  s.players.add(pid);
}

export function analyze(meta, fights, ev, cfg) {
  const actors = new Map(meta.masterData.actors.map(a => [a.id, a]));
  const abilityById = new Map(meta.masterData.abilities.map(a => [a.gameID, a]));
  const fightById = new Map(fights.map(f => [f.id, f]));
  const owner = id => { const a = actors.get(id); return (a && a.petOwner) || id; };

  const infos = new Map();
  const info = id => {
    const a = abilityById.get(id);
    const name = (a && a.name) || `Spell ${id}`;
    const key = name.toLowerCase();
    let i = infos.get(key);
    if (!i) { i = { key, name, icon: (a && a.icon) || null, ids: new Set() }; infos.set(key, i); }
    i.ids.add(id);
    if (!i.icon && a && a.icon) i.icon = a.icon;
    return i;
  };

  // Players and how many of the selected fights each one was in.
  const playerIds = new Set();
  const pFights = new Map();
  for (const f of fights) {
    for (const id of f.friendlyPlayers || []) {
      const a = actors.get(id);
      if (!a || a.type !== 'Player') continue;
      playerIds.add(id);
      const s = pFights.get(id) || { n: 0, t: 0 };
      s.n++; s.t += dur(f);
      pFights.set(id, s);
    }
  }
  const classIdx = a => { const i = CLASS_ORDER.indexOf(a.subType); return i < 0 ? 99 : i; };
  const players = [...playerIds].map(id => actors.get(id))
    .sort((a, b) => classIdx(a) - classIdx(b) || a.name.localeCompare(b.name));

  // ---- Casts ----
  const casts = new Map();
  const castSeen = new Map();
  for (const e of ev.casts || []) {
    if (e.type !== 'cast') continue;
    const p = owner(e.sourceID);
    if (!playerIds.has(p)) continue;
    const i = info(e.abilityGameID);
    bump(casts, p, i.key, 1);
    seen(castSeen, i, p, 1);
  }

  // ---- Buffs on players (presence per fight + uptime) ----
  const bstate = new Map();
  const bget = (f, pid, i) => {
    const k = f.id + '|' + pid + '|' + i.key;
    let s = bstate.get(k);
    if (!s) { s = { f, pid, i, active: false, since: 0, up: 0, touched: false }; bstate.set(k, s); }
    return s;
  };
  for (const e of ev.combatant || []) {
    if (e.type !== 'combatantinfo') continue;
    const f = fightById.get(e.fight);
    if (!f || !playerIds.has(e.sourceID)) continue;
    for (const a of e.auras || []) {
      if (a.ability == null) continue;
      const s = bget(f, e.sourceID, info(a.ability));
      if (!s.active) { s.active = true; s.since = f.startTime; }
      s.touched = true;
    }
  }
  for (const e of ev.buffs || []) {
    if (!BUFF_TYPES.has(e.type)) continue;
    const f = fightById.get(e.fight);
    if (!f || !playerIds.has(e.targetID)) continue;
    const s = bget(f, e.targetID, info(e.abilityGameID));
    const t = clamp(e.timestamp, f.startTime, f.endTime);
    if (e.type === 'applybuff') {
      if (!s.active) { s.active = true; s.since = t; }
    } else if (e.type === 'removebuff') {
      if (s.active) s.up += t - s.since;
      else if (!s.touched) s.up += t - f.startTime; // was already up when the fight started
      s.active = false;
    } else if (!s.active && !s.touched) {
      s.active = true; s.since = f.startTime;
    }
    s.touched = true;
  }
  const buffs = new Map();
  const buffSeen = new Map();
  for (const s of bstate.values()) {
    if (s.active) s.up += s.f.endTime - s.since;
    let pm = buffs.get(s.pid);
    if (!pm) { pm = new Map(); buffs.set(s.pid, pm); }
    let b = pm.get(s.i.key);
    if (!b) { b = { fights: new Set(), up: 0 }; pm.set(s.i.key, b); }
    b.fights.add(s.f.id);
    b.up += s.up;
    seen(buffSeen, s.i, s.pid, 0);
  }

  // ---- Debuffs on bosses (uptime + who applied) ----
  const bossByFight = new Map();
  for (const f of fights) {
    const set = new Set();
    for (const n of f.enemyNPCs || []) {
      const a = actors.get(n.id);
      if (a && a.subType === 'Boss') set.add(n.id);
    }
    bossByFight.set(f.id, set);
  }
  const bossFights = fights.filter(f => bossByFight.get(f.id).size > 0);
  const dstate = new Map();
  const dApply = new Map();
  for (const e of ev.debuffs || []) {
    if (!DEBUFF_TYPES.has(e.type)) continue;
    const f = fightById.get(e.fight);
    if (!f || !bossByFight.get(f.id).has(e.targetID)) continue;
    const i = info(e.abilityGameID);
    const src = owner(e.sourceID);
    const isP = playerIds.has(src);
    const k = `${f.id}|${e.targetID}|${e.targetInstance || 0}|${i.key}`;
    let s = dstate.get(k);
    if (!s) { s = { f, i, src: new Set(), since: 0, up: 0, touched: false, byPlayer: false }; dstate.set(k, s); }
    if (isP) s.byPlayer = true;
    const t = clamp(e.timestamp, f.startTime, f.endTime);
    if (e.type === 'applydebuff') {
      if (s.src.size === 0) s.since = t;
      s.src.add(e.sourceID);
      if (isP) bump(dApply, i.key, src, 1);
    } else if (e.type === 'removedebuff') {
      if (s.src.size > 0) {
        if (s.src.has(e.sourceID)) s.src.delete(e.sourceID); else s.src.clear();
        if (s.src.size === 0) s.up += t - s.since;
      } else if (!s.touched) {
        s.up += t - f.startTime;
      }
    } else {
      if (s.src.size === 0 && !s.touched) { s.src.add(e.sourceID); s.since = f.startTime; }
      if (e.type === 'refreshdebuff' && isP) bump(dApply, i.key, src, 1);
    }
    s.touched = true;
  }
  const dUp = new Map();
  for (const s of dstate.values()) {
    if (s.src.size > 0) s.up += s.f.endTime - s.since;
    if (!s.byPlayer) continue;
    let d = dUp.get(s.i.key);
    if (!d) { d = { info: s.i, perFight: new Map() }; dUp.set(s.i.key, d); }
    // Several boss targets (council fights): keep the best-covered one.
    d.perFight.set(s.f.id, Math.max(d.perFight.get(s.f.id) || 0, Math.min(s.up, dur(s.f))));
  }
  const bossTime = bossFights.reduce((a, f) => a + dur(f), 0) || 1;
  const debuffMatch = makeMatcher(cfg.debuffs);
  const debuffRows = [...dUp.values()].map(d => {
    let total = 0;
    for (const v of d.perFight.values()) total += v;
    const ap = dApply.get(d.info.key) || new Map();
    const appliers = [...ap.entries()].map(([pid, n]) => ({ p: actors.get(pid), n }))
      .filter(a => a.p).sort((a, b) => b.n - a.n);
    return { info: d.info, perFight: d.perFight, overall: total / bossTime, appliers, idx: debuffMatch(d.info) };
  });
  const tracked = debuffRows.filter(r => r.idx >= 0).sort((a, b) => a.idx - b.idx);
  const others = debuffRows.filter(r => r.idx < 0).sort((a, b) => b.overall - a.overall);
  const hit = new Set(tracked.map(r => r.idx));
  const missing = (cfg.debuffs || []).filter((x, i) => !hit.has(i));

  // ---- Deaths ----
  const deaths = [];
  for (const e of ev.deaths || []) {
    if (e.type !== 'death' || !playerIds.has(e.targetID)) continue;
    const f = fightById.get(e.fight);
    if (!f) continue;
    const killer = actors.get(e.killerID);
    deaths.push({
      f, p: actors.get(e.targetID), t: e.timestamp - f.startTime,
      ability: e.killingAbilityGameID ? info(e.killingAbilityGameID) : null,
      killer: killer ? killer.name : '',
    });
  }
  deaths.sort((a, b) => a.f.startTime - b.f.startTime || a.t - b.t);

  // ---- Avoidable damage ----
  const avoid = new Map();
  const avoidSeen = new Map();
  for (const e of ev.avoid || []) {
    if (e.type !== 'damage' || !playerIds.has(e.targetID)) continue;
    const i = info(e.abilityGameID);
    const amt = (e.amount || 0) + (e.absorbed || 0);
    let pm = avoid.get(e.targetID);
    if (!pm) { pm = new Map(); avoid.set(e.targetID, pm); }
    const c = pm.get(i.key) || { hits: 0, dmg: 0 };
    c.hits++; c.dmg += amt;
    pm.set(i.key, c);
    seen(avoidSeen, i, e.targetID, amt);
  }
  const avoidCols = [...avoidSeen.values()].sort((a, b) => b.n - a.n).map(s => s.info);

  // ---- Interrupts and dispels ----
  const tally = (list, type) => {
    const m = new Map();
    for (const e of list || []) {
      if (e.type !== type) continue;
      const p = owner(e.sourceID);
      if (!playerIds.has(p)) continue;
      let r = m.get(p);
      if (!r) { r = { p: actors.get(p), n: 0, what: new Map() }; m.set(p, r); }
      r.n++;
      if (e.extraAbilityGameID) {
        const i = info(e.extraAbilityGameID);
        const w = r.what.get(i.key) || { info: i, n: 0 };
        w.n++;
        r.what.set(i.key, w);
      }
    }
    return [...m.values()].sort((a, b) => b.n - a.n);
  };
  const kicks = tally(ev.interrupts, 'interrupt');
  const dispels = tally(ev.dispels, 'dispel');

  // ---- Grid columns from config groups ----
  const groups = (cfg.groups || []).map(g => {
    const source = g.source === 'buffs' ? 'buffs' : 'casts';
    const m = makeMatcher(g.match);
    const pool = source === 'buffs' ? buffSeen : castSeen;
    const cols = [...pool.values()]
      .map(s => ({ s, idx: m(s.info) }))
      .filter(x => x.idx >= 0)
      .sort((a, b) => a.idx - b.idx || a.s.info.name.localeCompare(b.s.info.name))
      .map(x => x.s.info);
    return { name: g.name, source, cols, compact: !!g.compact };
  }).filter(g => g.cols.length);

  return {
    players, pFights, fights, bossFights, casts, buffs, castSeen, buffSeen, groups,
    debuffs: { tracked, others, missing, all: debuffRows },
    deaths, avoid, avoidCols, kicks, dispels,
  };
}
