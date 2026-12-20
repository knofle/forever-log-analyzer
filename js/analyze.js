// Turns raw Warcraft Logs events into the stats shown on each tab.
// Abilities are grouped by name, so different ranks/IDs of the same spell count together.

const BUFF_TYPES = new Set(['applybuff', 'removebuff', 'refreshbuff', 'applybuffstack', 'removebuffstack']);
const DEBUFF_TYPES = new Set(['applydebuff', 'removedebuff', 'refreshdebuff', 'applydebuffstack', 'removedebuffstack']);
const CLASS_ORDER = ['Warrior', 'Paladin', 'Hunter', 'Rogue', 'Priest', 'Shaman', 'Mage', 'Warlock', 'Druid'];

export const SLOT_NAMES = ['Head', 'Neck', 'Shoulder', 'Shirt', 'Chest', 'Waist', 'Legs', 'Feet', 'Wrist', 'Hands',
  'Ring 1', 'Ring 2', 'Trinket 1', 'Trinket 2', 'Back', 'Main hand', 'Off hand', 'Ranged/Relic', 'Tabard'];
const ENCHANT_SLOTS = [4, 6, 7, 8, 9, 14, 15];
const REQUIRED_SLOTS = [0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
const MANA_CONSUMABLES = ['restore mana', 'dark rune', 'demonic rune', 'major mana potion', 'superior mana potion'];

export const dur = f => Math.max(1, f.endTime - f.startTime);
// Whole-dungeon runs (e.g. UBRS) show up as one long "boss" fight. Keep them out of raid averages.
export const isDungeon = f => f.difficulty === 10 || (f.size > 0 && f.size <= 5);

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

export function analyze(meta, fights, ev, cfg, extra) {
  extra = extra || {};
  const actors = new Map(meta.masterData.actors.map(a => [a.id, a]));
  const abilityById = new Map(meta.masterData.abilities.map(a => [a.gameID, a]));
  const fightById = new Map(fights.map(f => [f.id, f]));
  const owner = id => { const a = actors.get(id); return (a && a.petOwner) || id; };

  const infos = new Map();
  const infoNamed = (name, icon) => {
    const key = name.toLowerCase();
    let i = infos.get(key);
    if (!i) { i = { key, name, icon: icon || null, ids: new Set() }; infos.set(key, i); }
    if (!i.icon && icon) i.icon = icon;
    return i;
  };
  const info = id => {
    const a = abilityById.get(id);
    const i = infoNamed((a && a.name) || `Spell ${id}`, a && a.icon);
    i.ids.add(id);
    return i;
  };

  // Buff merges from config, e.g. Arcane Brilliance counts as Arcane Intellect.
  const canon = new Map();
  for (const [main, others] of Object.entries(cfg.merge || {})) {
    canon.set(main.toLowerCase(), main);
    for (const o of others || []) canon.set(String(o).toLowerCase(), main);
  }
  const buffInfo = id => {
    const base = info(id);
    const c = canon.get(base.key);
    if (!c) return { i: base, variant: base.key };
    const m = infoNamed(c, base.key === c.toLowerCase() ? base.icon : null);
    for (const x of base.ids) m.ids.add(x);
    if (!m.icon) m.icon = base.icon;
    return { i: m, variant: base.key };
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

  // ---- Casts (counts + timeline of tracked casts) ----
  const castGroupMatchers = (cfg.groups || []).filter(g => g.source !== 'buffs').map(g => makeMatcher(g.match));
  const isTrackedCast = i => castGroupMatchers.some(m => m(i) >= 0);
  const casts = new Map();
  const castSeen = new Map();
  const timeline = [];
  for (const e of ev.casts || []) {
    if (e.type !== 'cast') continue;
    const p = owner(e.sourceID);
    if (!playerIds.has(p)) continue;
    const i = info(e.abilityGameID);
    bump(casts, p, i.key, 1);
    seen(castSeen, i, p, 1);
    const f = fightById.get(e.fight);
    if (f && isTrackedCast(i)) timeline.push({ f, pid: p, info: i, t: e.timestamp - f.startTime });
  }

  // ---- Buffs on players (presence per fight + uptime) ----
  const bstate = new Map();
  const bget = (f, pid, i) => {
    const k = f.id + '|' + pid + '|' + i.key;
    let s = bstate.get(k);
    if (!s) { s = { f, pid, i, on: new Set(), since: 0, up: 0, touched: false }; bstate.set(k, s); }
    return s;
  };
  for (const e of ev.combatant || []) {
    if (e.type !== 'combatantinfo') continue;
    const f = fightById.get(e.fight);
    if (!f || !playerIds.has(e.sourceID)) continue;
    for (const a of e.auras || []) {
      if (a.ability == null) continue;
      const b = buffInfo(a.ability);
      const s = bget(f, e.sourceID, b.i);
      if (s.on.size === 0) s.since = f.startTime;
      s.on.add(b.variant);
      s.touched = true;
    }
  }
  for (const e of ev.buffs || []) {
    if (!BUFF_TYPES.has(e.type)) continue;
    const f = fightById.get(e.fight);
    if (!f || !playerIds.has(e.targetID)) continue;
    const b = buffInfo(e.abilityGameID);
    const s = bget(f, e.targetID, b.i);
    const t = clamp(e.timestamp, f.startTime, f.endTime);
    if (e.type === 'applybuff') {
      if (s.on.size === 0) s.since = t;
      s.on.add(b.variant);
    } else if (e.type === 'removebuff') {
      if (s.on.has(b.variant)) {
        s.on.delete(b.variant);
        if (s.on.size === 0) s.up += t - s.since;
      } else if (!s.touched) {
        s.up += t - f.startTime; // was already up when the fight started
      }
    } else if (s.on.size === 0 && !s.touched) {
      s.on.add(b.variant); s.since = f.startTime;
    }
    s.touched = true;
  }
  const buffs = new Map();
  const buffSeen = new Map();
  for (const s of bstate.values()) {
    if (s.on.size > 0) s.up += s.f.endTime - s.since;
    let pm = buffs.get(s.pid);
    if (!pm) { pm = new Map(); buffs.set(s.pid, pm); }
    let b = pm.get(s.i.key);
    if (!b) { b = { fights: new Set(), up: 0 }; pm.set(s.i.key, b); }
    b.fights.add(s.f.id);
    b.up += s.up;
    seen(buffSeen, s.i, s.pid, 0);
  }

  // ---- Debuffs on bosses (uptime, who applied, timing) ----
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

  // Boss casts, for the timeline.
  const bossTimeline = [];
  for (const e of ev.enemyCasts || []) {
    if (e.type !== 'cast') continue;
    const f = fightById.get(e.fight);
    if (!f || !bossByFight.get(f.id).has(e.sourceID)) continue;
    bossTimeline.push({ f, boss: actors.get(e.sourceID), info: info(e.abilityGameID), t: e.timestamp - f.startTime });
  }
  const raidBossFights = bossFights.filter(f => !isDungeon(f));
  const dstate = new Map();
  const dApply = new Map();
  const timing = new Map(); // key -> Map fightId -> {first, maxStack, maxAt}
  const tget = (key, fid) => {
    let m = timing.get(key);
    if (!m) { m = new Map(); timing.set(key, m); }
    let x = m.get(fid);
    if (!x) { x = { first: null, maxStack: 0, maxAt: null }; m.set(fid, x); }
    return x;
  };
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
    const tm = tget(i.key, f.id);
    const rel = t - f.startTime;
    if (e.type === 'applydebuff') {
      if (s.src.size === 0) s.since = t;
      s.src.add(e.sourceID);
      if (isP) bump(dApply, i.key, src, 1);
      if (tm.first == null || rel < tm.first) tm.first = rel;
      if (tm.maxStack < 1) { tm.maxStack = 1; tm.maxAt = rel; }
    } else if (e.type === 'removedebuff') {
      if (s.src.size > 0) {
        if (s.src.has(e.sourceID)) s.src.delete(e.sourceID); else s.src.clear();
        if (s.src.size === 0) s.up += t - s.since;
      } else if (!s.touched) {
        s.up += t - f.startTime;
        tm.first = 0;
      }
    } else {
      if (s.src.size === 0 && !s.touched) { s.src.add(e.sourceID); s.since = f.startTime; tm.first = 0; }
      if ((e.type === 'refreshdebuff' || e.type === 'applydebuffstack') && isP) bump(dApply, i.key, src, 1);
      if (e.type === 'applydebuffstack' && e.stack > tm.maxStack) { tm.maxStack = e.stack; tm.maxAt = rel; }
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
  // Casts aimed at a boss. Shared debuffs like Sunder Armor are owned by one player in the log,
  // so other players' Sunders only show up as casts.
  const bossCasts = new Map();
  for (const e of ev.casts || []) {
    if (e.type !== 'cast') continue;
    const f = fightById.get(e.fight);
    if (!f || !bossByFight.get(f.id).has(e.targetID)) continue;
    const p = owner(e.sourceID);
    if (playerIds.has(p)) bump(bossCasts, info(e.abilityGameID).key, p, 1);
  }
  const raidBossTime = raidBossFights.reduce((a, f) => a + dur(f), 0);
  const debuffMatch = makeMatcher(cfg.debuffs);
  const debuffRows = [...dUp.values()].map(d => {
    let total = 0;
    for (const f of raidBossFights) total += d.perFight.get(f.id) || 0;
    const fromCasts = bossCasts.has(d.info.key);
    const ap = (fromCasts ? bossCasts : dApply).get(d.info.key) || new Map();
    const appliers = [...ap.entries()].map(([pid, n]) => ({ p: actors.get(pid), n }))
      .filter(a => a.p).sort((a, b) => b.n - a.n);
    return {
      info: d.info, perFight: d.perFight, timing: timing.get(d.info.key) || new Map(),
      overall: raidBossTime ? total / raidBossTime : null, appliers, fromCasts, idx: debuffMatch(d.info),
    };
  });
  const byOverall = (a, b) => (b.overall || 0) - (a.overall || 0);
  const tracked = debuffRows.filter(r => r.idx >= 0).sort((a, b) => a.idx - b.idx);
  const others = debuffRows.filter(r => r.idx < 0).sort(byOverall);
  const hit = new Set(tracked.map(r => r.idx));
  const missing = (cfg.debuffs || []).filter((x, i) => !hit.has(i));

  // ---- Deaths (+ recap of the last hits and heals) ----
  const deaths = [];
  const recaps = extra.recaps || new Map();
  for (const e of ev.deaths || []) {
    if (e.type !== 'death' || !playerIds.has(e.targetID)) continue;
    const f = fightById.get(e.fight);
    if (!f) continue;
    const killer = actors.get(e.killerID);
    const raw = recaps.get(`${f.id}|${e.targetID}|${e.timestamp}`);
    let recap = null;
    if (raw) {
      recap = raw
        .filter(x => (x.type === 'damage' || x.type === 'heal' || x.type === 'absorbed') && x.timestamp <= e.timestamp)
        .sort((a, b) => a.timestamp - b.timestamp)
        .slice(-12)
        .map(x => {
          const src = actors.get(x.sourceID);
          return {
            dt: x.timestamp - e.timestamp,
            kind: x.type === 'damage' ? 'dmg' : x.type === 'heal' ? 'heal' : 'absorb',
            ability: info(x.abilityGameID),
            source: src ? src.name : '',
            amount: x.amount || 0,
            absorbed: x.absorbed || 0,
            overkill: x.overkill || 0,
            overheal: x.overheal || 0,
          };
        });
    }
    deaths.push({
      f, p: actors.get(e.targetID), t: e.timestamp - f.startTime,
      ability: e.killingAbilityGameID ? info(e.killingAbilityGameID) : null,
      killer: killer ? killer.name : '', recap,
    });
    timeline.push({ f, pid: e.targetID, death: true, t: e.timestamp - f.startTime });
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

  // ---- Overview, healers, gear (from summary tables) ----
  const tables = extra.tables || {};
  const byId = list => new Map((list || []).map(x => [x.id, x]));
  const dd = byId(tables.dd), hl = byId(tables.hl), dt = byId(tables.dt);
  const consumeGroup = (cfg.groups || []).find(g => g.name === 'Consumables' && g.source !== 'buffs');
  const consumeMatch = consumeGroup ? makeMatcher(consumeGroup.match) : () => -1;
  const deathCount = new Map();
  for (const d of deaths) deathCount.set(d.p.id, (deathCount.get(d.p.id) || 0) + 1);
  const dispelCount = new Map(dispels.map(x => [x.p.id, x.n]));
  const castsOf = (pid, pred) => {
    let n = 0;
    const m = casts.get(pid);
    if (m) for (const [k, c] of m) { const i = infos.get(k); if (i && pred(i)) n += c; }
    return n;
  };
  const overview = players.map(p => {
    const secs = pFights.get(p.id).t / 1000;
    const d = dd.get(p.id), h = hl.get(p.id), t = dt.get(p.id);
    const active = Math.max((d && d.activeTime) || 0, (h && h.activeTime) || 0);
    return {
      p,
      dmg: (d && d.total) || 0, dps: ((d && d.total) || 0) / secs,
      heal: (h && h.total) || 0, hps: ((h && h.total) || 0) / secs,
      taken: (t && t.total) || 0,
      active: active / (secs * 1000),
      deaths: deathCount.get(p.id) || 0,
      consumables: castsOf(p.id, i => consumeMatch(i) >= 0),
      ilvl: (d && d.itemLevel) || (h && h.itemLevel) || (t && t.itemLevel) || null,
    };
  });

  const maxHeal = Math.max(0, ...overview.map(o => o.heal));
  const healers = overview
    .filter(o => o.heal > 0 && o.heal >= o.dmg && o.heal >= 0.05 * maxHeal)
    .map(o => {
      const h = hl.get(o.p.id);
      const over = (h && h.overheal) || 0;
      const spells = new Map();
      for (const a of (h && h.abilities) || []) {
        const s = spells.get(a.name) || { name: a.name, icon: a.icon, total: 0 };
        s.total += a.total || 0;
        spells.set(a.name, s);
      }
      return {
        ...o,
        overheal: over / Math.max(1, o.heal + over),
        spells: [...spells.values()].sort((a, b) => b.total - a.total),
        mana: castsOf(o.p.id, i => MANA_CONSUMABLES.includes(i.key)),
        dispels: dispelCount.get(o.p.id) || 0,
      };
    })
    .sort((a, b) => b.heal - a.heal);

  const gear = players.map(p => {
    const src = dt.get(p.id) || dd.get(p.id) || hl.get(p.id);
    const items = (src && src.gear) || [];
    const bySlot = new Map(items.map(g => [g.slot, g]));
    const has = s => { const g = bySlot.get(s); return g && g.id; };
    const missingEnchants = ENCHANT_SLOTS.filter(s => has(s) && !bySlot.get(s).permanentEnchant);
    const empty = REQUIRED_SLOTS.filter(s => !has(s));
    const mh = bySlot.get(15);
    const oh = bySlot.get(16);
    const temp = [...new Set([mh, oh].filter(g => g && g.id && g.temporaryEnchant)
      .map(g => g.temporaryEnchantName || `Enchant ${g.temporaryEnchant}`))];
    const real = items.filter(g => g.id && g.slot !== 3 && g.slot !== 18);
    const ilvl = real.length ? real.reduce((a, g) => a + (g.itemLevel || 0), 0) / real.length : null;
    return { p, items, missingEnchants, empty, temp, hasGear: items.length > 0, ilvl };
  });

  return {
    players, pFights, fights, bossFights, raidBossFights, casts, buffs, castSeen, buffSeen, groups,
    debuffs: { tracked, others, missing, all: debuffRows },
    deaths, avoid, avoidCols, kicks, dispels, overview, healers, gear, timeline, bossTimeline,
    hasTables: !!(tables.dd || tables.hl || tables.dt),
  };
}
