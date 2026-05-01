# Multi-Core Load Balancing Scheduler
### CSE316 — Operating Systems | CA2 | Session 2025-26

---

## Architecture

```
Browser (UI only)
     │
     │  POST /api/run  { processes: [...] }
     ▼
Node.js / Express  (backend/server.js)
     │
     │  stdin → text (process list)
     ▼
C Scheduler  (backend/scheduler.c)
     │
     │  stdout → JSON (results)
     ▼
Node.js / Express
     │
     │  HTTP response  { stats, processes, cores, gantt, events }
     ▼
Browser (renders results)
```

**All scheduling logic lives ONLY in scheduler.c.**
server.js is infrastructure only. app.js is UI only.

---

## Project Structure

```
scheduler-final/
├── package.json              ← npm scripts
├── README.md                 ← this file
│
├── backend/
│   ├── scheduler.c           ← C scheduler (THE scheduling logic)
│   └── server.js             ← Express server (bridges UI ↔ C)
│
└── frontend/
    ├── index.html            ← HTML structure
    ├── css/
    │   └── style.css         ← All visual styling
    └── js/
        └── app.js            ← UI only: send request, render results
```

---

## How to Run

### Prerequisites
- Node.js (v16 or later) — https://nodejs.org
- GCC compiler — `gcc --version` to check

### Steps

```bash
# 1. Enter the project folder
cd scheduler-final

# 2. Install Node.js dependencies (express only)
npm install

# 3. Compile the C scheduler
npm run build

# 4. Start the server
npm start

# 5. Open in browser
#    http://localhost:3000
```

**Or do steps 3+4 in one command:**
```bash
npm run dev
```

---

## Algorithms (all implemented in scheduler.c)

| # | Algorithm | When it runs |
|---|-----------|-------------|
| 1 | Priority Round-Robin | Every tick — dispatch highest-priority, preempt after 4 ticks |
| 2 | Work Stealing | When a core goes idle — steal from busiest core |
| 3 | Dynamic Migration | Every 5 ticks — rebalance cores differing by > 2 |
| 4 | Priority Aging | Every 10 ticks — boost priority of waiting processes |

---

## API

### `POST /api/run`

**Request:**
```json
{
  "processes": [
    { "name": "Alpha", "burst": 12, "priority": 3, "arrive": 0 },
    { "name": "Beta",  "burst":  8, "priority": 1, "arrive": 0 }
  ]
}
```

**Response:**
```json
{
  "stats":     { "totalTicks": 25, "avgTAT": 18.5, "avgWT": 9.0, "steals": 2, "migrations": 1, "ageBoosts": 0 },
  "processes": [ { "id": 0, "name": "Alpha", "tat": 20, "wt": 8, "rt": 0, "core": 0, "migrations": 0 } ],
  "cores":     [ { "id": 0, "utilPct": 88.0, "busyTicks": 22, "totalTicks": 25 } ],
  "gantt":     [ { "pid": 0, "name": "Alpha", "core": 0, "start": 1, "end": 5 } ],
  "events":    [ { "tick": 1, "type": "dispatch", "pid": 0, "name": "Alpha", "core": 0, "msg": "..." } ]
}
```

---

## Testing the C Scheduler Directly

```bash
# Compile
gcc -o backend/scheduler backend/scheduler.c -Wall

# Run with sample input
echo "3
Alpha 12 3 0
Beta   8 1 0
Gamma 15 5 2" | ./backend/scheduler
```

Output will be the same JSON the browser receives.

---

## Key Constants (in scheduler.c)

| Constant | Value | Meaning |
|----------|-------|---------|
| `MAX_CORES` | 4 | Number of CPU cores |
| `QUANTUM` | 4 | Round-robin time slice (ticks) |
| `IMBAL_THRESH` | 2 | Migrate when queue diff > this |
| `AGING_EVERY` | 10 | Ticks between priority boosts |
# multi-core-load-balancing-scheduler
