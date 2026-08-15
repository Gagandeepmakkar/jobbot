// Jobbot extension test harness.
// Injects the REAL content.js into mock forms in headless Chromium, stubs the
// LLM with deterministic answers, runs "Fill this form", and asserts results.
import { chromium } from "playwright";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { readFileSync } from "fs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const CONTENT_JS = readFileSync(join(ROOT, "extension", "content.js"), "utf8");
const MOCKS = join(__dirname, "mocks");

// deterministic "LLM": keyword -> answer (null = intentionally unknown)
// Order matters: specific phrases first (a work-auth question also says "country").
const CANNED = [
  ["legally authorized", "Yes"],
  ["authorized to work", "Yes"],
  ["sponsorship", "No"],
  ["how did you hear", "LinkedIn"],
  ["hear about", "LinkedIn"],
  ["come across", "LinkedIn"],
  ["notice period", "30 days"],
  ["highest level of education", "Bachelor"],
  ["education", "Bachelor"],
  ["expected annual compensation", "32 LPA"],
  ["expected", "32 LPA"],
  ["compensation", "32 LPA"],
  ["communication preference", null],
  ["tell us about yourself", "I am a backend engineer."],
  ["full name", "Gagandeep Makkar"],
  ["first name", "Gagandeep"],
  ["last name", "Makkar"],
  ["email", "test@example.com"],
  ["mobile", "+91 9000000000"],
  ["phone", "+91 9000000000"],
  ["linkedin", "https://linkedin.com/in/gagandeepmakkar"],
  ["country", "India"],
  ["agree", "Yes"],
];

// stub runs in page context before content.js
function stubInit(canned) {
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim().toLowerCase();
  const lookup = (label) => {
    const L = norm(label);
    for (const [kw, val] of canned) if (L.includes(kw)) return val;
    return undefined;
  };
  const answer = (f) => {
    const raw = lookup(f.label);
    if (raw === undefined || raw === null) return { label: f.label, value: "", confident: false };
    if (f.options && f.options.length) {
      const opt = f.options.find((o) => norm(o).includes(norm(raw)) || norm(raw).includes(norm(o)));
      return opt ? { label: f.label, value: opt, confident: true } : { label: f.label, value: "", confident: false };
    }
    return { label: f.label, value: raw, confident: true };
  };
  window.__fillCount = 0;
  window.chrome = {
    runtime: {
      sendMessage: (msg, cb) => {
        let resp = { ok: true, data: {} };
        if (msg.type === "fill") {
          window.__fillCount++;
          resp = { ok: true, data: { results: msg.fields.map(answer) } };
        } else if (msg.type === "learn") resp = { ok: true, data: { ok: true } };
        else if (msg.type === "config") resp = { ok: true, data: { signupPassword: "ChangeMe@1", hasResume: true } };
        else if (msg.type === "resume")
          resp = { ok: true, data: { base64: btoa("%PDF-1.4 fake-resume"), filename: "resume.pdf", mime: "application/pdf" } };
        else if (msg.type === "assist")
          resp = { ok: true, data: { results: [{ label: "Mobile number", value: "9000000000", confident: true }] } };
        setTimeout(() => cb(resp), 5);
      },
      onMessage: {
        addListener: (fn) => {
          (window.__msgHandlers = window.__msgHandlers || []).push(fn);
        },
      },
    },
  };
}

// simulate a toolbar click to open the panel (it no longer auto-shows)
async function openPanel(ctx) {
  await ctx.evaluate(() =>
    (window.__msgHandlers || []).forEach((h) => h({ type: "toggle-panel" }, {}, () => {}))
  );
  await ctx.waitForSelector("#jobbot-panel", { timeout: 10000 });
}

async function fill(page) {
  await page.evaluate(() => window.__jbFillDone = false);
  await page.click("#jb-fill");
  // wait for renderReview to set the "Filled ..." status, then let review settle
  await page.waitForFunction(
    () => /Filled \d+ field/.test(document.querySelector("#jb-status")?.textContent || ""),
    { timeout: 15000 }
  );
  await page.waitForTimeout(1000);
}

async function setup(page, file) {
  await page.addInitScript(stubInit, CANNED);
  await page.goto("file://" + join(MOCKS, file));
  await page.addScriptTag({ content: CONTENT_JS });
  await openPanel(page);
}

// ---- assertions per level ----
const TESTS = {
  "level1_basic.html": async (page) => {
    await fill(page);
    return page.evaluate(() => ({
      firstName: document.getElementById("firstName").value,
      lastName: document.getElementById("lastName").value,
      email: document.getElementById("email").value,
      phone: document.getElementById("phone").value,
      country: document.getElementById("country").value,
      authYes: document.querySelector('input[name=authorized][value=Yes]').checked,
      agree: document.getElementById("agree").checked,
      about: document.getElementById("about").value,
    }));
  },
  "level2_labels.html": async (page) => {
    await fill(page);
    return page.evaluate(() => ({
      firstName: document.getElementById("firstName").value,
      email: document.getElementById("email").value,
      phone: document.getElementById("phone").value,
      linkedin: document.getElementById("linkedin").value,
      salary: document.getElementById("salary").value,
    }));
  },
  "level3_reactselect.html": async (page) => {
    await fill(page);
    const dv = (id) => `document.getElementById("${id}").closest(".select__input-container").dataset.value`;
    return page.evaluate(() => {
      const val = (id) => document.getElementById(id).closest(".select__input-container").dataset.value;
      return { auth: val("auth"), sponsor: val("sponsor"), education: val("education"), comm: val("comm") };
    });
  },
  "level4_accordion.html": async (page) => {
    await fill(page);
    return page.evaluate(() => ({
      firstName: document.getElementById("firstName").value,
      email: document.getElementById("email").value,
      notice: document.getElementById("notice").value,
    }));
  },
  "level5_multipage.html": async (page) => {
    await fill(page);
    const p1 = await page.evaluate(() => ({
      firstName: document.getElementById("firstName").value,
      email: document.getElementById("email").value,
    }));
    // wait past the watcher-suppression window, then advance
    await page.waitForTimeout(3200);
    await page.click("#next");
    await page.waitForFunction(
      () => document.getElementById("phone") && document.getElementById("phone").value !== "",
      { timeout: 12000 }
    ).catch(() => {});
    const p2 = await page.evaluate(() => ({
      phone: document.getElementById("phone") ? document.getElementById("phone").value : "MISSING",
      notice: document.getElementById("notice") ? document.getElementById("notice").value : "MISSING",
    }));
    return { ...p1, ...p2 };
  },
  "level10_workday.html": async (page) => {
    await fill(page);
    return page.evaluate(() => ({
      firstName: document.getElementById("firstName").value,
      country: document.getElementById("country").dataset.value || "",
    }));
  },
  "level11_mui.html": async (page) => {
    await fill(page);
    return page.evaluate(() => ({
      firstName: document.getElementById("firstName").value,
      education: document.getElementById("edu").dataset.value || "",
    }));
  },
  "level9_resume.html": async (page) => {
    await fill(page);
    return page.evaluate(() => ({
      firstName: document.getElementById("firstName").value,
      resumeName: document.getElementById("resume").files[0]?.name || "",
      resumeCount: document.getElementById("resume").files.length,
      coverCount: document.getElementById("cover").files.length, // must stay 0
    }));
  },
  "level8_signup.html": async (page) => {
    await fill(page);
    return page.evaluate(() => ({
      email: document.getElementById("email").value,
      password: document.getElementById("password").value,
      confirm: document.getElementById("confirm").value,
    }));
  },
  "level6_hard.html": async (page) => {
    await fill(page);
    return page.evaluate(() => {
      const val = (id) => document.getElementById(id).closest(".select__input-container").dataset.value;
      return {
        firstName: document.getElementById("firstName").value,
        email: document.getElementById("email").value,
        auth: val("auth"),
        sponsor: val("sponsor"),
        country: document.getElementById("country").value,
        source: document.getElementById("source").value,
        comm: val("comm"),
        resumeAttached: document.getElementById("resume").files.length, // auto-attached now
      };
    });
  },
};

const EXPECT = {
  "level1_basic.html": {
    firstName: "Gagandeep", lastName: "Makkar", email: "test@example.com",
    phone: "+91 9000000000", country: "India", authYes: true, agree: true,
    about: "I am a backend engineer.",
  },
  "level2_labels.html": {
    firstName: "Gagandeep", email: "test@example.com", phone: "+91 9000000000",
    linkedin: "https://linkedin.com/in/gagandeepmakkar", salary: "32 LPA",
  },
  "level3_reactselect.html": {
    auth: "Yes, I am legally authorized to work",
    sponsor: "No, I will not need sponsorship",
    education: "Bachelor's Degree",
    comm: "", // unknown -> stays unselected
  },
  "level4_accordion.html": {
    firstName: "Gagandeep", email: "test@example.com", notice: "30 days",
  },
  "level5_multipage.html": {
    firstName: "Gagandeep", email: "test@example.com",
    phone: "+91 9000000000", notice: "30 days",
  },
  "level10_workday.html": { firstName: "Gagandeep", country: "India" },
  "level11_mui.html": { firstName: "Gagandeep", education: "Bachelor's Degree" },
  "level9_resume.html": {
    firstName: "Gagandeep",
    resumeName: "resume.pdf",
    resumeCount: 1,
    coverCount: 0, // cover letter must NOT be auto-filled with the resume
  },
  "level8_signup.html": {
    email: "test@example.com",
    password: "ChangeMe@11111", // padded from 11 to minlength 14
    confirm: "ChangeMe@11111",
  },
  "level6_hard.html": {
    firstName: "Gagandeep", email: "test@example.com",
    auth: "Yes, I am legally authorized to work",
    sponsor: "No, I will not need sponsorship",
    country: "India", source: "LinkedIn", comm: "", resumeAttached: 1,
  },
};

const run = async () => {
  const browser = await chromium.launch();
  let totalFail = 0;
  for (const [file, testFn] of Object.entries(TESTS)) {
    const page = await browser.newPage();
    page.on("console", (m) => {
      if (m.type() === "error") console.log(`  [console.error] ${m.text()}`);
    });
    let actual;
    try {
      await setup(page, file);
      actual = await testFn(page);
    } catch (e) {
      console.log(`\n❌ ${file} — THREW: ${e.message}`);
      totalFail++;
      await page.close();
      continue;
    }
    const expect = EXPECT[file];
    const fails = [];
    for (const k of Object.keys(expect)) {
      const a = actual[k], e = expect[k];
      if (String(a) !== String(e)) fails.push(`    ${k}: got ${JSON.stringify(a)} — want ${JSON.stringify(e)}`);
    }
    if (fails.length) {
      console.log(`\n❌ ${file}`);
      fails.forEach((f) => console.log(f));
      totalFail += fails.length;
    } else {
      console.log(`✅ ${file}`);
    }
    await page.close();
  }

  // ---- iframe: form lives in a child frame; content script must fill it there ----
  {
    const page = await browser.newPage();
    await page.addInitScript(stubInit, CANNED); // applies to all frames
    await page.goto("file://" + join(MOCKS, "level7_iframe.html"));
    await page.waitForTimeout(300);
    const frame = page.frames().find((f) => f !== page.mainFrame());
    await frame.waitForSelector("#firstName");
    await frame.addScriptTag({ content: CONTENT_JS }); // simulate all_frames injection
    await openPanel(frame);
    await frame.click("#jb-fill");
    await frame.waitForFunction(
      () => /Filled \d+ field/.test(document.querySelector("#jb-status")?.textContent || ""),
      { timeout: 15000 }
    );
    await page.waitForTimeout(600);
    const topHasPanel = await page.evaluate(() => !!document.querySelector("#jobbot-panel"));
    const vals = await frame.evaluate(() => ({
      firstName: document.getElementById("firstName").value,
      email: document.getElementById("email").value,
    }));
    if (vals.firstName !== "Gagandeep" || vals.email !== "test@example.com") {
      console.log(`\n❌ iframe_form — child frame not filled: ${JSON.stringify(vals)}`);
      totalFail++;
    } else if (topHasPanel) {
      console.log(`\n❌ iframe_form — top (fieldless) frame wrongly showed a panel`);
      totalFail++;
    } else {
      console.log(`✅ iframe_form (filled inside iframe, top frame stayed quiet)`);
    }
    await page.close();
  }

  // ---- assist: paste an instruction, Jobbot applies the targeted change ----
  {
    const page = await browser.newPage();
    await setup(page, "level1_basic.html");
    await fill(page); // phone becomes "+91 9000000000"
    await page.fill("#jb-notes", "remove the country code from the phone number");
    await page.click("#jb-apply-notes");
    await page
      .waitForFunction(
        () => /Applied \d+ change|Nothing needed/.test(document.querySelector("#jb-status")?.textContent || ""),
        { timeout: 15000 }
      )
      .catch(() => {});
    const phone = await page.evaluate(() => document.getElementById("phone").value);
    if (phone === "9000000000") {
      console.log("✅ assist_notes (applied the correction)");
    } else {
      console.log(`\n❌ assist_notes — phone is ${JSON.stringify(phone)}, want "9000000000"`);
      totalFail++;
    }
    await page.close();
  }

  // ---- re-fill loop guard: filling once, then DOM churn, must NOT re-fill ----
  {
    const page = await browser.newPage();
    await setup(page, "level1_basic.html");
    await fill(page);
    const before = await page.evaluate(() => window.__fillCount);
    // wait past the watcher-suppression window, then cause benign mutations
    await page.waitForTimeout(3300);
    await page.evaluate(() => {
      for (let i = 0; i < 5; i++) {
        const d = document.createElement("div");
        d.textContent = "noise " + i;
        document.body.appendChild(d);
      }
    });
    await page.waitForTimeout(2500);
    const after = await page.evaluate(() => window.__fillCount);
    const firstName = await page.evaluate(() => document.getElementById("firstName").value);
    if (after !== before) {
      console.log(`\n❌ refill_guard — re-filled ${after - before} extra time(s) after DOM churn`);
      totalFail++;
    } else if (firstName !== "Gagandeep") {
      console.log(`\n❌ refill_guard — value got clobbered: ${firstName}`);
      totalFail++;
    } else {
      console.log(`✅ refill_guard (no re-fill on churn, ${before} call total)`);
    }
    await page.close();
  }

  await browser.close();
  console.log(`\n${totalFail === 0 ? "🎉 ALL PASS" : `💥 ${totalFail} failing check(s)`}`);
  process.exit(totalFail === 0 ? 0 : 1);
};

run();
