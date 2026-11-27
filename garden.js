// Commit Garden — a personal agent on a Fly.io Sprite.
// Grows a Thanksgiving garden from GitHub activity.
// Hacksgiving 2026 entry. Node stdlib only, no dependencies.
//
// How it works:
//  - Polls GitHub through the Sprites connector gateway (no token on disk;
//    the gateway injects the stored credential and only works from the
//    authorized Sprite). Read-only on the 6 plot repos.
//  - Writes the gardener's log with OpenRouter, also through the gateway.
//  - State lives in SQLite on the Sprite's persistent disk.
//  - Serves the garden on port 8080.
//  - Files one daily snapshot issue into this repo (its only write).
//
// Rules (locked): push +10 growth, merged PR +25 bloom,
// issue closed +15 harvest, star +5 sunlight.
// 3 days quiet = wilts, 7 days quiet = dies, one checkpoint revive per plant.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 8080);
const OWNER = 'Velt89';
const GH = 'https://api.sprites.dev/v1/gateway/github/4pPze0Qs1fb0vuPznJrcsw';
const OR = 'https://api.sprites.dev/v1/gateway/openrouter/FzjNRp01i6ihl7a2NHM44A/v1/chat/completions';
const MODELS = [
  'google/gemma-4-26b-a4b-it:free',
  'google/gemma-4-31b-it:free',
  'baidu/ernie-5.5-flash-preview:free',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
]; // free models only — never burn paid credits without a human saying so
// Note: the :free shared pools rate-limit (429) from time to time; Ernie is
// the reliable fallback, Nemotron is a reasoning model and needs the larger
// token budget below or it returns reasoning-only with null content.

const PLOTS = [
  { repo: 'agent-football', plant: 'Pumpkin', color: '#e07830' },
  { repo: 'fateborn-mutant', plant: 'Corn', color: '#e8b93c' },
  { repo: 'mech-destiny', plant: 'Cranberry', color: '#b03a48' },
  { repo: 'daily-quest', plant: 'Potato', color: '#c49a6c' },
  { repo: 'agent-x-robot', plant: 'Sage', color: '#7ba05b' },
  { repo: 'ramenforge', plant: 'Sweet Potato', color: '#a85b32' },
];

const DB_PATH = path.join(__dirname, 'data', 'garden.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec(`
  CREATE TABLE IF NOT EXISTS plants (
    repo TEXT PRIMARY KEY, plant TEXT, growth INTEGER DEFAULT 0,
    status TEXT DEFAULT 'healthy', last_activity TEXT, stars INTEGER DEFAULT 0,
    commits INTEGER DEFAULT 0, prs_merged INTEGER DEFAULT 0,
    issues_closed INTEGER DEFAULT 0, revives_used INTEGER DEFAULT 0,
    updated_at TEXT
  );
  CREATE TABLE IF NOT EXISTS seen_events (
    id TEXT PRIMARY KEY, repo TEXT, created_at TEXT
  );
  CREATE TABLE IF NOT EXISTS log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT,
    repo TEXT, kind TEXT, text TEXT, source TEXT
  );
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
`);
for (const p of PLOTS) {
  db.prepare(`INSERT OR IGNORE INTO plants (repo, plant, growth, status)
              VALUES (?, ?, 0, 'healthy')`).run(p.repo, p.plant);
}
const getMeta = (k) => db.prepare('SELECT value FROM meta WHERE key=?').get(k)?.value ?? null;
const setMeta = (k, v) => db.prepare('INSERT INTO meta VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v));
const nowIso = () => new Date().toISOString();
const daysSince = (iso) => iso ? (Date.now() - Date.parse(iso)) / 86400000 : Infinity;
let pollRunning = false; // one poll at a time: overlapping polls could double-count
let lastManualPollAt = 0; // /api/poll rate limit (1/min); the 15-min loop is unaffected
const reviveCooldown = new Map(); // repo -> epoch ms of last revive attempt

function logEntry(repo, kind, text, source = 'template') {
  db.prepare('INSERT INTO log (created_at, repo, kind, text, source) VALUES (?,?,?,?,?)')
    .run(nowIso(), repo, kind, text, source);
  console.log(`[${kind}] ${repo || ''} ${text}`);
}

// --- GitHub via gateway (read-only on plot repos) ---
async function gh(pathname) {
  const res = await fetch(GH + pathname, { headers: { Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`GitHub ${pathname} -> ${res.status}`);
  return res.json();
}

// --- OpenRouter via gateway (no key anywhere in code or on disk) ---
async function gardenerSays(summary) {
  const prompt = `You are the warm Thanksgiving host tending the Commit Garden, a garden that grows from GitHub activity. ` +
    `Write ONE short log entry, 1-2 sentences, warm and welcoming, about this: ${summary} ` +
    `Mention the plants by name where relevant. No hashtags, no emojis.`;
  for (const model of MODELS) {
    try {
      const res = await fetch(OR, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model, messages: [{ role: 'user', content: prompt }],
          // 800: reasoning models spend the budget thinking first; non-reasoning
          // models stop early, so this costs nothing extra on free models.
          max_tokens: 800, temperature: 0.8,
        }),
        signal: AbortSignal.timeout(30000),
      });
      if (!res.ok) { console.log(`OpenRouter ${model} -> ${res.status}`); continue; }
      const data = await res.json();
      const text = data.choices?.[0]?.message?.content?.trim();
      if (text) return { text, model };
      console.log(`OpenRouter ${model} -> 200 but no content (finish: ${data.choices?.[0]?.finish_reason})`);
    } catch (e) { console.log(`OpenRouter ${model} failed: ${e.message}`); }
  }
  return null;
}

function statusFor(days) {
  if (days >= 7) return 'dead';
  if (days >= 3) return 'wilted';
  return 'healthy';
}

async function pollOnce() {
  if (pollRunning) { console.log('poll already running, skipping'); return []; }
  pollRunning = true;
  try {
  const started = nowIso();
  const changes = [];
  for (const plot of PLOTS) {
    const row = db.prepare('SELECT * FROM plants WHERE repo=?').get(plot.repo);
    try {
      const info = await gh(`/repos/${OWNER}/${plot.repo}`);
      const events = await gh(`/repos/${OWNER}/${plot.repo}/events?per_page=100`);
      const fresh = events.filter(e => !db.prepare('SELECT 1 FROM seen_events WHERE id=?').get(e.id));
      fresh.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
      let growth = row.growth;
      let lastActivity = row.last_activity;
      let commits = row.commits, prs = row.prs_merged, issues = row.issues_closed;
      let maxPushTime = '';
      for (const e of fresh) {
        db.prepare('INSERT OR IGNORE INTO seen_events VALUES (?,?,?)').run(e.id, plot.repo, e.created_at);
        if (e.created_at > (lastActivity || '')) lastActivity = e.created_at;
        if (e.type === 'PushEvent') { if (e.created_at > maxPushTime) maxPushTime = e.created_at; growth = Math.min(100, growth + 10); commits += e.payload?.size || 1; changes.push(`${plot.plant} watered (+10) by a push`); }
        else if (e.type === 'PullRequestEvent' && e.payload?.action === 'closed' && e.payload?.pull_request?.merged) { growth = Math.min(100, growth + 25); prs += 1; changes.push(`${plot.plant} bloomed (+25) — a pull request merged`); }
        else if (e.type === 'IssuesEvent' && e.payload?.action === 'closed') { growth = Math.min(100, growth + 15); issues += 1; changes.push(`${plot.plant} harvested (+15) — an issue closed`); }
        else if (e.type === 'WatchEvent' && e.payload?.action === 'started') { growth = Math.min(100, growth + 5); changes.push(`${plot.plant} caught some sunlight (+5) — a new star`); }
      }
      // pushed_at is authoritative for "last activity": the events feed is
      // lossy (it missed the newest push on football, fateborn and mech, and
      // returned nothing at all for daily-quest), so last_activity must never
      // be older than pushed_at.
      if (info.pushed_at && info.pushed_at > (lastActivity || '')) lastActivity = info.pushed_at;
      // Commits-API fallback: a push the events feed missed still counts
      // once (+10). Only commits newer than both the stored last_activity
      // and the newest fresh PushEvent count, so this can never double-count.
      try {
        const since = row.last_activity || new Date(Date.now() - 3 * 86400000).toISOString();
        const commitsList = await gh(`/repos/${OWNER}/${plot.repo}/commits?since=${encodeURIComponent(since)}&per_page=100`);
        const list = Array.isArray(commitsList) ? commitsList : [];
        const missed = list.filter(c => {
          const d = c.commit?.committer?.date || '';
          return d > (row.last_activity || '') && d > maxPushTime;
        });
        if (missed.length) {
          growth = Math.min(100, growth + 10);
          commits += missed.length;
          const newest = missed.map(c => c.commit.committer.date).sort().pop();
          if (newest && newest > (lastActivity || '')) lastActivity = newest;
          changes.push(`${plot.plant} watered (+10) by a push the events feed missed`);
        }
      } catch (e) { console.log(`commits fallback ${plot.repo} failed: ${e.message}`); }
      // Death is terminal until a revive: a push after death does not
      // resurrect the plant on its own. A plant never seen stays as-is.
      let status = row.status;
      if (lastActivity) {
        status = row.status === 'dead' ? 'dead' : statusFor(daysSince(lastActivity));
        if (row.status === 'dead' && fresh.some(e => e.type === 'PushEvent')) {
          changes.push(`${plot.plant} got a push, but it is dead — it needs its checkpoint revive`);
        }
      }
      if (status !== row.status) {
        if (status === 'wilted') changes.push(`${plot.plant} is wilting — ${daysSince(lastActivity).toFixed(1)} days without a visit`);
        if (status === 'dead') changes.push(`${plot.plant} has died after ${daysSince(lastActivity).toFixed(1)} quiet days`);
        if (row.status === 'wilted' && status === 'healthy') changes.push(`${plot.plant} is blooming again — fresh activity brought it back`);
      }
      db.prepare(`UPDATE plants SET growth=?, status=?, last_activity=?, stars=?,
        commits=?, prs_merged=?, issues_closed=?, updated_at=? WHERE repo=?`)
        .run(growth, status, lastActivity, info.stargazers_count ?? row.stars,
          commits, prs, issues, nowIso(), plot.repo);
    } catch (e) {
      console.log(`poll ${plot.repo} failed: ${e.message}`);
      changes.push(`${plot.plant} could not be checked this round (${e.message})`);
    }
    await new Promise(r => setTimeout(r, 300)); // sequential, gentle on the gateway
  }
  setMeta('last_poll', started);
  // A round that only failed to reach GitHub is not news: don't spend an
  // OpenRouter call (and a log line) on it.
  const realChanges = changes.filter(c => !c.includes('could not be checked'));
  if (realChanges.length) {
    const summary = realChanges.slice(0, 8).join('; ');
    const said = await gardenerSays(summary);
    if (said) logEntry(null, 'gardener', said.text, `openrouter:${said.model}`);
    else logEntry(null, 'gardener', `Welcome back to the table. ${summary}.`, 'template');
  }
  return changes;
  } finally { pollRunning = false; }
}

async function fileSnapshot() {
  const today = new Date().toISOString().slice(0, 10);
  if (getMeta('last_snapshot_date') === today) return { already: true, date: today };
  const plants = db.prepare('SELECT * FROM plants ORDER BY repo').all();
  const log = db.prepare('SELECT * FROM log ORDER BY id DESC LIMIT 5').all().reverse();
  const lines = plants.map(p => {
    const d = p.last_activity ? `${daysSince(p.last_activity).toFixed(1)} days quiet` : 'never seen';
    return `- **${p.plant}** (\`${p.repo}\`) — ${p.status}, growth ${p.growth}/100, ${d}, ${p.stars} stars`;
  });
  const body = [
    `Daily snapshot of the Commit Garden — ${today}.`,
    ``, ...lines, ``,
    `Latest from the gardener:`,
    ...log.map(l => `> ${l.text}`),
    ``,
    `Rules: push +10, merged PR +25, issue closed +15, star +5. Wilt at 3 quiet days, die at 7, one checkpoint revive per plant.`,
    `Grown on a Fly.io Sprite, through Sprites connectors (GitHub + OpenRouter).`,
  ].join('\n');
  const res = await fetch(GH + `/repos/${OWNER}/commit-garden/issues`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/vnd.github+json' },
    body: JSON.stringify({ title: `Garden snapshot — ${today}`, body }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`snapshot issue -> ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const issue = await res.json();
  setMeta('last_snapshot_date', today);
  logEntry(null, 'snapshot', `Filed the daily snapshot as issue #${issue.number}.`, 'template');
  return { already: false, number: issue.number, url: issue.html_url };
}

function stateJson() {
  const plants = db.prepare('SELECT * FROM plants ORDER BY repo').all()
    .map(p => ({ ...p, days_quiet: p.last_activity ? +daysSince(p.last_activity).toFixed(2) : null, plant: PLOTS.find(x => x.repo === p.repo)?.plant, color: PLOTS.find(x => x.repo === p.repo)?.color }));
  return {
    generated_at: nowIso(),
    last_poll: getMeta('last_poll'),
    plants,
    log: db.prepare('SELECT * FROM log ORDER BY id DESC LIMIT 20').all().reverse(),
    rules: { push: 10, merged_pr: 25, issue_closed: 15, star: 5, wilt_days: 3, die_days: 7 },
  };
}

const HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Commit Garden — grown on a Fly.io Sprite</title>
<style>
body{font-family:Georgia,serif;background:#fdf6e9;color:#3b2f2f;max-width:900px;margin:0 auto;padding:24px}
h1{font-size:2em;margin:0} .sub{color:#7a5c3e;margin:4px 0 20px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:16px}
.card{background:#fffdf7;border:1px solid #e5d5b8;border-radius:12px;padding:14px}
.card.wilted{border-color:#b08954;background:#fbf3df}
.card.dead{border-color:#999;background:#f2f0ec;opacity:.85}
.bar{height:10px;background:#eee;border-radius:5px;overflow:hidden;margin:8px 0}
.bar i{display:block;height:100%;background:#7ba05b}
.badge{display:inline-block;padding:2px 8px;border-radius:10px;font-size:.8em;background:#e6f0dc}
.badge.wilted{background:#f5dfae}.badge.dead{background:#ddd}
.log{background:#fffdf7;border:1px solid #e5d5b8;border-radius:12px;padding:14px;margin-top:20px}
.log li{margin:6px 0} footer{color:#7a5c3e;font-size:.85em;margin-top:20px}
button{font-family:inherit;padding:6px 12px;border-radius:8px;border:1px solid #b08954;background:#fff;cursor:pointer}
</style></head><body>
<h1>Commit Garden</h1>
<p class="sub">A Thanksgiving garden grown from GitHub activity, tended by an agent living on a Fly.io Sprite.</p>
<p><button onclick="poll()">Tend the garden now</button> <span id="checked"></span></p>
<div class="grid" id="grid"></div>
<div class="log"><h2>From the gardener</h2><ul id="log"></ul></div>
<footer>Rules: push +10 &middot; merged PR +25 &middot; issue closed +15 &middot; star +5 &middot; wilt at 3 quiet days &middot; die at 7 &middot; one checkpoint revive per plant.<br>
Plots are read-only. The gardener only writes the daily snapshot issue in <a href="https://github.com/Velt89/commit-garden">Velt89/commit-garden</a>. Code: <a href="https://github.com/Velt89/commit-garden">github.com/Velt89/commit-garden</a></footer>
<script>
function plantSVG(p){
  const h = 20 + p.growth*0.9; const col = p.status==='dead' ? '#999' : p.status==='wilted' ? '#a8763e' : p.color;
  const fruit = p.status==='dead' ? '' : '<circle cx="60" cy="'+(150-h)+'" r="16" fill="'+col+'"/><circle cx="84" cy="'+(158-h)+'" r="12" fill="'+col+'"/>';
  return '<svg width="120" height="170" viewBox="0 0 120 170"><rect x="35" y="140" width="50" height="26" rx="4" fill="#b08954"/><path d="M60 140 L60 '+(150-h)+'" stroke="'+(p.status==='dead'?'#888':'#5a7d3c')+'" stroke-width="5" fill="none"/><ellipse cx="45" cy="'+(150-h*0.6)+'" rx="14" ry="7" fill="'+(p.status==='dead'?'#aaa':'#7ba05b')+'" transform="rotate(-30 45 '+(150-h*0.6)+')"/><ellipse cx="78" cy="'+(150-h*0.5)+'" rx="14" ry="7" fill="'+(p.status==='dead'?'#aaa':'#7ba05b')+'" transform="rotate(25 78 '+(150-h*0.5)+')"/>'+fruit+'</svg>';
}
function esc(s){ return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
async function load(){
  const s = await (await fetch('/api/state')).json();
  document.getElementById('checked').textContent = 'Last tended: ' + (s.last_poll || 'never');
  document.getElementById('grid').innerHTML = s.plants.map(p =>
    '<div class="card '+p.status+'"><h3>'+p.plant+' <small>(<a href="https://github.com/Velt89/'+p.repo+'">'+p.repo+'</a>)</small></h3>'
    + plantSVG(p)
    + '<div><span class="badge '+p.status+'">'+p.status+'</span> growth '+p.growth+'/100</div>'
    + '<div class="bar"><i style="width:'+p.growth+'%"></i></div>'
    + '<div>Last activity: '+(p.last_activity ? p.last_activity.slice(0,10) : 'never')+' &middot; '+(p.days_quiet==null?'':p.days_quiet+' days quiet')+'</div>'
    + '<div>'+p.stars+' stars &middot; '+p.commits+' pushes &middot; '+p.prs_merged+' PRs merged &middot; '+p.issues_closed+' issues closed</div>'
    + (p.revives_used?'<div>Revives used: '+p.revives_used+'/1</div>':'')
    + ((p.status==='wilted'||p.status==='dead') && !p.revives_used ? '<p><button onclick="revive(\\''+p.repo+'\\')">Revive from checkpoint</button></p>':'')
    + '</div>').join('');
  document.getElementById('log').innerHTML = s.log.map(l => '<li><small>'+l.created_at.slice(0,16).replace('T',' ')+' — '+esc(l.source)+'</small><br>'+esc(l.text)+'</li>').join('') || '<li>The gardener has not spoken yet.</li>';
}
async function poll(){ await fetch('/api/poll',{method:'POST'}); load(); }
async function revive(repo){ await fetch('/api/revive?repo='+repo,{method:'POST'}); load(); }
load(); setInterval(load, 60000);
</script></body></html>`;

// Sprites sleep when idle and their timers pause while asleep, so the
// 15-minute loop alone can go stale for hours overnight. Any visit therefore
// triggers a background catch-up poll (and snapshot check) if the last poll
// is over 15 minutes old; the response is not blocked on it, and the page
// re-loads itself every 60 seconds anyway.
function maybePoll() {
  const last = getMeta('last_poll');
  if (!last || pollRunning) return;
  if (Date.now() - Date.parse(last) > 15 * 60 * 1000) {
    console.log('stale garden (last poll ' + last + ') — catching up in the background');
    pollOnce().then(async () => {
      const today = new Date().toISOString().slice(0, 10);
      if (getMeta('last_snapshot_date') !== today) {
        try { await fileSnapshot(); } catch (e) { console.log('snapshot failed:', e.message); }
      }
    }).catch(e => console.log('stale poll failed:', e.message));
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/' ) { maybePoll(); res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(HTML); }
    else if (url.pathname === '/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true })); }
    else if (url.pathname === '/api/state') { maybePoll(); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(stateJson())); }
    else if (url.pathname === '/api/poll' && req.method === 'POST') {
      // Public endpoint: at most one manual poll a minute, so a stranger
      // cannot spam the GitHub gateway (and the OpenRouter fallback) into
      // rate limits. The 15-minute loop is unaffected.
      if (pollRunning) { res.writeHead(429, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: 'a poll is already running' })); return; }
      if (Date.now() - lastManualPollAt < 60000) { res.writeHead(429, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: 'poll cooling down, try again in a minute' })); return; }
      lastManualPollAt = Date.now();
      const changes = await pollOnce();
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, changes }));
    }
    else if (url.pathname === '/api/snapshot' && req.method === 'POST') {
      const r = await fileSnapshot();
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(r));
    }
    else if (url.pathname === '/api/revive' && req.method === 'POST') {
      const repo = url.searchParams.get('repo');
      const row = db.prepare('SELECT * FROM plants WHERE repo=?').get(repo);
      if (!row) { res.writeHead(404); res.end('unknown plot'); return; }
      // One revive attempt a minute per plant, on top of the one-revive-per-
      // plant rule: a stranger can still spend a revive (the demo button is
      // public by design), but cannot hammer the endpoint.
      const lastRev = reviveCooldown.get(repo) || 0;
      if (Date.now() - lastRev < 60000) { res.writeHead(429); res.end('revive cooling down, try again in a minute'); return; }
      reviveCooldown.set(repo, Date.now());
      if (row.status === 'healthy') { res.writeHead(400); res.end('already healthy'); return; }
      if (row.revives_used >= 1) { res.writeHead(400); res.end('no revives left — the checkpoint was already spent'); return; }
      // A revive must also reset the quiet clock, or the next poll recomputes
      // wilted/dead from the stale last_activity and undoes the revive.
      db.prepare(`UPDATE plants SET status='healthy', growth=50, last_activity=?, revives_used=revives_used+1, updated_at=? WHERE repo=?`).run(nowIso(), nowIso(), repo);
      logEntry(repo, 'revive', `The ${row.plant} was brought back from the checkpoint — one revive spent, and it is blooming again. Welcome home.`, 'template');
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, repo }));
    }
    else { res.writeHead(404); res.end('not found'); }
  } catch (e) {
    console.log('request failed', e.message);
    res.writeHead(500); res.end(e.message);
  }
});

server.listen(PORT, () => console.log(`Commit Garden listening on :${PORT}`));

// Poll every 15 minutes, plus once at startup; snapshot check rides along.
(async () => {
  try { await pollOnce(); } catch (e) { console.log('startup poll failed:', e.message); }
  setInterval(async () => {
    try {
      await pollOnce();
      const today = new Date().toISOString().slice(0, 10);
      if (getMeta('last_snapshot_date') !== today) {
        try { await fileSnapshot(); } catch (e) { console.log('snapshot failed:', e.message); }
      }
    } catch (e) { console.log('poll failed:', e.message); }
  }, 15 * 60 * 1000);
})();
