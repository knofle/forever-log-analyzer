import * as auth from './auth.js';
import {
  AuthError, checkToken, parseReportInput, fetchReport, fetchEvents, fetchDamageTakenByAbility,
  fetchSummaryTables, fetchDeathRecaps,
} from './wcl.js';
import { analyze, makeMatcher, dur, isDungeon, SLOT_NAMES } from './analyze.js';

const ICON_BASE = 'https://assets.rpglogs.com/img/warcraft/abilities/';
const CLASS_COLORS = {
  Warrior: '#C69B6D', Paladin: '#F48CBA', Hunter: '#AAD372', Rogue: '#FFF468', Priest: '#FFFFFF',
  Shaman: '#0070DD', Mage: '#3FC7EB', Warlock: '#8788EE', Druid: '#FF7C0A', DeathKnight: '#C41E3A',
};
const CFG_KEY = 'fla.config';
const CID_KEY = 'fla.clientId';

const $ = s => document.querySelector(s);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const st = {
  base: null, cfg: null, host: null, code: null, meta: null,
  selected: new Set(), fightsKey: '', ev: null, dmgTable: null, result: null,
  tab: 'overview', avoidKey: '', tables: null, recaps: null, tlFight: null,
};

// ---------- config ----------
function trackingFrom(c) {
  return {
    groups: c.groups || [], debuffs: c.debuffs || [], avoidable: c.avoidable || [],
    merge: c.merge || (st.base && st.base.merge) || {},
  };
}
function loadCfg() {
  try { const o = JSON.parse(localStorage.getItem(CFG_KEY)); if (o) return trackingFrom(o); } catch (e) { /* ignore */ }
  return trackingFrom(structuredClone(st.base));
}
function saveCfg() { localStorage.setItem(CFG_KEY, JSON.stringify(st.cfg)); }
function clientId() { return localStorage.getItem(CID_KEY) || st.base.clientId || ''; }

// ---------- small helpers ----------
function setStatus(msg, kind) {
  const el = $('#status');
  el.textContent = msg || '';
  el.className = 'status' + (kind ? ' ' + kind : '');
}
async function fail(e) {
  console.error(e);
  setStatus(e.message || String(e), 'err');
  if (e instanceof AuthError && e.host) {
    // Keep the token, and report where it does and does not work.
    const hosts = [...new Set([st.base.authHost, e.host])];
    const res = await Promise.all(hosts.map(h => checkToken(h)));
    setStatus(`${e.message} Token check: ${hosts.map((h, i) => `${h} = ${res[i]}`).join(', ')}`, 'err');
  }
}
const icon = i => (i && i.icon)
  ? `<img class="ic" src="${ICON_BASE}${esc(i.icon)}" alt="" loading="lazy">`
  : '<span class="ic ic-none"></span>';
const pname = p => p
  ? `<span style="color:${CLASS_COLORS[p.subType] || '#ccc'}">${esc(p.name)}</span>`
  : '?';
const fmtTime = ms => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const fmtNum = n => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(Math.round(n));
const pct = v => Math.round(Math.min(1, v) * 100) + '%';
const pctCell = v => `<span class="${v >= 0.9 ? 'good' : v >= 0.6 ? 'mid' : 'bad'}">${pct(v)}</span>`;
const short = s => s.length > 16 ? s.slice(0, 15) + '.' : s;

// ---------- auth ----------
function renderAuth() {
  const el = $('#auth');
  if (auth.getToken()) {
    el.innerHTML = '<span class="ok">Logged in</span> <button data-a="logout">Log out</button> <button data-a="settings">Settings</button>';
  } else {
    const cid = clientId();
    el.innerHTML = `<button data-a="login" class="primary" ${cid ? '' : 'disabled title="Set a client ID in config.json or Settings first"'}>Log in with Warcraft Logs</button> <button data-a="settings">Settings</button>`;
  }
}

// ---------- hash state (shareable links) ----------
function writeHash() {
  const p = new URLSearchParams({ host: st.host, report: st.code });
  if (st.fightsKey) p.set('fights', st.fightsKey);
  history.replaceState(null, '', '#' + p);
}
function readHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  const code = p.get('report');
  if (!code) return null;
  return {
    host: p.get('host') || st.base.defaultHost,
    code,
    fights: (p.get('fights') || '').split(',').filter(Boolean).map(Number),
  };
}

// ---------- report + fights ----------
async function loadReport(presetFights) {
  const parsed = parseReportInput($('#report').value, st.base.defaultHost);
  if (!parsed) return setStatus('That does not look like a Warcraft Logs report URL.', 'err');
  if (!auth.getToken()) return setStatus('Log in with Warcraft Logs first.', 'err');
  st.host = parsed.host; st.code = parsed.code;
  st.meta = null; st.ev = null; st.result = null; st.fightsKey = '';
  $('#results').classList.add('hidden');
  $('#fight-panel').classList.add('hidden');
  setStatus('Loading report...');
  try { st.meta = await fetchReport(st.host, st.code); } catch (e) { return fail(e); }
  if (!st.meta) return setStatus('Report not found. It may be private or on a different Warcraft Logs site.', 'err');
  const fights = st.meta.fights || [];
  const valid = new Set(fights.map(f => f.id));
  const preset = (presetFights || []).filter(id => valid.has(id));
  st.selected = new Set(preset.length ? preset : fights.filter(f => f.encounterID > 0).map(f => f.id));
  renderFights();
  setStatus('');
  $('#fight-panel').classList.remove('hidden');
  writeHash();
  if (preset.length) await runAnalysis();
}

function renderFights() {
  const m = st.meta;
  $('#report-title').innerHTML = `${esc(m.title)} <span class="dim">${esc((m.zone && m.zone.name) || '')} | ${esc(new Date(m.startTime).toLocaleString())}</span>`;
  const boss = m.fights.filter(f => f.encounterID > 0);
  const trash = m.fights.filter(f => !(f.encounterID > 0));
  const chip = f => {
    const cls = f.encounterID > 0 ? (f.kill ? 'kill' : 'wipe') : 'trash';
    const tag = f.encounterID > 0 ? (f.kill ? 'kill' : 'wipe') : '';
    return `<label class="fight ${cls}"><input type="checkbox" value="${f.id}" ${st.selected.has(f.id) ? 'checked' : ''}> ${esc(f.name)} <span class="dim">${tag} ${fmtTime(f.endTime - f.startTime)}</span></label>`;
  };
  $('#fights').innerHTML =
    `<div class="fight-list">${boss.map(chip).join('') || '<span class="dim">No boss fights in this report.</span>'}</div>` +
    (trash.length ? `<details><summary>Trash and other pulls (${trash.length})</summary><div class="fight-list">${trash.map(chip).join('')}</div></details>` : '');
}

function pickFights(kind) {
  const f = st.meta.fights;
  const pick = {
    kills: f.filter(x => x.encounterID > 0 && x.kill),
    bosses: f.filter(x => x.encounterID > 0),
    all: f,
    none: [],
  }[kind] || [];
  st.selected = new Set(pick.map(x => x.id));
  renderFights();
}

// ---------- fetching + analysis ----------
function avoidFilter(list) {
  const names = (list || []).filter(x => typeof x === 'string')
    .map(s => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`);
  const ids = (list || []).filter(x => typeof x === 'number');
  const parts = [];
  if (names.length) parts.push(`ability.name in (${names.join(', ')})`);
  if (ids.length) parts.push(`ability.id in (${ids.join(', ')})`);
  return parts.join(' or ');
}

function analyzedFights() {
  const ids = new Set(st.fightsKey.split(',').filter(Boolean).map(Number));
  return st.meta.fights.filter(f => ids.has(f.id));
}

async function fetchAvoid(fights) {
  const filter = avoidFilter(st.cfg.avoidable);
  st.ev.avoid = filter
    ? await fetchEvents(st.host, st.code, fights, 'DamageTaken', 'Friendlies', filter,
      n => setStatus(`Fetching avoidable damage... ${n.toLocaleString()} events`))
    : [];
  st.avoidKey = filter;
}

async function runAnalysis() {
  const fights = st.meta.fights.filter(f => st.selected.has(f.id));
  if (!fights.length) return setStatus('Pick at least one fight.', 'err');
  const btn = $('#analyze');
  btn.disabled = true;
  try {
    const steps = [
      ['casts', 'Casts', 'Friendlies'],
      ['buffs', 'Buffs', 'Friendlies'],
      ['combatant', 'CombatantInfo', 'Friendlies'],
      ['debuffs', 'Debuffs', 'Enemies'],
      ['deaths', 'Deaths', 'Friendlies'],
      ['interrupts', 'Interrupts', 'Friendlies'],
      ['dispels', 'Dispels', 'Friendlies'],
      ['enemyCasts', 'Casts', 'Enemies'],
    ];
    const ev = {};
    for (let i = 0; i < steps.length; i++) {
      const [k, dt, ht] = steps[i];
      setStatus(`Fetching ${dt} (${i + 1}/${steps.length})...`);
      ev[k] = await fetchEvents(st.host, st.code, fights, dt, ht, null,
        n => setStatus(`Fetching ${dt} (${i + 1}/${steps.length})... ${n.toLocaleString()} events`));
    }
    st.ev = ev;
    st.fightsKey = fights.map(f => f.id).join(',');
    await fetchAvoid(fights);
    setStatus('Fetching damage taken summary...');
    try { st.dmgTable = await fetchDamageTakenByAbility(st.host, st.code, fights); } catch (e) { console.warn(e); st.dmgTable = null; }
    setStatus('Fetching damage, healing and gear summaries...');
    try { st.tables = await fetchSummaryTables(st.host, st.code, fights); } catch (e) { console.warn(e); st.tables = null; }
    const players = new Set(fights.flatMap(f => f.friendlyPlayers || []));
    const deaths = ev.deaths
      .filter(e => e.type === 'death' && players.has(e.targetID))
      .map(e => ({ fight: e.fight, pid: e.targetID, timestamp: e.timestamp }));
    st.recaps = null;
    if (deaths.length) {
      try {
        st.recaps = await fetchDeathRecaps(st.host, st.code, deaths, 10000,
          (n, all) => setStatus(`Fetching death recaps... ${n}/${all}`));
      } catch (e) { console.warn(e); }
    }
    setStatus('');
    recompute();
    writeHash();
  } catch (e) {
    fail(e);
  } finally {
    btn.disabled = false;
  }
}

function recompute() {
  if (!st.ev) return;
  st.result = analyze(st.meta, analyzedFights(), st.ev, st.cfg, { tables: st.tables, recaps: st.recaps });
  $('#results').classList.remove('hidden');
  renderTab();
}

// ---------- tabs ----------
function renderTab() {
  for (const b of document.querySelectorAll('#tabs button')) b.classList.toggle('active', b.dataset.tab === st.tab);
  const r = st.result;
  const fn = {
    overview: renderOverview, grid: renderGrid, debuffs: renderDebuffs, deaths: renderDeaths, avoid: renderAvoid,
    kicks: renderKicks, healers: renderHealers, gear: renderGear, timeline: renderTimeline, discover: renderDiscover,
  }[st.tab];
  $('#tab-content').innerHTML = fn(r);
}

function renderGrid(r) {
  if (!r.groups.length) return '<p class="dim">Nothing from the tracked lists showed up in these fights. Use the Discover tab to add what matters.</p>';
  const head = `<tr><th></th>${r.groups.map(g => `<th>${esc(g.name)}</th>`).join('')}</tr>`;
  const slot = (g, p, c, pf) => {
    let n = 0;
    let title = c.name;
    if (g.source === 'casts') {
      const m = r.casts.get(p.id);
      n = (m && m.get(c.key)) || 0;
      title += `: ${n} use${n === 1 ? '' : 's'}`;
    } else {
      const m = r.buffs.get(p.id);
      const b = m && m.get(c.key);
      if (b) { n = b.fights.size; title += `: up in ${n} of ${pf.n} fights, ${pct(b.up / pf.t)} uptime`; }
    }
    // Compact groups pack each player's used icons to the left instead of one column per ability.
    if (!n) return g.compact ? '' : '<div class="slot empty"></div>';
    return `<div class="slot" title="${esc(title)}">${icon(c)}<span>${n}</span></div>`;
  };
  const rows = r.players.map(p => {
    const pf = r.pFights.get(p.id);
    return `<tr><td class="pname">${pname(p)}</td>${r.groups.map(g =>
      `<td><div class="slots">${g.cols.map(c => slot(g, p, c, pf)).join('')}</div></td>`).join('')}</tr>`;
  }).join('');
  return `<p class="dim">Casts show number of uses. Buffs show how many of the player's fights the buff was up in. Hover an icon for details.</p>
    <div class="scroll"><table class="grid zebra">${head}${rows}</table></div>`;
}

function renderDebuffs(r) {
  if (!r.bossFights.length) return '<p class="dim">No boss fights in the analyzed set, so there is no boss debuff uptime.</p>';
  const d = r.debuffs;
  const fightHead = f => `<th title="${esc(f.name)}">${esc(short(f.name))}${
    isDungeon(f) ? ' <span class="dim">(dungeon)</span>' : f.kill ? '' : ' <span class="dim">(wipe)</span>'}</th>`;
  const hdr = `<tr><th>Debuff</th><th>Raid bosses</th>${r.bossFights.map(fightHead).join('')}<th>Who put it up</th></tr>`;
  const row = x => `<tr><td class="aname">${icon(x.info)}${esc(x.info.name)}</td><td>${x.overall == null ? '<span class="dim">-</span>' : pctCell(x.overall)}</td>${
    r.bossFights.map(f => `<td class="${isDungeon(f) ? 'dimcell' : ''}">${pctCell((x.perFight.get(f.id) || 0) / dur(f))}</td>`).join('')
  }<td class="appl" title="${x.fromCasts ? 'Casts at the boss' : 'Debuff applications, stacks and refreshes'}">${x.appliers.slice(0, 6).map(a => `${pname(a.p)} <span class="dim">${a.n}</span>`).join(', ')}${x.fromCasts ? '' : ' <span class="dim">*</span>'}</td></tr>`;
  const timingRow = x => `<tr><td class="aname">${icon(x.info)}${esc(x.info.name)}</td>${r.bossFights.map(f => {
    const t = x.timing.get(f.id);
    if (!t || t.first == null) return '<td><span class="bad">never</span></td>';
    const first = `<span class="${t.first <= 15000 ? 'good' : t.first <= 45000 ? 'mid' : 'bad'}">${fmtTime(t.first)}</span>`;
    const stacks = t.maxStack > 1 ? ` <span class="dim">| ${t.maxStack} stacks at ${fmtTime(t.maxAt)}</span>` : '';
    return `<td>${first}${stacks}</td>`;
  }).join('')}</tr>`;
  let html = `<p class="dim">Uptime on the boss, as a share of each fight. "Raid bosses" averages raid boss fights only;
    whole-dungeon runs are shown but left out of it. "Who put it up" counts casts at the boss; rows marked * come from
    another spell (e.g. Winter's Chill from Frostbolt), so they count debuff applications, stacks and refreshes instead.</p>`;
  html += d.tracked.length
    ? `<div class="scroll"><table class="zebra">${hdr}${d.tracked.map(row).join('')}</table></div>`
    : '<p class="dim">None of the tracked debuffs were seen on bosses.</p>';
  if (d.tracked.length) {
    html += `<h3>Timing</h3><p class="dim">Time into the fight of the first application, and when the highest stack count was reached.</p>
      <div class="scroll"><table class="zebra"><tr><th>Debuff</th>${r.bossFights.map(fightHead).join('')}</tr>${d.tracked.map(timingRow).join('')}</table></div>`;
  }
  if (d.missing.length) html += `<p class="dim">Tracked but not seen: ${d.missing.map(esc).join(', ')}</p>`;
  if (d.others.length) {
    html += `<details><summary>Other player debuffs on bosses (${d.others.length})</summary>
      <div class="scroll"><table class="zebra">${hdr}${d.others.map(row).join('')}</table></div></details>`;
  }
  return html;
}

function renderDeaths(r) {
  if (!r.deaths.length) return '<p class="dim">No deaths.</p>';
  const counts = new Map();
  for (const x of r.deaths) counts.set(x.p, (counts.get(x.p) || 0) + 1);
  const chips = [...counts.entries()].sort((a, b) => b[1] - a[1])
    .map(([p, n]) => `<span class="chip">${pname(p)} ${n}</span>`).join('');
  const firstSeen = new Set();
  const rows = r.deaths.map(x => {
    const first = !firstSeen.has(x.f.id);
    firstSeen.add(x.f.id);
    return `<tr class="${first ? 'first' : ''}"><td>${esc(x.f.name)}${x.f.encounterID > 0 && !x.f.kill ? ' <span class="dim">(wipe)</span>' : ''}</td>
      <td>${fmtTime(x.t)}</td><td>${pname(x.p)}</td>
      <td class="aname">${x.ability ? icon(x.ability) + esc(x.ability.name) : '<span class="dim">unknown</span>'}</td>
      <td>${esc(x.killer)}</td><td>${recap(x)}</td></tr>`;
  }).join('');
  return `<div class="chips">${chips}</div><p class="dim">Bold row = first death of that pull. Open "Last 10s" to see the hits and heals leading up to it.</p>
    <div class="scroll"><table class="zebra"><tr><th>Fight</th><th>Time</th><th>Player</th><th>Killing blow</th><th>Killer</th><th>Recap</th></tr>${rows}</table></div>`;
}

function recap(x) {
  if (!x.recap) return '<span class="dim">-</span>';
  if (!x.recap.length) return '<span class="dim">nothing logged</span>';
  const line = e => {
    const sec = (e.dt / 1000).toFixed(1);
    if (e.kind === 'dmg') {
      const extra = [e.absorbed ? `${fmtNum(e.absorbed)} absorbed` : '', e.overkill ? `<b>${fmtNum(e.overkill)} overkill</b>` : ''].filter(Boolean).join(', ');
      return `<tr><td class="dim">${sec}s</td><td class="bad">-${fmtNum(e.amount)}</td><td class="aname">${icon(e.ability)}${esc(e.ability.name)}</td><td class="dim">${esc(e.source)}</td><td class="dim">${extra}</td></tr>`;
    }
    const amt = e.kind === 'absorb' ? `${fmtNum(e.amount)} shield` : `+${fmtNum(e.amount)}`;
    return `<tr><td class="dim">${sec}s</td><td class="good">${amt}</td><td class="aname">${icon(e.ability)}${esc(e.ability.name)}</td><td class="dim">${esc(e.source)}</td><td class="dim">${e.overheal ? fmtNum(e.overheal) + ' overheal' : ''}</td></tr>`;
  };
  return `<details><summary>Last 10s (${x.recap.length})</summary><table class="recap">${x.recap.map(line).join('')}</table></details>`;
}

function renderAvoid(r) {
  let html = '';
  if (avoidFilter(st.cfg.avoidable) !== st.avoidKey) {
    html += '<div class="notice">The avoidable list changed since the last fetch. <button data-a="refetch-avoid">Fetch avoidable damage</button></div>';
  }
  if (!st.cfg.avoidable.length) {
    return html + '<p class="dim">No avoidable abilities set yet. In the Discover tab, under "Damage taken by ability", mark the ones players should not be getting hit by.</p>';
  }
  if (!r.avoidCols.length) return html + '<p class="dim">Nobody was hit by any of the avoidable abilities. Or the names do not match the log; check Discover.</p>';
  const rows = r.players.map(p => {
    const m = r.avoid.get(p.id);
    if (!m) return null;
    let total = 0;
    for (const c of m.values()) total += c.dmg;
    return { p, m, total };
  }).filter(Boolean).sort((a, b) => b.total - a.total);
  const hdr = `<tr><th>Player</th><th>Total</th>${r.avoidCols.map(c => `<th class="aname">${icon(c)}${esc(c.name)}</th>`).join('')}</tr>`;
  const body = rows.map(x => `<tr><td>${pname(x.p)}</td><td>${fmtNum(x.total)}</td>${r.avoidCols.map(c => {
    const v = x.m.get(c.key);
    return `<td>${v ? `${v.hits} <span class="dim">(${fmtNum(v.dmg)})</span>` : ''}</td>`;
  }).join('')}</tr>`).join('');
  return html + `<p class="dim">Hits taken (damage including absorbs).</p><div class="scroll"><table class="zebra">${hdr}${body}</table></div>`;
}

function renderKicks(r) {
  const table = (list, label, whatLabel) => list.length
    ? `<table class="zebra"><tr><th>Player</th><th>${label}</th><th>${whatLabel}</th></tr>${list.map(x =>
      `<tr><td>${pname(x.p)}</td><td>${x.n}</td><td>${[...x.what.values()].sort((a, b) => b.n - a.n).slice(0, 8)
        .map(w => `${esc(w.info.name)} <span class="dim">x${w.n}</span>`).join(', ')}</td></tr>`).join('')}</table>`
    : `<p class="dim">None.</p>`;
  return `<h3>Interrupts</h3>${table(r.kicks, 'Interrupts', 'Spells interrupted')}
    <h3>Dispels, decurses and purges</h3>${table(r.dispels, 'Removed', 'What was removed')}`;
}

const noTables = '<p class="dim">The damage/healing summary could not be loaded for these fights.</p>';

function sortHead(cols, key) {
  return `<tr>${cols.map(([k, label]) => k
    ? `<th class="sortable${key === k ? ' sorted' : ''}" data-sort="${k}">${label}</th>`
    : `<th>${label}</th>`).join('')}</tr>`;
}

function renderOverview(r) {
  if (!r.hasTables) return noTables;
  const key = st.ovSort || 'dps';
  const rows = [...r.overview].sort((a, b) => key === 'name' ? a.p.name.localeCompare(b.p.name) : (b[key] || 0) - (a[key] || 0));
  const activeCell = (o) => {
    if (!o.dmg && !o.heal) return '<span class="dim">-</span>';
    return pctCell(o.active);
  };
  const body = rows.map(o => `<tr><td>${pname(o.p)}</td><td>${o.ilvl ? Math.round(o.ilvl) : ''}</td>
    <td>${o.dps ? Math.round(o.dps) : ''}</td><td class="dim">${o.dmg ? fmtNum(o.dmg) : ''}</td>
    <td>${o.hps >= 1 ? Math.round(o.hps) : ''}</td><td class="dim">${o.heal >= 1 ? fmtNum(o.heal) : ''}</td>
    <td>${activeCell(o)}</td><td>${fmtNum(o.taken)}</td>
    <td>${o.deaths ? `<span class="bad">${o.deaths}</span>` : ''}</td><td>${o.consumables || ''}</td></tr>`).join('');
  return `<p class="dim">Over all analyzed fights. Active time = share of the player's fight time spent casting or attacking (always be casting). Click a heading to sort.</p>
    <div class="scroll"><table class="zebra">${sortHead([
      ['name', 'Player'], ['ilvl', 'ilvl'], ['dps', 'DPS'], ['dmg', 'Damage'], ['hps', 'HPS'], ['heal', 'Healing'],
      ['active', 'Active'], ['taken', 'Taken'], ['deaths', 'Deaths'], ['consumables', 'Consumables'],
    ], key)}${body}</table></div>`;
}

function renderHealers(r) {
  if (!r.hasTables) return noTables;
  if (!r.healers.length) return '<p class="dim">No healers found in these fights.</p>';
  const body = r.healers.map(h => `<tr><td>${pname(h.p)}</td><td>${Math.round(h.hps)}</td><td class="dim">${fmtNum(h.heal)}</td>
    <td><span class="${h.overheal <= 0.3 ? 'good' : h.overheal <= 0.5 ? 'mid' : 'bad'}">${pct(h.overheal)}</span></td>
    <td>${pctCell(h.active)}</td><td>${h.mana || ''}</td><td>${h.dispels || ''}</td>
    <td class="appl">${h.spells.map(s => `<span class="spell">${icon(s)}${esc(s.name)} <span class="dim">${pct(s.total / Math.max(1, h.heal))}</span></span>`).join(' ')}</td></tr>`).join('');
  return `<p class="dim">Players whose healing beat their damage. Mana consumables = mana potions and runes. Top spells are Warcraft Logs' top 5 per healer.</p>
    <div class="scroll"><table class="zebra"><tr><th>Healer</th><th>HPS</th><th>Healing</th><th>Overheal</th><th>Active</th><th>Mana consumables</th><th>Dispels</th><th>Top spells</th></tr>${body}</table></div>`;
}

function renderGear(r) {
  if (!r.hasTables) return noTables;
  const list = r.gear.filter(g => g.hasGear);
  if (!list.length) return '<p class="dim">No gear info in this log (needs advanced combat logging).</p>';
  const issues = g => g.missingEnchants.length + g.empty.length + (g.temp.length ? 0 : 1);
  const body = [...list].sort((a, b) => issues(b) - issues(a) || a.p.name.localeCompare(b.p.name)).map(g => {
    const items = g.items.filter(i => i.id).map(i => {
      const t = [`${SLOT_NAMES[i.slot] || 'Slot ' + i.slot}: ${i.name || 'Item ' + i.id} (${i.itemLevel})`];
      if (i.permanentEnchantName || i.permanentEnchant) t.push('Enchant: ' + (i.permanentEnchantName || i.permanentEnchant));
      if (i.temporaryEnchantName || i.temporaryEnchant) t.push('Temp: ' + (i.temporaryEnchantName || i.temporaryEnchant));
      const miss = g.missingEnchants.includes(i.slot);
      return `<img class="ic gear q${i.quality}${miss ? ' miss' : ''}" src="${ICON_BASE}${esc(i.icon)}" title="${esc(t.join('\n'))}" alt="" loading="lazy">`;
    }).join('');
    const slots = s => s.map(x => SLOT_NAMES[x]).join(', ');
    return `<tr><td>${pname(g.p)}</td><td>${g.ilvl ? Math.round(g.ilvl) : ''}</td>
      <td>${g.missingEnchants.length ? `<span class="bad">${esc(slots(g.missingEnchants))}</span>` : '<span class="good">all</span>'}</td>
      <td>${g.empty.length ? `<span class="bad">${esc(slots(g.empty))}</span>` : ''}</td>
      <td>${g.temp.length ? esc(g.temp.join(', ')) : '<span class="bad">none</span>'}</td>
      <td><div class="gearrow">${items}</div></td></tr>`;
  }).join('');
  return `<p class="dim">Gear at the start of the analyzed fights. Checks enchants on chest, legs, feet, wrists, hands, back and main hand,
    plus a weapon oil/stone. Items with a missing enchant have a red border. Hover an item for details.</p>
    <div class="scroll"><table class="zebra"><tr><th>Player</th><th>ilvl</th><th>Missing enchants</th><th>Empty slots</th><th>Weapon oil/stone</th><th>Gear</th></tr>${body}</table></div>`;
}

function renderTimeline(r) {
  const fights = r.fights;
  if (!fights.find(f => f.id === st.tlFight)) {
    const boss = fights.find(f => f.encounterID > 0 && !isDungeon(f));
    st.tlFight = (boss || fights[0]).id;
  }
  const f = fights.find(x => x.id === st.tlFight);
  const D = dur(f);
  const evs = r.timeline.filter(e => e.f.id === f.id);
  const byP = new Map();
  for (const e of evs) { if (!byP.has(e.pid)) byP.set(e.pid, []); byP.get(e.pid).push(e); }
  const pos = t => `${Math.max(0, Math.min(100, t / D * 100)).toFixed(2)}%`;
  const ticks = [];
  const step = D > 20 * 60000 ? 300000 : D > 8 * 60000 ? 120000 : 60000;
  for (let t = 0; t <= D; t += step) ticks.push(`<span class="tick" style="left:${pos(t)}">${fmtTime(t)}</span>`);
  const rows = r.players.filter(p => byP.has(p.id)).map(p => {
    const marks = byP.get(p.id).map(e => e.death
      ? `<span class="mark death" style="left:${pos(e.t)}" title="${esc(`${p.name} died at ${fmtTime(e.t)}`)}">X</span>`
      : `<span class="mark" style="left:${pos(e.t)}" title="${esc(`${e.info.name} at ${fmtTime(e.t)}`)}">${icon(e.info)}</span>`).join('');
    return `<div class="tl-row"><div class="tl-name">${pname(p)}</div><div class="tl-track">${marks}</div></div>`;
  }).join('');
  // One row per boss ability, so frequent casts don't hide the rare ones.
  const byAbility = new Map();
  for (const e of r.bossTimeline.filter(x => x.f.id === f.id)) {
    const k = e.boss.id + '|' + e.info.key;
    if (!byAbility.has(k)) byAbility.set(k, { boss: e.boss, info: e.info, list: [] });
    byAbility.get(k).list.push(e);
  }
  const multiBoss = new Set([...byAbility.values()].map(b => b.boss.id)).size > 1;
  const bossRows = [...byAbility.values()]
    .sort((a, b) => a.boss.name.localeCompare(b.boss.name) || a.list[0].t - b.list[0].t)
    .map(b => {
      const marks = b.list.map(e =>
        `<span class="mark" style="left:${pos(e.t)}" title="${esc(`${b.boss.name}: ${b.info.name} at ${fmtTime(e.t)}`)}">${icon(b.info)}</span>`).join('');
      const label = `${multiBoss ? esc(b.boss.name) + ': ' : ''}${esc(b.info.name)} <span class="dim">${b.list.length}</span>`;
      return `<div class="tl-row boss"><div class="tl-name" title="${esc(b.boss.name)}">${label}</div><div class="tl-track">${marks}</div></div>`;
    }).join('');
  const opts = fights.map(x => `<option value="${x.id}" ${x.id === f.id ? 'selected' : ''}>${esc(x.name)}${x.encounterID > 0 ? (x.kill ? ' (kill)' : ' (wipe)') : ''} ${fmtTime(dur(x))}</option>`).join('');
  return `<div class="row"><select data-tl="1">${opts}</select>
    <span class="dim">Boss casts on top, then consumables, ability and item cooldowns from the tracked lists, plus deaths (X). Hover for details.</span></div>
    <div class="tl" data-dur="${D}"><div class="tl-cursor hidden"><span></span></div>
    <div class="tl-row"><div class="tl-name"></div><div class="tl-track tl-axis">${ticks.join('')}</div></div>
    ${bossRows}${rows || '<p class="dim">Nothing tracked was used in this fight.</p>'}</div>`;
}

function renderDiscover(r) {
  const groupOpts = source => st.cfg.groups
    .map((g, i) => ({ g, i }))
    .filter(x => (x.g.source === 'buffs' ? 'buffs' : 'casts') === source)
    .map(x => `<option value="g:${x.i}">Add to ${esc(x.g.name)}</option>`).join('');
  const trackedTags = (i, source) => {
    const tags = st.cfg.groups
      .filter(g => (g.source === 'buffs' ? 'buffs' : 'casts') === source && makeMatcher(g.match)(i) >= 0)
      .map(g => `<span class="tag">${esc(g.name)}</span>`);
    return tags.join('');
  };
  const sel = (name, opts) => `<select data-add="${esc(name)}"><option value="">Track...</option>${opts}</select>`;
  const ids = i => [...i.ids].join(', ');

  const castRows = [...r.castSeen.values()].sort((a, b) => b.n - a.n).map(s =>
    `<tr><td class="aname">${icon(s.info)}${esc(s.info.name)}</td><td class="dim">${ids(s.info)}</td><td>${s.n}</td><td>${s.players.size}</td>
     <td>${trackedTags(s.info, 'casts')}</td><td>${sel(s.info.name, groupOpts('casts'))}</td></tr>`).join('');
  const buffRows = [...r.buffSeen.values()].sort((a, b) => b.players.size - a.players.size).map(s =>
    `<tr><td class="aname">${icon(s.info)}${esc(s.info.name)}</td><td class="dim">${ids(s.info)}</td><td>${s.players.size}</td>
     <td>${trackedTags(s.info, 'buffs')}</td><td>${sel(s.info.name, groupOpts('buffs'))}</td></tr>`).join('');
  const dm = makeMatcher(st.cfg.debuffs);
  const debuffRows = [...r.debuffs.all].sort((a, b) => b.overall - a.overall).map(x =>
    `<tr><td class="aname">${icon(x.info)}${esc(x.info.name)}</td><td class="dim">${ids(x.info)}</td><td>${pctCell(x.overall)}</td>
     <td>${dm(x.info) >= 0 ? '<span class="tag">Debuffs</span>' : ''}</td>
     <td>${dm(x.info) >= 0 ? '' : sel(x.info.name, '<option value="debuffs">Track as boss debuff</option>')}</td></tr>`).join('');
  const am = makeMatcher(st.cfg.avoidable);
  const dmgRows = (st.dmgTable || []).slice(0, 80).map(e => {
    const i = { key: e.name.toLowerCase(), ids: new Set([e.id]), icon: e.icon, name: e.name };
    const on = am(i) >= 0;
    return `<tr><td class="aname">${icon(i)}${esc(e.name)}</td><td class="dim">${esc(e.id)}</td><td>${fmtNum(e.total)}</td>
      <td>${on ? '<span class="tag">Avoidable</span>' : ''}</td>
      <td>${on ? '' : sel(e.name, '<option value="avoidable">Mark avoidable</option>')}</td></tr>`;
  }).join('');

  return `<p class="dim">Everything seen in the analyzed fights. Use "Track..." to add an ability to a list (saved in this browser; Settings lets you edit or download the lists).</p>
    <details open><summary>Casts by players (${r.castSeen.size})</summary><div class="scroll"><table class="zebra">
      <tr><th>Ability</th><th>IDs</th><th>Uses</th><th>Players</th><th>Tracked in</th><th></th></tr>${castRows}</table></div></details>
    <details><summary>Buffs on players (${r.buffSeen.size})</summary><div class="scroll"><table class="zebra">
      <tr><th>Buff</th><th>IDs</th><th>Players</th><th>Tracked in</th><th></th></tr>${buffRows}</table></div></details>
    <details><summary>Player debuffs on bosses (${r.debuffs.all.length})</summary><div class="scroll"><table class="zebra">
      <tr><th>Debuff</th><th>IDs</th><th>Uptime</th><th>Tracked</th><th></th></tr>${debuffRows}</table></div></details>
    <details><summary>Damage taken by ability (${st.dmgTable ? st.dmgTable.length : 'unavailable'})</summary><div class="scroll"><table class="zebra">
      <tr><th>Ability</th><th>ID</th><th>Damage</th><th>Tracked</th><th></th></tr>${dmgRows}</table></div></details>`;
}

function addTracked(name, target) {
  if (target === 'debuffs') st.cfg.debuffs.push(name);
  else if (target === 'avoidable') st.cfg.avoidable.push(name);
  else if (target.startsWith('g:')) {
    const g = st.cfg.groups[Number(target.slice(2))];
    if (g) (g.match = g.match || []).push(name);
  }
  saveCfg();
  // Keep the Discover sections that were open.
  const open = [...document.querySelectorAll('#tab-content details')].map(d => d.open);
  recompute();
  document.querySelectorAll('#tab-content details').forEach((d, i) => { if (i < open.length) d.open = open[i]; });
}

// ---------- settings ----------
function openSettings() {
  $('#cid').value = localStorage.getItem(CID_KEY) || '';
  $('#cid').placeholder = st.base.clientId ? `from config.json: ${st.base.clientId}` : 'not set in config.json';
  $('#redir').textContent = auth.redirectUri();
  $('#cfg-json').value = JSON.stringify(st.cfg, null, 2);
  $('#settings-panel').classList.remove('hidden');
}

function saveSettings() {
  let parsed;
  try { parsed = JSON.parse($('#cfg-json').value); } catch (e) { return alert('That JSON does not parse: ' + e.message); }
  st.cfg = trackingFrom(parsed);
  saveCfg();
  const cid = $('#cid').value.trim();
  if (cid) localStorage.setItem(CID_KEY, cid); else localStorage.removeItem(CID_KEY);
  $('#settings-panel').classList.add('hidden');
  renderAuth();
  recompute();
}

function downloadConfig() {
  const full = { ...st.base, ...st.cfg, clientId: st.base.clientId };
  const text = JSON.stringify(full, null, 2).replace(/\n/g, '\r\n') + '\r\n';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  a.download = 'config.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------- wiring ----------
function bindUI() {
  $('#auth').addEventListener('click', e => {
    const a = e.target.dataset && e.target.dataset.a;
    if (a === 'login') auth.login(st.base, clientId()).catch(fail);
    else if (a === 'logout') { auth.logout(); renderAuth(); }
    else if (a === 'settings') openSettings();
  });
  $('#load-form').addEventListener('submit', e => { e.preventDefault(); loadReport(); });
  $('#fight-panel').addEventListener('click', e => {
    if (e.target.dataset && e.target.dataset.pick) pickFights(e.target.dataset.pick);
  });
  $('#fights').addEventListener('change', e => {
    if (e.target.type !== 'checkbox') return;
    const id = Number(e.target.value);
    if (e.target.checked) st.selected.add(id); else st.selected.delete(id);
  });
  $('#analyze').addEventListener('click', runAnalysis);
  $('#tabs').addEventListener('click', e => {
    if (!e.target.dataset || !e.target.dataset.tab) return;
    st.tab = e.target.dataset.tab;
    renderTab();
  });
  $('#tab-content').addEventListener('change', e => {
    if (e.target.dataset && e.target.dataset.add != null && e.target.value) addTracked(e.target.dataset.add, e.target.value);
    if (e.target.dataset && e.target.dataset.tl) { st.tlFight = Number(e.target.value); renderTab(); }
  });
  // Timeline: vertical line that follows the mouse and shows the time under it.
  $('#tab-content').addEventListener('mousemove', e => {
    const tl = e.target.closest && e.target.closest('.tl');
    if (!tl) {
      const c = document.querySelector('#tab-content .tl-cursor');
      if (c) c.classList.add('hidden');
      return;
    }
    const cur = tl.querySelector('.tl-cursor');
    const track = tl.querySelector('.tl-track');
    const tr = track.getBoundingClientRect();
    const x = e.clientX - tr.left;
    if (x < 0 || x > tr.width) { cur.classList.add('hidden'); return; }
    cur.classList.remove('hidden');
    cur.style.left = `${tr.left - tl.getBoundingClientRect().left + x}px`;
    cur.firstChild.textContent = fmtTime(x / tr.width * Number(tl.dataset.dur));
  });
  $('#tab-content').addEventListener('mouseleave', () => {
    const cur = document.querySelector('#tab-content .tl-cursor');
    if (cur) cur.classList.add('hidden');
  });
  $('#tab-content').addEventListener('click', async e => {
    const th = e.target.closest && e.target.closest('th[data-sort]');
    if (th) { st.ovSort = th.dataset.sort; renderTab(); return; }
    if (!e.target.dataset || e.target.dataset.a !== 'refetch-avoid') return;
    e.target.disabled = true;
    try { await fetchAvoid(analyzedFights()); setStatus(''); recompute(); } catch (err) { fail(err); }
  });
  $('#cfg-save').addEventListener('click', saveSettings);
  $('#cfg-reset').addEventListener('click', () => {
    if (!confirm('Replace your browser lists with the site defaults from config.json?')) return;
    localStorage.removeItem(CFG_KEY);
    st.cfg = loadCfg();
    $('#cfg-json').value = JSON.stringify(st.cfg, null, 2);
    recompute();
  });
  $('#cfg-download').addEventListener('click', downloadConfig);
  $('#settings-close').addEventListener('click', () => $('#settings-panel').classList.add('hidden'));
}

async function init() {
  try {
    st.base = await (await fetch('config.json', { cache: 'no-cache' })).json();
  } catch (e) {
    setStatus('Could not load config.json.', 'err');
    return;
  }
  st.cfg = loadCfg();
  bindUI();
  try { await auth.handleRedirect(st.base, clientId()); } catch (e) { fail(e); }
  renderAuth();
  if (!clientId()) setStatus('No Warcraft Logs client ID set yet. See the README, or open Settings.', 'err');
  const h = readHash();
  if (h) {
    $('#report').value = `https://${h.host}/reports/${h.code}`;
    if (auth.getToken()) await loadReport(h.fights);
  }
}

init();
