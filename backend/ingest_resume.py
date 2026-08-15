"""
One-time resume ingestion. Reads a PDF resume, asks the LLM to extract the
candidate's details, and writes them into data/profile.json.

Usage:
    ./venv/bin/python backend/ingest_resume.py /path/to/resume.pdf
"""
import base64
import json
import os
import sys
from pathlib import Path

import requests
from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent.parent
load_dotenv(ROOT / ".env")

GEMINI_API_KEY = os.environ["GEMINI_API_KEY"]
GEMINI_MODEL = os.environ.get("GEMINI_MODEL", "gemini-flash-latest")
PROFILE_PATH = ROOT / "data" / "profile.json"

PROMPT = """Extract this candidate's details from the attached resume and return
JSON with EXACTLY this shape (leave a field "" or [] if not present in the resume):

{
  "full_name": "", "first_name": "", "last_name": "",
  "email": "", "phone": "",
  "location": {"city": "", "state": "", "country": "", "postal_code": ""},
  "links": {"linkedin": "", "github": "", "portfolio": ""},
  "work_authorization": {"authorized_to_work": "", "require_sponsorship": ""},
  "current_role": "", "years_experience": "", "notice_period": "",
  "current_ctc": "", "expected_ctc": "",
  "summary": "",
  "skills": [],
  "experience": [{"company": "", "title": "", "start": "", "end": "", "highlights": []}],
  "education": [{"institution": "", "degree": "", "year": ""}]
}

Return ONLY the JSON object."""


def main(pdf_path: str):
    pdf_b64 = base64.standard_b64encode(Path(pdf_path).read_bytes()).decode()
    url = (
        f"https://generativelanguage.googleapis.com/v1beta/"
        f"models/{GEMINI_MODEL}:generateContent?key={GEMINI_API_KEY}"
    )
    body = {
        "contents": [{"parts": [
            {"inline_data": {"mime_type": "application/pdf", "data": pdf_b64}},
            {"text": PROMPT},
        ]}],
        "generationConfig": {"temperature": 0, "responseMimeType": "application/json"},
    }
    resp = requests.post(url, json=body, timeout=120)
    resp.raise_for_status()
    text = resp.json()["candidates"][0]["content"]["parts"][0]["text"]
    profile = json.loads(text)
    PROFILE_PATH.write_text(json.dumps(profile, indent=2, ensure_ascii=False))
    print(f"Wrote {PROFILE_PATH}")
    print(json.dumps(profile, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main(sys.argv[1])
