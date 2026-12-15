// Launch choices apply on the next start. Wake settings can also change in place.
import { store } from "../store.js";
import { PROVIDER_LIST, providerOf } from "../providers-ui.js";
import { appliedThemeId, themeMode } from "../terminal-themes.js";
import { h } from "../util.js";
import { updateSession } from "../ws.js";
import { buildWakeSettings, wakeCaps, wakePatch, wakeSettingsOf } from "./wake-settings.js";

let overlay = null, editor = null, sid = null, offs = [], returnFocus = null;

function option(value, label) {
  const item = h("option");
  item.value = value;
  item.textContent = label;
  return item;
}

function launchSettings(s, onChange) {
  const el = h("div", "wk-sec ss-launch");
  const fields = h("div", "ss-fields");
  function field(id, label) {
    const wrap = h("div", "wk-sec");
    const title = h("label", "wk-label", label);
    const select = h("select", "set-select set-wide");
    title.htmlFor = select.id = id;
    wrap.append(title, select);
    fields.append(wrap);
    return select;
  }
  const provider = field("ss-provider", "Provider");
  const model = field("ss-model", "Model");
  const custom = h("input", "set-input set-wide");
  custom.placeholder = "Enter a model ID";
  custom.setAttribute("aria-label", "Custom model ID");
  custom.spellcheck = false;
  const hint = h("div", "wk-hint");
  const warning = h("div", "wk-hint ss-warning");
  warning.setAttribute("role", "status");
  el.append(fields, custom, hint, warning);

  const original = s.provider, initialModel = s.modelOverride || "";
  for (const p of [...PROVIDER_LIST, providerOf("gemini")]) {
    if (p.id === "shell" || (p.id !== original && store.hiddenProviders.includes(p.id))) continue;
    const item = option(p.id, p.label);
    if (p.id !== original && store.availability?.providers.get(p.id)?.available === false) {
      item.disabled = true;
      item.textContent += " (not installed)";
    }
    provider.append(item);
  }
  provider.value = original;
  async function loadModels() {
    const id = provider.value;
    const selected = id === original ? initialModel : "";
    custom.value = "";
    custom.hidden = true;
    warning.hidden = id === original;
    warning.textContent = warning.hidden ? "" : "Switching providers starts a fresh conversation. Your CliDeck history stays here.";
    function render(models, value) {
      model.replaceChildren(option("", "Provider default"));
      for (const m of models) model.append(option(m.id, m.label));
      if (selected && !models.some(m => m.id === selected)) model.append(option(selected, selected));
      model.append(option(":custom", "Custom model…"));
      model.value = value;
    }
    render([], selected);
    hint.hidden = false;
    hint.textContent = "Loading models…";
    let models = [];
    try {
      const response = await fetch("/api/provider/models?provider=" + encodeURIComponent(id));
      if (response.ok) models = (await response.json()).models || [];
    } catch {}
    if (!el.isConnected || provider.value !== id) return;
    render(models, model.value);
    hint.textContent = !models.length ? "Model list unavailable. You can enter a custom model ID."
      : id === original && s.model ? "Running " + s.model : "";
    hint.hidden = !hint.textContent;
  }
  provider.addEventListener("change", () => { loadModels(); onChange(); });
  model.addEventListener("change", () => {
    custom.hidden = model.value !== ":custom";
    if (!custom.hidden) custom.focus();
    onChange();
  });
  custom.addEventListener("input", onChange);
  loadModels();
  function read() {
    const modelOverride = custom.hidden ? model.value : custom.value.trim();
    const invalid = !custom.hidden && (!modelOverride || modelOverride.startsWith("-") || modelOverride.length > 256);
    const changed = provider.value !== original || modelOverride !== initialModel;
    return { invalid, changed, patch: changed ? { provider: provider.value, modelOverride, theme: themeMode(appliedThemeId(s.id)) } : {} };
  }
  return { el, read };
}

export function openSessionSettings(sessionId, opts = {}) {
  if (overlay) close(true);
  const s = store.sessions.get(sessionId);
  if (!s) return;
  sid = sessionId;
  returnFocus = opts.returnFocus || document.activeElement;
  for (const stale of document.querySelectorAll(".ss-overlay")) stale.remove();   // a closing one still fading
  const caps = wakeCaps(s);
  const before = wakeSettingsOf(s);

  overlay = h("div", "tp-overlay ss-overlay");
  overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) close(); });
  const modal = h("div", "tp-modal ss-modal");
  modal.setAttribute("role", "dialog"); modal.setAttribute("aria-modal", "true"); modal.setAttribute("aria-labelledby", "ss-title");
  const head = h("div", "tp-head");
  const titleWrap = h("div", "tp-titlewrap");
  const title = h("div", "tp-title", "Session settings"); title.id = "ss-title";
  const subtitle = h("div", "tp-sub");
  subtitle.textContent = s.name || "this session";
  titleWrap.append(title, subtitle);
  const x = h("button", "tp-x"); x.type = "button"; x.setAttribute("aria-label", "Close");
  x.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';
  x.addEventListener("click", () => close());
  head.append(titleWrap, x);

  const body = h("div", "tp-body ss-body");
  const foot = h("div", "tp-foot");
  const status = h("div", "ss-status"); status.setAttribute("role", "status");
  const cancel = h("button", "tp-setdefault", "Cancel"); cancel.type = "button";
  const save = h("button", "tp-done", "Save"); save.type = "button";
  foot.append(status, h("div", "tp-spacer"), cancel, save);

  const sync = () => {
    const { value } = editor.read();
    const patch = wakePatch(before, value, caps);
    const { changed, invalid } = launch.read();
    save.textContent = changed && s.live ? "Save & Restart" : "Save";
    save.disabled = invalid || (!changed && !Object.keys(patch).length);
    status.textContent = ""; status.classList.remove("err");
  };
  const launch = launchSettings(s, sync);
  editor = buildWakeSettings(before, { caps, onChange: sync, idPrefix: "ss" });
  body.append(launch.el, editor.el);
  cancel.addEventListener("click", () => close());
  save.addEventListener("click", () => {
    const { value, error } = editor.read();
    if (error) { status.textContent = ""; return; }
    const selection = launch.read();
    if (selection.invalid) return;
    const patch = { ...wakePatch(before, value, caps), ...selection.patch };
    if (!Object.keys(patch).length) { close(); return; }
    if (!store.connected) { status.textContent = "Offline — reconnect to save."; status.classList.add("err"); return; }
    updateSession(sid, patch);
    close();
  });

  modal.append(head, body, foot);
  overlay.appendChild(modal);
  document.body.appendChild(overlay);
  document.body.classList.add("cd-modal-open");
  document.addEventListener("keydown", onKey, true);
  offs.push(store.on("session:remove", (id) => { if (id === sid) close(); }));
  sync();
  requestAnimationFrame(() => { if (overlay) { overlay.classList.add("show"); editor.focus(); } });
}

function onKey(e) {
  if (e.key !== "Escape" || !overlay) return;
  if (document.querySelector(".pl-overlay")) return;   // the prompt library opened on top owns Escape
  e.preventDefault(); e.stopPropagation(); close();
}

function close(immediate) {
  if (!overlay) return;
  document.removeEventListener("keydown", onKey, true);
  for (const off of offs) { try { off(); } catch {} }
  offs = [];
  if (editor) editor.dispose();
  const ov = overlay, back = returnFocus;
  overlay = null; editor = null; sid = null; returnFocus = null;
  document.body.classList.remove("cd-modal-open");
  ov.classList.remove("show");
  if (immediate) ov.remove(); else setTimeout(() => ov.remove(), 180);
  if (back && back.isConnected && typeof back.focus === "function") back.focus();
}

export function __isOpenForTest() { return !!overlay; }
