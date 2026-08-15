"""
Jobbot backend — a thin local bridge between the browser extension and the LLM.

Endpoints:
  GET  /health     — liveness + provider states
  GET  /providers  — live model rotation states
  POST /fill       — given form fields, return a value for each (or UNKNOWN)
  POST /learn      — persist a new question->answer

Storage is two plain JSON files in ../data (no database). Writes are atomic and
serialized so a crash or concurrent request can't corrupt them. The LLM call goes
through providers.ask_llm(), which rotates across many free models.
"""
import hashlib
import json
import logging
import os
import re
import sys
import threading
from pathlib import Path

from dotenv import load_dotenv
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field as PField

VERSION = "1.0.0"
MAX_FIELDS = 300  # guard against pathological pages / oversized prompts
# Password used when a site asks to create an account. Kept OUT of profile.json
# so it is never included in the LLM prompt. The extension fills it client-side.
SIGNUP_PASSWORD = ""  # set after env load below

load_dotenv(Path(__file__).resolve().parent.parent / ".env")

SIGNUP_PASSWORD = os.environ.get("JOBBOT_SIGNUP_PASSWORD", "ChangeMe@1")

logging.basicConfig(
    level=os.environ.get("JOBBOT_LOG_LEVEL", "INFO"),
    format="%(asctime)s %(levelname)s jobbot %(message)s",
)
log = logging.getLogger("jobbot")

# Fail fast with a clear message if the key is missing.
if not os.environ.get("GEMINI_API_KEY"):
    log.error("GEMINI_API_KEY is not set. Add it to jobbot/.env")
    sys.exit(1)

# Make providers.py importable no matter how uvicorn is launched, and import it
# after load_dotenv so it sees GEMINI_API_KEY.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from providers import ask_llm, status as provider_status, RateLimited  # noqa: E402

DATA_DIR = Path(os.environ.get("JOBBOT_DATA_DIR", Path(__file__).resolve().parent.parent / "data"))
PROFILE_PATH = DATA_DIR / "profile.json"
ANSWERS_PATH = DATA_DIR / "answers.json"
RESUME_PATH = Path(os.environ.get("JOBBOT_RESUME_PATH", DATA_DIR / "resume.pdf"))

_write_lock = threading.Lock()  # serialize read-modify-write of answers.json

app = FastAPI(title="jobbot", version=VERSION)

# The extension talks to this server from arbitrary career-site origins (via its
# background worker). This server only ever binds localhost, so allow-all is safe.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


# ---------- storage helpers (safe + self-healing) ----------
def _read_json(path: Path, default):
    """Read JSON, recovering from a missing or corrupt file instead of crashing."""
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return default
    except (json.JSONDecodeError, OSError) as e:
        # back up the bad file so we don't lose it, then start clean
        try:
            bad = path.with_suffix(path.suffix + ".corrupt")
            path.replace(bad)
            log.error("Corrupt %s (%s) — backed up to %s", path.name, e, bad.name)
        except OSError:
            log.error("Corrupt %s (%s) — could not back up", path.name, e)
        return default


def _atomic_write(path: Path, data) -> None:
    """Write via a temp file + os.replace so a crash never leaves a partial file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False))
    os.replace(tmp, path)  # atomic on POSIX


def load_profile() -> dict:
    return _read_json(PROFILE_PATH, {})


def load_answers() -> list:
    data = _read_json(ANSWERS_PATH, [])
    return data if isinstance(data, list) else []


# ---------- response cache: identical form -> identical answer, no API call ----------
_cache: dict = {}


def cache_key(profile: dict, answers: list, fields: list) -> str:
    blob = json.dumps([profile, answers, fields], sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(blob.encode()).hexdigest()


def parse_llm_json(raw: str):
    """Parse the model's JSON, tolerating ```code fences``` or extra prose that
    non-Gemini models sometimes add."""
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        pass
    m = re.search(r"```(?:json)?\s*(.+?)\s*```", raw, re.S)
    if m:
        try:
            return json.loads(m.group(1))
        except json.JSONDecodeError:
            pass
    m = re.search(r"(\[.*\]|\{.*\})", raw, re.S)  # first JSON array/object
    if m:
        return json.loads(m.group(1))
    raise json.JSONDecodeError("no JSON found", raw, 0)


# ---------- request/response models ----------
class Field(BaseModel):
    label: str
    type: str = "text"           # text | textarea | select | radio | checkbox
    options: list[str] = []      # for select/radio/checkbox


class FillRequest(BaseModel):
    fields: list[Field] = PField(default_factory=list, max_length=MAX_FIELDS)


class LearnRequest(BaseModel):
    question: str = PField(min_length=1, max_length=2000)
    answer: str = PField(min_length=1, max_length=5000)


class AssistField(Field):
    value: str = ""  # the field's current value on the page


class AssistRequest(BaseModel):
    instruction: str = PField(min_length=1, max_length=4000)
    fields: list[AssistField] = PField(default_factory=list, max_length=MAX_FIELDS)


# ---------- the matching prompt ----------
def build_prompt(profile: dict, answers: list, fields: list) -> str:
    return f"""You are filling out a job application form for a candidate.

CANDIDATE PROFILE (source of truth for identity/experience):
{json.dumps(profile, indent=2, ensure_ascii=False)}

PREVIOUSLY SAVED ANSWERS (reuse these; match by MEANING, not exact wording —
e.g. "Expected CTC", "Desired salary", "Salary expectation" are the same question):
{json.dumps(answers, indent=2, ensure_ascii=False)}

FORM FIELDS TO FILL:
{json.dumps(fields, indent=2, ensure_ascii=False)}

For each field, decide the best value using the profile and saved answers.
Rules:
- If the field has options (select/radio/checkbox), you MUST choose one of the
  given options — copy its text EXACTLY. Do NOT output a value that isn't in the
  list. Understand the question, then pick the option whose MEANING matches the
  candidate's data, even if the wording differs. Examples:
    * saved/known "Yes" + options ["Yes, I am legally authorized","No"] -> pick
      "Yes, I am legally authorized"
    * profile degree "B.E. Computer Science" + options ["Bachelor's Degree",
      "Master's Degree","PhD"] -> pick "Bachelor's Degree"
- If none of the options fit, or it's a genuinely new/unanswerable question, set
  value to "" and "confident": false so the human picks from the options.
- For non-option (text) fields, answer from the profile or a saved answer.
- If you can answer confidently, set "confident": true; otherwise "" and false.
- Never invent facts that aren't supported by the profile or saved answers.

Return ONLY a JSON array, one object per field, in the same order:
[{{"label": "<field label>", "value": "<value or empty>", "confident": true|false}}]
"""


# ---------- endpoints ----------
@app.get("/health")
def health():
    return {"ok": True, "version": VERSION, **provider_status()}


@app.get("/providers")
def providers():
    return provider_status()


@app.get("/config")
def config():
    # non-secret-to-the-LLM settings the extension fills client-side
    return {"signupPassword": SIGNUP_PASSWORD, "hasResume": RESUME_PATH.exists()}


@app.get("/resume")
def resume():
    if not RESUME_PATH.exists():
        return JSONResponse({"error": "no_resume", "path": str(RESUME_PATH)}, status_code=404)
    return FileResponse(RESUME_PATH, media_type="application/pdf", filename=RESUME_PATH.name)


@app.post("/fill")
def fill(req: FillRequest):
    profile = load_profile()
    answers = load_answers()
    fields = [f.model_dump() for f in req.fields]
    if not fields:
        return {"results": []}

    key = cache_key(profile, answers, fields)
    if key in _cache:
        log.info("fill: %d field(s) [cache hit]", len(fields))
        return {"results": _cache[key], "cached": True}

    prompt = build_prompt(profile, answers, fields)
    try:
        raw, used = ask_llm(prompt)
    except RateLimited as e:
        log.warning("fill: all providers cooling down, retry ~%ss", e.retry_after)
        return {
            "error": "rate_limited",
            "retryAfter": e.retry_after,
            "message": f"All free models are cooling down. Try again in ~{e.retry_after}s.",
        }
    except Exception as e:  # network / provider blowups shouldn't 500 the extension
        log.exception("fill: provider error")
        return {"error": "provider_error", "message": str(e)}

    try:
        results = parse_llm_json(raw)
    except json.JSONDecodeError:
        log.error("fill: %s returned non-JSON", used)
        return {"error": "bad_llm_output", "raw": raw[:500]}

    _cache[key] = results
    log.info("fill: %d field(s) via %s", len(fields), used)
    return {"results": results, "model": used}


def build_assist_prompt(profile: dict, answers: list, instruction: str, fields: list) -> str:
    return f"""You are helping a candidate FIX or ADJUST a job application form they
already partly filled.

CANDIDATE PROFILE:
{json.dumps(profile, indent=2, ensure_ascii=False)}

SAVED ANSWERS:
{json.dumps(answers, indent=2, ensure_ascii=False)}

THE USER'S INSTRUCTION OR THE FORM'S ERROR MESSAGE:
{instruction}

CURRENT FIELDS (each has an "id", label, type, options, and current value):
{json.dumps([{"id": i, **f} for i, f in enumerate(fields)], indent=2, ensure_ascii=False)}

Work out which fields must change to satisfy the instruction or fix the error.
Rules:
- Change ONLY the fields that need changing. Do not touch correct ones.
- For option fields, the new value MUST be one of the given options (exact text).
- Respect formatting the user asked for (e.g. "phone without country code").
- If the instruction is a general fact to use (e.g. "I can join in 15 days"),
  apply it to the matching field.

Return ONLY a JSON array of the fields you are changing, each as
{{"id": <the field's id number>, "value": "<new value>"}}.
Return [] if nothing needs to change.
"""


@app.post("/assist")
def assist(req: AssistRequest):
    profile = load_profile()
    answers = load_answers()
    fields = [f.model_dump() for f in req.fields]
    prompt = build_assist_prompt(profile, answers, req.instruction.strip(), fields)
    try:
        raw, used = ask_llm(prompt)
    except RateLimited as e:
        return {"error": "rate_limited", "retryAfter": e.retry_after,
                "message": f"All free models are cooling down. Try again in ~{e.retry_after}s."}
    except Exception as e:
        log.exception("assist: provider error")
        return {"error": "provider_error", "message": str(e)}
    try:
        results = parse_llm_json(raw)
    except json.JSONDecodeError:
        return {"error": "bad_llm_output", "raw": raw[:500]}
    log.info("assist: %d change(s) via %s", len(results) if isinstance(results, list) else 0, used)
    return {"results": results, "model": used}


@app.post("/learn")
def learn(req: LearnRequest):
    q = req.question.strip()
    with _write_lock:  # serialize read-modify-write so answers.json can't corrupt
        answers = load_answers()
        for a in answers:
            if a.get("question", "").strip().lower() == q.lower():
                a["answer"] = req.answer
                break
        else:
            answers.append({"question": q, "answer": req.answer})
        _atomic_write(ANSWERS_PATH, answers)
    log.info("learn: saved %r (%d total)", q[:60], len(answers))
    return {"ok": True, "total_saved": len(answers)}
