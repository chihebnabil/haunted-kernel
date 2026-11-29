// Haunted Pipeline web UI. Plain DOM, no build step. All dynamic text goes through textContent.

// ---------------------------------------------------------------------------
// Formatting (mirrors the metric specs in src/haunting.ts)
// ---------------------------------------------------------------------------

const formatPercent = (x) => `${x.toFixed(1)}%`;
const secs = (x) => `${x.toFixed(0)} s`;
function ago(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s} s ago`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
}
const countdown = (ms) => {
  const s = Math.max(0, Math.ceil((ms - Date.now()) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")} left`;
};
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
function toast(text, kind = "") {
  const t = h("div", { class: `toast ${kind}`, role: kind === "err" ? "alert" : "status" }, text);
  $("toasts").append(t);
  setTimeout(() => t.classList.add("out"), 3800);
  setTimeout(() => t.remove(), 4300);
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const STAGES = ["build", "test", "deploy"];
const state = {
  info: {}, rules: [], incidents: {}, frame: undefined, view: undefined, frameAt: 0,
  alerts: new Map(), proposals: new Map(), chat: [], seen: new Set(),
  pendingIncident: null, busy: false, pipelines: [], runners: [],
};
const STORAGE_KEY = "haunted-pipeline.chat";

const subjects = (kind) => (state.frame?.subjects ?? []).filter((s) => s.kind === kind);
const ruleText = (id) => state.rules.find((r) => r.id === id)?.description ?? id.replaceAll("_", " ");
function activeAlerts() {
  const rank = { critical: 2, warning: 1 };
  return [...state.alerts.values()].filter((a) => a.status === "active").sort((a, b) => rank[b.severity] - rank[a.severity] || b.detectedAt - a.detectedAt);
}
function severityBySubject() {
  const marks = new Map();
  for (const a of activeAlerts()) if (!marks.has(a.subjectId)) marks.set(a.subjectId, a.severity);
  return marks;
}

// ---------------------------------------------------------------------------
// Voice
// ---------------------------------------------------------------------------

const voice = { on: false, queue: [], playing: false, audio: null };
function setVoice(on, greet = true) {
  voice.on = on;
  $("voice").setAttribute("aria-pressed", String(on));
  $("voice-label").textContent = on ? "Voice on" : "Voice off";
  if (!on) { voice.queue = []; voice.audio?.pause(); if ("speechSynthesis" in window) speechSynthesis.cancel(); }
  else if (greet) enqueueSpeech({ id: null, text: "The candles are lit. I am watching your builds." });
}
$("voice").addEventListener("click", () => setVoice(!voice.on));
function enqueueSpeech(m) { if (!voice.on) return; voice.queue.push(m); if (!voice.playing) void playNext(); }
async function playNext() {
  const next = voice.queue.shift();
  if (!next) { voice.playing = false; return; }
  voice.playing = true;
  try { if (state.info.speechModel && next.id) await playServerClip(next.id); else await speakLocally(next.text); }
  catch { await speakLocally(next.text).catch(() => {}); }
  void playNext();
}
async function playServerClip(id) {
  const res = await fetch(`/api/speech/${encodeURIComponent(id)}`);
  if (!res.ok) throw new Error(`speech ${res.status}`);
  const url = URL.createObjectURL(await res.blob());
  try {
    voice.audio = new Audio(url);
    await new Promise((resolve, reject) => { voice.audio.onended = resolve; voice.audio.onpause = resolve; voice.audio.onerror = reject; voice.audio.play().catch(reject); });
  } finally { URL.revokeObjectURL(url); }
}
function speakLocally(text) {
  return new Promise((resolve) => {
    if (!("speechSynthesis" in window)) return resolve();
    const u = new SpeechSynthesisUtterance(text);
    u.pitch = 0.5; u.rate = 0.9; u.onend = resolve; u.onerror = resolve;
    speechSynthesis.speak(u);
  });
}

// ---------------------------------------------------------------------------
// Header and summary
// ---------------------------------------------------------------------------

function setConnection(kind) {
  $("conn").dataset.state = kind;
  $("conn").querySelector(".conn-text").textContent = kind === "live" ? "Live" : kind === "lost" ? "Reconnecting…" : "Connecting";
}
function renderSummary() {
  const alerts = activeAlerts();
  const pending = [...state.proposals.values()].filter((p) => p.status === "pending").length;
  const pipes = subjects("pipeline");
  const passing = pipes.filter((p) => p.state === "passing").length;
  const el = $("summary");
  if (alerts.length === 0) {
    el.dataset.level = "ok";
    $("summary-title").textContent = "The builds rest";
    $("summary-detail").textContent = state.frame ? `${passing} of ${pipes.length} pipelines passing. No curses tonight.` : "Waiting for the first reading…";
  } else {
    el.dataset.level = alerts.some((a) => a.severity === "critical") ? "critical" : "warning";
    const names = [...new Set(alerts.map((a) => a.subjectLabel))];
    $("summary-title").textContent = `${alerts.length === 1 ? "1 curse" : `${alerts.length} curses`}: ${names.slice(0, 3).join(", ")}${names.length > 3 ? "…" : ""}`;
    const cast = alerts.some((a) => state.proposals.get(a.proposalId)?.status === "confirmed");
    $("summary-detail").textContent = pending
      ? `${pending === 1 ? "1 ritual waits" : `${pending} rituals wait`} for your confirmation under Active curses.`
      : cast
        ? "The ritual is cast. The ghost is watching to see if it holds."
        : "No ritual is proposed. Ask the ghost what it sees.";
  }
  document.title = alerts.length ? `(${alerts.length}) Haunted Pipeline` : "Haunted Pipeline";
}
function renderSubtitle() {
  $("subtitle").textContent = `${subjects("pipeline").length} pipelines · ${subjects("runner").length} runners · read every ${Math.round((state.info.pollIntervalMs ?? 1000) / 1000)} s`;
}

// ---------------------------------------------------------------------------
// Board
// ---------------------------------------------------------------------------

function renderLanes() {
  if (!state.frame || !state.view) return;
  const marks = severityBySubject();
  const views = new Map(state.view.pipelines.map((p) => [p.name, p]));
  const lanes = subjects("pipeline").map((s) => {
    const v = views.get(s.id);
    const run = v?.run;
    const mark = marks.get(s.id);
    const stageIdx = run ? STAGES.indexOf(run.stage) : -1;
    const stages = [];
    STAGES.forEach((st, i) => {
      let cls = "";
      if (run) {
        if (run.state === "passed") cls = "done";
        else if (run.state === "failed") cls = i < stageIdx ? "done" : i === stageIdx ? "fail" : "";
        else if (run.state === "queued") cls = i === 0 ? "queued" : "";
        else cls = i < stageIdx ? "done" : i === stageIdx ? "live" : "";
      }
      if (i > 0) stages.push(h("span", { class: `wire ${cls === "done" || cls === "live" || cls === "fail" ? "lit" : ""}`, "aria-hidden": "true" }));
      stages.push(h("span", { class: "stage" }, h("span", { class: `wick ${cls}`, title: `${st}: ${cls || "waiting"}` }), h("span", { class: "stage-name" }, st)));
    });
    const runLabel = run ? `#${run.id} ${run.state === "queued" ? "queued" : run.state === "running" ? `${run.stage}…` : run.state}` : "";
    return h("li", { class: `lane ${mark ? `is-${mark}` : ""}`, "aria-label": `${s.id}: ${s.state}` },
      h("div", {},
        h("div", { class: "lane-name" }, s.id),
        h("span", { class: `lane-status ${s.state}` }, s.state),
        run ? h("div", { class: "lane-commit", title: run.commit }, `${runLabel} · ${run.commit}`) : null),
      h("div", { class: "stages" }, stages),
      h("div", { class: "lane-side" },
        h("div", { class: "tombs", "aria-label": `Last ${v?.history.length ?? 0} runs` }, (v?.history ?? []).map((r) => h("i", { class: `tomb ${r}`, title: r === "retried" ? "passed on retry" : r }))),
        h("div", { class: "lane-meta" },
          v?.quarantined ? h("span", { class: "quarantine" }, "test quarantined") : null,
          h("span", {}, "pass ", h("b", {}, formatPercent(s.metrics.pass_rate))),
          h("span", {}, "build ", h("b", {}, secs(s.metrics.build_time))),
          h("button", { class: "btn btn-quiet btn-sm", type: "button", "aria-label": `Ask the ghost about ${s.id}`, onclick: () => ask(`How is ${s.id} doing?`) }, "Ask"))),
    );
  });
  $("lanes").replaceChildren(...lanes);
}

function renderRunners() {
  const marks = severityBySubject();
  const now = state.frame?.at ?? Date.now();
  $("runners").replaceChildren(...subjects("runner").map((r) => {
    const silent = Math.round((now - r.lastSeenAt) / 1000);
    return h("li", { class: `lantern ${r.state}`, "aria-label": `${r.id} ${r.state}` },
      h("span", { class: "lantern-top" }, h("span", { class: "lamp", "aria-hidden": "true" }), r.id),
      h("span", { class: "hint" }, r.state === "online" ? "heartbeat ok" : `silent ${silent} s${marks.has(r.id) ? " · cursed" : ""}`));
  }));
  const extra = Math.max(0, (state.view?.runnerPool ?? 3) - 3);
  $("runner-hint").textContent = extra ? `+${extra} summoned` : "";
}

function renderQueue() {
  const q = subjects("queue")[0];
  if (!q) return;
  const limit = state.info.thresholds?.queueWaitSeconds ?? 60;
  const max = Math.max(limit * 2, q.metrics.wait);
  const hot = q.metrics.wait > limit;
  const jobs = Math.round(q.metrics.jobs);
  $("queue-jobs").textContent = `${jobs} ${jobs === 1 ? "job" : "jobs"} waiting`;
  $("queue").replaceChildren(
    h("span", { class: `queue-value ${hot ? "hot" : ""}` }, secs(q.metrics.wait)),
    h("div", { class: `meter ${hot ? "hot" : ""}`, role: "meter", "aria-label": "Queue wait", "aria-valuenow": q.metrics.wait.toFixed(0), "aria-valuemin": "0", "aria-valuemax": String(max) },
      h("span", { style: `width:${Math.min(100, (q.metrics.wait / max) * 100).toFixed(1)}%` }),
      h("i", { class: "limit", style: `left:${((limit / max) * 100).toFixed(1)}%` })),
    h("div", { class: "queue-foot" }, h("span", {}, "wait before a runner picks a job up"), h("span", {}, `curse above ${limit} s`)),
  );
}

// ---------------------------------------------------------------------------
// Curses (alerts) and rituals (proposals)
// ---------------------------------------------------------------------------

function renderHauntings() {
  const alerts = activeAlerts();
  $("haunt-count").textContent = alerts.length ? `${alerts.length} active` : "";
  $("active-alerts").replaceChildren(...(alerts.length
    ? alerts.map(alertCard)
    : [h("li", { class: "empty" }, h("img", { src: "/ghost.svg", alt: "" }), h("strong", {}, "No curses"), h("span", {}, "When a build breaks, the ghost appears here with evidence and a proposed ritual."))]));
  const lifted = [...state.alerts.values()].filter((a) => a.status === "resolved").sort((a, b) => b.resolvedAt - a.resolvedAt).slice(0, 8);
  $("lifted").hidden = lifted.length === 0;
  $("lifted-count").textContent = `(${lifted.length})`;
  $("lifted-list").replaceChildren(...lifted.map((a) => h("li", {}, h("span", {}, `${a.subjectLabel}: ${ruleText(a.ruleId).toLowerCase()}`), h("time", { dataset: { ago: a.resolvedAt } }, ago(a.resolvedAt)))));
}

function alertCard(a) {
  const p = a.proposalId ? state.proposals.get(a.proposalId) : undefined;
  return h("li", { class: `alert ${a.severity}`, id: `alert-${a.id}`, tabindex: "-1" },
    h("div", { class: "alert-head" }, h("span", { class: "sev" }, a.severity), h("span", { class: "alert-subject" }, a.subjectLabel), h("time", { class: "alert-time", dataset: { ago: a.detectedAt } }, ago(a.detectedAt))),
    h("p", { class: "alert-rule" }, ruleText(a.ruleId)),
    h("p", { class: "alert-msg" }, a.message),
    h("div", { class: "evidence", "aria-label": "Evidence" }, a.evidence.map((e) => h("span", {}, `${e.label}: `, h("b", {}, e.value)))),
    p ? proposalBlock(p) : null);
}

function proposalBlock(p) {
  const pending = p.status === "pending";
  const label = { confirmed: "✓ Cast and carried out", cancelled: "Withdrawn", expired: "Expired without action" }[p.status];
  return h("div", { class: `proposal ${pending ? "" : "done"}`, dataset: { proposal: p.id } },
    h("p", { class: "proposal-title" }, "Proposed ritual: ", h("code", {}, `${p.action.replaceAll("_", " ")} ${p.target}`)),
    h("p", { class: "proposal-reason" }, p.reason),
    pending
      ? h("div", { class: "proposal-actions" },
          h("button", { class: "btn btn-primary btn-sm", type: "button", onclick: (e) => decide(p.id, "confirm", e.currentTarget) }, "Confirm"),
          h("button", { class: "btn btn-quiet btn-sm", type: "button", onclick: (e) => decide(p.id, "cancel", e.currentTarget) }, "Dismiss"),
          h("span", { class: "hint", dataset: { expires: p.expiresAt } }, countdown(p.expiresAt)))
      : h("p", { class: `proposal-status ${p.status}` }, label));
}

function refreshProposals() {
  for (const el of document.querySelectorAll("[data-proposal]")) {
    const p = state.proposals.get(el.dataset.proposal);
    if (p) el.replaceWith(proposalBlock(p));
  }
  renderSummary();
}

function focusAlert(id) {
  const card = $(`alert-${id}`);
  if (!card) return toast("That curse has already lifted.");
  card.scrollIntoView({ behavior: "smooth", block: "center" });
  card.classList.remove("flash"); void card.offsetWidth; card.classList.add("flash");
  card.focus({ preventScroll: true });
}

async function decide(id, verb, button) {
  const block = button.closest("[data-proposal]");
  for (const b of block.querySelectorAll("button")) b.disabled = true;
  if (verb === "confirm") button.textContent = "Casting…";
  const { ok, body } = await api(`/api/proposals/${encodeURIComponent(id)}/${verb}`, { method: "POST", body: "{}" });
  if (body.proposal) state.proposals.set(body.proposal.id, body.proposal);
  if (body.message) addGhostMessage(body.message);
  if (ok) toast(verb === "confirm" ? (body.message?.text ?? "Done.") : "Ritual dismissed.", verb === "confirm" ? "ok" : "");
  else toast(`Could not ${verb}: ${String(body.reason ?? body.error ?? "unknown error").replaceAll("_", " ")}.`, "err");
  refreshProposals();
}

// ---------------------------------------------------------------------------
// Séance (chat)
// ---------------------------------------------------------------------------

const KIND_META = { reply: "Ghost", action: "Ritual", verification: "After the ritual" };
function renderChatEntry(entry) {
  if (entry.role === "user") return h("li", { class: "bubble user" }, entry.text);
  if (entry.role === "error") return h("li", { class: "bubble ghost error", role: "alert" }, entry.text);
  const m = entry.message;
  const a = m.alertId ? state.alerts.get(m.alertId) : undefined;
  if (m.kind === "alert") {
    return h("li", { class: `event ${a?.severity === "warning" ? "warn-ev" : "alert-ev"}` },
      `${a ? `Curse on ${a.subjectLabel} (${a.measured})` : "New curse"} · ${clock(m.at)} · `,
      h("button", { type: "button", onclick: () => focusAlert(m.alertId) }, "View"));
  }
  if (m.kind === "recovery") return h("li", { class: "event ok-ev" }, `${a ? `Curse on ${a.subjectLabel} lifted` : "A curse lifted"} · ${clock(m.at)}`);
  const p = m.proposal ? (state.proposals.get(m.proposal.id) ?? m.proposal) : undefined;
  let extra = null;
  if (p && m.kind === "reply") {
    if (p.source === "chat") extra = proposalBlock(p);
    else {
      const alert = [...state.alerts.values()].find((x) => x.proposalId === p.id && x.status === "active");
      extra = alert ? h("p", { class: "hint" }, `A ritual (${p.action.replaceAll("_", " ")} ${p.target}) waits under Active curses. `, h("button", { class: "chip", type: "button", onclick: () => focusAlert(alert.id) }, "Review it")) : null;
    }
  }
  return h("li", { class: "bubble ghost" }, h("span", { class: "meta" }, h("img", { src: "/ghost.svg", alt: "" }), `${KIND_META[m.kind] ?? "Ghost"} · ${clock(m.at)}`), m.text, extra);
}

function renderChat() {
  const log = $("log");
  if (state.chat.length === 0) {
    log.replaceChildren(h("li", { class: "empty chat-empty" }, h("img", { src: "/ghost.svg", alt: "" }), h("strong", {}, "Ask what haunts your builds"),
      h("span", {}, "I answer only from live pipeline data and logs. Every number I speak is checked against them.")));
  } else log.replaceChildren(...state.chat.map(renderChatEntry));
  if (state.busy) log.append(h("li", { class: "bubble ghost", "aria-label": "The ghost is thinking" }, h("span", { class: "typing" }, h("i"), h("i"), h("i"))));
  log.scrollTop = log.scrollHeight;
  renderSuggestions();
}

function pushChat(entry) { state.chat.push(entry); if (state.chat.length > 80) state.chat.shift(); saveChat(); renderChat(); }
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
    if (a.ruleId === "pipeline_broken") qs.push(`Why is ${a.subjectId} failing?`);
    else if (a.ruleId === "flaky_tests") qs.push(`Which test is flaky in ${a.subjectId}?`);
    else if (a.ruleId === "runner_silent") qs.push(`What happened to ${a.subjectId}?`);
    else if (a.ruleId === "slow_build") qs.push(`Why is ${a.subjectId} slow?`);
    else qs.push("How long is the queue?");
  }
  qs.push("What haunts the builds?", "How is payments-api doing?", "Which pipeline is slowest?");
  $("suggestions").replaceChildren(...[...new Set(qs)].slice(0, 3).map((q) => h("button", { class: "chip", type: "button", onclick: () => ask(q) }, q)));
  $("suggestions").hidden = state.busy;
}

function chatHistory() {
  return state.chat.filter((e) => e.role === "user" || (e.role === "ghost" && e.message.kind === "reply")).slice(-10)
    .map((e) => ({ role: e.role, text: e.role === "user" ? e.text : e.message.text }));
}

async function ask(question) {
  const q = question.trim();
  if (!q || state.busy) return;
  const history = chatHistory();
  pushChat({ role: "user", text: q });
  state.busy = true; $("ask-btn").disabled = true; renderChat();
  try {
    const { ok, body } = await api("/api/ask", { method: "POST", body: JSON.stringify({ question: q, history }) });
    state.busy = false;
    if (ok) addGhostMessage(body); else pushChat({ role: "error", text: body.error ?? "The ghost is silent. Try again." });
  } catch {
    state.busy = false;
    pushChat({ role: "error", text: "The ghost cannot be reached. Check that the server is running." });
  } finally { state.busy = false; $("ask-btn").disabled = false; renderChat(); }
}

$("ask").addEventListener("submit", (e) => { e.preventDefault(); const i = $("question"); const q = i.value; i.value = ""; void ask(q); i.focus(); });
$("clear-chat").addEventListener("click", () => { state.chat = []; saveChat(); renderChat(); });
function saveChat() { try { sessionStorage.setItem(STORAGE_KEY, JSON.stringify(state.chat)); } catch { /* blocked */ } }
function loadChat() {
  try { const s = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? "[]"); if (Array.isArray(s)) state.chat = s; } catch { state.chat = []; }
  for (const e of state.chat) if (e.message) state.seen.add(e.message.id);
}

// ---------------------------------------------------------------------------
// Incidents
// ---------------------------------------------------------------------------

function renderIncidentGrid() {
  $("incident-grid").replaceChildren(...Object.entries(state.incidents).map(([type, meta]) =>
    h("button", { class: "incident", type: "button", "aria-pressed": String(state.pendingIncident === type), onclick: () => pickIncident(type) },
      h("strong", {}, meta.title), h("span", {}, meta.detail))));
  const meta = state.pendingIncident ? state.incidents[state.pendingIncident] : null;
  $("target-row").hidden = !meta?.target;
  if (meta?.target) {
    $("target-hint").textContent = `${meta.title}: pick a ${meta.target}.`;
    const names = meta.target === "runner" ? state.runners : state.pipelines;
    $("target-chips").replaceChildren(...names.map((n) => h("button", { class: "chip", type: "button", onclick: () => stage(state.pendingIncident, n) }, n)));
  }
}
function pickIncident(type) {
  if (!state.incidents[type].target) return void stage(type);
  state.pendingIncident = state.pendingIncident === type ? null : type;
  renderIncidentGrid();
}
async function stage(type, target) {
  const { ok, body } = await api("/api/incidents", { method: "POST", body: JSON.stringify({ type, target }) });
  state.pendingIncident = null;
  renderIncidentGrid();
  if (ok) { renderActiveIncidents(body.activeIncidents); toast(`Curse cast: ${state.incidents[type].title.toLowerCase()}${target ? ` on ${target}` : ""}.`); }
  else toast(body.error ?? "Could not cast the curse.", "err");
}
function renderActiveIncidents(list) {
  const pretty = list.map((i) => { const [t, target] = i.split(":"); return `${state.incidents[t]?.title ?? t}${target ? ` (${target})` : ""}`; });
  $("incident-active").textContent = pretty.length ? `Active: ${pretty.join(", ")}` : "No curses cast.";
  $("incident-count").hidden = pretty.length === 0;
  $("incident-count").textContent = String(pretty.length);
}
$("clear").addEventListener("click", async () => {
  const { body } = await api("/api/incidents", { method: "DELETE" });
  renderActiveIncidents(body.activeIncidents ?? []);
  toast("Every curse is lifted.", "ok");
});

// ---------------------------------------------------------------------------
// Footer, intro, and the curse effect
// ---------------------------------------------------------------------------

function renderFooter() {
  $("rules").replaceChildren(h("span", { class: "hint" }, "Watching for:"), ...state.rules.map((r) => h("span", { class: `rule ${r.severity}`, title: r.id }, r.description)));
  const { llmModel, speechModel } = state.info;
  $("privacy").textContent = llmModel
    ? `Pipeline data, log excerpts, and your questions are sent to OpenRouter (${llmModel}). Only text the ghost wrote is spoken${speechModel ? ` (${speechModel})` : " (browser voice)"}.`
    : "No AI key is configured, so the ghost answers with templates built from live data. Nothing leaves this machine. Voice uses your browser.";
  $("mode").textContent = llmModel ? llmModel.split("/").pop() : "offline ghost";
  $("mode").classList.toggle("ai", Boolean(llmModel));
}

const INTRO_KEY = "haunted-pipeline.entered";
function showIntro() {
  if (sessionStorage.getItem(INTRO_KEY)) return;
  const intro = $("intro");
  intro.hidden = false;
  $("enter-voice").focus();
  const enter = (withVoice) => {
    sessionStorage.setItem(INTRO_KEY, "1");
    intro.classList.add("leaving");
    setTimeout(() => { intro.hidden = true; intro.classList.remove("leaving"); }, 700);
    if (withVoice) setVoice(true); // The click is the gesture browsers need before audio can play.
    $("question").focus({ preventScroll: true });
  };
  $("enter-voice").addEventListener("click", () => enter(true), { once: true });
  $("enter-silent").addEventListener("click", () => enter(false), { once: true });
  intro.addEventListener("keydown", (e) => { if (e.key === "Escape") enter(false); });
}

let lastCurse = 0;
function curse(severity) {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches || Date.now() - lastCurse < 4000) return;
  lastCurse = Date.now();
  const f = $("flash"); f.classList.remove("show"); void f.offsetWidth; f.classList.add("show");
  if (severity !== "critical") return;
  const a = $("apparition"); a.classList.remove("show"); void a.offsetWidth; a.classList.add("show");
  setTimeout(() => a.classList.remove("show"), 2700);
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

async function api(path, init = {}) {
  const res = await fetch(path, { ...init, headers: { "Content-Type": "application/json", ...(init.headers ?? {}) } });
  return { ok: res.ok, status: res.status, body: await res.json().catch(() => ({})) };
}

function renderBoard() { renderLanes(); renderRunners(); renderQueue(); renderSummary(); renderSubtitle(); }

async function sync() {
  const { body } = await api("/api/state");
  Object.assign(state, { info: body.info, rules: body.rules, incidents: body.incidents, view: body.view, pipelines: body.pipelines, runners: body.runners });
  if (body.frame) { state.frame = body.frame; state.frameAt = Date.now(); }
  state.alerts = new Map(body.alerts.map((a) => [a.id, a]));
  state.proposals = new Map(body.proposals.map((p) => [p.id, p]));
  for (const m of body.messages) state.seen.add(m.id);
  renderFooter(); renderActiveIncidents(body.activeIncidents); renderBoard(); renderHauntings(); renderChat(); renderIncidentGrid();
}

function connect() {
  const events = new EventSource("/api/events");
  let wasLost = false;
  events.onopen = () => { setConnection("live"); if (wasLost) { wasLost = false; void sync(); } };
  events.onerror = () => { setConnection("lost"); wasLost = true; };
  events.onmessage = (ev) => {
    const e = JSON.parse(ev.data);
    switch (e.type) {
      case "frame": state.frame = e.frame; state.view = e.view; state.frameAt = Date.now(); renderBoard(); break;
      case "alert.raised":
        state.alerts.set(e.alert.id, e.alert);
        if (e.proposal) state.proposals.set(e.proposal.id, e.proposal);
        curse(e.alert.severity);
        renderHauntings(); renderBoard(); renderSuggestions(); break;
      case "alert.resolved": state.alerts.set(e.alert.id, e.alert); renderHauntings(); renderBoard(); renderSuggestions(); break;
      case "proposal.updated": state.proposals.set(e.proposal.id, e.proposal); refreshProposals(); break;
      case "message": addGhostMessage(e.message); break;
    }
  };
}

setInterval(() => {
  for (const el of document.querySelectorAll("[data-expires]")) el.textContent = countdown(Number(el.dataset.expires));
  for (const el of document.querySelectorAll("[data-ago]")) el.textContent = ago(Number(el.dataset.ago));
}, 1000);

loadChat();
showIntro();
sync().then(connect).catch(() => {
  setConnection("lost");
  $("summary-title").textContent = "The ghost cannot be reached";
  $("summary-detail").textContent = "Start the server with npm run pipeline, then reload.";
});
