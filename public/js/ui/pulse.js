// Project Pulse — a project's running feed of short posts from its agents, newest first. It opens as a tab like
// any document (one per project: opening it again selects it), and fills the pane when no session is selected.
// GET /api/pulse?projectId=ID[&before=entryId] → {entries:[{id,at,agent,tag,message}], hasMore}; the engine
// broadcasts {type:"pulse.updated", projectId} on a new post.
import { store } from "../store.js";
import { h } from "../util.js";
import { inlineMd } from "./content-renderers.js";
import { openWorkspaceTab, syncWorkspaces } from "./content-dock.js";

export const PULSE_ICON = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h4l3 8 4-16 3 8h4"/></svg>';
const OWNER = "pulse", HOUR = 3600000;
const MAX_ENTRIES = 500;   // what the engine keeps per project; a feed left open all week holds no more
const feeds = new Map();   // root element -> { projectId, refresh, paintTimes, dispose }

const titleOf = (p) => "Pulse · " + (p.name || "Project");
const projectById = (id) => store.projects.find((p) => p.id === id) || null;

// The clock while it is recent enough to place against your own day, then whole hours, then whole days at any age
// (never the app's weeks and months: "35 days ago").
export function pulseTime(at) {
  const age = Date.now() - at, days = age >= 24 * HOUR;
  if (age >= 3 * HOUR) { const n = Math.floor(age / (days ? 24 * HOUR : HOUR)); return n + (days ? " day" : " hour") + (n === 1 ? "" : "s") + " ago"; }
  const d = new Date(at);
  return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
}

export function openPulse(projectId) {
  const project = projectById(projectId); if (!project) return false;
  return openWorkspaceTab(OWNER, { id: projectId, title: titleOf(project), icon: PULSE_ICON,
    build: () => buildFeed(projectId), dispose: (root) => { feeds.get(root)?.dispose(); feeds.delete(root); } });
}

export function initPulse() {
  store.on("pulse:updated", (projectId) => { for (const f of feeds.values()) if (f.projectId === projectId) f.refresh(); });
  store.on("connection", (on) => { if (on) for (const f of feeds.values()) f.refresh(); });   // posts missed while away
  store.on("config", () => syncWorkspaces(OWNER, (id) => { const p = projectById(id); return p ? titleOf(p) : null; }));
  const tick = setInterval(() => { for (const f of feeds.values()) f.paintTimes(); }, 30000);
  if (tick && tick.unref) tick.unref();
}

async function fetchPage(projectId, before) {
  const r = await fetch("/api/pulse?projectId=" + encodeURIComponent(projectId) + (before == null ? "" : "&before=" + encodeURIComponent(before)), { cache: "no-store" });
  if (r.ok === false) throw new Error(r.status === 404 ? "Restart CliDeck to finish updating, then try again." : "The engine answered HTTP " + r.status + ".");
  const page = await r.json();
  return { entries: Array.isArray(page.entries) ? page.entries : [], hasMore: page.hasMore === true };
}

function buildFeed(projectId) {
  const root = h("div", "pulse"); root.tabIndex = 0;
  root.setAttribute("role", "region"); root.setAttribute("aria-label", "Project Pulse");
  const list = h("ol", "pulse-list"), foot = h("div", "pulse-foot"), state = h("div", "pulse-state pulse-loading", "Loading…");
  list.hidden = foot.hidden = true;
  root.append(list, foot, state);

  let entries = [], hasMore = false, loaded = false, busy = false, again = false;
  const rows = new Map();   // entry id -> { row, time }
  const open = () => feeds.has(root);

  const older = h("button", "pulse-btn"); older.type = "button"; older.addEventListener("click", () => loadOlder());
  const footNote = h("span", "pulse-foot-note"); footNote.setAttribute("role", "status");
  foot.append(footNote, older);
  // Reaching the end loads the next page by itself; the button is the way in without it, and after a failure.
  const watch = typeof IntersectionObserver === "function"
    ? new IntersectionObserver((seen) => { if (seen.some((s) => s.isIntersecting)) loadOlder(); }, { root, rootMargin: "400px" }) : null;

  function rowFor(entry) {
    const row = h("li", "pulse-row"), time = h("time", "pulse-time"), agent = h("span", "pulse-agent"), tag = h("span", "pulse-tag"), message = h("div", "pulse-message");
    time.textContent = pulseTime(entry.at);
    const d = new Date(entry.at);
    if (!Number.isNaN(d.getTime())) { time.setAttribute("datetime", d.toISOString()); time.title = d.toLocaleString(undefined, { dateStyle: "full", timeStyle: "short" }); }
    agent.textContent = agent.title = entry.agent || "";
    if (entry.tag) { const chip = h("span", "pulse-chip"); chip.textContent = chip.title = entry.tag; tag.append(chip); }
    message.innerHTML = inlineMd(String(entry.message == null ? "" : entry.message).trim().replace(/!\[/g, "["));   // images stay links: a feed is text
    row.append(time, agent, tag, message);
    rows.set(entry.id, { row, time });
    return row;
  }
  function paint(error) {
    const blank = !entries.length;
    list.hidden = blank; state.hidden = !blank;
    state.className = "pulse-state";
    if (blank && error) {
      const retry = h("button", "pulse-btn"); retry.type = "button"; retry.textContent = "Try again"; retry.addEventListener("click", () => refresh());
      const title = h("strong"); title.textContent = "Couldn’t load Pulse";
      const why = h("p"); why.textContent = error.message || "";
      state.replaceChildren(title, why, retry); state.setAttribute("role", "alert");
    } else if (blank) {
      const title = h("strong"); title.textContent = "No posts yet";
      const why = h("p"); why.textContent = "Short updates from this project’s agents will appear here.";
      state.replaceChildren(h("span", "pulse-state-ic", PULSE_ICON), title, why); state.removeAttribute("role");
    }
    paintFoot(null);
  }
  function paintFoot(error) {
    foot.hidden = !hasMore || !entries.length;
    older.disabled = busy; older.textContent = error ? "Try again" : busy ? "Loading…" : "Show older";
    footNote.textContent = error ? "Couldn’t load older posts." : "";
    // Observing afresh reports the current position, so a page too short to fill the pane pulls in the next one.
    if (watch) { watch.unobserve(foot); if (!foot.hidden && !busy && !error) watch.observe(foot); }
  }

  // The newest page. It either meets what is on screen, and only the posts above that join, or it doesn't — the
  // first load, more missed posts than one page holds, a cleared feed — and it replaces the lot.
  async function refresh() {
    if (busy) { again = true; return; }
    busy = true;
    let error = null;
    try {
      const page = await fetchPage(projectId);
      if (!open()) return;
      const meet = entries.length ? page.entries.findIndex((e) => e.id === entries[0].id) : -1;
      if (meet < 0) {
        entries = page.entries; hasMore = page.hasMore; rows.clear();
        list.replaceChildren(...entries.map(rowFor));
        root.scrollTop = 0;
      } else if (meet > 0) {
        const fresh = page.entries.slice(0, meet), from = root.scrollTop, height = root.scrollHeight;
        entries = [...fresh, ...entries];
        for (const e of fresh.slice().reverse()) { const row = rowFor(e); row.classList.add("fresh"); list.insertBefore(row, list.firstChild); }
        if (from > 0) root.scrollTop = from + root.scrollHeight - height;   // reading further down: the page does not move
        for (const e of entries.splice(MAX_ENTRIES)) { rows.get(e.id)?.row.remove(); rows.delete(e.id); }
      }
      loaded = true;
    } catch (e) { error = e; }
    finally { busy = false; }
    if (!open()) return;
    // A failed refresh never takes away posts already on screen; the next post or reconnect tries again.
    if (!loaded || !error) paint(error);
    if (again) { again = false; refresh(); }
  }
  async function loadOlder() {
    if (busy || !hasMore || !entries.length) return;
    busy = true; paintFoot(null);
    let error = null;
    try {
      const page = await fetchPage(projectId, entries[entries.length - 1].id);
      if (!open()) return;
      const next = page.entries.filter((e) => !rows.has(e.id)).slice(0, MAX_ENTRIES - entries.length);
      hasMore = page.hasMore && next.length > 0 && entries.length + next.length < MAX_ENTRIES;
      entries = [...entries, ...next];
      list.append(...next.map(rowFor));
    } catch (e) { error = e; }
    finally { busy = false; }
    if (!open()) return;
    paintFoot(error);
    if (again) { again = false; refresh(); }
  }
  function paintTimes() {
    for (const e of entries) { const r = rows.get(e.id), text = pulseTime(e.at); if (r && r.time.textContent !== text) r.time.textContent = text; }
  }

  feeds.set(root, { projectId, refresh, paintTimes, dispose: () => watch && watch.disconnect() });
  refresh();
  return root;
}
