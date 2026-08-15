import { chromium } from "playwright";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { readFileSync } from "fs";
const __dirname = dirname(fileURLToPath(import.meta.url));
const CONTENT_JS = readFileSync(join(__dirname, "..", "extension", "content.js"), "utf8");
const URL = process.argv[2];

function stubInit() {
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim().toLowerCase();
  const MAP = [
    ["first name", "Gagandeep"], ["last name", "Makkar"], ["full name", "Gagandeep Makkar"],
    ["email", "test@example.com"], ["phone", "+91 9000000000"],
    ["linkedin", "https://linkedin.com/in/gagandeepmakkar"],
    ["authorized", "Yes"], ["sponsorship", "No"], ["require visa", "No"],
    ["how did you hear", "LinkedIn"], ["location", "Bangalore, India"],
  ];
  window.__reqs = [];
  const answer = (f) => {
    const L = norm(f.label);
    let raw;
    for (const [k, v] of MAP) if (L.includes(k)) { raw = v; break; }
    if (raw === undefined) return { label: f.label, value: "", confident: false };
    if (f.options && f.options.length) {
      const o = f.options.find((x) => norm(x).includes(norm(raw)) || norm(raw).includes(norm(x)));
      return o ? { label: f.label, value: o, confident: true } : { label: f.label, value: "", confident: false };
    }
    return { label: f.label, value: raw, confident: true };
  };
  window.chrome = {
    runtime: {
      sendMessage: (msg, cb) => {
        if (msg.type === "fill") window.__reqs.push(msg.fields);
        const resp = { ok: true, data: msg.type === "fill" ? { results: msg.fields.map(answer) } : { ok: true } };
        setTimeout(() => cb(resp), 5);
      },
      onMessage: { addListener: () => {} },
    },
  };
}

const b = await chromium.launch();
const page = await b.newPage();
await page.addInitScript(stubInit);
await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 60000 });
await page.waitForTimeout(6000);

const frame = page.frames().find((f) => /greenhouse\.io\/embed/.test(f.url()));
if (!frame) { console.log("greenhouse frame not found"); await b.close(); process.exit(1); }

frame.on("console", (m) => { if (m.type() === "error") console.log("  [err]", m.text()); });
await frame.addScriptTag({ content: CONTENT_JS });
await frame.waitForSelector("#jobbot-panel", { timeout: 10000 }).catch(() => console.log("panel didn't appear"));
await frame.click("#jb-fill").catch((e) => console.log("click fail", e.message));
await frame.waitForFunction(
  () => /Filled|No fillable|need your input/.test(document.querySelector("#jb-status")?.textContent || ""),
  { timeout: 30000 }
).catch(() => console.log("no final status"));
await page.waitForTimeout(1500);

const out = await frame.evaluate(() => {
  const status = document.querySelector("#jb-status")?.textContent;
  const reqs = window.__reqs || [];
  const detected = reqs[0] || [];
  const filledText = Array.from(document.querySelectorAll('input[type=text], input[type=email], input:not([type])'))
    .filter((i) => i.value).slice(0, 8).map((i) => i.value);
  return {
    status,
    fieldCount: detected.length,
    detected: detected.map((f) => ({ label: f.label.slice(0, 50), type: f.type, opts: (f.options || []).length })),
    sampleFilledValues: filledText,
  };
});
console.log(JSON.stringify(out, null, 2));
await b.close();
