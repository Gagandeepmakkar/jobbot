# Jobbot — Auto Job Application Filler

Fills job application forms (Workday, Greenhouse, Lever, custom) using your
resume-derived profile and a growing knowledge base of your answers. When it
hits a question it can't answer, it asks you once and remembers forever.

## How it works

```
Chrome extension  ──►  local Python backend  ──►  Gemini
(reads/fills form)     (matches fields to your      (fuzzy matches
                        profile + saved answers)     "Expected CTC" = "salary")
```

- **Storage:** two plain JSON files in `data/` (no database).
- **Brain:** free Gemini models, rotated. See below.

## Beating the free-tier limits (model rotation)

Each Gemini model has its **own** daily free quota, all usable with one key.
`backend/providers.py` rotates across ~7 free models, so one model's daily cap
(as low as 20/day) doesn't stop you — it just moves to the next. Combined with
a response cache (identical forms cost zero API calls), this gives ~140 free
fills/day, and the buckets reset daily.

- See live model states: `curl -s http://localhost:8777/providers`

### Add more Gemini keys (biggest multiplier)

Each Google account's key has its **own** daily quota per model, so extra keys
multiply everything. Make a key from another Google account at aistudio.google.com
and add it — it auto-joins the rotation:

```
GEMINI_API_KEY_2=AIza...another-account...
GEMINI_API_KEY_3=AIza...another-account...
```

3 keys × 7 models ≈ **420 free fills/day** before any fallback provider is touched.

### Adding fallback providers (for when Gemini is cooling down)

The newest Gemini models have a small daily free cap. Add any of these free,
OpenAI-compatible providers — just drop a key in `.env` and it **auto-joins the
rotation** (no code change), used when the Gemini models are exhausted:

| Provider | Env var | Get a free key |
|---|---|---|
| Groq (fast, generous) | `GROQ_API_KEY` | console.groq.com |
| OpenRouter (many free models) | `OPENROUTER_API_KEY` | openrouter.ai/keys |
| Cerebras (very fast) | `CEREBRAS_API_KEY` | cloud.cerebras.ai |
| Mistral | `MISTRAL_API_KEY` | console.mistral.ai |

Override the model per provider with `GROQ_MODEL`, `OPENROUTER_MODEL`, etc.
Restart the backend after adding a key; `curl /providers` will show it in the list.

## One-time setup

```bash
git clone <your-fork-url> jobbot && cd jobbot
make install                       # venv + python deps + chromium
```

Create your config and data from the templates (these are git-ignored — your
real data never leaves your machine):
```bash
cp .env.example .env               # then add your Gemini key
cp data/profile.example.json data/profile.json
cp data/answers.example.json data/answers.json
```

Get a free Gemini key at aistudio.google.com and put it in `.env`. Then load your
resume into `data/profile.json`:
```bash
make ingest RESUME=/path/to/your_resume.pdf
```

## Running

1. **Start the backend** (keep it running while applying):
   ```bash
   ./venv/bin/uvicorn backend.app:app --port 8777
   ```

2. **Load the extension** (one time):
   - Open `chrome://extensions`
   - Turn on **Developer mode** (top right)
   - Click **Load unpacked** → select the `extension/` folder

3. **On any job page:**
   - Click the Jobbot toolbar icon to open the panel (or it appears bottom-right)
   - Click **Fill this form**
   - Confident answers fill automatically; unknowns are highlighted and listed
   - Type answers for the unknowns → **Save & fill** (saved for next time)
   - Review, then submit yourself (or tick **Auto-submit**)

### Multi-page applications

The panel has three toggles:
- **Auto-fill new pages** (on by default) — when the next step loads, Jobbot
  fills it automatically. No need to click "Fill" again.
- **Auto-click Next** — after a page is fully filled *and* has no questions
  left for you, Jobbot clicks Next/Continue to advance. It will **not** advance
  past a page that still needs your input.
- **Auto-submit final page** — clicks the final Submit/Apply button. Off by
  default (this is the one irreversible action).

## Try it without a real job site

Open `test-form.html` in Chrome and click **Fill this form**.

## Production posture (v1.0)

Same lean stack, hardened for real use:

- **Data safety** — `answers.json` writes are atomic (temp file + `os.replace`) and
  serialized with a lock, so a crash or concurrent save can't corrupt it. A
  corrupt/missing file is backed up (`.corrupt`) and self-heals to empty instead
  of crashing.
- **Resilience** — config is validated on startup (clear error if the key is
  missing), requests are capped (`MAX_FIELDS`), and provider/LLM failures return
  a clean JSON error instead of a 500.
- **Rotation + cache** — 7 free models rotated (per-model daily quota), plus a
  response cache so repeats cost zero API calls.
- **Observability** — structured logs (request, model used, rate limits, errors).
- **Tests** — backend (pytest) + extension (Playwright) cover the critical paths.

Quickstart with the Makefile:

```bash
make install                 # venv + deps + chromium
make ingest RESUME=cv.pdf    # load your resume
make run                     # start the backend
make test                    # backend + extension suites
```

## Testing

An automated harness drives the **real** `content.js` against mock forms in
headless Chromium (the LLM is stubbed, so tests are free and deterministic):

```bash
npm install
npx playwright install chromium
npm test
```

Mock forms live in `test/mocks/`, graduated easy → hard:
- L1 basic native inputs/select/radio/checkbox/textarea
- L2 tricky label associations (sibling, aria, placeholder, wrapped)
- L3 react-select custom dropdowns (open, read real options, pick match)
- L4 collapsed accordion sections
- L5 multi-page SPA wizard (auto-fill on step change)
- L6 everything combined + file upload
- L7 form embedded in an iframe (top page has no fields)
- refill_guard: filled forms must not re-fill on DOM churn

## Supported platforms

Jobbot is framework-aware, not hard-coded per site, so it covers most job platforms
by recognising the widget library they use. It detects the platform (shown in the
activity log) and handles these dropdown/form frameworks:

| Framework | Platforms | Coverage |
|---|---|---|
| Native inputs/selects | LinkedIn (Easy Apply), Naukri, Indeed, Glassdoor, RemoteOK, We Work Remotely | ✅ |
| react-select | Greenhouse, Lever, Wellfound, Ashby | ✅ |
| Workday (`data-automation-id`) | Workday (Turing & many enterprises) | ✅ |
| MUI / ARIA listbox | Hired, Dice, Instahyre, Toptal, SmartRecruiters | ✅ |
| SAP SuccessFactors | many enterprises | ✅ (dropdowns + accordions) |

Reality check: sites behind a **login** (LinkedIn, Workday, Naukri, Toptal, Turing…)
require you to sign in and open the actual application form first — then click the
Jobbot icon on that form. If a specific site uses an unusual widget, the
`🐞 Copy dropdown DOM` button captures it so support can be added + tested.

## Ask Jobbot (fix errors / give instructions)

The panel has a notes box. Paste a form's error message or type an instruction and
click **Ask Jobbot** — it reads the current form state and applies just the needed
changes. Examples:
- "phone without the +91"
- "set notice period to 15 days"
- paste: "Postal code must be 6 digits"

It changes only the affected fields (leaves correct ones alone), and respects the
options for dropdowns.

## Resume auto-upload

Put your resume at `data/resume.pdf` (or set `JOBBOT_RESUME_PATH`). On fill, Jobbot
attaches it to the form's resume/CV file input automatically — the backend serves
the bytes and the extension injects them via the `DataTransfer` API (works for
standard `<input type=file>` widgets). Cover-letter / photo / transcript inputs are
left alone; anything it can't auto-attach still shows a manual "click to choose" button.

## Account creation (passwords)

When a site asks you to create an account, Jobbot fills the password fields with
`JOBBOT_SIGNUP_PASSWORD` from `.env` (default `ChangeMe@1`), padding with `1`s
if the site requires a longer password. Your email is filled from your profile as
usual.

- Passwords are handled **entirely in the extension** and are **never sent to the
  LLM** (they live in `.env`, not `profile.json`).
- Only **sign-up** fields are filled (password + confirm, or `new-password`) — a
  plain login field is left alone.

## Your data files

- `data/profile.json` — identity, experience, skills (from your resume)
- `data/answers.json` — every question→answer you've taught it

Both are human-readable — edit them by hand any time.

## Known limitations (v0.1)

- Standard HTML inputs, selects, radios, checkboxes, textareas work well.
- Custom dropdowns (SAP SuccessFactors "No Selection", etc.) are supported: the
  bot opens them, reads the real options, and clicks the match — or shows you the
  options to pick from. Very unusual widgets may still need tuning.
- Collapsible sections are auto-expanded before scanning.
- **Resume upload is manual by design.** Browsers forbid JavaScript from setting
  a file input, so no bot can auto-attach your resume. Jobbot shows an "Upload"
  button that opens the file picker on the right field — you pick the file (one click).
- Multi-page applications are handled automatically via the page watcher, but
  very unusual step transitions may still need a manual "Fill this form" click.
```
