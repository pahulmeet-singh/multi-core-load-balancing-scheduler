/**
 * app.js — UI + Replay Engine
 *
 * NO scheduling logic. All data comes from the C scheduler via /api/run.
 *
 * After getting results, we REPLAY the simulation tick-by-tick:
 * - Core cards update to show what was running at each tick
 * - Tick counter increments
 * - Algorithm pills flash when their event fires
 * - Gantt cursor sweeps across
 */

/* ── Constants ──────────────────────────────────── */
const CORE_COLORS = ["#4fc3f7", "#69f0ae", "#ffb74d", "#ce93d8"];
const CORE_COUNT  = 4;

/* ── Demo workloads ─────────────────────────────── */
const DEMOS = [
  {
    name: "Balanced Mix",
    meta: "varied burst & priority",
    procs: [
      { name:"Alpha",   burst:12, priority:3, arrive:0 },
      { name:"Beta",    burst:8,  priority:1, arrive:0 },
      { name:"Gamma",   burst:20, priority:5, arrive:1 },
      { name:"Delta",   burst:6,  priority:2, arrive:2 },
      { name:"Epsilon", burst:15, priority:4, arrive:3 },
      { name:"Zeta",    burst:10, priority:3, arrive:4 },
      { name:"Eta",     burst:7,  priority:1, arrive:5 },
      { name:"Theta",   burst:18, priority:6, arrive:6 },
    ],
  },
  {
    name: "Starvation Test",
    meta: "aging prevents low-pri starvation",
    procs: [
      { name:"HighA", burst:10, priority:1, arrive:0 },
      { name:"HighB", burst:10, priority:1, arrive:2 },
      { name:"HighC", burst:10, priority:1, arrive:4 },
      { name:"HighD", burst:10, priority:1, arrive:6 },
      { name:"LowX",  burst:12, priority:9, arrive:0 },
    ],
  },
  {
    name: "Work Steal Demo",
    meta: "idle cores pull from busy ones",
    procs: [
      { name:"Heavy1", burst:25, priority:4, arrive:0 },
      { name:"Heavy2", burst:20, priority:4, arrive:0 },
      { name:"Heavy3", burst:18, priority:4, arrive:0 },
      { name:"Heavy4", burst:15, priority:4, arrive:0 },
      { name:"Light",  burst:5,  priority:2, arrive:0 },
    ],
  },
  {
    name: "Burst Extremes",
    meta: "tiny vs huge jobs",
    procs: [
      { name:"Tiny1",  burst:2,  priority:3, arrive:0 },
      { name:"Tiny2",  burst:3,  priority:3, arrive:0 },
      { name:"Huge1",  burst:35, priority:5, arrive:0 },
      { name:"Huge2",  burst:30, priority:5, arrive:2 },
      { name:"Medium", burst:12, priority:2, arrive:3 },
    ],
  },
  {
    name: "Wave Arrivals",
    meta: "processes trickle in over time",
    procs: [
      { name:"W1", burst:8,  priority:2, arrive:0  },
      { name:"W2", burst:10, priority:3, arrive:8  },
      { name:"W3", burst:6,  priority:1, arrive:16 },
      { name:"W4", burst:12, priority:4, arrive:24 },
      { name:"W5", burst:9,  priority:2, arrive:32 },
    ],
  },
  {
    name: "All Same Priority",
    meta: "pure round-robin, no bias",
    procs: [
      { name:"P1", burst:8,  priority:3, arrive:0 },
      { name:"P2", burst:12, priority:3, arrive:0 },
      { name:"P3", burst:6,  priority:3, arrive:0 },
      { name:"P4", burst:10, priority:3, arrive:0 },
      { name:"P5", burst:9,  priority:3, arrive:0 },
      { name:"P6", burst:7,  priority:3, arrive:0 },
    ],
  },
];

/* ── App state ──────────────────────────────────── */
let queue       = [];
let activeDemo  = null;
let lastData    = null;    // full JSON from C scheduler

// Replay state
let replayTimer   = null;
let replayTick    = 0;
let replayPaused  = false;
let replaySpeed   = 120;   // ms per tick
let tickState     = [];    // tickState[t] = { cores: [{running,queue},...], events:[] }
let logFilter     = "all";

/* ═══════════════════════════════════════════════════
   INIT
   ═══════════════════════════════════════════════════ */
window.addEventListener("DOMContentLoaded", () => {
  buildCoreCards();
  buildDemoList();
  bindAll();
  loadDemo(0);
  renderQueue();
});

/* ═══════════════════════════════════════════════════
   CORE CARDS — built once, updated during replay
   ═══════════════════════════════════════════════════ */
function buildCoreCards() {
  const grid = document.getElementById("coresGrid");
  grid.innerHTML = Array.from({length: CORE_COUNT}, (_, i) => {
    const c = CORE_COLORS[i];
    return `
      <div class="core-card" id="core-${i}" style="--cc:${c}">
        <div class="cc-stripe"></div>
        <div class="cc-head">
          <span class="cc-id">CORE ${i}</span>
          <span class="cc-util" id="cu-${i}">0%</span>
        </div>
        <div class="cc-bar-track">
          <div class="cc-bar-fill" id="cb-${i}" style="width:0%"></div>
        </div>
        <div class="cc-body" id="cbody-${i}">
          <div class="cc-idle">— idle —</div>
        </div>
      </div>`;
  }).join("");
}

function updateCoreCard(cid, running, queuePids, utilPct, procMap, qLeft) {
  const card = document.getElementById(`core-${cid}`);
  const body = document.getElementById(`cbody-${cid}`);
  const c    = CORE_COLORS[cid];
  const isActive = running !== null && running !== undefined && running >= 0;

  card.classList.toggle("is-active", isActive);
  document.getElementById(`cu-${cid}`).textContent = utilPct.toFixed(0) + "%";
  document.getElementById(`cb-${cid}`).style.width = utilPct.toFixed(1) + "%";

  let html = "";
  if (isActive && procMap[running]) {
    const p    = procMap[running];
    const qPct = qLeft !== undefined ? Math.round((qLeft / 4) * 100) : 100;
    html += `
      <div class="cc-proc">
        <div class="cc-proc-top">
          <div class="cc-proc-dot"></div>
          <div class="cc-proc-name">${esc(p.name)}</div>
          <div class="cc-proc-rem">rem ${p.remAtTick !== undefined ? p.remAtTick : "?"}</div>
        </div>
        <div class="cc-q-track">
          <div class="cc-q-fill" style="width:${qPct}%;background:${c}"></div>
        </div>
      </div>`;
  } else {
    html += `<div class="cc-idle">— idle —</div>`;
  }

  const waitingPids = (queuePids || []).filter(pid => pid !== running);
  html += `<div class="cc-queue-label">QUEUE (${waitingPids.length})</div>`;
  html += `<div class="cc-chips">`;
  if (waitingPids.length === 0) {
    html += `<span style="font-size:9px;color:var(--t3);font-style:italic">empty</span>`;
  } else {
    waitingPids.slice(0, 6).forEach(pid => {
      if (procMap[pid])
        html += `<span class="cc-chip">${esc(procMap[pid].name)}</span>`;
    });
    if (waitingPids.length > 6)
      html += `<span class="cc-chip">+${waitingPids.length - 6}</span>`;
  }
  html += `</div>`;
  body.innerHTML = html;
}

function resetCoreCards() {
  for (let i = 0; i < CORE_COUNT; i++) {
    document.getElementById(`core-${i}`).classList.remove("is-active");
    document.getElementById(`cu-${i}`).textContent = "0%";
    document.getElementById(`cb-${i}`).style.width = "0%";
    document.getElementById(`cbody-${i}`).innerHTML = `<div class="cc-idle">— idle —</div>`;
  }
}

/* ═══════════════════════════════════════════════════
   DEMO LIST
   ═══════════════════════════════════════════════════ */
function buildDemoList() {
  document.getElementById("demoList").innerHTML = DEMOS.map((d, i) => `
    <div class="demo-item" id="di-${i}" onclick="loadDemo(${i})">
      <div class="demo-dot"></div>
      <div class="demo-text">
        <div class="demo-name">${esc(d.name)}</div>
        <div class="demo-meta">${esc(d.meta)}</div>
      </div>
      <div class="demo-n">${d.procs.length}p</div>
    </div>`).join("");
}

function loadDemo(idx) {
  activeDemo = idx;
  queue = DEMOS[idx].procs.map(p => ({...p}));
  document.querySelectorAll(".demo-item").forEach((el, i) =>
    el.classList.toggle("active", i === idx));
  renderQueue();
}

/* ═══════════════════════════════════════════════════
   QUEUE UI
   ═══════════════════════════════════════════════════ */
function renderQueue() {
  const el = document.getElementById("queueList");
  document.getElementById("qcount").textContent = queue.length;
  if (!queue.length) {
    el.innerHTML = `<div class="q-empty">Queue is empty.</div>`;
    return;
  }
  el.innerHTML = queue.map((p, i) => `
    <div class="q-item">
      <span class="q-item-name">${esc(p.name)}</span>
      <span class="q-item-meta">b${p.burst} p${p.priority} @${p.arrive}</span>
      <button class="q-item-del" onclick="removeFromQueue(${i})">×</button>
    </div>`).join("");
}

function removeFromQueue(i) {
  queue.splice(i, 1);
  activeDemo = null;
  document.querySelectorAll(".demo-item").forEach(el => el.classList.remove("active"));
  renderQueue();
}

/* ═══════════════════════════════════════════════════
   BIND ALL CONTROLS
   ═══════════════════════════════════════════════════ */
function bindAll() {
  document.getElementById("btnAdd").addEventListener("click", addProcess);
  document.getElementById("btnClear").addEventListener("click", () => {
    queue = [];
    activeDemo = null;
    document.querySelectorAll(".demo-item").forEach(el => el.classList.remove("active"));
    renderQueue();
  });
  document.getElementById("btnRun").addEventListener("click", runScheduler);

  // Replay controls
  document.getElementById("btnReplay").addEventListener("click", startReplay);
  document.getElementById("btnPause").addEventListener("click",  pauseReplay);
  document.getElementById("btnResume").addEventListener("click", resumeReplay);
  document.getElementById("speedSlider").addEventListener("input", e => {
    replaySpeed = +e.target.value;
    document.getElementById("speedLabel").textContent = replaySpeed + "ms";
    if (!replayPaused && replayTimer) { stopReplayTimer(); startReplayTimer(); }
  });

  // Tabs
  document.querySelectorAll(".tab").forEach(btn =>
    btn.addEventListener("click", () => switchTab(btn.dataset.panel)));

  // Log filter
  document.querySelectorAll(".lf").forEach(btn =>
    btn.addEventListener("click", () => {
      document.querySelectorAll(".lf").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      logFilter = btn.dataset.t;
      if (lastData) renderLog(lastData.events);
    }));
}

function addProcess() {
  const name     = document.getElementById("fName").value.trim()      || "Proc";
  const burst    = +document.getElementById("fBurst").value    || 8;
  const priority = +document.getElementById("fPriority").value || 5;
  const arrive   = +document.getElementById("fArrive").value   || 0;
  queue.push({
    name:     name.replace(/\s+/g,"_").slice(0,10),
    burst:    Math.max(1, Math.min(99, burst)),
    priority: Math.max(1, Math.min(10, priority)),
    arrive:   Math.max(0, Math.min(99, arrive)),
  });
  activeDemo = null;
  document.querySelectorAll(".demo-item").forEach(el => el.classList.remove("active"));
  renderQueue();
}

function switchTab(panel) {
  document.querySelectorAll(".tab").forEach(b =>
    b.classList.toggle("active", b.dataset.panel === panel));
  document.querySelectorAll(".tab-panel").forEach(p =>
    p.classList.toggle("hidden", p.id !== `panel-${panel}`));
}

/* ═══════════════════════════════════════════════════
   RUN SCHEDULER — the only network call
   ═══════════════════════════════════════════════════ */
async function runScheduler() {
  if (!queue.length) { alert("Add some processes first."); return; }

  stopReplayTimer();
  const btn = document.getElementById("btnRun");
  btn.disabled = true;
  document.getElementById("phaseLabel").textContent = "RUNNING C SCHEDULER…";

  try {
    const res  = await fetch("/api/run", {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body:    JSON.stringify({ processes: queue }),
    });
    const data = await res.json();
    if (!res.ok || data.error) { alert("Error: " + (data.error || "unknown")); return; }

    lastData = data;
    buildTickState(data);
    showResults(data);
    startReplay();
  } catch {
    alert("Cannot reach server.\n\nStart it with: node backend/server.js");
  } finally {
    btn.disabled = false;
  }
}

/* ═══════════════════════════════════════════════════
   BUILD TICK STATE
   Reconstruct per-tick core state from gantt + events.
   This is what powers the replay.
   ═══════════════════════════════════════════════════ */
function buildTickState(data) {
  const T = data.stats.totalTicks;
  tickState = Array.from({length: T + 1}, () => ({
    cores: Array.from({length: CORE_COUNT}, () => ({ running: -1, queue: [] })),
    events: [],
    dispatches: 0, steals: 0, migrations: 0, ageBoosts: 0,
  }));

  // Map pid → process info
  const procMap = {};
  data.processes.forEach(p => { procMap[p.id] = p; });

  // Fill running from gantt runs
  data.gantt.forEach(run => {
    for (let t = run.start; t < run.end && t <= T; t++) {
      tickState[t].cores[run.core].running = run.pid;
    }
  });

  // Fill queue from events — track cumulative queue per core
  // simpler: per-tick queue = processes whose arrive<=t and whose run hasn't started yet or was interrupted
  // Best approach: scan events in order, maintain per-core queues across ticks
  const coreQueues = Array.from({length: CORE_COUNT}, () => new Set());
  const coreRunning = Array.from({length: CORE_COUNT}, () => -1);

  // Build sorted event list
  const evts = [...data.events].sort((a, b) => a.tick - b.tick || 0);

  let ei = 0;
  for (let t = 1; t <= T; t++) {
    // apply events at tick t
    while (ei < evts.length && evts[ei].tick === t) {
      const e = evts[ei];
      if (e.type === "arrive")   coreQueues[e.core] && coreQueues[e.core].add(e.pid);
      if (e.type === "dispatch") {
        if (coreQueues[e.core]) coreQueues[e.core].delete(e.pid);
        coreRunning[e.core] = e.pid;
      }
      if (e.type === "preempt") {
        if (coreQueues[e.core]) coreQueues[e.core].add(e.pid);
        coreRunning[e.core] = -1;
      }
      if (e.type === "steal" || e.type === "migrate") {
        // find source core and remove
        for (let c = 0; c < CORE_COUNT; c++) {
          if (coreQueues[c] && coreQueues[c].has(e.pid) && c !== e.core) {
            coreQueues[c].delete(e.pid);
          }
        }
        if (coreQueues[e.core]) coreQueues[e.core].add(e.pid);
      }
      if (e.type === "done") {
        coreRunning[e.core] = -1;
        if (coreQueues[e.core]) coreQueues[e.core].delete(e.pid);
      }
      ei++;
    }
    // record queue state at this tick
    for (let c = 0; c < CORE_COUNT; c++) {
      if (coreQueues[c])
        tickState[t].cores[c].queue = [...coreQueues[c]];
    }
  }

  // Attach events to ticks for algo firing
  data.events.forEach(e => {
    const t = Math.min(e.tick, T);
    if (t >= 1) {
      tickState[t].events.push(e);
      if (e.type === "dispatch") tickState[t].dispatches++;
      if (e.type === "steal")    tickState[t].steals++;
      if (e.type === "migrate")  tickState[t].migrations++;
      if (e.type === "age")      tickState[t].ageBoosts++;
    }
  });
}

/* ═══════════════════════════════════════════════════
   REPLAY ENGINE
   ═══════════════════════════════════════════════════ */
function startReplay() {
  stopReplayTimer();
  replayTick   = 0;
  replayPaused = false;
  resetCoreCards();
  document.getElementById("tickNum").textContent = "000";

  // reset algo counts
  document.getElementById("av-dispatches").textContent = "0 dispatches";
  document.getElementById("av-steals").textContent     = "0 steals";
  document.getElementById("av-migrations").textContent = "0 migrations";
  document.getElementById("av-aging").textContent      = "0 boosts";

  document.getElementById("btnPause").classList.remove("hidden");
  document.getElementById("btnResume").classList.add("hidden");
  document.getElementById("phaseLabel").textContent = "REPLAYING";

  startReplayTimer();
}

function startReplayTimer() {
  replayTimer = setInterval(() => {
    replayTick++;
    if (replayTick > lastData.stats.totalTicks) {
      stopReplayTimer();
      document.getElementById("phaseLabel").textContent = "COMPLETE";
      document.getElementById("btnPause").classList.add("hidden");
      document.getElementById("btnResume").classList.add("hidden");
      return;
    }
    applyReplayTick(replayTick);
  }, replaySpeed);
}

function stopReplayTimer() {
  if (replayTimer) { clearInterval(replayTimer); replayTimer = null; }
}

function pauseReplay() {
  stopReplayTimer();
  replayPaused = true;
  document.getElementById("btnPause").classList.add("hidden");
  document.getElementById("btnResume").classList.remove("hidden");
  document.getElementById("phaseLabel").textContent = "PAUSED";
}

function resumeReplay() {
  replayPaused = false;
  document.getElementById("btnResume").classList.add("hidden");
  document.getElementById("btnPause").classList.remove("hidden");
  document.getElementById("phaseLabel").textContent = "REPLAYING";
  startReplayTimer();
}

/* Apply one tick of replay to the UI */
let cumulativeDispatches = 0, cumulativeSteals = 0,
    cumulativeMigrations = 0, cumulativeAge = 0;

function applyReplayTick(t) {
  const T    = lastData.stats.totalTicks;
  const state = tickState[t];
  if (!state) return;

  // Update tick counter
  document.getElementById("tickNum").textContent = String(t).padStart(3, "0");
  document.getElementById("tickTotal").textContent = String(T).padStart(3, "0");

  // Build procMap with remAtTick estimate
  const procMap = {};
  lastData.processes.forEach(p => {
    // estimate remaining at tick t from gantt
    let busyUpToT = 0;
    lastData.gantt.forEach(r => {
      if (r.pid === p.id) busyUpToT += Math.min(t, r.end) - Math.min(t, r.start);
    });
    procMap[p.id] = { ...p, remAtTick: Math.max(0, p.burst - busyUpToT) };
  });

  // Cumulative utils at tick t
  const coreUtil = Array(CORE_COUNT).fill(0);
  for (let tt = 1; tt <= t; tt++) {
    for (let c = 0; c < CORE_COUNT; c++) {
      if (tickState[tt] && tickState[tt].cores[c].running >= 0) coreUtil[c]++;
    }
  }

  // Quantum left on current running process
  const qLeftMap = {};
  lastData.gantt.forEach(r => {
    if (r.start < t && r.end >= t) {
      const elapsed = t - r.start;
      qLeftMap[r.core] = Math.max(0, 4 - (elapsed % 4));
    }
  });

  // Update core cards
  for (let c = 0; c < CORE_COUNT; c++) {
    const cs     = state.cores[c];
    const utilPct = t > 0 ? (coreUtil[c] / t) * 100 : 0;
    updateCoreCard(c, cs.running, cs.queue, utilPct, procMap, qLeftMap[c]);
  }

  // Algo pills — flash if event fired this tick
  cumulativeDispatches += state.dispatches;
  cumulativeSteals     += state.steals;
  cumulativeMigrations += state.migrations;
  cumulativeAge        += state.ageBoosts;

  document.getElementById("av-dispatches").textContent = cumulativeDispatches + " dispatches";
  document.getElementById("av-steals").textContent     = cumulativeSteals     + " steals";
  document.getElementById("av-migrations").textContent = cumulativeMigrations + " migrations";
  document.getElementById("av-aging").textContent      = cumulativeAge        + " boosts";

  if (state.steals    > 0) flashPill("ap-steal");
  if (state.migrations> 0) flashPill("ap-migrate");
  if (state.ageBoosts > 0) flashPill("ap-age");
  if (state.dispatches> 0) flashPill("ap-rr");

  // Move gantt cursor
  const T2  = lastData.stats.totalTicks;
  const pct = ((t / T2) * 100).toFixed(2) + "%";
  document.querySelectorAll(".gr-cursor").forEach(el => el.style.left = pct);
}

function flashPill(id) {
  const el = document.getElementById(id);
  el.classList.remove("fired");
  void el.offsetWidth;
  el.classList.add("fired");
}

/* ═══════════════════════════════════════════════════
   SHOW RESULTS — renders all panels
   ═══════════════════════════════════════════════════ */
function showResults(data) {
  document.getElementById("placeholder").classList.add("hidden");
  document.getElementById("resultsArea").classList.remove("hidden");
  document.getElementById("tickDisplay").classList.remove("hidden");
  document.getElementById("replayControls").classList.remove("hidden");
  document.getElementById("tickTotal").textContent =
    String(data.stats.totalTicks).padStart(3,"0");

  cumulativeDispatches = 0; cumulativeSteals = 0;
  cumulativeMigrations = 0; cumulativeAge = 0;

  renderStats(data.stats);
  renderGantt(data.gantt, data.stats.totalTicks);
  renderTable(data.processes);
  renderLog(data.events);
}

/* ── Stats ──────────────────────────────────────── */
function renderStats(s) {
  const items = [
    { val: s.totalTicks,        lbl: "Total Ticks",  c: "var(--c0)" },
    { val: s.avgTAT.toFixed(1), lbl: "Avg TAT",      c: "var(--c1)" },
    { val: s.avgWT.toFixed(1),  lbl: "Avg Wait",     c: "var(--c2)" },
    { val: s.steals,            lbl: "Work Steals",  c: "var(--c1)" },
    { val: s.migrations,        lbl: "Migrations",   c: "var(--c2)" },
    { val: s.ageBoosts,         lbl: "Aging Boosts", c: "var(--c3)" },
  ];
  document.getElementById("statsRow").innerHTML = items.map(it => `
    <div class="stat-pill">
      <div class="sp-val" style="--sc:${it.c}">${it.val}</div>
      <div class="sp-lbl">${it.lbl}</div>
    </div>`).join("");
}

/* ── Gantt ──────────────────────────────────────── */
function renderGantt(gantt, T) {
  const container = document.getElementById("ganttContainer");
  if (!gantt.length) { container.innerHTML = `<div style="color:var(--t3);font-size:11px">No data.</div>`; return; }

  // Group runs by pid
  const byPid = {};
  gantt.forEach(r => {
    if (!byPid[r.pid]) byPid[r.pid] = { name: r.name, runs: [] };
    byPid[r.pid].runs.push(r);
  });

  const pct = (t) => ((t / T) * 100).toFixed(3) + "%";
  const wpct= (s,e) => (((e-s)/T)*100).toFixed(3) + "%";

  const rows = Object.entries(byPid).map(([pid, p]) => {
    const bars = p.runs.map(r => {
      const c   = CORE_COLORS[r.core % CORE_COLORS.length];
      const dur = r.end - r.start;
      return `<div class="gr-block"
        style="left:${pct(r.start)};width:${wpct(r.start,r.end)};background:${c}"
        title="P${pid} (${esc(p.name)}) Core${r.core}: T${r.start}–T${r.end} (${dur} ticks)">
        <span class="gr-block-label">${dur>=3 ? esc(p.name.slice(0,5)) : ""}</span>
      </div>`;
    }).join("");
    return `<div class="gr">
      <div class="gr-label">P${pid} ${esc(p.name.slice(0,6))}</div>
      <div class="gr-track">${bars}<div class="gr-cursor"></div></div>
    </div>`;
  }).join("");

  // Ruler
  const step = T <= 30 ? 5 : T <= 80 ? 10 : 20;
  let ticks = "";
  for (let t = 0; t <= T; t += step)
    ticks += `<span class="gr-tick" style="left:${pct(t)}">${t}</span>`;
  const ruler = `<div class="gr">
    <div class="gr-label" style="color:transparent">–</div>
    <div class="gr-ruler">${ticks}</div>
  </div>`;

  container.innerHTML = `<div class="gantt-inner">${rows}${ruler}</div>`;
}

/* ── Table ──────────────────────────────────────── */
function renderTable(procs) {
  document.getElementById("tableBody").innerHTML = procs.map(p => {
    const c = CORE_COLORS[p.core % CORE_COLORS.length];
    return `<tr>
      <td>P${p.id}</td>
      <td style="font-weight:600">${esc(p.name)}</td>
      <td>${p.burst}</td>
      <td>${p.priority}</td>
      <td>${p.arrive}</td>
      <td>${p.arrive + p.tat}</td>
      <td style="color:var(--c1);font-weight:600">${p.tat}</td>
      <td style="color:var(--c2)">${p.wt}</td>
      <td>${p.rt}</td>
      <td><span class="cd" style="background:${c}"></span>C${p.core}</td>
      <td style="color:var(--c3)">${p.migrations}</td>
    </tr>`;
  }).join("");
}

/* ── Log ────────────────────────────────────────── */
const TYPE_CLASS = {
  arrive:"lt-arrive", dispatch:"lt-dispatch", preempt:"lt-preempt",
  steal:"lt-steal", migrate:"lt-migrate", done:"lt-done", age:"lt-age",
};
const TYPE_LABEL = {
  arrive:"ARRIVE  ", dispatch:"DISPATCH", preempt:"PREEMPT ",
  steal:"STEAL   ", migrate:"MIGRATE ", done:"DONE    ", age:"AGING   ",
};

function renderLog(events) {
  const filtered = logFilter === "all" ? events : events.filter(e => e.type === logFilter);
  document.getElementById("logStream").innerHTML = filtered.map(e => `
    <div class="log-row">
      <span class="lr-tick">T${String(e.tick).padStart(3,"0")}</span>
      <span class="lr-type ${TYPE_CLASS[e.type]||""}">${TYPE_LABEL[e.type]||e.type}</span>
      <span class="lr-msg">${esc(e.msg)}</span>
    </div>`).join("");
}

/* ── Util ───────────────────────────────────────── */
function esc(s) {
  return String(s)
    .replace(/&/g,"&amp;").replace(/</g,"&lt;")
    .replace(/>/g,"&gt;").replace(/"/g,"&quot;");
}
