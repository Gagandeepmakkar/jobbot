VENV := ./venv
PY := $(VENV)/bin/python
PIP := $(VENV)/bin/pip
PORT ?= 8777

.PHONY: install run test test-backend test-extension ingest clean

install:  ## create venv + install runtime and dev deps
	python3 -m venv $(VENV)
	$(PIP) install -q --upgrade pip
	$(PIP) install -q -r requirements.txt -r requirements-dev.txt
	npm install
	npx playwright install chromium

run:  ## start the backend (keep running while applying)
	$(VENV)/bin/uvicorn backend.app:app --port $(PORT)

test: test-backend test-extension  ## run the full suite

test-backend:  ## pytest — rotation, cache, learn, storage
	$(PY) -m pytest test/backend -q

test-extension:  ## playwright — real content.js against mock forms
	node test/run.mjs

ingest:  ## load a resume into data/profile.json:  make ingest RESUME=/path/to.pdf
	$(PY) backend/ingest_resume.py "$(RESUME)"

clean:
	rm -rf $(VENV) node_modules __pycache__ backend/__pycache__ test/backend/__pycache__
