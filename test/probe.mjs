import { chromium } from "playwright";

const URL = process.argv[2];
const b = await chromium.launch();
const page = await b.newPage();
await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 60000 });
await page.waitForTimeout(6000); // let embeds/JS load

async function frameInfo(frame, depth) {
  const pad = "  ".repeat(depth);
  const data = await frame.evaluate(() => {
    const q = (s) => document.querySelectorAll(s).length;
    // count shadow roots
    let shadow = 0;
    document.querySelectorAll("*").forEach((el) => { if (el.shadowRoot) shadow++; });
    const applyBtns = Array.from(document.querySelectorAll("a, button"))
      .filter((b) => /apply/i.test(b.innerText || ""))
      .map((b) => (b.innerText || "").trim().slice(0, 30));
    return {
      inputs: q("input:not([type=hidden])"),
      selects: q("select"),
      textareas: q("textarea"),
      comboboxes: q('[role=combobox],[aria-haspopup=listbox]'),
      forms: q("form"),
      shadowRoots: shadow,
      applyBtns: applyBtns.slice(0, 5),
      iframes: q("iframe"),
    };
  }).catch((e) => ({ error: String(e) }));
  console.log(`${pad}FRAME ${frame.url().slice(0, 90)}`);
  console.log(`${pad}  ${JSON.stringify(data)}`);
  for (const child of frame.childFrames()) await frameInfo(child, depth + 1);
}

console.log("=== FRAME TREE ===");
await frameInfo(page.mainFrame(), 0);
await b.close();
