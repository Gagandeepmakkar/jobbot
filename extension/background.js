// Service worker: the only place allowed to talk to the local backend.
// Content scripts on https pages can't fetch http://localhost (mixed content),
// so they message us and we do the fetch here.

const BACKEND = "http://localhost:8777";

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "fill") {
    postJSON("/fill", { fields: msg.fields })
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true; // keep the channel open for the async response
  }
  if (msg.type === "learn") {
    postJSON("/learn", { question: msg.question, answer: msg.answer })
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }
  if (msg.type === "assist") {
    postJSON("/assist", { instruction: msg.instruction, fields: msg.fields })
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }
  if (msg.type === "config") {
    getJSON("/config")
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }
  if (msg.type === "resume") {
    fetchResume()
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }
});

async function fetchResume() {
  const resp = await fetch(BACKEND + "/resume");
  if (!resp.ok) throw new Error("no_resume");
  const buf = await resp.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  const cd = resp.headers.get("content-disposition") || "";
  const name = (cd.match(/filename="?([^"]+)"?/) || [])[1] || "resume.pdf";
  return { base64: btoa(binary), filename: name, mime: resp.headers.get("content-type") || "application/pdf" };
}

async function getJSON(path) {
  const resp = await fetch(BACKEND + path);
  if (!resp.ok) throw new Error("Backend HTTP " + resp.status);
  return resp.json();
}

// Clicking the toolbar icon shows the in-page panel. If the content script
// isn't loaded on this tab yet (e.g. it was open before the extension), inject
// it first, then show the panel.
chrome.action.onClicked.addListener(async (tab) => {
  if (!tab.id) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: "toggle-panel" });
  } catch (e) {
    // no content script yet — inject it, then it auto-shows the panel
    try {
      await chrome.scripting.insertCSS({ target: { tabId: tab.id, allFrames: true }, files: ["panel.css"] });
      await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ["content.js"] });
    } catch (e2) {
      console.warn("Jobbot: can't run on this page:", e2 && e2.message);
    }
  }
});

async function postJSON(path, body) {
  const resp = await fetch(BACKEND + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!resp.ok) throw new Error("Backend HTTP " + resp.status);
  return resp.json();
}
