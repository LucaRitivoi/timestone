# timestone

> Rewind any folder to any moment.

timestone quietly saves every version of every file in a folder while you work. When you overwrite
something good, a file gets corrupted, or you just wonder what it looked like yesterday, open the
timeline, drag the glowing scrubber back in time, watch the folder change, and restore exactly what you
need. It is version history for people who don't use git: Word documents, images, notes and code.

```bash
cd my-essays
npx @lucaritivoi/timestone
```

That starts watching the current folder and opens the timeline in your browser.

Prefer a permanent command? Install it once, then just type `timestone` in any folder:

```bash
npm i -g @lucaritivoi/timestone
timestone
```

<!-- DEMO GIF: record and drop it at docs/demo.gif, then replace this comment with: ![timestone demo](docs/demo.gif) -->
**Demo GIF: coming soon** (placeholder: the recording goes at `docs/demo.gif`).

## Screenshots

![The timeline at an old moment, with the text differences from now highlighted](docs/screenshots/main-diff.png)

![Comparing an old and the current image with a slider](docs/screenshots/image-compare.png)

![The confirm dialog before restoring the whole folder, listing exactly what will change](docs/screenshots/restore-confirm.png)

![A Word document: the plain text of an old version compared with now](docs/screenshots/docx-diff.png)

![The same screen with the CRT effects turned off](docs/screenshots/crt-off.png)

## Features

- **A visual timeline anyone can use.** Drag a scrubber through time and see the folder as it was: files
  appearing, changing and disappearing. Zoom, pan, step with the arrow keys, add labels ("before teacher feedback").
- **Clear events.** Pick a file and its history reads like a log: CREATED, CHANGED (+21 B), DELETED,
  RESTORED, each with the exact date and time to the second, a "YOU ARE HERE" marker, and a
  "Next event" line. The same events are drawn on the timeline in colour.
- **Built for normal files.** Text diffs, image compare slider, and Word `.docx` text diffs.
- **Works while Word has the file open.** Locked files are retried; Word's `~$` temp files are ignored.
- **Catches up.** If timestone wasn't running, it records what changed when it starts again.
- **Restore one file or the whole folder**, always undoable (see below).
- **Retention.** Old versions are thinned out automatically so disk use stays sane.
- **Windows startup** with one command: `timestone startup on`.
- **No dependencies, nothing leaves your computer.**
- **A retro 1970s mainframe look** (green phosphor, pixel font). Scanlines, glow and flicker are subtle and
  switch off with the **CRT FX** button in the header (your choice is remembered).

## Command line

| Command | What it does |
|---|---|
| `timestone` | Watch the current folder and open the timeline |
| `timestone watch [folder]` | Watch without opening the browser |
| `timestone open [folder]` | Open the timeline for a folder that is (or was) watched |
| `timestone status [folder]` | Versions, disk used, oldest version, last prune, whether it is running |
| `timestone restore <file> --to <time>` | Restore one file. Times: `2h ago`, `yesterday 3pm`, `15:30`, `2026-12-16 09:30` |
| `timestone prune [folder]` | Apply the retention rules now (`--dry-run` shows what would go, changes nothing) |
| `timestone startup on\|off [folder]` | Start watching this folder when Windows starts (hidden, no window). With no `on`/`off` it shows the state |

Options: `--port <n>` (default 4949), `--no-open`, `--dry-run`, `-h`/`--help`, `-v`/`--version`.

## How restore keeps you safe

- **The current version is saved first.** Before any restore, the file as it is right now becomes a version,
  so a restore can always be undone. The timeline shows it, and the HUD offers an **Undo this restore** button.
- **Whole-folder restore asks first** and lists exactly which files will be restored and which will move.
  Files that exist now but didn't then are **moved to `.timestone/trash/`, never deleted**.
- **Nothing is half-written.** Files are written to a temporary name and renamed into place.
- **Verified contents.** Stored versions are named by their SHA-256 and checked when read back.
- **Nothing outside the folder is touched.** The only things timestone creates elsewhere are the optional
  Windows startup shortcut and its settings in `~/.timestone`.
- **Local only.** The timeline server listens on `127.0.0.1`, checks the Host header, and requires a custom
  `x-timestone: 1` header on every POST, so other websites can't drive it.

## Retention (disk use)

- Every version is kept for **24 hours**.
- Then one per hour until a version is **7 days** old, one per day until **90 days** old, then one per week.
- **Never removed:** the newest version of each file, the last contents of a file that was deleted (so it can
  always be brought back), the first-seen baselines, versions next to a restore,
  and files as they were at a labelled moment. Stored contents nobody points to are deleted, but only after
  they have been untouched for 10 minutes.
- While watching, timestone applies these rules about once a day (`autoPrune`). Run `timestone prune` any time.

`.timestone/config.json` (created on first run, safe to edit):

```json
{
  "ignore": [".timestone/", ".git/", "node_modules/", "~$*", "*.tmp", "..."],
  "maxFileSizeMB": 50,
  "retention": { "keepAllHours": 24, "hourlyDays": 7, "dailyDays": 90 },
  "autoPrune": true
}
```

## What is ignored

By default: `.timestone/`, `.git/`, `node_modules/`, `~$*` (Word/Excel lock files), `*.tmp`, `*.temp`,
`.~lock.*`, `*.swp`, `*.swo`, `*~`, `.DS_Store`, `Thumbs.db`, `desktop.ini`, and files over 50 MB. Edit
`ignore` and `maxFileSizeMB` in `config.json` to change this.

## FAQ

**Do I need git?** No. timestone works on any folder and doesn't care about git.

**Does it work with Word files that are open?** Yes. Word keeps the file locked while it's open; timestone
retries until the save settles. Tested with real Word: several saves with the document still open each became a version.

**Does it send anything anywhere?** No. Everything stays on your computer; the timeline is served only on `127.0.0.1`.

**How much disk does it use?** Identical contents are stored once and compressed, and old versions are thinned
out (see Retention). `timestone status` shows the size; the timeline warns past 2 GB.

**How do I turn off the CRT effects?** Click **CRT FX: ON** in the header. Reduced-motion settings in your system also stop the flicker.

**Can it start with Windows?** `timestone startup on` (run it in the folder). `timestone startup off` removes it.

**How do I uninstall?** Run `timestone startup off` in each folder where you turned it on, then delete the
`.timestone` folder inside the folders you watched. Nothing else is installed.

## Requirements

Node.js **22.13 or newer** (timestone uses Node's built-in `node:sqlite`). No other dependencies.

## License

MIT, see [LICENSE](LICENSE). The pixel font VT323 is under the SIL Open Font License
(`src/hud/fonts/OFL.txt`).
