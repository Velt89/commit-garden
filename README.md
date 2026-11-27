# Commit Garden

A personal agent that lives on a [Fly.io Sprite](https://fly.io/sprite/) and grows a
Thanksgiving garden from GitHub activity. **Hacksgiving 2026 entry.**

Each of the gardener's six plots is one of my live repos. Pushes water the plant,
merged PRs make it bloom, closed issues are harvested, stars are sunlight. Leave a
repo alone and its plant wilts — leave it longer and it dies. The gardener can spend
one checkpoint revive per plant to bring it back.

- **Live garden:** https://hacksgiving-velt-b63b2.sprites.app
- **Plots:** `agent-football` (Pumpkin), `fateborn-mutant` (Corn), `mech-destiny`
  (Cranberry), `daily-quest` (Potato), `agent-x-robot` (Sage), `ramenforge`
  (Sweet Potato)

## Rules

| Event | Effect |
|---|---|
| Push | +10 growth (water) |
| Merged PR | +25 growth (bloom) |
| Issue closed | +15 growth (harvest) |
| New star | +5 growth (sunlight) |
| 3 days with no activity | Wilts |
| 7 days with no activity | Dies — one checkpoint revive per plant |

## How it works

One file, `garden.js`, Node stdlib only — no dependencies.

- **Polls GitHub every 15 minutes** through the Sprites GitHub connector gateway
  (`/repos/{owner}/{repo}/events`). The connector is default-deny and scoped to
  sprites named `hacksgiving-*`; the gateway injects the stored credential, so
  **no token ever lives in this code or on the Sprite's disk**. The agent is
  read-only on the six plot repos. Two accuracy notes: the events feed is
  lossy (it missed the newest push on several repos and returned nothing at
  all for one), so last-activity is `max(events, pushed_at)` and any push
  the feed missed is caught once via the commits API — never double-counted.
  A dead plant stays dead until its checkpoint revive; a revive also resets
  the quiet clock, or the next poll would un-revive it.
- **The gardener writes its log with OpenRouter**, also through the Sprites
  gateway, in a warm Thanksgiving-host voice. It tries the free models in
  order — `google/gemma-4-26b-a4b-it:free`, `google/gemma-4-31b-it:free`,
  `baidu/ernie-5.5-flash-preview:free`, then a reasoning model — because the
  free shared pools rate-limit (429) from time to time; in practice Ernie is
  the reliable fallback. If every model is unreachable it falls back to a
  templated entry — the garden never stops. Dates in snapshots are UTC.
- **State lives in SQLite** (`data/garden.db`) on the Sprite's persistent disk,
  so the garden remembers every push, wilt, and death across sleeps.
- **Serves the garden on port 8080** — SVG plants, growth bars, wilt status,
  and the gardener's log. A Sprite checkpoint is the revive mechanism: the
  gardener's one revive per plant restores it from the checkpoint. Sprites
  sleep when idle and their timers pause while asleep, so the 15-minute loop
  alone can go stale overnight — any visit to `/` or `/api/state` therefore
  triggers a background catch-up poll if the last poll is over 15 minutes
  old. The public endpoints are rate-limited (`POST /api/poll` at most once
  a minute, one revive attempt a minute per plant) so a stranger cannot spam
  the gateways into rate limits; the daily snapshot is already once-a-day by
  date. Gardener log text is HTML-escaped before rendering.
- **Files one daily snapshot issue** into this repo — its only write.

## Run it

```bash
node garden.js   # listens on :8080, polls every 15 minutes, seeds on startup
```

On a Sprite, the same file runs from `~/commit-garden/` with the garden's
database at `data/garden.db`. Make the URL public only when the garden is
working: `sprite url update --auth public`. Snapshot a working garden with
`sprite checkpoint create` — that checkpoint is what a revive restores from.
Restart after a sleep with `cd ~/commit-garden && nohup ./run.sh > garden.log 2>&1 &`
(the database survives on the persistent disk, and seen events are never
counted twice).

## Endpoints

- `GET /` — the garden page
- `GET /api/state` — plants, log, last poll (JSON)
- `POST /api/poll` — tend the garden now
- `POST /api/snapshot` — file today's snapshot issue
- `POST /api/revive?repo=<name>` — spend the plant's one checkpoint revive

## Hacksgiving checklist

- [x] Personal agent running on a Fly.io Sprite (`hacksgiving-velt`)
- [x] Uses Sprites connectors: GitHub (OAuth) + OpenRouter (API key)
- [x] Built during Hacksgiving week (Nov 23–29, 2026)
- [ ] Demo video
- [ ] Social post tagging @flydotio
- [ ] Submission form
