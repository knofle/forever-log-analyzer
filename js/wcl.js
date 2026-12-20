// Warcraft Logs v2 GraphQL API helpers.
import { getToken } from './auth.js';

export class AuthError extends Error {}

const HOST_RE = /^([a-z0-9-]+\.)*warcraftlogs\.com$/;

export async function gql(host, query, variables) {
  if (!HOST_RE.test(host)) throw new Error('Refusing to call a non-warcraftlogs.com host: ' + host);
  const token = getToken();
  if (!token) throw new AuthError('Not logged in to Warcraft Logs.');
  const res = await fetch(`https://${host}/api/v2/user`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ query, variables }),
  });
  if (res.status === 401) {
    let body = '';
    try { body = (await res.text()).slice(0, 200); } catch (e) { /* ignore */ }
    const err = new AuthError(`Warcraft Logs refused the login token at ${host} (HTTP 401). ${body}`);
    err.host = host;
    throw err;
  }
  if (res.status === 429) throw new Error('Warcraft Logs rate limit hit. Wait a bit and try again.');
  if (!res.ok) throw new Error(`Warcraft Logs API error (HTTP ${res.status}).`);
  const j = await res.json();
  if (j.errors && j.errors.length) throw new Error(j.errors.map(e => e.message).join('; '));
  return j.data;
}

// Diagnostic: does the current token work on this host at all?
export async function checkToken(host) {
  const token = getToken();
  if (!token) return 'no token';
  try {
    const res = await fetch(`https://${host}/api/v2/user`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ query: '{userData{currentUser{id name}}}' }),
    });
    if (!res.ok) return `HTTP ${res.status}`;
    const j = await res.json();
    if (j.errors && j.errors.length) return 'error: ' + j.errors[0].message;
    const u = j.data && j.data.userData && j.data.userData.currentUser;
    return u ? 'ok' : 'ok (no user)';
  } catch (e) {
    return 'failed: ' + e.message;
  }
}

export function parseReportInput(input, defaultHost) {
  const s = (input || '').trim();
  const m = s.match(/(?:https?:\/\/)?([a-z0-9.-]*warcraftlogs\.com)\/reports\/([A-Za-z0-9]+)/i);
  if (m) return { host: m[1].toLowerCase(), code: m[2] };
  if (/^[A-Za-z0-9]{10,}$/.test(s)) return { host: defaultHost, code: s };
  return null;
}

const REPORT_Q = `query($code:String!){reportData{report(code:$code){
  title startTime endTime zone{name}
  fights{id name encounterID kill startTime endTime difficulty friendlyPlayers enemyNPCs{id gameID}}
  masterData{actors{id name type subType petOwner gameID} abilities{gameID name icon type}}
}}}`;

export async function fetchReport(host, code) {
  const d = await gql(host, REPORT_Q, { code });
  return (d && d.reportData && d.reportData.report) || null;
}

const EVENTS_Q = `query($code:String!,$fights:[Int],$start:Float,$end:Float,$dt:EventDataType,$ht:HostilityType,$filter:String){
  reportData{report(code:$code){
    events(fightIDs:$fights,startTime:$start,endTime:$end,dataType:$dt,hostilityType:$ht,filterExpression:$filter,limit:10000){data nextPageTimestamp}
  }}}`;

export async function fetchEvents(host, code, fights, dataType, hostilityType, filter, onProgress) {
  const ids = fights.map(f => f.id);
  let start = Math.min(...fights.map(f => f.startTime));
  const end = Math.max(...fights.map(f => f.endTime));
  const out = [];
  for (let guard = 0; guard < 1000; guard++) {
    const d = await gql(host, EVENTS_Q, {
      code, fights: ids, start, end, dt: dataType, ht: hostilityType, filter: filter || null,
    });
    const ev = d && d.reportData && d.reportData.report && d.reportData.report.events;
    if (!ev) break;
    for (const e of ev.data || []) out.push(e);
    if (onProgress) onProgress(out.length);
    if (ev.nextPageTimestamp == null || ev.nextPageTimestamp <= start) break;
    start = ev.nextPageTimestamp;
  }
  return out;
}

const span = fights => ({
  fights: fights.map(f => f.id),
  start: Math.min(...fights.map(f => f.startTime)),
  end: Math.max(...fights.map(f => f.endTime)),
});
const parseTable = t => {
  if (typeof t === 'string') t = JSON.parse(t);
  return (t && t.data && t.data.entries) || (t && t.entries) || [];
};

const SUMMARY_Q = `query($code:String!,$fights:[Int],$start:Float,$end:Float){reportData{report(code:$code){
  dd: table(fightIDs:$fights,startTime:$start,endTime:$end,dataType:DamageDone)
  hl: table(fightIDs:$fights,startTime:$start,endTime:$end,dataType:Healing)
  dt: table(fightIDs:$fights,startTime:$start,endTime:$end,dataType:DamageTaken)
}}}`;

// Per-player damage done, healing and damage taken summaries (also carry gear and top abilities).
export async function fetchSummaryTables(host, code, fights) {
  const d = await gql(host, SUMMARY_Q, { code, ...span(fights) });
  const r = d && d.reportData && d.reportData.report;
  return { dd: parseTable(r && r.dd), hl: parseTable(r && r.hl), dt: parseTable(r && r.dt) };
}

// Damage taken and heals received in the seconds before each death.
// deaths: [{fight, pid, timestamp}]. Returns Map "fight|pid|timestamp" -> events.
export async function fetchDeathRecaps(host, code, deaths, windowMs, onProgress) {
  const out = new Map();
  const CHUNK = 10;
  for (let i = 0; i < deaths.length; i += CHUNK) {
    const part = deaths.slice(i, i + CHUNK);
    const fields = part.map((x, j) => {
      const s = x.timestamp - windowMs, e = x.timestamp + 1;
      return `d${j}: events(fightIDs:[${x.fight}],startTime:${s},endTime:${e},dataType:DamageTaken,sourceID:${x.pid},limit:500){data}
        h${j}: events(fightIDs:[${x.fight}],startTime:${s},endTime:${e},dataType:Healing,targetID:${x.pid},limit:500){data}`;
    }).join('\n');
    const d = await gql(host, `query($code:String!){reportData{report(code:$code){${fields}}}}`, { code });
    const r = (d && d.reportData && d.reportData.report) || {};
    part.forEach((x, j) => {
      const list = [...((r['d' + j] && r['d' + j].data) || []), ...((r['h' + j] && r['h' + j].data) || [])];
      out.set(`${x.fight}|${x.pid}|${x.timestamp}`, list);
    });
    if (onProgress) onProgress(Math.min(deaths.length, i + CHUNK), deaths.length);
  }
  return out;
}

const DMG_TABLE_Q = `query($code:String!,$fights:[Int],$start:Float,$end:Float){reportData{report(code:$code){
  table(fightIDs:$fights,startTime:$start,endTime:$end,dataType:DamageTaken,hostilityType:Friendlies,viewBy:Ability)
}}}`;

// Damage taken by the raid, grouped by ability. Used by the Discover tab to pick avoidable abilities.
export async function fetchDamageTakenByAbility(host, code, fights) {
  const d = await gql(host, DMG_TABLE_Q, {
    code,
    fights: fights.map(f => f.id),
    start: Math.min(...fights.map(f => f.startTime)),
    end: Math.max(...fights.map(f => f.endTime)),
  });
  let t = d && d.reportData && d.reportData.report && d.reportData.report.table;
  if (typeof t === 'string') t = JSON.parse(t);
  const entries = (t && t.data && t.data.entries) || (t && t.entries) || [];
  return entries
    .map(e => ({ name: e.name, id: e.guid, icon: e.abilityIcon, total: e.total || 0 }))
    .filter(e => e.name)
    .sort((a, b) => b.total - a.total);
}
