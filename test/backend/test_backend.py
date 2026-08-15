"""
Backend unit tests (pytest). Cover the production-critical paths:
  - provider rotation: success advances, 429 cools down, 404 disables, all-exhausted raises
  - response cache: identical request -> no second LLM call
  - learn: dedup (case-insensitive) + append + atomic write
  - storage: corrupt/missing files self-heal instead of crashing

Run: ./venv/bin/python -m pytest test/backend -q
"""
import importlib
import json
import os
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "backend"))


@pytest.fixture()
def app_mod(tmp_path, monkeypatch):
    # isolate data dir + provide a dummy key so imports succeed
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    monkeypatch.setenv("JOBBOT_DATA_DIR", str(tmp_path))
    (tmp_path / "profile.json").write_text(json.dumps({"first_name": "Gagan"}))
    (tmp_path / "answers.json").write_text("[]")
    import providers
    import app
    importlib.reload(providers)
    importlib.reload(app)
    providers._reset()
    return app, providers


# ---------- provider rotation ----------
def test_rotation_advances_on_success(app_mod, monkeypatch):
    _, providers = app_mod
    calls = []
    monkeypatch.setattr(providers, "_gemini_call", lambda m, p, k: calls.append(m) or "ok")
    t1, n1 = providers.ask_llm("x")
    t2, n2 = providers.ask_llm("x")
    assert t1 == "ok" and t2 == "ok"
    assert n1 != n2  # rotated to a different model


def test_rate_limit_cools_down_and_falls_through(app_mod, monkeypatch):
    _, providers = app_mod
    first = providers.PROVIDERS[0][0]

    def call(model, prompt, key):
        if model == providers.GEMINI_MODELS[0]:
            raise providers.RateLimited(30)
        return "ok"

    monkeypatch.setattr(providers, "_gemini_call", call)
    text, name = providers.ask_llm("x")
    assert text == "ok"
    assert name != first  # skipped the rate-limited one
    assert providers._cooldown.get(first, 0) > 0


def test_404_disables_model_permanently(app_mod, monkeypatch):
    _, providers = app_mod
    dead_model = providers.GEMINI_MODELS[0]

    def call(model, prompt, key):
        if model == dead_model:
            raise providers.ModelUnavailable("404")
        return "ok"

    monkeypatch.setattr(providers, "_gemini_call", call)
    providers.ask_llm("x")
    assert f"gemini:{dead_model}" in providers._dead


def test_multiple_gemini_keys_multiply_buckets(tmp_path, monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "keyA")
    monkeypatch.setenv("GEMINI_API_KEY_2", "keyB")
    monkeypatch.setenv("JOBBOT_DATA_DIR", str(tmp_path))
    import providers
    importlib.reload(providers)
    providers._reset()
    names = [n for n, _ in providers.PROVIDERS]
    assert any(n.startswith("gemini:") for n in names)
    assert any(n.startswith("gemini2:") for n in names)
    assert len(names) == 2 * len(providers.GEMINI_MODELS)  # two keys × models


def test_fallback_provider_added_when_key_present(tmp_path, monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    monkeypatch.setenv("GROQ_API_KEY", "gsk_test")
    monkeypatch.setenv("JOBBOT_DATA_DIR", str(tmp_path))
    import providers
    importlib.reload(providers)
    providers._reset()
    names = [n for n, _ in providers.PROVIDERS]
    assert any(n.startswith("groq:") for n in names)  # groq joined the rotation


def test_fallback_used_when_gemini_all_cooling(tmp_path, monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    monkeypatch.setenv("GROQ_API_KEY", "gsk_test")
    monkeypatch.setenv("JOBBOT_DATA_DIR", str(tmp_path))
    import providers
    importlib.reload(providers)
    providers._reset()

    def call(model, prompt, key):
        raise providers.RateLimited(60)  # every gemini model cooling

    monkeypatch.setattr(providers, "_gemini_call", call)
    monkeypatch.setattr(providers, "_openai_call", lambda url, key, model, prompt: "from-groq")
    text, name = providers.ask_llm("x")
    assert text == "from-groq" and name.startswith("groq:")


def test_all_exhausted_raises_ratelimited(app_mod, monkeypatch):
    _, providers = app_mod
    monkeypatch.setattr(
        providers, "_gemini_call",
        lambda m, p, k: (_ for _ in ()).throw(providers.RateLimited(12)),
    )
    with pytest.raises(providers.RateLimited):
        providers.ask_llm("x")


# ---------- /fill cache ----------
def test_fill_caches_identical_requests(app_mod, monkeypatch):
    app, providers = app_mod
    n = {"c": 0}

    def fake(prompt):
        n["c"] += 1
        return json.dumps([{"label": "First name", "value": "Gagan", "confident": True}]), "gemini:test"

    monkeypatch.setattr(app, "ask_llm", fake)
    req = app.FillRequest(fields=[app.Field(label="First name")])
    r1 = app.fill(req)
    r2 = app.fill(req)
    assert r1["results"][0]["value"] == "Gagan"
    assert r2.get("cached") is True
    assert n["c"] == 1  # second call served from cache


def test_fill_rate_limited_returns_clean_error(app_mod, monkeypatch):
    app, providers = app_mod
    monkeypatch.setattr(app, "ask_llm", lambda p: (_ for _ in ()).throw(providers.RateLimited(9)))
    r = app.fill(app.FillRequest(fields=[app.Field(label="X")]))
    assert r["error"] == "rate_limited" and r["retryAfter"] == 9


# ---------- /learn ----------
def test_learn_appends_and_dedups(app_mod):
    app, _ = app_mod
    app.learn(app.LearnRequest(question="Notice period?", answer="30 days"))
    app.learn(app.LearnRequest(question="notice period?", answer="60 days"))  # same q, diff case
    saved = json.loads((app.ANSWERS_PATH).read_text())
    assert len(saved) == 1
    assert saved[0]["answer"] == "60 days"


def test_learn_atomic_write_valid_json(app_mod):
    app, _ = app_mod
    for i in range(5):
        app.learn(app.LearnRequest(question=f"Q{i}", answer=f"A{i}"))
    data = json.loads(app.ANSWERS_PATH.read_text())  # must be parseable
    assert len(data) == 5


# ---------- storage self-healing ----------
def test_corrupt_answers_recovers(app_mod):
    app, _ = app_mod
    app.ANSWERS_PATH.write_text("{ this is not json ")
    answers = app.load_answers()
    assert answers == []  # recovered to empty, didn't crash
    assert app.ANSWERS_PATH.with_suffix(".json.corrupt").exists()


def test_missing_profile_returns_empty(app_mod):
    app, _ = app_mod
    app.PROFILE_PATH.unlink()
    assert app.load_profile() == {}


# ---------- robust JSON parsing (non-Gemini models) ----------
def test_parse_json_plain(app_mod):
    app, _ = app_mod
    assert app.parse_llm_json('[{"a":1}]') == [{"a": 1}]


def test_parse_json_code_fenced(app_mod):
    app, _ = app_mod
    raw = 'Here you go:\n```json\n[{"label":"X","value":"Y","confident":true}]\n```'
    assert app.parse_llm_json(raw) == [{"label": "X", "value": "Y", "confident": True}]


def test_parse_json_embedded(app_mod):
    app, _ = app_mod
    assert app.parse_llm_json('sure! [{"a":1}] done') == [{"a": 1}]
