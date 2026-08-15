// Jobbot content script: reads the form, fills it, and handles the
// ask-me / learn loop through a small floating panel.

(function () {
  if (window.__jobbotLoaded) return;
  window.__jobbotLoaded = true;

  let currentFields = []; // [{el, label, type, options, kind}]

  // ---------- field discovery ----------
  function collectFields() {
    const fields = [];
    const seenRadioGroups = new Set();

    const controls = document.querySelectorAll(
      "input, textarea, select"
    );
    controls.forEach((el) => {
      if (el.closest("#jobbot-panel")) return; // ignore our own UI
      if (el.disabled || el.readOnly) return;
      if (el.offsetParent === null) return; // not visible
      // react-select / combobox inputs look like text inputs but are dropdowns —
      // let the custom-dropdown scan handle them, don't type into them.
      if (isComboboxInput(el)) return;
      const tag = el.tagName.toLowerCase();
      const inputType = (el.type || "text").toLowerCase();
      if (tag === "input" && ["hidden", "submit", "button", "file", "image", "reset", "password"].includes(inputType)) {
        return;
      }

      if (tag === "input" && (inputType === "radio" || inputType === "checkbox")) {
        const name = el.name;
        if (inputType === "radio") {
          if (!name || seenRadioGroups.has(name)) return;
          seenRadioGroups.add(name);
          const group = Array.from(document.getElementsByName(name));
          fields.push({
            els: group,
            label: getLabel(el, true),
            type: "radio",
            options: group.map((r) => optionText(r)),
            kind: "radio",
          });
        } else {
          fields.push({
            el,
            label: getLabel(el),
            type: "checkbox",
            options: ["Yes", "No"],
            kind: "checkbox",
          });
        }
        return;
      }

      if (tag === "select") {
        const options = Array.from(el.options)
          .map((o) => o.text.trim())
          .filter((t) => t && !/^select/i.test(t));
        fields.push({ el, label: getLabel(el), type: "select", options, kind: "select" });
        return;
      }

      // text / textarea / email / tel / number / url ...
      fields.push({
        el,
        label: getLabel(el),
        type: tag === "textarea" ? "textarea" : "text",
        options: [],
        kind: "text",
      });
    });

    // ----- custom (non-native) dropdowns across frameworks -----
    // react-select (Greenhouse/Lever/Wellfound), Workday (data-automation-id),
    // MUI / generic ARIA listboxes (Hired/Dice/Instahyre/Toptal), etc.
    const seenTriggers = new Set();
    document
      .querySelectorAll(
        '[role="combobox"], [aria-haspopup="listbox"], [aria-haspopup="menu"],' +
          ' [class*="MuiSelect-select"], button[data-automation-id][aria-haspopup],' +
          ' [data-fieldid] [role="button"]'
      )
      .forEach((trig) => {
        if (trig.closest("#jobbot-panel")) return;
        if (trig.offsetParent === null) return;
        if (seenTriggers.has(trig)) return;
        seenTriggers.add(trig);
        fields.push({
          el: trig,
          label: getLabel(trig),
          type: "select",
          options: [], // scraped live when we open it
          kind: "customselect",
        });
      });

    return fields.filter((f) => f.label && f.label.length > 1);
  }

  // ---------- accordion / collapsible sections ----------
  // SuccessFactors hides fields inside collapsed sections. Expand them so their
  // fields become visible before we scan.
  async function expandAccordions() {
    const collapsed = Array.from(
      document.querySelectorAll('[aria-expanded="false"]')
    ).filter((el) => {
      if (el.offsetParent === null) return false;
      // don't treat dropdown/select triggers as accordions
      if (el.matches('[aria-haspopup="listbox"], [role="combobox"], [aria-haspopup="menu"]')) return false;
      if (el.getAttribute("role") === "option") return false;
      return true;
    });
    if (!collapsed.length) return;
    collapsed.forEach((el) => {
      try {
        el.click();
      } catch (e) {}
    });
    await wait(500); // let the sections render
  }

  function wait(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  // ---------- label extraction ----------
  function getLabel(el, isGroup) {
    // group (radios): try the enclosing fieldset legend / group label
    if (isGroup) {
      const fs = el.closest("fieldset");
      const legend = fs && fs.querySelector("legend");
      if (legend && legend.innerText.trim()) return clean(legend.innerText);
      const grp = el.closest("[role=radiogroup], [role=group]");
      const aria = grp && grp.getAttribute("aria-label");
      if (aria) return clean(aria);
    }

    if (el.id) {
      const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (lbl && lbl.innerText.trim()) return clean(lbl.innerText);
    }
    const wrapLabel = el.closest("label");
    if (wrapLabel && wrapLabel.innerText.trim()) return clean(wrapLabel.innerText);

    const labelledby = el.getAttribute("aria-labelledby");
    if (labelledby) {
      const parts = labelledby.split(/\s+/)
        .map((id) => document.getElementById(id))
        .filter(Boolean)
        .map((n) => n.innerText.trim());
      if (parts.join(" ").trim()) return clean(parts.join(" "));
    }
    const aria = el.getAttribute("aria-label");
    if (aria) return clean(aria);

    // A field-specific placeholder is a strong hint — prefer it over climbing
    // the DOM (avoids grabbing a neighbouring field's or the page's heading).
    if (el.placeholder && el.placeholder.trim()) return clean(el.placeholder);

    // SuccessFactors-style: label sits as a preceding sibling (a <label>,
    // heading, or text block) just above the control. Check the element and its
    // immediate wrapper only, and stop the moment we hit another form control.
    let anc = el;
    for (let i = 0; i < 2 && anc; i++) {
      let sib = anc.previousElementSibling;
      let hops = 0;
      let hitControl = false;
      while (sib && hops < 3) {
        const isControl =
          (sib.matches && sib.matches("input, select, textarea, [role=combobox]")) ||
          (sib.querySelector && sib.querySelector("input, select, textarea, [role=combobox]"));
        if (isControl) {
          hitControl = true;
          break;
        }
        const t = clean(sib.innerText || "");
        if (t && t.length > 1 && t.length < 300) return t;
        sib = sib.previousElementSibling;
        hops++;
      }
      if (hitControl) break; // don't climb past an adjacent field
      anc = anc.parentElement;
    }

    // walk up looking for a nearby text node / heading
    let node = el.parentElement;
    for (let i = 0; i < 4 && node; i++) {
      const t = directText(node);
      if (t && t.length > 1) return clean(t);
      node = node.parentElement;
    }
    return clean(el.placeholder || el.name || "");
  }

  function optionText(radioEl) {
    if (radioEl.id) {
      const lbl = document.querySelector(`label[for="${CSS.escape(radioEl.id)}"]`);
      if (lbl) return clean(lbl.innerText);
    }
    const wrap = radioEl.closest("label");
    if (wrap) return clean(wrap.innerText);
    return radioEl.value || "";
  }

  function directText(node) {
    // text directly inside node, ignoring nested inputs
    let s = "";
    node.childNodes.forEach((c) => {
      if (c.nodeType === Node.TEXT_NODE) s += c.textContent;
    });
    return clean(s);
  }

  function clean(s) {
    return (s || "").replace(/\s+/g, " ").replace(/\*+$/, "").trim();
  }

  // ---------- filling (React-safe) ----------
  function setNativeValue(el, value) {
    const proto = el.tagName === "TEXTAREA"
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function norm(s) {
    return (s || "").replace(/\s+/g, " ").trim().toLowerCase();
  }

  // Is this field already answered? Used to avoid re-filling / clobbering and to
  // stop the page watcher from looping on already-completed forms.
  function fieldHasValue(field) {
    if (field.kind === "customselect") {
      const control = field.el.closest(".select__control");
      const sv = control && control.querySelector(".select__single-value");
      if (sv && sv.textContent.trim()) return true;
      const cont = field.el.closest(".select__input-container");
      return !!(cont && cont.dataset && cont.dataset.value);
    }
    if (field.kind === "select") {
      const opt = field.el.options[field.el.selectedIndex];
      return !!(field.el.value && opt && !/^select$/i.test(opt.text.trim()));
    }
    if (field.kind === "radio") return field.els.some((r) => r.checked);
    if (field.kind === "checkbox") return false; // cheap + idempotent, always re-eval
    return !!(field.el.value && field.el.value.trim());
  }

  // Current value shown on the page (for the assist / "Ask Jobbot" flow).
  function getFieldValue(field) {
    if (field.kind === "customselect") {
      const control = field.el.closest(".select__control");
      const sv = control && control.querySelector(".select__single-value");
      if (sv && sv.textContent.trim()) return sv.textContent.trim();
      const cont = field.el.closest(".select__input-container");
      return (cont && cont.dataset && cont.dataset.value) || "";
    }
    if (field.kind === "select") {
      const o = field.el.options[field.el.selectedIndex];
      return o ? o.text.trim() : "";
    }
    if (field.kind === "radio") {
      const r = field.els.find((x) => x.checked);
      return r ? optionText(r) : "";
    }
    if (field.kind === "checkbox") return field.el.checked ? "Yes" : "No";
    return field.el.value || "";
  }

  // react-select renders a text <input role=combobox> inside a .select__control.
  function isComboboxInput(el) {
    return (
      el.tagName === "INPUT" &&
      (el.getAttribute("role") === "combobox" ||
        el.getAttribute("aria-haspopup") === "listbox" ||
        !!el.closest(".select__control"))
    );
  }
  function isReactSelect(el) {
    return el.getAttribute("role") === "combobox" || !!el.closest(".select__control");
  }

  function fireMouse(el, type) {
    el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
  }

  // Open a react-select menu (mousedown on the control + ArrowDown) and read
  // its real .select__option items.
  async function openReactSelect(input) {
    const control = input.closest(".select__control") || input.parentElement;
    try {
      input.focus({ preventScroll: true });
    } catch (e) {
      input.focus();
    }
    fireMouse(control, "mousedown");
    fireMouse(control, "mouseup");
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", keyCode: 40, bubbles: true })
    );
    await wait(350);
    const nodes = Array.from(
      document.querySelectorAll('.select__option, [class*="select__option"], [id*="-option-"]')
    ).filter((n) => n.offsetParent !== null);
    return nodes.map((n) => ({ el: n, text: clean(n.innerText) })).filter((o) => o.text);
  }

  // Generic listbox dropdown covering Workday / MUI / ARIA (non-react-select).
  async function openAriaListbox(trigger) {
    fireMouse(trigger, "mousedown");
    fireMouse(trigger, "mouseup");
    trigger.click();
    await wait(320);
    const nodes = Array.from(
      document.querySelectorAll(
        '[role="option"], [role="listbox"] li, [role="menuitem"],' +
          ' [data-automation-id="promptOption"], [data-automation-id*="menuItem"], .MuiMenuItem-root'
      )
    ).filter((n) => n.offsetParent !== null);
    return nodes
      .map((n) => ({ el: n, text: clean(n.getAttribute("data-automation-label") || n.innerText) }))
      .filter((o) => o.text && !/^(no selection|select one|select\.\.\.)$/i.test(o.text));
  }

  async function openCustomOptions(trigger) {
    return isReactSelect(trigger)
      ? await openReactSelect(trigger)
      : await openAriaListbox(trigger);
  }

  function closeCustomDropdown(trigger) {
    // react-select closes on Escape; Workday/MUI close on an outside mousedown.
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    fireMouse(document.body, "mousedown");
  }

  async function fillCustomSelect(trigger, value) {
    const opts = await openCustomOptions(trigger);
    if (!opts.length) return false;
    const match =
      opts.find((o) => norm(o.text) === norm(value)) ||
      opts.find((o) => norm(o.text).includes(norm(value))) ||
      opts.find((o) => norm(value).includes(norm(o.text)));
    if (!match) {
      closeCustomDropdown(trigger);
      return false;
    }
    // react-select options select on mousedown, not click
    fireMouse(match.el, "mousedown");
    fireMouse(match.el, "mouseup");
    match.el.click();
    await wait(120);
    return true;
  }

  async function fillField(field, value) {
    if (!value) return false;
    if (field.kind === "customselect") {
      return await fillCustomSelect(field.el, value);
    }
    if (field.kind === "text") {
      setNativeValue(field.el, value);
      field.el.dispatchEvent(new Event("blur", { bubbles: true }));
      return true;
    }
    if (field.kind === "select") {
      const opt = Array.from(field.el.options).find(
        (o) => o.text.trim().toLowerCase() === value.toLowerCase()
      );
      if (opt) {
        field.el.value = opt.value;
        field.el.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      }
      return false;
    }
    if (field.kind === "radio") {
      const target = field.els.find(
        (r) => optionText(r).toLowerCase() === value.toLowerCase()
      );
      if (target) {
        target.click();
        return true;
      }
      return false;
    }
    if (field.kind === "checkbox") {
      const want = /^(yes|true|1)$/i.test(value);
      if (field.el.checked !== want) field.el.click();
      return true;
    }
    return false;
  }

  // ---------- backend calls (via background worker) ----------
  function send(msg) {
    return new Promise((resolve) => chrome.runtime.sendMessage(msg, resolve));
  }

  let _config = null;
  async function getConfig() {
    if (_config) return _config;
    try {
      const res = await send({ type: "config" });
      _config = (res && res.ok && res.data) || {};
    } catch (e) {
      _config = {};
    }
    return _config;
  }

  // Auto-attach the resume. JS can't read arbitrary disk files, but it CAN set
  // input.files via a DataTransfer when it already has the bytes — and the
  // backend serves them. Works for standard <input type=file> upload widgets.
  let _resumeFile = null; // File, or false if none available
  async function getResumeFile() {
    if (_resumeFile !== null) return _resumeFile;
    try {
      const res = await send({ type: "resume" });
      if (!res || !res.ok) {
        _resumeFile = false;
        return false;
      }
      const { base64, filename, mime } = res.data;
      const bin = atob(base64);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      _resumeFile = new File([arr], filename, { type: mime });
    } catch (e) {
      _resumeFile = false;
    }
    return _resumeFile;
  }

  function isResumeInput(el, singleOnForm) {
    const hay = ((el.id || "") + " " + (el.name || "") + " " + (getLabel(el) || "") + " " + (el.getAttribute("aria-label") || "")).toLowerCase();
    if (/cover\s*letter|photo|portfolio|transcript/.test(hay)) return false; // not the resume
    if (/resume|cv|curriculum/.test(hay)) return true;
    return singleOnForm; // if it's the only file input, assume it's the resume
  }

  async function fillFileInputs() {
    const inputs = Array.from(document.querySelectorAll('input[type="file"]')).filter(
      (el) => el.offsetParent !== null && !el.disabled && !el.closest("#jobbot-panel")
    );
    if (!inputs.length) return 0;
    const file = await getResumeFile();
    if (!file) return 0;
    const single = inputs.length === 1;
    let count = 0;
    for (const input of inputs) {
      if (input.files && input.files.length) continue; // already has a file
      if (!isResumeInput(input, single)) continue;
      try {
        const dt = new DataTransfer();
        dt.items.add(file);
        input.files = dt.files;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
        count++;
      } catch (e) {
        console.error("Jobbot: resume auto-attach failed", e);
      }
    }
    return count;
  }

  // Account creation: fill password fields with the configured password, padded
  // with "1"s to satisfy a longer minlength. Passwords are handled entirely
  // here and are never sent to the LLM. Only fills sign-up (not login) fields.
  function fillPasswords(base) {
    const pws = Array.from(document.querySelectorAll('input[type="password"]')).filter(
      (el) => el.offsetParent !== null && !el.disabled && !el.readOnly && !el.closest("#jobbot-panel")
    );
    if (!pws.length) return 0;
    const idText = (el) =>
      ((el.id || "") + " " + (el.name || "") + " " + (el.getAttribute("aria-label") || "") + " " + (el.autocomplete || "")).toLowerCase();
    const isSignup =
      pws.length >= 2 || // password + confirm
      pws.some((el) => el.autocomplete === "new-password" || /new|confirm|create|register|sign.?up|repeat/.test(idText(el)));
    const isLogin = pws.length === 1 && pws.some((el) => el.autocomplete === "current-password");
    if (!isSignup || isLogin) return 0;

    let minNeeded = 0;
    pws.forEach((el) => {
      const m = parseInt(el.getAttribute("minlength") || "0", 10);
      if (m > minNeeded) minNeeded = m;
    });
    let pw = base || "ChangeMe@1";
    while (pw.length < minNeeded) pw += "1";
    pws.forEach((el) => {
      setNativeValue(el, pw);
      el.dispatchEvent(new Event("blur", { bubbles: true }));
    });
    return pws.length;
  }

  let lastSignature = "";
  let busy = false;
  let suppressWatcherUntil = 0;
  const processedSignatures = new Set();

  function pageSignature(fields) {
    return fields.map((f) => f.label).join("|");
  }

  function detectPlatform() {
    const h = location.hostname + " " + location.href;
    const map = [
      [/workday|myworkdayjobs/i, "Workday"],
      [/linkedin/i, "LinkedIn"],
      [/greenhouse/i, "Greenhouse"],
      [/lever\.co/i, "Lever"],
      [/naukri/i, "Naukri"],
      [/indeed/i, "Indeed"],
      [/glassdoor/i, "Glassdoor"],
      [/instahyre/i, "Instahyre"],
      [/wellfound|angel\.co|angellist/i, "Wellfound"],
      [/hired\.com/i, "Hired"],
      [/dice\.com/i, "Dice"],
      [/weworkremotely/i, "We Work Remotely"],
      [/remoteok|remote\.io/i, "RemoteOK"],
      [/toptal/i, "Toptal"],
      [/turing\.com/i, "Turing"],
      [/ashbyhq/i, "Ashby"],
      [/smartrecruiters/i, "SmartRecruiters"],
      [/icims/i, "iCIMS"],
    ];
    for (const [re, name] of map) if (re.test(h)) return name;
    return null;
  }

  async function runFill(manual) {
    if (busy) return;
    busy = true;
    try {
      await doFill(manual);
    } catch (e) {
      console.error("Jobbot fill error:", e);
      setStatus("Error: " + (e && e.message) + " (see console)");
    } finally {
      busy = false;
    }
  }

  // "Ask Jobbot" — the user pastes an error or an instruction; we send it with
  // the current form state and apply the targeted changes the LLM returns.
  async function applyNotes() {
    if (busy) return;
    const note = panel.querySelector("#jb-notes").value.trim();
    if (!note) return;
    busy = true;
    try {
      clearLog();
      setStatus("Thinking about your note…");
      logStep(`You said: "${short(note)}"`);
      const fields = collectFields();
      logStep(`Reading current values of ${fields.length} field(s)…`);
      // give custom dropdowns their real options so the LLM can pick one
      for (const f of fields.filter((x) => x.kind === "customselect")) {
        try {
          f.options = (await openCustomOptions(f.el)).map((o) => o.text);
          closeCustomDropdown(f.el);
        } catch (e) {}
      }
      logStep("Asking the AI what to change…", "think");
      const payload = fields.map((f) => ({
        label: f.label,
        type: f.kind === "customselect" ? "select" : f.type,
        options: f.options,
        value: getFieldValue(f),
      }));
      const res = await send({ type: "assist", instruction: note, fields: payload });
      if (!res || !res.ok) {
        setStatus("Assist error — is the server running?");
        return;
      }
      if (res.data && res.data.error) {
        setStatus(res.data.error === "rate_limited" ? "⏳ " + res.data.message : "Assist: " + res.data.error);
        return;
      }
      logStep(res.data.cached ? "Answered from cache" : `Answered by ${res.data.model || "AI"}`, "ok");
      const changes = res.data.results || [];
      let changed = 0;
      let tried = 0;
      for (const r of changes) {
        if (!r.value) continue;
        tried++;
        // match by id first, then by exact/normalized label
        let field = typeof r.id === "number" ? fields[r.id] : null;
        if (!field && r.label) {
          field =
            fields.find((f) => f.label === r.label) ||
            fields.find((f) => norm(f.label) === norm(r.label)) ||
            fields.find((f) => norm(f.label).includes(norm(r.label)) || norm(r.label).includes(norm(f.label)));
        }
        if (field && (await fillField(field, r.value))) {
          changed++;
          logStep(`✓ ${short(field.label)} → ${short(r.value)}`, "ok");
        } else {
          logStep(`✗ couldn't apply change to id ${r.id ?? "?"} / "${short(r.label)}"`, "warn");
        }
      }
      if (changed) setStatus(`Applied ${changed} change(s).`);
      else if (tried) setStatus(`Couldn't apply the change (field not found/updatable).`);
      else setStatus("Jobbot decided nothing needed changing.");
      suppressWatcherUntil = Date.now() + 3000;
    } catch (e) {
      console.error("Jobbot assist error:", e);
      setStatus("Error: " + (e && e.message));
    } finally {
      busy = false;
    }
  }

  async function doFill(manual) {
    clearLog();
    const platform = detectPlatform();
    if (platform) logStep(`Detected platform: ${platform}`, "ok");
    setStatus("Expanding sections…");
    logStep("Expanding any collapsed sections…");
    await expandAccordions();
    setStatus("Reading form…");
    logStep("Scanning the page for fields…");
    currentFields = collectFields();
    if (!currentFields.length) {
      // No LLM-answerable fields, but there may still be passwords / a resume upload.
      let extra = 0;
      try {
        const cfg = await getConfig();
        extra += fillPasswords(cfg.signupPassword);
      } catch (e) {}
      try {
        extra += await fillFileInputs();
      } catch (e) {}
      if (extra) {
        setStatus(`Filled ${extra} field(s).`);
        renderFileUploads();
      } else if (manual) {
        const hasFrames = document.querySelector("iframe");
        setStatus(
          hasFrames
            ? "No fields in this frame — the form is embedded. Scroll to the form; the Jobbot panel on it will fill it."
            : "No fillable fields found on this page."
        );
      }
      return;
    }
    lastSignature = pageSignature(currentFields);
    logStep(`Found ${currentFields.length} field(s)`);

    // Pre-read each custom dropdown's REAL options so the LLM chooses from the
    // exact choices the widget offers. Robust: one bad dropdown can't abort the
    // whole fill, and we never scroll the page while doing it.
    const customs = currentFields.filter((f) => f.kind === "customselect");
    if (customs.length) {
      setStatus(`Reading ${customs.length} dropdown option lists…`);
      logStep(`Reading options from ${customs.length} dropdown(s)…`);
      const scrollY = window.scrollY;
      for (const f of customs) {
        try {
          const opts = await openCustomOptions(f.el);
          f.options = opts.map((o) => o.text);
          logStep(`• "${short(f.label)}": ${f.options.length} options`);
        } catch (e) {
          console.error("Jobbot: couldn't read options for", f.label, e);
        }
        try {
          closeCustomDropdown(f.el);
        } catch (e) {}
        await wait(80);
      }
      window.scrollTo(0, scrollY); // undo any scrolling the opens caused
    }
    setStatus(`Found ${currentFields.length} fields. Asking Jobbot…`);
    logStep("Asking the AI to match fields…", "think");

    const payload = currentFields.map((f) => ({
      label: f.label,
      // dropdowns whose options we read -> "select" (LLM picks one); if we
      // couldn't read them, fall back to free text.
      type: f.kind === "customselect" ? (f.options.length ? "select" : "text") : f.type,
      options: f.options,
    }));
    const res = await send({ type: "fill", fields: payload });
    if (!res || !res.ok) {
      setStatus("Backend error: " + (res && res.error) + " — is the server running?");
      return;
    }
    if (res.data && res.data.error === "rate_limited") {
      setStatus("⏳ " + res.data.message + " (free-tier daily limit — no data lost)");
      logStep("Rate-limited — all models cooling down", "warn");
      return;
    }
    if (res.data && res.data.error) {
      setStatus("Backend: " + res.data.error);
      logStep("Backend error: " + res.data.error, "warn");
      return;
    }
    const results = res.data.results || [];
    logStep(res.data.cached ? "Answered from cache (no API call)" : `Answered by ${res.data.model || "AI"}`, "ok");
    processedSignatures.add(lastSignature); // don't re-ask this exact page

    let filled = 0;
    const unknowns = [];
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      const field = currentFields[i];
      if (!field) continue;
      if (fieldHasValue(field)) {
        filled++; // already answered — never overwrite
        logStep(`✓ ${short(field.label)} (already filled)`);
        continue;
      }
      let ok = false;
      try {
        ok = r.confident && r.value && (await fillField(field, r.value));
      } catch (e) {
        console.error("Jobbot: couldn't fill", field.label, e);
      }
      if (ok) {
        filled++;
        logStep(`✓ ${short(field.label)} → ${short(r.value)}`, "ok");
      } else {
        unknowns.push(field);
        highlight(field);
        logStep(`? ${short(field.label)} — needs you`, "warn");
      }
    }

    // Account-creation password fields (handled client-side, never via the LLM)
    try {
      const cfg = await getConfig();
      const p = fillPasswords(cfg.signupPassword);
      if (p) logStep(`✓ set ${p} password field(s)`, "ok");
      filled += p;
    } catch (e) {
      console.error("Jobbot: password fill failed", e);
    }

    // Auto-attach the resume to file inputs
    try {
      const rc = await fillFileInputs();
      if (rc) logStep(`✓ attached resume to ${rc} upload(s)`, "ok");
      filled += rc;
    } catch (e) {
      console.error("Jobbot: resume attach failed", e);
    }

    logStep(`Done — filled ${filled}, ${unknowns.length} need you`, "ok");
    await renderReview(filled, unknowns);
    renderFileUploads();

    // Our own filling causes DOM mutations; ignore the watcher briefly so it
    // doesn't re-trigger a redundant /fill on the same page.
    suppressWatcherUntil = Date.now() + 3000;
  }

  // Browsers forbid JS from setting a file input's value, so we can't auto-upload
  // the resume. Best we can do: surface a one-click button that opens the file
  // picker on the right field (the click counts as the required user gesture).
  function renderFileUploads() {
    const box = panel.querySelector("#jb-unknowns");
    // only show manual buttons for file inputs we did NOT auto-attach
    const inputs = Array.from(document.querySelectorAll('input[type="file"]')).filter(
      (el) => !el.closest("#jobbot-panel") && !(el.files && el.files.length)
    );
    if (!inputs.length) return;

    const header = document.createElement("div");
    header.className = "jb-q";
    header.style.marginTop = "10px";
    header.textContent = "📎 Other uploads (click to choose):";
    box.appendChild(header);

    inputs.forEach((input) => {
      const label = getLabel(input) || input.name || "Resume / CV";
      const btn = document.createElement("button");
      btn.className = "jb-optbtn";
      btn.textContent = "Upload: " + label;
      btn.onclick = () => input.click(); // opens native picker; user selects file
      box.appendChild(btn);
    });
  }

  function highlight(field) {
    const el = field.el || (field.els && field.els[0]);
    if (el) {
      const box = el.closest("label, .field, fieldset") || el;
      box.style.outline = "2px solid #f59e0b";
      box.style.outlineOffset = "2px";
    }
  }

  // ---------- debug: capture real dropdown DOM so we can fix selectors ----------
  async function captureDropdownDOM() {
    const out = [];
    const trunc = (s, n) => (s || "").slice(0, n || 2500);

    const natives = Array.from(document.querySelectorAll("select")).filter(
      (e) => !e.closest("#jobbot-panel")
    );
    out.push(`NATIVE <select> count: ${natives.length}`);
    natives.slice(0, 2).forEach((s, i) => out.push(`NATIVE_SELECT[${i}]:\n` + trunc(s.outerHTML, 800)));

    // triggers by visible "No Selection" text
    const triggers = Array.from(document.querySelectorAll("*")).filter((el) => {
      if (el.closest("#jobbot-panel")) return false;
      if (el.offsetParent === null) return false;
      if (el.children.length > 3) return false;
      return /^no selection$/i.test((el.innerText || "").trim());
    });
    const aria = Array.from(
      document.querySelectorAll('[role="combobox"], [aria-haspopup="listbox"]')
    ).filter((e) => !e.closest("#jobbot-panel") && e.offsetParent !== null);
    out.push(`"No Selection" triggers: ${triggers.length} | ARIA combobox/listbox: ${aria.length}`);

    const trig = triggers[0] || aria[0];
    if (!trig) {
      out.push("NO DROPDOWN TRIGGER FOUND");
      return finishCapture(out);
    }
    out.push("TRIGGER outerHTML:\n" + trunc(trig.outerHTML, 1500));
    let container = trig;
    for (let i = 0; i < 4 && container.parentElement; i++) container = container.parentElement;
    out.push("TRIGGER CONTAINER (4 up):\n" + trunc(container.outerHTML, 3000));

    const _ctrl = trig.closest(".select__control") || trig;
    fireMouse(_ctrl, "mousedown");
    fireMouse(_ctrl, "mouseup");
    trig.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", keyCode: 40, bubbles: true }));
    await wait(450);
    const optSel = '.select__option, [class*="select__option"], [id*="-option-"], [role="option"], [role="listbox"] li';
    const opened = Array.from(document.querySelectorAll(optSel)).filter(
      (e) => !e.closest("#jobbot-panel") && e.offsetParent !== null
    );
    out.push(`OPENED option-like elements: ${opened.length}`);
    opened.slice(0, 6).forEach((e, i) =>
      out.push(`OPT[${i}] <${e.tagName} role=${e.getAttribute("role")} class="${e.className}">: ` + trunc(e.innerText, 60))
    );
    if (opened[0]) {
      let oc = opened[0];
      for (let i = 0; i < 3 && oc.parentElement; i++) oc = oc.parentElement;
      out.push("OPENED LIST CONTAINER:\n" + trunc(oc.outerHTML, 3000));
    }
    const lc = document.body.lastElementChild;
    if (lc && lc.id !== "jobbot-panel") out.push("BODY LAST CHILD:\n" + trunc(lc.outerHTML, 2000));

    finishCapture(out);
  }

  function finishCapture(lines) {
    const text = lines.join("\n\n---- \n\n");
    console.log("JOBBOT DOM DUMP:\n" + text);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard
        .writeText(text)
        .then(() => setStatus("✅ Dropdown DOM copied to clipboard — paste it to support."))
        .catch(() => setStatus("Couldn't copy. Open DevTools console (F12), copy the 'JOBBOT DOM DUMP' text."));
    } else {
      setStatus("Open DevTools console (F12), copy the 'JOBBOT DOM DUMP' text.");
    }
  }

  // ---------- panel UI ----------
  let panel;
  function ensurePanel() {
    if (panel) return panel;
    panel = document.createElement("div");
    panel.id = "jobbot-panel";
    panel.innerHTML = `
      <div class="jb-head">
        <span>🤖 Jobbot</span>
        <button id="jb-close">×</button>
      </div>
      <div class="jb-body">
        <button id="jb-fill" class="jb-primary">Fill this form</button>
        <label class="jb-toggle"><input type="checkbox" id="jb-autofill" checked> Auto-fill new pages</label>
        <label class="jb-toggle"><input type="checkbox" id="jb-autoadvance"> Auto-click Next (multi-page)</label>
        <label class="jb-toggle"><input type="checkbox" id="jb-autosubmit"> Auto-submit final page</label>
        <div id="jb-status" class="jb-status"></div>
        <div id="jb-log" class="jb-log"></div>
        <div id="jb-unknowns"></div>
        <div class="jb-notes-wrap">
          <textarea id="jb-notes" class="jb-notes" rows="2"
            placeholder="Paste a form error, or tell Jobbot what to change — e.g. 'phone without +91', 'set notice period to 15 days'…"></textarea>
          <button id="jb-apply-notes" class="jb-primary">Ask Jobbot</button>
        </div>
        <button id="jb-debug" class="jb-optbtn" style="margin-top:10px">🐞 Copy dropdown DOM for support</button>
      </div>`;
    (document.body || document.documentElement).appendChild(panel);
    // Embedded form (iframe): pin to the top so it's visible where the user
    // lands after clicking "Apply", instead of far down the tall iframe.
    if (window.top !== window) {
      panel.style.top = "8px";
      panel.style.bottom = "auto";
    }
    panel.querySelector("#jb-close").onclick = () => (panel.style.display = "none");
    panel.querySelector("#jb-fill").onclick = () => runFill(true);
    panel.querySelector("#jb-apply-notes").onclick = applyNotes;
    panel.querySelector("#jb-debug").onclick = captureDropdownDOM;
    startPageWatcher();
    return panel;
  }

  function setStatus(text) {
    ensurePanel();
    panel.querySelector("#jb-status").textContent = text;
  }

  // Live activity log — streams every step so the user sees exactly what the
  // bot is thinking/doing (which model answered, each field filled, etc.).
  function clearLog() {
    ensurePanel();
    panel.querySelector("#jb-log").innerHTML = "";
  }
  function logStep(text, kind) {
    ensurePanel();
    const box = panel.querySelector("#jb-log");
    const line = document.createElement("div");
    line.className = "jb-logline" + (kind ? " jb-log-" + kind : "");
    const t = new Date();
    const ts = `${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}:${String(t.getSeconds()).padStart(2, "0")}`;
    line.textContent = `${ts}  ${text}`;
    box.appendChild(line);
    box.scrollTop = box.scrollHeight;
    // keep it bounded
    while (box.children.length > 80) box.removeChild(box.firstChild);
  }
  const short = (s) => (s && s.length > 40 ? s.slice(0, 40) + "…" : s || "");

  async function renderReview(filled, unknowns) {
    const box = panel.querySelector("#jb-unknowns");
    box.innerHTML = "";
    setStatus(`Filled ${filled} field(s). ${unknowns.length} need your input.`);

    for (const field of unknowns) {
      const wrap = document.createElement("div");
      wrap.className = "jb-unknown";
      const q = field.label;

      // For custom dropdowns, scrape the REAL options and show them as buttons
      // so the user picks the exact value the widget expects.
      let liveOptions = [];
      if (field.kind === "customselect") {
        liveOptions = await openCustomOptions(field.el);
        closeCustomDropdown(field.el);
      } else if (field.options.length) {
        liveOptions = field.options.map((t) => ({ text: t }));
      }

      const qEl = document.createElement("div");
      qEl.className = "jb-q";
      qEl.textContent = q;
      wrap.appendChild(qEl);

      const markDone = () => {
        clearHighlight(field);
        wrap.classList.add("jb-done");
        wrap.querySelectorAll("button, input").forEach((b) => (b.disabled = true));
        const tag = document.createElement("span");
        tag.className = "jb-saved-tag";
        tag.textContent = " Saved ✓";
        qEl.appendChild(tag);
        maybeAutoSubmit();
      };

      const saveAndFill = async (answer) => {
        if (!answer) return;
        await fillField(field, answer);
        await send({ type: "learn", question: q, answer });
        markDone();
      };

      if (liveOptions.length) {
        // render clickable option buttons
        const opts = document.createElement("div");
        opts.className = "jb-optbtns";
        liveOptions.forEach((o) => {
          const b = document.createElement("button");
          b.className = "jb-optbtn";
          b.textContent = o.text;
          b.onclick = () => saveAndFill(o.text);
          opts.appendChild(b);
        });
        wrap.appendChild(opts);
      } else {
        // free-text answer
        const row = document.createElement("div");
        row.className = "jb-row";
        const input = document.createElement("input");
        input.type = "text";
        input.className = "jb-answer";
        input.placeholder = "Your answer…";
        const btn = document.createElement("button");
        btn.className = "jb-save";
        btn.textContent = "Save & fill";
        btn.onclick = () => saveAndFill(input.value.trim());
        row.appendChild(input);
        row.appendChild(btn);
        wrap.appendChild(row);
      }

      box.appendChild(wrap);
    }

    maybeAutoSubmit();
  }

  function clearHighlight(field) {
    const el = field.el || (field.els && field.els[0]);
    if (el) {
      const b = el.closest("label, .field, fieldset") || el;
      b.style.outline = "";
    }
  }

  function pendingCount() {
    return panel.querySelectorAll(".jb-unknown:not(.jb-done)").length;
  }

  function findButton(regex) {
    return Array.from(document.querySelectorAll('button, input[type=submit], [role=button], a'))
      .find((b) => {
        if (b.offsetParent === null) return false;
        const txt = (b.innerText || b.value || "").trim();
        return regex.test(txt);
      });
  }

  // After a page is filled: if there are still questions for the user, stop.
  // Otherwise, either click "Next" (multi-page) or "Submit" (final page),
  // depending on the toggles.
  function maybeAutoSubmit() {
    if (pendingCount() > 0) return; // wait for the human to answer

    const autoAdvance = panel.querySelector("#jb-autoadvance").checked;
    const autoSubmit = panel.querySelector("#jb-autosubmit").checked;

    const nextBtn = findButton(/^(next|continue|save and continue|save & continue)$/i);
    if (autoAdvance && nextBtn) {
      setStatus("Page done — clicking Next…");
      nextBtn.click();
      return; // the page watcher will pick up the new step
    }

    if (autoSubmit && !nextBtn) {
      const submitBtn =
        findButton(/^(submit|submit application|apply)$/i) ||
        document.querySelector('button[type=submit], input[type=submit]');
      if (submitBtn) {
        setStatus("Final page — submitting…");
        submitBtn.click();
      }
    }
  }

  // ---------- multi-page watcher ----------
  // Career sites are usually SPAs: new steps swap in the DOM without a full
  // page load. We watch for the set of form fields changing and auto-fill
  // the new step (if the toggle is on).
  function startPageWatcher() {
    if (window.__jobbotWatching) return;
    window.__jobbotWatching = true;

    let timer = null;
    const schedule = () => {
      if (busy || Date.now() < suppressWatcherUntil) return; // ignore our own churn
      if (timer) clearTimeout(timer);
      timer = setTimeout(onMaybeNewPage, 1200); // debounce DOM churn
    };

    const observer = new MutationObserver(schedule);
    observer.observe(document.body, { childList: true, subtree: true });

    // also catch SPA navigations
    ["pushState", "replaceState"].forEach((fn) => {
      const orig = history[fn];
      history[fn] = function () {
        const r = orig.apply(this, arguments);
        schedule();
        return r;
      };
    });
    window.addEventListener("popstate", schedule);
  }

  async function onMaybeNewPage() {
    if (busy) return;
    // Only act when the user has the panel open — never auto-pop it up.
    if (!panel || panel.style.display === "none") return;
    const fields = collectFields();
    if (!fields.length) return;
    if (!fields.some((f) => !fieldHasValue(f))) return; // everything already filled
    const autofill = panel.querySelector("#jb-autofill");
    if (!autofill || !autofill.checked) return;
    const sig = pageSignature(fields);
    if (sig === lastSignature) return; // same step, nothing new
    if (processedSignatures.has(sig)) return; // already handled this exact page
    setStatus("New page detected — auto-filling…");
    await runFill(false);
  }

  function escapeHtml(s) {
    const d = document.createElement("div");
    d.textContent = s;
    return d.innerHTML;
  }

  // Should THIS frame show the panel? Look for form structure — including
  // fields hidden inside collapsed accordions — but not lone inputs (a search
  // box, a recaptcha textarea) that would make ad/utility iframes light up.
  function looksLikeForm() {
    try {
      if (document.querySelector("form")) return true;
      const n = document.querySelectorAll(
        'input:not([type=hidden]):not([type=submit]):not([type=button]), select, textarea, [role=combobox]'
      ).length;
      return n >= 2;
    } catch (e) {
      return false;
    }
  }

  // ---------- toolbar click ----------
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === "toggle-panel") {
      // Show only in a frame that actually has a form (keeps the panel off the
      // empty host page when the real form is in an iframe). Toggle on repeat
      // clicks; the × button closes it.
      if (looksLikeForm() || panel) {
        const existed = !!panel;
        ensurePanel();
        panel.style.display =
          !existed || panel.style.display === "none" ? "block" : "none";
        sendResponse({ shown: panel.style.display !== "none" });
      } else {
        sendResponse({ shown: false });
      }
    }
    return true;
  });

  // Watch this frame for late-loading / multi-step forms, but NEVER auto-open
  // the panel — it appears only when the user clicks the toolbar icon.
  startPageWatcher();
})();
