// Haunted Homelab web UI. Plain DOM, no build step. All text goes through textContent.

// Same formatters as @haunted/kernel's format.ts, so the panel shows what the ghost says.
const formatPercent = (x) => `${x.toFixed(1)}%`;
function formatBytes(bytes) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let v = Math.abs(bytes);
  let u = 0;
  while (v >= 1024 && u < units.length - 1) { v /= 1024; u++; }
  if (Number(v.toFixed(1)) >= 1024 && u < units.length - 1) { v /= 1024; u++; }
  return `${bytes < 0 ? "-" : ""}${v.toFixed(1)} ${units[u]}`;
}

const $ = (id) => document.getElementById(id);
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (v !== false && v !== undefined) el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined) el.append(c instanceof Node ? c : String(c));
  return el;
}

const state = {
  frame: undefined,
  alerts: new Map(),
  proposals: new Map(),
  info: {},
  containers: [],
  history: [],
  seen: new Set(),
  dismissed: new Set(),
};

// ---------------------------------------------------------------------------
// Voice: one clip at a time. OpenRouter TTS when configured, browser speech otherwise.
// ---------------------------------------------------------------------------

const voice = { on: false, queue: [], playing: false };

$("voice").addEventListener("click", () => {
  voice.on = !voice.on;
  $("voice").setAttribute("aria-pressed", String(voice.on));
  $("voice").textContent = voice.on ? "Silence the ghost" : "Wake the ghost";
  if (!voice.on) { voice.queue = []; speechSynthesis?.cancel(); }
  else enqueueSpeech({ id: null, text: "I am awake. I am watching." });
});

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
    const audio = new Audio(url);
    await new Promise((resolve, reject) => { audio.onended = resolve; audio.onerror = reject; audio.play().catch(reject); });
  } finally {
    URL.revokeObjectURL(url);
  }
}

function speakLocally(text) {
  return new Promise((resolve) => {
    if (!("speechSynthesis" in window)) return resolve();
    const u = new SpeechSynthesisUtterance(text);
    u.pitch = 0.3;
    u.rate = 0.85;
    u.onend = resolve;
    u.onerror = resolve;
    speechSynthesis.speak(u);
  });
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function severityBySubject() {
  const rank = { warning: 1, critical: 2 };
  const marks = new Map();
  for (const a of state.alerts.values()) {
    if (a.status !== "active") continue;
    const cur = marks.get(a.subjectId);
    if (!cur || rank[a.severity] > rank[cur]) marks.set(a.subjectId, a.severity);
  }
  return marks;
}

function renderStatus() {
  const frame = state.frame;
  if (!frame) return;
  const marks = severityBySubject();
  const gauges = [];
  for (const s of frame.subjects) {
    if (s.kind === "host") {
      gauges.push(gauge("Host CPU", s.metrics.cpu, marks.get(s.id)));
      gauges.push(gauge("Host memory", s.metrics.memory, marks.get(s.id)));
    } else if (s.kind === "filesystem") {
      gauges.push(gauge(s.label ?? s.id, s.metrics.used, marks.get(s.id)));
    }
  }
  $("host").replaceChildren(...gauges);

  const rows = frame.subjects
    .filter((s) => s.kind === "container")
    .map((s) => {
      const mark = marks.get(s.id);
      return h("tr", {},
        h("td", {}, s.id, mark ? h("span", { class: `mark ${mark}`, title: mark, "aria-label": mark }) : null),
        h("td", {}, h("span", { class: `state ${s.state}` }, s.state)),
        h("td", {}, formatPercent(s.metrics.cpu)),
        h("td", {}, formatBytes(s.metrics.mem)),
      );
    });
  $("containers").replaceChildren(...rows);
}

function gauge(label, pct, severity) {
  const value = formatPercent(pct);
  return h("div", { class: `gauge ${severity ?? ""}` },
    h("span", {}, label),
    h("div", { class: "bar", role: "meter", "aria-label": label, "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": pct.toFixed(1) },
      h("div", { class: "fill", style: `width:${Math.min(100, pct).toFixed(1)}%` })),
    h("span", { class: "val" }, value),
  );
}

function proposalCard(id) {
  const p = state.proposals.get(id);
  if (!p) return null;
  const pending = p.status === "pending";
  const card = h("div", { class: "proposal", "data-proposal": p.id },
    h("p", {}, `Proposed: ${p.action} ${p.target}. ${p.reason}`),
    h("div", { class: "actions" },
      pending ? h("button", { class: "btn", type: "button", onclick: () => decide(p.id, "confirm") }, "Confirm") : null,
      pending ? h("button", { class: "btn subtle", type: "button", onclick: () => decide(p.id, "cancel") }, "Cancel") : null,
      h("span", { class: "status" }, pending ? `expires ${new Date(p.expiresAt).toLocaleTimeString()}` : p.status),
    ),
  );
  return card;
}

function refreshProposalCards() {
  for (const el of document.querySelectorAll("[data-proposal]")) {
    const fresh = proposalCard(el.getAttribute("data-proposal"));
    if (fresh) el.replaceWith(fresh);
  }
}

function renderAlerts() {
  const popups = [];
  for (const a of [...state.alerts.values()].reverse()) {
    if (state.dismissed.has(a.id)) continue;
    if (a.status === "resolved" && Date.now() - a.resolvedAt > 10_000) continue;
    const resolved = a.status === "resolved";
    popups.push(h("article", { class: `popup ${resolved ? "resolved" : a.severity}`, role: "alert" },
      h("header", {},
        h("span", {}, `${resolved ? "lifted" : a.severity} · ${a.subjectLabel} · ${a.measured}`),
        h("button", { class: "x", type: "button", "aria-label": "Dismiss", onclick: () => { state.dismissed.add(a.id); renderAlerts(); } }, "×")),
      h("p", {}, resolved ? a.recoveryMessage : a.message),
      !resolved && a.proposalId ? proposalCard(a.proposalId) : null,
    ));
    if (popups.length >= 4) break;
  }
  $("alerts").replaceChildren(...popups);
}

const KIND_LABEL = { reply: "ghost", alert: "haunting", recovery: "lifted", action: "ritual", verification: "after the ritual" };

function addMessage(m) {
  if (state.seen.has(m.id)) return;
  state.seen.add(m.id);
  if (m.proposal) state.proposals.set(m.proposal.id, m.proposal);
  const showCard = m.proposal && m.kind === "reply" && m.proposal.status === "pending";
  $("log").append(h("li", { class: `msg ghost ${m.kind}` },
    h("span", { class: "meta" }, `${KIND_LABEL[m.kind] ?? m.kind} · ${new Date(m.at).toLocaleTimeString()}`),
    m.text,
    showCard ? proposalCard(m.proposal.id) : null,
  ));
  if (m.kind === "reply") pushHistory("ghost", m.text);
  scrollLog();
  enqueueSpeech(m);
}

function addUser(text) {
  $("log").append(h("li", { class: "msg user" }, text));
  pushHistory("user", text);
  scrollLog();
}

function pushHistory(role, text) {
  state.history.push({ role, text });
  state.history = state.history.slice(-10);
}

function scrollLog() {
  const log = $("log");
  log.scrollTop = log.scrollHeight;
}

function renderIncidents(incidents, active) {
  const type = $("incident-type");
  if (type.options.length === 0) {
    for (const i of incidents) type.append(h("option", { value: i }, i.replaceAll("_", " ")));
  }
  renderTargets();
  $("incident-status").textContent = active.length ? `Active: ${active.join(", ").replaceAll("_", " ")}` : "No incidents staged.";
}

function renderTargets() {
  const target = $("incident-target");
  const current = target.value;
  const names = [...target.options].map((o) => o.value).join();
  if (names === state.containers.join()) return;
  target.replaceChildren(...state.containers.map((c) => h("option", { value: c, selected: c === current }, c)));
  updateTargetEnabled();
}

function updateTargetEnabled() {
  const needs = ["memory_leak", "container_crash", "restart_loop"].includes($("incident-type").value);
  $("incident-target").disabled = !needs;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function api(path, init = {}) {
  const res = await fetch(path, { ...init, headers: { "Content-Type": "application/json", ...(init.headers ?? {}) } });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body };
}

async function decide(id, verb) {
  for (const b of document.querySelectorAll(`[data-proposal="${CSS.escape(id)}"] button`)) b.disabled = true;
  const { body } = await api(`/api/proposals/${encodeURIComponent(id)}/${verb}`, { method: "POST", body: "{}" });
  if (body.proposal) state.proposals.set(body.proposal.id, body.proposal);
  if (body.message) addMessage(body.message);
  if (body.reason) $("log").append(h("li", { class: "msg ghost" }, `The proposal could not be ${verb}ed: ${body.reason.replaceAll("_", " ")}.`));
  refreshProposalCards();
  renderAlerts();
}

$("ask").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("question");
  const question = input.value.trim();
  if (!question) return;
  input.value = "";
  const history = state.history.slice();
  addUser(question);
  input.disabled = true;
  try {
    const { ok, body } = await api("/api/ask", { method: "POST", body: JSON.stringify({ question, history }) });
    if (ok) addMessage(body);
    else $("log").append(h("li", { class: "msg ghost" }, body.error ?? "The ghost is silent."));
  } finally {
    input.disabled = false;
    input.focus();
  }
});

$("incident-type").addEventListener("change", updateTargetEnabled);
$("incident").addEventListener("submit", async (e) => {
  e.preventDefault();
  const type = $("incident-type").value;
  const target = $("incident-target").disabled ? undefined : $("incident-target").value;
  const { ok, body } = await api("/api/incidents", { method: "POST", body: JSON.stringify({ type, target }) });
  $("incident-status").textContent = ok ? `Active: ${body.activeIncidents.join(", ").replaceAll("_", " ")}` : body.error;
});
$("clear").addEventListener("click", async () => {
  await api("/api/incidents", { method: "DELETE" });
  $("incident-status").textContent = "No incidents staged.";
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function boot() {
  const { body } = await api("/api/state");
  state.info = body.info;
  state.frame = body.frame;
  state.containers = body.containers;
  for (const p of body.proposals) state.proposals.set(p.id, p);
  for (const a of body.alerts) state.alerts.set(a.id, a);
  for (const m of body.messages) state.seen.add(m.id);
  $("mode").textContent = body.info.llmModel ? `LLM ${body.info.llmModel}` : "template ghost (no API key)";
  $("rules").textContent = `Rules: ${body.rules.map((r) => `${r.id} (${r.description})`).join(" · ")}`;
  $("privacy").textContent = body.info.llmModel
    ? `Metrics, container names, log excerpts, and your questions go to OpenRouter (${body.info.llmModel}). Only ghost-written text is spoken${body.info.speechModel ? ` (${body.info.speechModel})` : ""}.`
    : "No AI provider configured: the ghost speaks only deterministic templates built from the facts. Voice uses your browser.";
  renderStatus();
  renderAlerts();
  renderIncidents(body.incidents, body.activeIncidents);

  const events = new EventSource("/api/events");
  events.onopen = () => $("mode").classList.remove("offline");
  events.onerror = () => { $("mode").classList.add("offline"); };
  events.onmessage = (ev) => {
    const e = JSON.parse(ev.data);
    switch (e.type) {
      case "frame":
        state.frame = e.frame;
        state.containers = e.frame.subjects.filter((s) => s.kind === "container" && s.id !== "unknown-process-x13").map((s) => s.id);
        renderStatus();
        renderTargets();
        break;
      case "alert.raised":
        state.alerts.set(e.alert.id, e.alert);
        if (e.proposal) state.proposals.set(e.proposal.id, e.proposal);
        renderAlerts();
        renderStatus();
        break;
      case "alert.resolved":
        state.alerts.set(e.alert.id, e.alert);
        renderAlerts();
        renderStatus();
        setTimeout(renderAlerts, 10_500);
        break;
      case "proposal.updated":
        state.proposals.set(e.proposal.id, e.proposal);
        refreshProposalCards();
        break;
      case "message":
        addMessage(e.message);
        break;
    }
  };
}

boot().catch(() => { $("mode").textContent = "the ghost cannot be reached"; });
