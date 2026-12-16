# timestone: instructions for Claude Code

timestone is a time machine for any folder. It quietly saves every version of every file
as you work, and a glowing timeline lets you scrub back to any moment and restore anything.
The full spec is in `docs/SPEC.md`. Read it before starting any milestone.

## Who you're working with
- The owner is a student building open-source projects for GitHub and npm (previous:
  `sacredline`, `snapsense`). They're on **Windows**, use **Git Bash**, and aren't an
  experienced programmer. Explain what you did in plain words, briefly, after each step.
- They want quality over speed: something people would actually star and use.

## Non-negotiable rules
1. **Never lose user data.** timestone must never delete or overwrite a user's file except
   during a restore they asked for, and every restore first saves the current version
   (so a restore can always be undone). Deleted files go to `.timestone/trash/`, never to oblivion.
2. **Never touch anything outside the watched folder** (except timestone's own startup
   shortcut and `~/.timestone/` settings, if the spec calls for them).
3. **Windows first.** Paths with backslashes and spaces, case-insensitive file names, files
   locked by Word/Excel, long paths. Test on this machine; don't assume Linux behaviour.
4. **Zero runtime dependencies** unless there's no reasonable alternative. Use Node's
   built-ins (`node:fs`, `node:crypto`, `node:zlib`, `node:sqlite`, `node:http`, `node:test`).
   Requires Node >= 22.13.
5. **Local only.** The HUD server binds to 127.0.0.1, checks the Host header, and requires a
   custom `x-timestone: 1` header on every POST, so other websites can't drive it.

## How to work
- Work milestone by milestone (see the spec). Don't start the next one until the current one
  passes its tests and the owner has tried it.
- Write tests alongside the code (`node:test`, run with `npm test`). Tests use temporary
  folders, never the owner's real files.
- After each milestone: run `npm test`, run the app for real on this machine, fix anything
  broken, then make a git commit with a clear message.
- Keep files small and readable, with a short comment at the top of each saying what it's for.
- If something in the spec turns out to be a bad idea in practice, say so and propose a change
  instead of silently doing something different.
- Don't publish to npm or push to GitHub unless the owner asks.

## Commands
- `npm test`: run all tests
- `node bin/timestone.js <command>`: run the CLI from source (`watch`, `open`, `status`, `restore`, `prune [--dry-run]`, `startup on|off`)
