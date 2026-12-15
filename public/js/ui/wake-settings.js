// Per-session wake settings — ordered saved prompts + opt-in auto-clear. ONE component, two hosts: the New Session
// popover (sidebar.js, collapsed behind a disclosure) and the row menu's "Session settings…" modal
// (session-settings.js). The engine owns every decision about WHEN these apply (fresh session, confirmed reset,
// idle age, context size); this file only collects the user's choices and sends what they changed.
import { store } from "../store.js";
import { h } from "../util.js";
import { openPromptLibrary, searchSavedPrompts, highlightPromptName, highlightPromptText } from "./prompts.js";

export const AUTO_CLEAR_IDLE_MIN = 55;          // fixed by the engine; shown, never edited
const IDLE_MIN_TOKENS = 65_000;
const idleMinimum = IDLE_MIN_TOKENS.toLocaleString("en-US");
export const DEFAULT_MIN_TOKENS = 256000;
const SEARCH_ICON = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.5-4.5"/></svg>';
const CHEV_ICON = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>';
const X_ICON = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';
const CHECK_ICON = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
// A body match deep in a long prompt would sit below the two visible lines; start the preview near it instead.
const snippet = (t, q) => { const s = oneLine(t), i = q ? s.toLowerCase().indexOf(q) : -1; return i > 48 ? "…" + s.slice(i - 28) : s; };
const oneLine = (t) => String(t || "").replace(/\s+/g, " ").trim();
const escText = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

// What an agent can do with wake settings. Every built-in AI CLI supports both (the engine reads token totals and
// drives each one's native clear); Shell and custom commands get neither — there is no agent turn to wake into.
// Kept as a {prompts, autoClear} pair so a future agent can support one without the other.
export function wakeCaps(target) {
  const t = target || {};
  if (t.commandId || t.provider === "shell") return { prompts: false, autoClear: false };
  return { prompts: true, autoClear: true };
}
export function hasWakeCaps(target) { const c = wakeCaps(target); return c.prompts || c.autoClear; }

export function wakeSettingsOf(s) {
  return {
    promptIds: Array.isArray(s && s.promptIds) ? s.promptIds.slice() : [],
    autoClear: !!(s && s.autoClear === true),
    autoClearMinTokens: s && Number.isInteger(s.autoClearMinTokens) && s.autoClearMinTokens > 0 ? Math.max(IDLE_MIN_TOKENS, s.autoClearMinTokens) : DEFAULT_MIN_TOKENS,
  };
}

// One short line for a collapsed disclosure / the composer caption. "" = nothing set.
export function wakeSummary(v, caps = { prompts: true, autoClear: true }) {
  const parts = [];
  const n = caps.prompts ? (v.promptIds || []).length : 0;
  if (n) parts.push(n === 1 ? "1 prompt" : n + " prompts");
  if (caps.autoClear && v.autoClear) parts.push("auto-clear");
  return parts.join(" · ");
}

// Only the fields that differ from `before` — the engine merges, so an untouched field riding along would
// overwrite another tab's edit of it.
export function wakePatch(before, after, caps) {
  const patch = {};
  if (caps.prompts && (before.promptIds.length !== after.promptIds.length || before.promptIds.some((id, i) => id !== after.promptIds[i]))) patch.promptIds = after.promptIds.slice();
  if (caps.autoClear && before.autoClear !== after.autoClear) patch.autoClear = after.autoClear;
  if (caps.autoClear && after.autoClear && before.autoClearMinTokens !== after.autoClearMinTokens) patch.autoClearMinTokens = after.autoClearMinTokens;
  return patch;
}

// Strict: a whole positive number, digits (and grouping commas/spaces) only. "5e4" or "12.5" is refused, not rounded.
export function parseMinTokens(raw) {
  const t = String(raw == null ? "" : raw).replace(/[,\s_]/g, "");
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

// Build the editor. Returns { el, read() → { value, error }, setCaps(caps), focus() }.
// opts: { caps, onChange(), idPrefix }
export function buildWakeSettings(initial, opts = {}) {
  let caps = opts.caps || { prompts: true, autoClear: true };
  const start = wakeSettingsOf(initial);
  const onChange = typeof opts.onChange === "function" ? opts.onChange : () => {};
  const pre = opts.idPrefix || "wk";
  const el = h("div", "wk");

  // ── saved prompts: an ordered list of pickers, starting with one empty one ──
  const promptSec = h("div", "wk-sec wk-prompts");
  const promptHead = h("div", "wk-label", "Saved prompts");
  promptHead.id = pre + "-prompts-label";
  const promptHint = h("div", "wk-hint", "Pasted into the terminal at startup in this order. Included again after each auto-clear.");
  const rowsEl = h("div", "wk-rows"); rowsEl.setAttribute("role", "list"); rowsEl.setAttribute("aria-labelledby", promptHead.id);
  const addBtn = h("button", "wk-add"); addBtn.type = "button";
  addBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg><span>Add another</span>';
  const emptyLib = h("div", "wk-empty");
  promptSec.append(promptHead, promptHint, rowsEl, addBtn, emptyLib);

  const library = () => (store.prompts || []).slice().sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), undefined, { sensitivity: "base" }));
  const byId = (id) => (store.prompts || []).find((p) => p.id === id) || null;
  const rowsList = () => [...rowsEl.children];
  const values = () => rowsList().map((r) => r.dataset.id || "");
  let openRow = null;   // the one row whose picker panel is open

  // The row's face: the chosen prompt's NAME and the start of its TEXT, so the order reads at a glance.
  function paintPick(row) {
    const id = row.dataset.id || "", btn = row.querySelector(".wk-pick"), p = id ? byId(id) : null;
    btn.classList.toggle("blank", !id);
    btn.classList.toggle("missing", !!id && !p);
    const name = btn.querySelector(".wk-pick-name"), text = btn.querySelector(".wk-pick-text");
    name.textContent = !id ? "Choose a saved prompt" : p ? (p.name || "Untitled prompt") : "Deleted prompt";
    text.textContent = p ? oneLine(p.text) : !id ? "" : "No longer in your library — remove it or pick another";
    text.hidden = !text.textContent;
    btn.setAttribute("aria-label", "Prompt " + (rowsList().indexOf(row) + 1) + ": " + name.textContent);
  }

  // ── the picker panel: search + every saved prompt with its overview, opened inline under the row ──
  // Inline, not a floating menu: the New Session form IS a popover (menu.js is a singleton that closes on outside
  // click), and the settings modal owns Escape. One panel, inside the host, works in both.
  function openPanel(row) {
    if (openRow === row) return;
    closePanel(false);
    openRow = row;
    const btn = row.querySelector(".wk-pick");
    btn.setAttribute("aria-expanded", "true"); row.classList.add("picking");
    const panel = h("div", "wk-panel");
    const searchRow = h("div", "wk-search", SEARCH_ICON);
    const input = h("input", "wk-search-input"); input.type = "text"; input.placeholder = "Search saved prompts"; input.autocomplete = "off"; input.spellcheck = false;
    const listId = pre + "-pick-" + Math.random().toString(36).slice(2, 8);
    input.setAttribute("role", "combobox"); input.setAttribute("aria-expanded", "true"); input.setAttribute("aria-controls", listId); input.setAttribute("aria-autocomplete", "list");
    searchRow.appendChild(input);
    const list = h("div", "wk-list"); list.id = listId; list.setAttribute("role", "listbox");
    panel.append(searchRow, list);
    row.appendChild(panel);
    let active = 0, shown = [];
    const mine = row.dataset.id || "";
    const render = () => {
      const q = input.value.toLowerCase().trim();
      const taken = new Set(values().filter((v, i) => v && rowsList()[i] !== row));
      shown = searchSavedPrompts(library(), input.value);
      list.replaceChildren();
      if (!shown.length) { list.appendChild(h("div", "wk-none", "No saved prompt matches “" + escText(input.value.trim()) + "”")); input.removeAttribute("aria-activedescendant"); return; }
      shown.forEach((p, i) => {
        const used = taken.has(p.id);
        const opt = h("div", "wk-opt" + (used ? " used" : "") + (p.id === mine ? " current" : ""));
        opt.id = listId + "-" + i; opt.setAttribute("role", "option"); opt.setAttribute("aria-disabled", used ? "true" : "false");
        const top = h("div", "wk-opt-top");
        top.appendChild(h("span", "wk-opt-name", highlightPromptName(p.name || "Untitled prompt", q)));
        if (used) top.appendChild(h("span", "wk-opt-tag", "Added"));
        else if (p.id === mine) top.appendChild(h("span", "wk-opt-tag on", CHECK_ICON));
        opt.append(top, h("div", "wk-opt-text", highlightPromptText(snippet(p.text, q), q)));
        opt.addEventListener("mousedown", (e) => e.preventDefault());   // keep the caret in the search field
        opt.addEventListener("mousemove", () => { if (active !== i && !used) { active = i; paintActive(); } });
        opt.addEventListener("click", () => { if (!used) choose(p.id); });
        list.appendChild(opt);
      });
      const firstFree = shown.findIndex((p) => !taken.has(p.id));
      const cur = shown.findIndex((p) => p.id === mine);
      active = !q && cur >= 0 ? cur : Math.max(0, firstFree);
      paintActive();
    };
    const paintActive = () => {
      const opts = list.querySelectorAll(".wk-opt");
      opts.forEach((o, i) => { o.classList.toggle("active", i === active); o.setAttribute("aria-selected", i === active ? "true" : "false"); });
      const a = opts[active];
      if (a) { input.setAttribute("aria-activedescendant", a.id); if (a.scrollIntoView) a.scrollIntoView({ block: "nearest" }); }
    };
    const step = (dir) => {
      const opts = [...list.querySelectorAll(".wk-opt")];
      for (let n = 1; n <= opts.length; n++) {
        const i = (active + dir * n + opts.length) % opts.length;
        if (!opts[i].classList.contains("used")) { active = i; paintActive(); return; }
      }
    };
    const choose = (id) => {
      row.dataset.id = id; paintPick(row);
      closePanel(true); syncRows(); onChange();
    };
    input.addEventListener("input", render);
    input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") { e.preventDefault(); step(1); }
      else if (e.key === "ArrowUp") { e.preventDefault(); step(-1); }
      else if (e.key === "Enter") { e.preventDefault(); const p = shown[active]; if (p && !values().some((v, i) => v === p.id && rowsList()[i] !== row)) choose(p.id); }
      else if (e.key === "Tab") closePanel(false);
    });
    panel.addEventListener("focusout", () => setTimeout(() => { if (openRow === row && !row.contains(document.activeElement)) closePanel(false); }, 0));
    // Escape closes THIS panel only. Window-capture runs before the host's document-capture handlers (the New
    // Session popover and the settings modal both close on Escape), so the host stays open.
    panel._esc = (e) => { if (e.key !== "Escape" || openRow !== row) return; e.preventDefault(); e.stopImmediatePropagation(); closePanel(true); };
    window.addEventListener("keydown", panel._esc, true);
    render();
    setTimeout(() => { input.focus(); if (panel.scrollIntoView) panel.scrollIntoView({ block: "nearest", behavior: "smooth" }); }, 0);
  }
  function closePanel(refocus) {
    const row = openRow; if (!row) return;
    openRow = null;
    const panel = row.querySelector(".wk-panel");
    if (panel) { window.removeEventListener("keydown", panel._esc, true); panel.remove(); }
    row.classList.remove("picking");
    const btn = row.querySelector(".wk-pick"); btn.setAttribute("aria-expanded", "false");
    if (refocus) btn.focus();
  }

  function addRow(value, open) {
    const row = h("div", "wk-row"); row.setAttribute("role", "listitem");
    row.dataset.id = value || "";
    const line = h("div", "wk-row-line");
    const num = h("span", "wk-num");
    const btn = h("button", "wk-pick"); btn.type = "button"; btn.setAttribute("aria-haspopup", "listbox"); btn.setAttribute("aria-expanded", "false");
    const face = h("span", "wk-pick-face");
    face.append(h("span", "wk-pick-name"), h("span", "wk-pick-text"));
    btn.append(face, h("span", "wk-pick-chev", CHEV_ICON));
    btn.addEventListener("click", () => (openRow === row ? closePanel(true) : openPanel(row)));
    btn.addEventListener("keydown", (e) => { if (e.key === "ArrowDown") { e.preventDefault(); openPanel(row); } });
    const rm = h("button", "wk-rm", X_ICON); rm.type = "button"; rm.title = "Remove"; rm.setAttribute("aria-label", "Remove prompt");
    rm.addEventListener("click", () => {
      if (openRow === row) closePanel(false);
      const rows = rowsList();
      const i = rows.indexOf(row);
      if (rows.length <= 1) { row.dataset.id = ""; paintPick(row); }
      else row.remove();
      syncRows(); onChange();
      const left = rowsList();
      const next = left[Math.min(i, left.length - 1)];
      (next ? next.querySelector(".wk-pick") : addBtn).focus();
    });
    line.append(num, btn, rm);
    row.appendChild(line);
    rowsEl.appendChild(row);
    paintPick(row);
    if (open) setTimeout(() => openPanel(row), 0);
    return row;
  }
  function syncRows() {
    const rows = rowsList();
    rows.forEach((r, i) => { r.querySelector(".wk-num").textContent = String(i + 1); paintPick(r); });
    const vals = values();
    // "Add another" only once every row holds a prompt — an empty one is already the next slot — and only while a
    // prompt is left to pick. No other limit: a session can lead with every saved prompt there is.
    const lib = library();
    addBtn.hidden = !lib.length || vals.some((v) => !v) || lib.every((p) => vals.includes(p.id));
    rows.forEach((r) => { r.querySelector(".wk-rm").hidden = rows.length === 1 && !vals[0]; });
  }
  addBtn.addEventListener("click", () => { addRow("", true); syncRows(); onChange(); });

  function renderEmptyLib() {
    const none = !library().length && !start.promptIds.length;
    emptyLib.hidden = !none;
    rowsEl.hidden = none;
    if (!none) return;
    emptyLib.replaceChildren();
    emptyLib.append(h("span", "", "No saved prompts yet. "));
    const open = h("button", "wk-link", "Open the prompt library"); open.type = "button";
    open.addEventListener("click", () => openPromptLibrary());
    emptyLib.append(open);
  }
  if (start.promptIds.length) start.promptIds.forEach((id) => addRow(id)); else addRow("");
  renderEmptyLib(); syncRows();

  // ── auto-clear ──
  const clearSec = h("div", "wk-sec wk-clear");
  const clearRow = h("div", "wk-toggle-row");
  const clearLbl = h("div", "wk-label", "Auto-clear context");
  clearLbl.id = pre + "-clear-label";
  const sw = h("button", "set-switch" + (start.autoClear ? " on" : "")); sw.type = "button";
  sw.setAttribute("role", "switch"); sw.setAttribute("aria-checked", start.autoClear ? "true" : "false"); sw.setAttribute("aria-labelledby", clearLbl.id);
  clearRow.append(clearLbl, sw);
  const clearBody = h("div", "wk-clear-body");
  const tokensId = pre + "-tokens";
  const tokens = h("input", "wk-tokens"); tokens.id = tokensId; tokens.type = "text"; tokens.inputMode = "numeric"; tokens.autocomplete = "off"; tokens.spellcheck = false;
  tokens.setAttribute("aria-describedby", pre + "-clear-rule");
  const rule = h("div", "wk-rule"); rule.id = pre + "-clear-rule";
  const r1 = h("span", "", "From " + idleMinimum + " tokens, clear after " + AUTO_CLEAR_IDLE_MIN + " idle minutes. Clear as soon as a task finishes at or above ");
  const tokLbl = h("label", "wk-tok-wrap"); tokLbl.htmlFor = tokensId; tokLbl.append(tokens, h("span", "wk-tok-unit", "tokens"));
  rule.append(r1, tokLbl, h("span", "", "."));
  const tokErr = h("div", "wk-err"); tokErr.hidden = true;
  clearBody.append(rule, tokErr);
  clearSec.append(clearRow, clearBody);
  const syncClear = () => { const on = sw.classList.contains("on"); clearBody.hidden = !on; };
  sw.addEventListener("click", () => {
    const on = !sw.classList.contains("on");
    sw.classList.toggle("on", on); sw.setAttribute("aria-checked", on ? "true" : "false");
    syncClear(); onChange();
    if (on) setTimeout(() => tokens.focus(), 0);
  });
  tokens.addEventListener("input", () => { tokErr.hidden = true; tokens.classList.remove("bad"); onChange(); });
  tokens.addEventListener("blur", () => { const n = parseMinTokens(tokens.value); if (n) tokens.value = n.toLocaleString("en-US"); });
  tokens.value = start.autoClearMinTokens.toLocaleString("en-US");
  syncClear();

  el.append(promptSec, clearSec);

  function setCaps(next) {
    caps = next || caps;
    promptSec.hidden = !caps.prompts;
    clearSec.hidden = !caps.autoClear;
  }
  setCaps(caps);

  // Re-render the pickers when the prompt library changes underneath (another tab, or the library opened from
  // here), keeping each row's choice.
  const libSig = () => library().map((p) => p.id + "\0" + (p.name || "") + "\0" + (p.text || "")).join("\n");
  let lastSig = libSig();
  const offConfig = store.on("config", () => {
    const sig = libSig();
    if (!el.isConnected || sig === lastSig) return;   // config fires for every setting; only a library change matters here
    lastSig = sig;
    const vals = values();
    closePanel(false);
    rowsEl.replaceChildren();
    (vals.length ? vals : [""]).forEach((v) => addRow(v));
    renderEmptyLib(); syncRows();
  });

  function read() {
    const seen = new Set();
    const promptIds = values().filter((id) => id && !seen.has(id) && seen.add(id));
    const autoClear = sw.classList.contains("on");
    let autoClearMinTokens = parseMinTokens(tokens.value);
    let error = "";
    if (caps.autoClear && autoClear && (!autoClearMinTokens || autoClearMinTokens < IDLE_MIN_TOKENS)) {
      error = "Enter a whole number of tokens, " + idleMinimum + " or more.";
      tokErr.textContent = error; tokErr.hidden = false; tokens.classList.add("bad");
    }
    if (!autoClearMinTokens) autoClearMinTokens = start.autoClearMinTokens;
    return { value: { promptIds, autoClear, autoClearMinTokens }, error };
  }
  function focus() { const t = caps.prompts && !rowsEl.hidden ? rowsEl.querySelector(".wk-pick") : sw; if (t) t.focus(); }
  function dispose() { closePanel(false); if (offConfig) offConfig(); }
  return { el, read, setCaps, focus, dispose };
}
