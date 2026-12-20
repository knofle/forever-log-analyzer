# Forever Log Analyzer

A static web page (no server needed) that reads a Warcraft Logs report for WoW: Forever and shows:

- **Consumables & buffs**: potions, cooldowns, item uses, elixirs, world buffs and raid buffs per player.
- **Boss debuffs**: uptime of Sunder, Faerie Fire, curses and so on, per boss fight, and who applied them.
- **Deaths**: every death with time, killing blow and killer.
- **Avoidable damage**: hits and damage taken from abilities you mark as avoidable.
- **Interrupts & dispels**: counts per player and what was interrupted or removed.
- **Discover**: everything the log contains, with a "Track..." dropdown to add things to the lists above.

The tracking lists live in `config.json`. They start with Classic names; Forever differs, so use the
Discover tab on a real log to add the right ones, then use Settings > Download config.json and commit it.

## One-time setup

### 1. Put the files on GitHub (GitHub Desktop)

1. File > New repository. Name it e.g. `forever-log-analyzer`, pick a local path, Create repository.
2. Copy these files into that folder: `index.html`, `config.json`, `README.md`, `css/`, `js/`.
3. In GitHub Desktop you'll see the files listed as changes. Type a summary ("First version"), click **Commit to main**.
4. Click **Publish repository**. Untick "Keep this code private" (GitHub Pages on a free account needs a public repo).
5. On github.com, open the repo > Settings > Pages. Under "Build and deployment" choose
   **Deploy from a branch**, branch **main**, folder **/(root)**, Save.
6. After a minute the site is at `https://<your-github-name>.github.io/forever-log-analyzer/`.

### 2. Register a Warcraft Logs API client

1. Go to https://www.warcraftlogs.com/api/clients/ and create a client.
2. Name: anything. Redirect URL: your Pages URL from step 1.6 exactly, including the trailing `/`.
3. Tick **Public Client** (this site uses PKCE, so there is no secret to hide).
4. Copy the **Client ID** into `config.json` as `"clientId": "..."`.
5. Commit and push in GitHub Desktop (Commit to main, then Push origin).

Each user then just opens the site, clicks **Log in with Warcraft Logs**, pastes a report URL, and hits Analyze.

## Notes

- The API host is taken from the report URL you paste (e.g. `classic.warcraftlogs.com`), so it works for whichever
  Warcraft Logs site Forever logs are on. `defaultHost` in `config.json` is only used if someone pastes a bare report code.
- Tracking list entries can be ability names (case-insensitive) or numeric spell IDs.
  Group `source` is `casts` (counts uses) or `buffs` (counts fights the buff was up in).
- Changes made in the Discover tab or Settings are saved in that person's browser only until you commit a new `config.json`.
- Links are shareable: after analyzing, the address bar holds the report and fights.
- To test locally, serve the folder at `http://localhost:<port>/` and add that as a second redirect URL on the WCL client.
