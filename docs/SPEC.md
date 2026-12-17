# timestone: spec (v0.1)

> Rewind any folder to any moment.

## The pitch
You're writing an essay, editing a design, or building a project. You overwrite something good,
or a file gets corrupted, or you just want to see what it looked like yesterday. timestone has
quietly kept every version. You open the timeline, drag back through time, watch the folder
change, and restore exactly what you need. It's version history for people who don't use git.

```bash
cd my-essays
npx @lucaritivoi/timestone
```

That starts watching the current folder and opens the timeline.

## What makes it special (vs existing tools like undo-anything)
- **A visual timeline anyone can use.** Not a command-line tool. Drag a glowing scrubber
  through time and see the folder at that moment: files appearing, changing and disappearing.
- **Built for normal files,** not just code: Word documents, images and notes, with previews.
- **One command, nothing to configure.**

## CLI
| Command | What it does |
|---|---|
| `timestone` | Start watching the current folder (first run: takes a baseline) and open the HUD |
| `timestone watch [folder]` | Watch without opening the HUD |
| `timestone open [folder]` | Open the HUD for a folder that's being (or was) watched |
| `timestone status [folder]` | Show the number of versions, disk used, oldest version, whether it's running |
| `timestone restore <file> --to <time>` | Restore one file from the command line (time like `2h ago`, `yesterday 3pm`, or ISO) |
| `timestone prune [folder]` | Apply the retention rules now |
| `timestone startup on|off [folder]` | Start watching automatically when Windows starts (milestone 4) |

Options: `--port <n>` (default 4949), `--no-open`, `-h`, `-v`.

## Storage (inside the watched folder, like `.git`)
```
my-essays/
  .timestone/
    db.sqlite        index of versions (node:sqlite)
    objects/ab/cdef…  file contents, gzip-compressed, named by SHA-256 (deduplicated)
    trash/           files moved aside by a whole-folder restore
    config.json      ignore rules, limits
```
- **Content-addressed:** identical contents are stored once, no matter how many times they're saved.
- Write objects atomically (temp file, then rename). Verify the hash on read.

### Database tables
- `versions(id, path, time_ms, hash, size, kind)`: `kind` is `add` | `modify` | `delete` | `restore` | `baseline`.
  `path` uses forward slashes, relative to the folder.
- `labels(id, time_ms, text)`: optional named moments ("before teacher feedback").
- `meta(key, value)`: schema version, folder id, created time.

## Watching
- `fs.watch(folder, { recursive: true })` (supported on Windows).
- **Debounce per file:** wait until the file has been quiet for ~1.5 s, then read it, hash it, and
  store it if the hash changed. This turns "saved in several steps" into one version.
- **Atomic saves** (write temp file, rename over original), used by many editors: by
  hashing the final path after the quiet period, this just works. Never store the temp files.
- **Locked files** (Word keeps them open): if reading fails with EBUSY/EPERM, retry with backoff
  for up to ~30 s, then skip that save and log it.
- **Deletes:** a delete event plus the file being gone gives a `delete` version (contents stay in objects).
- **Renames** count as delete plus add. Fine for v0.1.
- **First run:** take a `baseline` of every file so there's always something to go back to.
- **Missed changes** (timestone wasn't running): on start, compare the folder with the latest
  versions and record what changed.

### Ignored by default (editable in config.json)
`.timestone/`, `.git/`, `node_modules/`, `~$*`, `*.tmp`, `*.temp`, `.~lock.*`, `*.swp`, `*.swo`,
`*~`, `.DS_Store`, `Thumbs.db`, `desktop.ini`, files over **50 MB**.

## Restoring (must never lose data)
- **One file to a moment:** save the current version first (`kind = restore`), then write
  the old contents (temp file, then rename).
- **Whole folder to a moment:** save every current file first. Files that exist now but didn't
  then are moved to `.timestone/trash/<timestamp>/`, not deleted. Then write each file's old version.
- **Undo restore:** because of the above, the moment just before a restore is always on the timeline.
- Restoring a deleted file brings it back.

## Retention (keeps disk use sane)
- Keep **every** version for 24 hours.
- Then keep **one per hour** until a version is 7 days old, **one per day** until it is 90 days old, then **one per week**.
- Numbers live in `config.json` (`retention`). While watching, timestone applies them about once a day (`autoPrune`, on by default); `timestone prune [--dry-run]` does it on demand.
- Never prune: the newest version of each file, baselines, versions next to a restore, or labelled moments.
- Delete objects no version points to anymore.
- `status` shows the disk used. Warn in the HUD if `.timestone` grows past 2 GB.

## The HUD (local web page, like sacredline and snapsense)
Served by a local server on 127.0.0.1 (security as in CLAUDE.md), opened in the default browser.
Visual style: dark, glowing, cinematic. Use an **original** design with a green "time" glow,
not a copy of any Marvel artwork or logo.

Layout:
1. **Timeline (top, full width):** an activity strip showing when files changed (bars or
   dots, denser when busy), with day and hour labels, zoomable (scroll) and draggable. A
   glowing **scrubber** marks the selected moment. Labelled moments appear as flags.
   A "Now" button jumps back to the present.
2. **Folder at that moment (left):** the file tree as it was at the scrubber's time, with
   badges: added since then, changed since then, or deleted since then (greyed out).
   Click a file to preview it.
3. **Preview (right):**
   - Text files (`.txt`, `.md`, code, `.csv`, etc.): the old version, with a toggle to show the
     **differences from now** (added and removed lines highlighted).
   - Images: old and current side by side, with a slider to compare.
   - `.docx`: extract the plain text (it's a zip; read `word/document.xml`) and diff that.
   - Anything else: size, time, and buttons only.
   - A per-file **history list:** every version of this file, click to jump the scrubber there.
4. **Actions:** "Restore this file to this moment", "Restore whole folder to this moment"
   (with a clear confirm dialog showing what will change), "Add a label here", and "Download this version".
5. **Live:** when files change while the HUD is open, the timeline updates (server-sent events).

Scrubbing must feel instant. The server answers "folder state at time T" from the
database, without reading file contents. Only the preview loads contents.

## Milestones
1. **Core engine:** storage, database, watcher with debounce/ignore/locked-file handling,
   baseline, missed-change catch-up, `watch` and `status`. Tests: saves, multi-step saves,
   atomic saves, deletes, renames, dedupe, ignored files, catch-up after downtime.
2. **Restore:** file and whole-folder restore, trash, undo-a-restore, `restore` CLI with
   friendly times. Tests: round trips, nothing ever lost, restoring deleted files.
3. **The HUD:** timeline, tree at time T, previews (text diff, images, .docx), actions,
   live updates. Run it for real on this machine and fix what feels off.
4. **Polish and ship:** retention/prune, `startup on|off` (a shortcut in the Windows Startup
   folder that runs `timestone watch` hidden), README with a demo GIF, `npm publish` and a
   GitHub repo, only when the owner asks.

## Out of scope for v0.1
Syncing between computers, cloud backup, encryption, watching multiple folders from one
process, Mac/Linux startup (watching itself should still work there).
