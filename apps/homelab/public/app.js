// Haunted Homelab web UI. Plain DOM, no build step. All dynamic text goes through textContent.

// ---------------------------------------------------------------------------
// Formatting: same rules as @haunted/kernel's format.ts, so the panel shows what the ghost says.
// ---------------------------------------------------------------------------

const formatPercent = (x) => `${x.toFixed(1)}%`;
function formatBytes(bytes) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let v = Math.abs(bytes);
  let u = 0;
  while (v >= 1024 && u < units.length - 1) { v /= 1024; u++; }
  if (Number(v.toFixed(1)) >= 1024 && u < units.length - 1) { v /= 1024; u++; }
  return `${bytes < 0 ? "-" : ""}${v.toFixed(1)} ${units[u]}`;
}
function ago(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s} s ago`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
}
function countdown(ms) {
  const s = Math.max(0, Math.ceil((ms - Date.now()) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")} left`;
}
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

const $ = (id) => document.getElementById(id);
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v === undefined || v === null) continue;
    if (k === "class") el.className = v;
    else if (k === "dataset") Object.assign(el.dataset, v);
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}
function svg(tag, attrs = {}, ...children) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  el.append(...children);
  return el;
}

function toast(text, kind = "") {
  const t = h("div", { class: `toast ${kind}`, role: kind === "err" ? "alert" : "status" }, text);
  $("toasts").append(t);
  setTimeout(() => t.classList.add("out"), 3800);
  setTimeout(() => t.remove(), 4300);
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const ROGUE = "unknown-process-x13";
const INCIDENTS = {
  cpu_spike: { title: "CPU spike", detail: "Host CPU over 96% and a rogue container appears", target: false },
  memory_leak: { title: "Memory leak", detail: "A container's memory grows every poll", target: true },
  disk_full: { title: "Disk full", detail: "The root filesystem jumps to 97%", target: false },
  container_crash: { title: "Container crash", detail: "A container exits with errors in its log", target: true },
  restart_loop: { title: "Restart loop", detail: "A container keeps failing to start", target: true },
};

const state = {
  info: {},
  rules: [],
  frame: undefined,
  frameAt: 0,
  history: new Map(),
  alerts: new Map(),
  proposals: new Map(),
  chat: [],
  seen: new Set(),
  pendingIncident: null,
  busy: false,
};

const HISTORY_POINTS = 40;
const STORAGE_KEY = "haunted-homelab.chat";

function ruleText(ruleId) {
  return state.rules.find((r) => r.id === ruleId)?.description ?? ruleId.replaceAll("_", " ");
}
function activeAlerts() {
  const rank = { critical: 2, warning: 1 };
  return [...state.alerts.values()]
    .filter((a) => a.status === "active")
    .sort((a, b) => rank[b.severity] - rank[a.severity] || b.detectedAt - a.detectedAt);
}
function severityBySubject() {
  const marks = new Map();
  for (const a of activeAlerts()) if (!marks.has(a.subjectId)) marks.set(a.subjectId, a.severity);
  return marks;
}
function containers() {
  return (state.frame?.subjects ?? []).filter((s) => s.kind === "container");
}

// ---------------------------------------------------------------------------
// Voice: one clip at a time. OpenRouter speech when configured, the browser's voice otherwise.
// ---------------------------------------------------------------------------

const voice = { on: false, queue: [], playing: false, audio: null };

function setVoice(on, greet = true) {
  voice.on = on;
  $("voice").setAttribute("aria-pressed", String(on));
  $("voice-label").textContent = on ? "Voice on" : "Voice off";
  if (!on) {
    voice.queue = [];
    voice.audio?.pause();
    if ("speechSynthesis" in window) speechSynthesis.cancel();
  } else if (greet) {
    enqueueSpeech({ id: null, text: "I am awake. I am watching your machine." });
  }
}
$("voice").addEventListener("click", () => setVoice(!voice.on));

function enqueueSpeech(message) {
  if (!voice.on) return;
  voice.queue.push(message);
  if (!voice.playing) void playNext();
}

async function playNext() {
  const next = voice.queue.shift();
  if (!next) { voice.playing = false; return; }
  voice.playing = true;
  try {
    if (state.info.speechModel && next.id) await playServerClip(next.id);
    else await speakLocally(next.text);
  } catch {
    await speakLocally(next.text).catch(() => {});
  }
  void playNext();
}

async function playServerClip(id) {
  const res = await fetch(`/api/speech/${encodeURIComponent(id)}`);
  if (!res.ok) throw new Error(`speech ${res.status}`);
  const url = URL.createObjectURL(await res.blob());
  try {
    voice.audio = new Audio(url);
    await new Promise((resolve, reject) => {
      voice.audio.onended = resolve;
      voice.audio.onpause = resolve;
      voice.audio.onerror = reject;
      voice.audio.play().catch(reject);
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

function speakLocally(text) {
  return new Promise((resolve) => {
    if (!("speechSynthesis" in window)) return resolve();
    const u = new SpeechSynthesisUtterance(text);
    u.pitch = 0.4;
    u.rate = 0.88;
    u.onend = resolve;
    u.onerror = resolve;
    speechSynthesis.speak(u);
  });
}

// ---------------------------------------------------------------------------
// Header and summary
// ---------------------------------------------------------------------------

function setConnection(kind) {
  const el = $("conn");
  el.dataset.state = kind;
  el.querySelector(".conn-text").textContent = kind === "live" ? "Live" : kind === "lost" ? "Reconnecting…" : "Connecting";
}

function renderSummary() {
  const alerts = activeAlerts();
  const pending = [...state.proposals.values()].filter((p) => p.status === "pending").length;
  const running = containers().filter((c) => c.state === "running").length;
  const total = containers().length;
  const el = $("summary");

  if (alerts.length === 0) {
    el.dataset.level = "ok";
    $("summary-title").textContent = "All spirits rest";
    $("summary-detail").textContent = state.frame
      ? `${running} of ${total} containers running. Nothing needs you right now.`
      : "Waiting for the first reading…";
  } else {
    el.dataset.level = alerts.some((a) => a.severity === "critical") ? "critical" : "warning";
    const names = [...new Set(alerts.map((a) => a.subjectLabel))];
    $("summary-title").textContent = `${alerts.length === 1 ? "1 haunting" : `${alerts.length} hauntings`}: ${names.slice(0, 3).join(", ")}${names.length > 3 ? "…" : ""}`;
    $("summary-detail").textContent = pending
      ? `${pending === 1 ? "1 proposed fix waits" : `${pending} proposed fixes wait`} for your confirmation in Hauntings.`
      : "No action is proposed. Ask the ghost what it sees.";
  }
  document.title = alerts.length ? `(${alerts.length}) Haunted Homelab` : "Haunted Homelab";
}

function renderSubtitle() {
  const n = containers().filter((c) => c.id !== ROGUE).length;
  const every = state.info.pollIntervalMs ? `every ${Math.round(state.info.pollIntervalMs / 1000)} s` : "";
  $("subtitle").textContent = `Watching the host, 2 filesystems, and ${n} containers ${every}`.trim();
}

// ---------------------------------------------------------------------------
// The machine
// ---------------------------------------------------------------------------

function recordHistory(frame) {
  const push = (key, v) => {
    const arr = state.history.get(key) ?? [];
    arr.push(v);
    if (arr.length > HISTORY_POINTS) arr.shift();
    state.history.set(key, arr);
  };
  for (const s of frame.subjects) {
    if (s.kind === "host") { push("host.cpu", s.metrics.cpu); push("host.memory", s.metrics.memory); }
    if (s.kind === "filesystem") push(`${s.id}.used`, s.metrics.used);
  }
}

function renderMachine() {
  const frame = state.frame;
  if (!frame) return;
  const marks = severityBySubject();
  const t = state.info.thresholds ?? {};
  const gauges = [];
  for (const s of frame.subjects) {
    if (s.kind === "host") {
      gauges.push(gauge("Host CPU", s.metrics.cpu, t.cpuPercent, "host.cpu", marks.get(s.id)));
      gauges.push(gauge("Host memory", s.metrics.memory, t.memoryPercent, "host.memory", marks.get(s.id)));
    } else if (s.kind === "filesystem") {
      gauges.push(gauge(`Disk ${s.id.replace(/^fs:/, "")}`, s.metrics.used, t.diskPercent, `${s.id}.used`, marks.get(s.id)));
    }
  }
  $("gauges").replaceChildren(...gauges);

  const rows = containers().map((c) => {
    const mark = marks.get(c.id);
    const up = c.state === "running" && c.metrics;
    const cpu = up ? c.metrics.cpu : 0;
    return h("tr", { class: mark ? `is-${mark}` : "" },
      h("td", {}, h("span", { class: "cname" }, c.id, c.id === ROGUE ? h("small", {}, "not one of yours") : null)),
      h("td", {}, h("span", { class: `state ${c.state}` }, c.state)),
      h("td", { class: "num" }, up
        ? h("span", { class: "cpu-cell" }, h("span", { class: `minibar ${cpu > (t.cpuPercent ?? 90) ? "hot" : ""}` }, h("span", { style: `width:${Math.min(100, cpu).toFixed(0)}%` })), formatPercent(cpu))
        : h("span", { class: "muted" }, "—")),
      h("td", { class: "num mono" }, up ? formatBytes(c.metrics.mem) : h("span", { class: "muted" }, "—")),
      h("td", { class: "num" }, h("button", {
        class: "btn btn-quiet btn-sm ask-row", type: "button", "aria-label": `Ask the ghost about ${c.id}`,
        onclick: () => ask(`Is ${c.id} okay?`),
      }, "Ask")),
    );
  });
  $("containers").replaceChildren(...rows);
  renderUpdated();
}

function gauge(label, pct, limit, key, severity) {
  const values = state.history.get(key) ?? [pct];
  const n = Math.max(values.length - 1, 1);
  const pts = values.map((v, i) => `${((i / n) * 100).toFixed(2)},${(34 - (Math.min(100, v) / 100) * 32).toFixed(2)}`);
  if (values.length === 1) pts.unshift(`0,${(34 - (Math.min(100, pct) / 100) * 32).toFixed(2)}`);
  const line = `M${pts.join(" L")}`;
  const limitY = limit ? (34 - (limit / 100) * 32).toFixed(2) : null;
  return h("div", { class: `gauge ${severity ?? ""}`, role: "group", "aria-label": `${label} ${formatPercent(pct)}` },
    h("div", { class: "gauge-top" }, h("span", { class: "gauge-label" }, label), h("span", { class: "gauge-value" }, formatPercent(pct))),
    svg("svg", { viewBox: "0 0 100 34", preserveAspectRatio: "none", "aria-hidden": "true" },
      svg("path", { class: "area", d: `${line} L100,34 L0,34 Z` }),
      ...(limitY ? [svg("line", { class: "limit", x1: "0", x2: "100", y1: limitY, y2: limitY })] : []),
      svg("path", { class: "spark", d: line }),
    ),
    h("div", { class: "gauge-foot" }, h("span", {}, "last few minutes"), limit ? h("span", {}, `alert above ${limit}%`) : null),
  );
}

function renderUpdated() {
  $("updated").textContent = state.frameAt ? `Updated ${ago(state.frameAt)}` : "";
}

// ---------------------------------------------------------------------------
// Hauntings
// ---------------------------------------------------------------------------

function renderHauntings() {
  const alerts = activeAlerts();
  $("haunt-count").textContent = alerts.length ? `${alerts.length} active` : "";
  const list = $("active-alerts");
  if (alerts.length === 0) {
    list.replaceChildren(h("li", { class: "empty" },
      h("img", { src: "/ghost.svg", alt: "" }),
      h("strong", {}, "No hauntings"),
      h("span", {}, "The ghost will appear here, with evidence and a proposed fix, when something breaks."),
    ));
  } else {
    list.replaceChildren(...alerts.map(alertCard));
  }

  const lifted = [...state.alerts.values()].filter((a) => a.status === "resolved").sort((a, b) => b.resolvedAt - a.resolvedAt).slice(0, 8);
  $("lifted").hidden = lifted.length === 0;
  $("lifted-count").textContent = `(${lifted.length})`;
  $("lifted-list").replaceChildren(...lifted.map((a) => h("li", {},
    h("span", {}, `${a.subjectLabel}: ${ruleText(a.ruleId).toLowerCase()}`),
    h("time", { dataset: { ago: a.resolvedAt } }, ago(a.resolvedAt)),
  )));
}

function alertCard(a) {
  const p = a.proposalId ? state.proposals.get(a.proposalId) : undefined;
  return h("li", { class: `alert ${a.severity}`, id: `alert-${a.id}`, tabindex: "-1" },
    h("div", { class: "alert-head" },
      h("span", { class: "sev" }, a.severity),
      h("span", { class: "alert-subject" }, a.subjectLabel),
      h("time", { class: "alert-time", dataset: { ago: a.detectedAt } }, ago(a.detectedAt)),
    ),
    h("p", { class: "alert-rule" }, ruleText(a.ruleId)),
    h("p", { class: "alert-msg" }, a.message),
    h("div", { class: "evidence", "aria-label": "Evidence" }, a.evidence.map((e) => h("span", {}, `${e.label}: `, h("b", {}, e.value)))),
    p ? proposalBlock(p) : null,
  );
}

function proposalBlock(p) {
  const pending = p.status === "pending";
  const label = { confirmed: "✓ Confirmed and carried out", cancelled: "Cancelled", expired: "Expired without action" }[p.status];
  return h("div", { class: `proposal ${pending ? "" : "done"}`, dataset: { proposal: p.id } },
    h("p", { class: "proposal-title" }, "Proposed fix: ", h("code", {}, `${p.action} ${p.target}`)),
    h("p", { class: "proposal-reason" }, p.reason),
    pending
      ? h("div", { class: "proposal-actions" },
          h("button", { class: "btn btn-primary btn-sm", type: "button", onclick: (e) => decide(p.id, "confirm", e.currentTarget) }, "Confirm"),
          h("button", { class: "btn btn-quiet btn-sm", type: "button", onclick: (e) => decide(p.id, "cancel", e.currentTarget) }, "Dismiss"),
          h("span", { class: "hint", dataset: { expires: p.expiresAt } }, countdown(p.expiresAt)),
        )
      : h("p", { class: `proposal-status ${p.status}` }, label),
  );
}

function refreshProposals() {
  for (const el of document.querySelectorAll("[data-proposal]")) {
    const p = state.proposals.get(el.dataset.proposal);
    if (p) el.replaceWith(proposalBlock(p));
  }
  renderSummary();
}

function focusAlert(alertId) {
  const card = $(`alert-${alertId}`);
  if (!card) return toast("That haunting has already lifted.");
  card.scrollIntoView({ behavior: "smooth", block: "center" });
  card.classList.remove("flash");
  void card.offsetWidth;
  card.classList.add("flash");
  card.focus({ preventScroll: true });
}

async function decide(id, verb, button) {
  const block = button.closest("[data-proposal]");
  for (const b of block.querySelectorAll("button")) b.disabled = true;
  if (verb === "confirm") button.textContent = "Running…";
  const { ok, body } = await api(`/api/proposals/${encodeURIComponent(id)}/${verb}`, { method: "POST", body: "{}" });
  if (body.proposal) state.proposals.set(body.proposal.id, body.proposal);
  if (body.message) addGhostMessage(body.message);
  if (ok) toast(verb === "confirm" ? (body.message?.text ?? "Done.") : "Proposal dismissed.", verb === "confirm" ? "ok" : "");
  else toast(`Could not ${verb}: ${String(body.reason ?? body.error ?? "unknown error").replaceAll("_", " ")}.`, "err");
  refreshProposals();
}

// ---------------------------------------------------------------------------
// Chat
// ---------------------------------------------------------------------------

const KIND_META = { reply: "Ghost", action: "Ritual", verification: "After the ritual" };

function renderChatEntry(entry) {
  if (entry.role === "user") return h("li", { class: "bubble user" }, entry.text);
  if (entry.role === "error") return h("li", { class: "bubble ghost error", role: "alert" }, entry.text);
  const m = entry.message;
  if (m.kind === "alert") {
    const a = state.alerts.get(m.alertId);
    const sev = a?.severity === "warning" ? "warn-ev" : "alert-ev";
    return h("li", { class: `event ${sev}` },
      `${a ? `Haunting on ${a.subjectLabel} (${a.measured})` : "New haunting"} · ${clock(m.at)} · `,
      h("button", { type: "button", onclick: () => focusAlert(m.alertId) }, "View"));
  }
  if (m.kind === "recovery") {
    const a = state.alerts.get(m.alertId);
    return h("li", { class: "event ok-ev" }, `${a ? `Haunting on ${a.subjectLabel} lifted` : "A haunting lifted"} · ${clock(m.at)}`);
  }
  const p = m.proposal ? state.proposals.get(m.proposal.id) ?? m.proposal : undefined;
  let extra = null;
  if (p && m.kind === "reply") {
    if (p.source === "chat") extra = proposalBlock(p);
    else {
      const alert = [...state.alerts.values()].find((a) => a.proposalId === p.id && a.status === "active");
      extra = alert ? h("p", { class: "hint" }, `A fix (${p.action} ${p.target}) waits in Hauntings. `, h("button", { class: "chip", type: "button", onclick: () => focusAlert(alert.id) }, "Review it")) : null;
    }
  }
  return h("li", { class: "bubble ghost" },
    h("span", { class: "meta" }, h("img", { src: "/ghost.svg", alt: "" }), `${KIND_META[m.kind] ?? "Ghost"} · ${clock(m.at)}`),
    m.text,
    extra,
  );
}

function renderChat() {
  const log = $("log");
  if (state.chat.length === 0) {
    log.replaceChildren(h("li", { class: "empty chat-empty" },
      h("img", { src: "/ghost.svg", alt: "" }),
      h("strong", {}, "Ask me what haunts the machine"),
      h("span", {}, "I answer only from live readings and logs. Every number I speak is checked against them."),
    ));
  } else {
    log.replaceChildren(...state.chat.map(renderChatEntry));
  }
  if (state.busy) log.append(h("li", { class: "bubble ghost", "aria-label": "The ghost is thinking" }, h("span", { class: "typing" }, h("i"), h("i"), h("i"))));
  log.scrollTop = log.scrollHeight;
  renderSuggestions();
}

function pushChat(entry) {
  state.chat.push(entry);
  if (state.chat.length > 80) state.chat.shift();
  saveChat();
  renderChat();
}

function addGhostMessage(m) {
  if (state.seen.has(m.id)) return;
  state.seen.add(m.id);
  if (m.proposal) state.proposals.set(m.proposal.id, m.proposal);
  pushChat({ role: "ghost", message: m });
  enqueueSpeech(m);
}

function renderSuggestions() {
  const qs = [];
  for (const a of activeAlerts()) {
    const name = a.subjectId.startsWith("fs:") ? "the disk" : a.subjectId === "host" ? "the host" : a.subjectId;
    qs.push(a.subjectId.startsWith("fs:") || a.subjectId === "host" ? `What is wrong with ${name}?` : `Summarize the ${name} logs`);
  }
  qs.push("What haunts the machine?", "Is plex okay?", "Which container uses the most memory?");
  const unique = [...new Set(qs)].slice(0, 3);
  $("suggestions").replaceChildren(...unique.map((q) => h("button", { class: "chip", type: "button", onclick: () => ask(q) }, q)));
  $("suggestions").hidden = state.busy;
}

function chatHistory() {
  return state.chat
    .filter((e) => e.role === "user" || (e.role === "ghost" && e.message.kind === "reply"))
    .slice(-10)
    .map((e) => ({ role: e.role, text: e.role === "user" ? e.text : e.message.text }));
}

async function ask(question) {
  const q = question.trim();
  if (!q || state.busy) return;
  const history = chatHistory();
  pushChat({ role: "user", text: q });
  state.busy = true;
  $("ask-btn").disabled = true;
  renderChat();
  try {
    const { ok, body } = await api("/api/ask", { method: "POST", body: JSON.stringify({ question: q, history }) });
    state.busy = false;
    if (ok) addGhostMessage(body);
    else pushChat({ role: "error", text: body.error ?? "The ghost is silent. Try again." });
  } catch {
    state.busy = false;
    pushChat({ role: "error", text: "The ghost cannot be reached. Check that the server is running." });
  } finally {
    state.busy = false;
    $("ask-btn").disabled = false;
    renderChat();
  }
}

$("ask").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = $("question");
  const q = input.value;
  input.value = "";
  void ask(q);
  input.focus();
});

$("clear-chat").addEventListener("click", () => {
  state.chat = [];
  saveChat();
  renderChat();
});

function saveChat() {
  try { sessionStorage.setItem(STORAGE_KEY, JSON.stringify(state.chat)); } catch { /* storage full or blocked */ }
}
function loadChat() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? "[]");
    if (Array.isArray(saved)) state.chat = saved;
  } catch { state.chat = []; }
  for (const e of state.chat) if (e.message) state.seen.add(e.message.id);
}

// ---------------------------------------------------------------------------
// Incidents
// ---------------------------------------------------------------------------

function renderIncidentGrid() {
  $("incident-grid").replaceChildren(...Object.entries(INCIDENTS).map(([type, meta]) =>
    h("button", {
      class: "incident", type: "button", "aria-pressed": String(state.pendingIncident === type),
      onclick: () => pickIncident(type),
    }, h("strong", {}, meta.title), h("span", {}, meta.detail))));
  const pending = state.pendingIncident && INCIDENTS[state.pendingIncident].target;
  $("target-row").hidden = !pending;
  if (pending) {
    $("target-hint").textContent = `${INCIDENTS[state.pendingIncident].title}: pick a container.`;
    const names = containers().filter((c) => c.id !== ROGUE).map((c) => c.id);
    $("target-chips").replaceChildren(...names.map((n) => h("button", { class: "chip", type: "button", onclick: () => stage(state.pendingIncident, n) }, n)));
  }
}

function pickIncident(type) {
  if (!INCIDENTS[type].target) return void stage(type);
  state.pendingIncident = state.pendingIncident === type ? null : type;
  renderIncidentGrid();
}

async function stage(type, target) {
  const { ok, body } = await api("/api/incidents", { method: "POST", body: JSON.stringify({ type, target }) });
  state.pendingIncident = null;
  renderIncidentGrid();
  if (ok) {
    renderActiveIncidents(body.activeIncidents);
    toast(`Summoned: ${INCIDENTS[type].title.toLowerCase()}${target ? ` on ${target}` : ""}.`);
  } else toast(body.error ?? "Could not stage the incident.", "err");
}

function renderActiveIncidents(list) {
  const pretty = list.map((i) => {
    const [type, target] = i.split(":");
    return `${INCIDENTS[type]?.title ?? type}${target ? ` (${target})` : ""}`;
  });
  $("incident-active").textContent = pretty.length ? `Active: ${pretty.join(", ")}` : "No incidents staged.";
  $("incident-count").hidden = pretty.length === 0;
  $("incident-count").textContent = String(pretty.length);
}

$("clear").addEventListener("click", async () => {
  const { body } = await api("/api/incidents", { method: "DELETE" });
  renderActiveIncidents(body.activeIncidents ?? []);
  toast("The machine is calm again.", "ok");
});

// ---------------------------------------------------------------------------
// Footer
// ---------------------------------------------------------------------------

function renderFooter() {
  $("rules").replaceChildren(h("span", { class: "hint" }, "Watching for:"),
    ...state.rules.map((r) => h("span", { class: `rule ${r.severity}`, title: r.id }, r.description)));
  const { llmModel, speechModel } = state.info;
  $("privacy").textContent = llmModel
    ? `Readings, container names, log excerpts, and your questions are sent to OpenRouter (${llmModel}). Only text the ghost wrote is spoken${speechModel ? ` (${speechModel})` : " (browser voice)"}.`
    : "No AI key is configured, so the ghost answers with templates built from live readings. Nothing leaves this machine. Voice uses your browser.";
  const mode = $("mode");
  mode.textContent = llmModel ? llmModel.split("/").pop() : "offline ghost";
  mode.classList.toggle("ai", Boolean(llmModel));
  mode.title = llmModel ? `Replies by ${llmModel}` : "Set HAUNTED_OPENROUTER_API_KEY to give the ghost an LLM";
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

async function api(path, init = {}) {
  const res = await fetch(path, { ...init, headers: { "Content-Type": "application/json", ...(init.headers ?? {}) } });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body };
}

async function sync() {
  const { body } = await api("/api/state");
  state.info = body.info;
  state.rules = body.rules;
  if (body.frame) applyFrame(body.frame);
  state.alerts = new Map(body.alerts.map((a) => [a.id, a]));
  state.proposals = new Map(body.proposals.map((p) => [p.id, p]));
  for (const m of body.messages) state.seen.add(m.id);
  renderFooter();
  renderActiveIncidents(body.activeIncidents);
  renderAll();
}

function applyFrame(frame) {
  state.frame = frame;
  state.frameAt = Date.now();
  recordHistory(frame);
}

function renderAll() {
  renderSubtitle();
  renderSummary();
  renderMachine();
  renderHauntings();
  renderChat();
  renderIncidentGrid();
}

function connect() {
  const events = new EventSource("/api/events");
  let wasLost = false;
  events.onopen = () => {
    setConnection("live");
    if (wasLost) { wasLost = false; void sync(); }
  };
  events.onerror = () => { setConnection("lost"); wasLost = true; };
  events.onmessage = (ev) => {
    const e = JSON.parse(ev.data);
    switch (e.type) {
      case "frame":
        applyFrame(e.frame);
        renderMachine();
        renderSummary();
        renderSubtitle();
        if (state.pendingIncident) renderIncidentGrid();
        break;
      case "alert.raised":
        state.alerts.set(e.alert.id, e.alert);
        haunt(e.alert.severity);
        if (e.proposal) state.proposals.set(e.proposal.id, e.proposal);
        renderHauntings(); renderMachine(); renderSummary(); renderSuggestions();
        break;
      case "alert.resolved":
        state.alerts.set(e.alert.id, e.alert);
        renderHauntings(); renderMachine(); renderSummary(); renderSuggestions();
        break;
      case "proposal.updated":
        state.proposals.set(e.proposal.id, e.proposal);
        refreshProposals();
        break;
      case "message":
        addGhostMessage(e.message);
        break;
    }
  };
}

// ---------------------------------------------------------------------------
// Costume: the intro curtain and the apparition that crosses the screen on critical alerts
// ---------------------------------------------------------------------------

const INTRO_KEY = "haunted-homelab.entered";

function showIntro() {
  if (sessionStorage.getItem(INTRO_KEY)) return;
  const intro = $("intro");
  intro.hidden = false;
  $("enter-voice").focus();
  const enter = (withVoice) => {
    sessionStorage.setItem(INTRO_KEY, "1");
    intro.classList.add("leaving");
    setTimeout(() => { intro.hidden = true; intro.classList.remove("leaving"); }, 700);
    // The click is the user gesture browsers require before audio can play.
    if (withVoice) setVoice(true);
    $("question").focus({ preventScroll: true });
  };
  $("enter-voice").addEventListener("click", () => enter(true), { once: true });
  $("enter-silent").addEventListener("click", () => enter(false), { once: true });
  intro.addEventListener("keydown", (e) => { if (e.key === "Escape") enter(false); });
}

let lastApparition = 0;
function haunt(severity) {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  if (Date.now() - lastApparition < 4000) return;
  lastApparition = Date.now();
  document.body.classList.add("haunted");
  setTimeout(() => document.body.classList.remove("haunted"), 1100);
  if (severity !== "critical") return;
  const a = $("apparition");
  a.classList.remove("show");
  void a.offsetWidth;
  a.classList.add("show");
  setTimeout(() => a.classList.remove("show"), 2700);
}

// Ticking labels: "updated 3 s ago", proposal countdowns, alert ages.
setInterval(() => {
  renderUpdated();
  for (const el of document.querySelectorAll("[data-expires]")) el.textContent = countdown(Number(el.dataset.expires));
  for (const el of document.querySelectorAll("[data-ago]")) el.textContent = ago(Number(el.dataset.ago));
}, 1000);

loadChat();
showIntro();
sync()
  .then(connect)
  .catch(() => {
    setConnection("lost");
    $("summary-title").textContent = "The ghost cannot be reached";
    $("summary-detail").textContent = "Start the server with npm run homelab, then reload.";
  });
