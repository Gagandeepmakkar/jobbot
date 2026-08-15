"""
Provider rotation — the "use every free model, one by one" engine.

Each Gemini model has its OWN free daily quota, all reachable with a single
API key. So rotating across many models multiplies the total free calls
(e.g. 7 models x ~20/day = ~140/day). When a model returns 429 it's put in
cooldown and we move to the next; by the time we cycle back, it has reset.

To add another provider (Groq, OpenRouter, a local model, Claude, ...):
write a call function and append (name, fn) to PROVIDERS. Nothing else changes.
"""
import logging
import os
import re
import time

import requests

log = logging.getLogger("jobbot.providers")


def _gemini_keys():
    """All Gemini API keys — each Google account has its OWN daily quota, so more
    keys = more free calls. Sources: GEMINI_API_KEY, GEMINI_API_KEYS (comma-list),
    GEMINI_API_KEY_2.._10."""
    keys = []
    primary = os.environ.get("GEMINI_API_KEY", "").strip()
    if primary:
        keys.append(primary)
    for k in os.environ.get("GEMINI_API_KEYS", "").split(","):
        k = k.strip()
        if k:
            keys.append(k)
    for i in range(2, 11):
        k = os.environ.get(f"GEMINI_API_KEY_{i}", "").strip()
        if k:
            keys.append(k)
    seen, out = set(), []
    for k in keys:
        if k not in seen:
            seen.add(k)
            out.append(k)
    return out


class RateLimited(Exception):
    def __init__(self, retry_after: int):
        self.retry_after = retry_after


class ModelUnavailable(Exception):
    pass


# Free Gemini text models. Each has a separate daily quota under one key.
# Order = rotation order (cheapest / most generous first).
GEMINI_MODELS = [
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
    "gemini-3.5-flash",
    "gemini-3.6-flash",
    "gemini-3-flash-preview",
    "gemma-4-31b-it",
    "gemma-4-26b-a4b-it",
]


def _gemini_call(model: str, prompt: str, key: str) -> str:
    url = (
        f"https://generativelanguage.googleapis.com/v1beta/"
        f"models/{model}:generateContent?key={key}"
    )
    body = {
        "contents": [{"parts": [{"text": prompt}]}],
        "generationConfig": {"temperature": 0, "responseMimeType": "application/json"},
    }
    r = requests.post(url, json=body, timeout=60)
    if r.status_code == 429:
        raise RateLimited(_retry_after(r))
    if r.status_code in (400, 403, 404):
        raise ModelUnavailable(f"{model}: HTTP {r.status_code}")
    r.raise_for_status()
    return r.json()["candidates"][0]["content"]["parts"][0]["text"]


def _retry_after(r) -> int:
    try:
        msg = r.json().get("error", {}).get("message", "")
        m = re.search(r"retry in ([\d.]+)s", msg)
        if m:
            return int(float(m.group(1))) + 1
    except Exception:
        pass
    return 60


# ---------- OpenAI-compatible fallback providers (Groq, OpenRouter, Cerebras…) ----------
# These activate automatically when their API key is present in the environment.
def _openai_call(base_url: str, key: str, model: str, prompt: str) -> str:
    r = requests.post(
        base_url,
        timeout=60,
        headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
        json={"model": model, "temperature": 0, "messages": [{"role": "user", "content": prompt}]},
    )
    if r.status_code == 429:
        ra = r.headers.get("retry-after")
        raise RateLimited(int(float(ra)) + 1 if ra and ra.replace(".", "").isdigit() else 30)
    if r.status_code in (400, 401, 403, 404):
        raise ModelUnavailable(f"{model}: HTTP {r.status_code}")
    r.raise_for_status()
    return r.json()["choices"][0]["message"]["content"]


# name, env key, endpoint, default model, env var for model override
_OPENAI_COMPAT = [
    ("groq", "GROQ_API_KEY", "https://api.groq.com/openai/v1/chat/completions",
     "llama-3.3-70b-versatile", "GROQ_MODEL"),
    ("openrouter", "OPENROUTER_API_KEY", "https://openrouter.ai/api/v1/chat/completions",
     "meta-llama/llama-3.3-70b-instruct:free", "OPENROUTER_MODEL"),
    ("cerebras", "CEREBRAS_API_KEY", "https://api.cerebras.ai/v1/chat/completions",
     "llama-3.3-70b", "CEREBRAS_MODEL"),
    ("mistral", "MISTRAL_API_KEY", "https://api.mistral.ai/v1/chat/completions",
     "mistral-small-latest", "MISTRAL_MODEL"),
]


def _build_providers():
    # Gemini first (free, no card): every (key × model) pair is its own quota bucket.
    provs = []
    keys = _gemini_keys()
    for ki, key in enumerate(keys):
        tag = "gemini" if ki == 0 else f"gemini{ki + 1}"
        for m in GEMINI_MODELS:
            provs.append((f"{tag}:{m}", (lambda p, mm=m, kk=key: _gemini_call(mm, p, kk))))
    if len(keys) > 1:
        log.info("using %d Gemini keys × %d models = %d buckets", len(keys), len(GEMINI_MODELS), len(keys) * len(GEMINI_MODELS))
    # then any keyed OpenAI-compatible fallbacks.
    for pname, env_key, url, default_model, model_env in _OPENAI_COMPAT:
        key = os.environ.get(env_key)
        if not key:
            continue
        model = os.environ.get(model_env, default_model)
        provs.append(
            (f"{pname}:{model}", (lambda p, u=url, k=key, m=model: _openai_call(u, k, m, p)))
        )
        log.info("enabled fallback provider %s (%s)", pname, model)
    return provs


# Registry: (name, callable(prompt) -> text).
PROVIDERS = _build_providers()

_cooldown: dict = {}  # name -> epoch when usable again
_dead: set = set()    # permanently unavailable (404/400)
_state = {"i": 0}     # rotation cursor


def ask_llm(prompt: str):
    """Try providers in rotation until one succeeds. Returns (text, provider_name).
    Raises RateLimited(retry_after) only if EVERY provider is exhausted."""
    n = len(PROVIDERS)
    start = _state["i"]
    soonest = None
    for k in range(n):
        idx = (start + k) % n
        name, fn = PROVIDERS[idx]
        if name in _dead:
            continue
        now = time.time()
        cd = _cooldown.get(name, 0)
        if cd > now:
            soonest = cd if soonest is None else min(soonest, cd)
            continue
        try:
            text = fn(prompt)
            _state["i"] = (idx + 1) % n  # advance so we spread load next time
            return text, name
        except RateLimited as e:
            _cooldown[name] = time.time() + e.retry_after
            soonest = _cooldown[name] if soonest is None else min(soonest, _cooldown[name])
            log.info("%s rate-limited, cooling down %ss", name, e.retry_after)
        except ModelUnavailable as e:
            _dead.add(name)
            log.warning("%s unavailable, disabling: %s", name, e)
        except Exception as e:
            _cooldown[name] = time.time() + 30  # transient error, brief cooldown
            log.warning("%s error (%s), brief cooldown", name, e)

    wait = int(soonest - time.time()) if soonest else 60
    log.warning("all %d providers exhausted, retry in ~%ss", n, wait)
    raise RateLimited(max(wait, 1))


def _reset():
    """Clear rotation state + rebuild the provider list — for tests."""
    global PROVIDERS
    PROVIDERS = _build_providers()
    _cooldown.clear()
    _dead.clear()
    _state["i"] = 0


def status() -> dict:
    now = time.time()
    out = []
    for name, _ in PROVIDERS:
        if name in _dead:
            state = "dead"
        elif _cooldown.get(name, 0) > now:
            state = "cooldown"
        else:
            state = "ready"
        out.append(
            {"name": name, "state": state, "cooldown_s": max(0, int(_cooldown.get(name, 0) - now))}
        )
    return {"providers": out, "next": PROVIDERS[_state["i"]][0]}
