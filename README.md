# pi-extensions

Loop guard + **grep** / **read** / **bash** / **find** / **ls** policy for [pi](https://pi.dev). **No copy install** — pi loads this repo via `settings.json` `packages`.

## Policies

### grep / Grep (self-hosted WASM ripgrep)

- **Engine**: in-package [`ripgrep`](https://www.npmjs.com/package/ripgrep) (WASI) — no system `rg` required.
- **Default**: respects `.gitignore` (even outside a git repo via `--no-require-git`) **and** hard-excludes `node_modules`, `*.map`, `dist`, `.git`, `.next`, `.pi`.
- **Opt-in**: `includeIgnored=true` → search gitignored + hard-excluded paths (`--no-ignore`).
- Match limit default **40** (max **80**); context max **2**; long lines truncated; ~**6k** token output budget.
- Wide search (path `.` / omitted) requires a **glob**.
- Overrides built-in **`grep` only** (not capital `Grep` — that is pi-xai-oauth’s Composer shim).

### read

- Default **400** lines when `limit` omitted (max **800**).
- Prefer **offset** + **limit**; ~6k token cap on text.

### find (glob)

- Default **100** results when `limit` omitted (max **200**; stock pi is 1000).
- Rejects bare `**` / `*` / `**/*` over path `.` (too broad — narrow pattern or path).
- ~**6k** token output budget.
- Overrides built-in **`find` only** (not capital `Glob` — that is pi-xai-oauth’s Composer shim).

### ls

- Default **100** entries when `limit` omitted (max **200**; stock pi is 500).
- ~**6k** token output budget.
- Overrides built-in **`ls` only**.

### bash

- Default **timeout 30s** when omitted (max **600s**).
- Large output: model sees the **tail only** (last ~**200** lines / **24KB** / ~**6k** tokens) — never the head.
- Full log written under the OS temp dir (`os.tmpdir()` → `$TMPDIR` / `/tmp` / macOS `/var/folders/…`).
- Use **bash_log** with `offset`/`limit` to read the latest capped bash log; it avoids retyping a fragile temporary path (do not re-run the command to dump everything).
- Overrides built-in **`bash` only** (not capital `Shell`).

## Install (once)

**Global** (all projects):

```bash
pi install /Users/oujunyi/code/pi-extensions
# or from repo: pi install .
```

Adds to `~/.pi/agent/settings.json`, e.g. `"../../code/pi-extensions"`.

**Project-local** (e.g. `~/code/pi`):

```bash
cd ~/code/pi && pi install -l ../pi-extensions --approve
```

Adds to `.pi/settings.json`.

Do **not** also copy into `~/.pi/agent/extensions/pi-extensions` — that duplicates tool overrides and pi will refuse to start.

## Develop

```bash
npm install
npm run check
npm run test
npm run self-check
```

Edit `src/`, restart pi or reload extensions. No build step.

## Coexistence with `pi-xai-oauth`

Pi forbids two packages registering the same **non-built-in** tool name.  
`pi-xai-oauth` registers Cursor shims (`Grep`, `Shell`, `Read`, `Glob`, …) for Composer/Grok Build.
This package only overrides **built-ins** (`grep`, `bash`, `read`, `find`, `ls`) so both can load.

On **grok-4.5** the shims are usually inactive (synced off). On **composer / grok-build** the model may call capital `Grep`/`Shell`/`Glob`, which bypass this policy until those shims are hardened upstream or forked.
