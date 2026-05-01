/*
 * scheduler.c — Multi-Core Load Balancing Scheduler
 * ===================================================
 * INPUT  (stdin):
 *   Line 1: N  (number of processes)
 *   Lines 2..N+1: name burst priority arrive
 *   Example:
 *     3
 *     Alpha 12 3 0
 *     Beta   8 1 0
 *     Gamma 20 5 2
 *
 * OUTPUT (stdout): one JSON object with all results
 *
 * Algorithms:
 *   1. Priority Round-Robin  — per core, lowest priority# wins
 *   2. Work Stealing         — idle core steals from busiest
 *   3. Dynamic Migration     — rebalance every 5 ticks if diff > 2
 *   4. Priority Aging        — boost waiting priorities every 10 ticks
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* ── Tunables ─────────────────────────────────────── */
#define MAX_CORES      4
#define MAX_PROCS     64
#define QUANTUM        4
#define IMBAL_THRESH   2
#define AGING_EVERY   10
#define MAX_EVENTS   800
#define MAX_RUNS     600

/* ── Process states ───────────────────────────────── */
#define ST_NEW     0
#define ST_READY   1
#define ST_RUNNING 2
#define ST_DONE    3

/* ── Data structures ──────────────────────────────── */

typedef struct {
    int  id;
    char name[16];
    int  burst;       /* total CPU ticks needed      */
    int  rem;         /* remaining ticks              */
    int  priority;    /* 1=highest, 10=lowest         */
    int  arrive;      /* tick when process arrives    */
    int  state;
    int  core;        /* current/last assigned core   */
    int  migrations;  /* times moved between cores    */
    int  firstTick;   /* tick when first ran          */
    int  endTick;     /* tick when finished           */
    int  tat;         /* turnaround time              */
    int  wt;          /* waiting time                 */
} PCB;

typedef struct {
    int  q[MAX_PROCS];   /* waiting process IDs       */
    int  n;              /* queue size                */
    int  running;        /* ID of running process, -1 */
    int  qLeft;          /* quantum ticks left        */
    long busy;           /* ticks executing           */
    long total;          /* ticks elapsed             */
} Core;

typedef struct {
    int  tick;
    char type[12];   /* arrive|dispatch|preempt|steal|migrate|age|done */
    int  pid;
    char pname[16];
    int  core;
    char msg[80];
} Event;

typedef struct {
    int  pid;
    char pname[16];
    int  core;
    int  start;
    int  end;        /* -1 = still open              */
} Run;

/* ── Globals ──────────────────────────────────────── */
static PCB   procs[MAX_PROCS];
static int   nprocs;
static Core  cores[MAX_CORES];
static long  tick;
static int   done_count;
static long  steals, migrations, age_boosts;
static Event events[MAX_EVENTS];
static int   nevents;
static Run   runs[MAX_RUNS];
static int   nruns;

/* ══════════════════════════════════════════════════
   HELPERS
   ══════════════════════════════════════════════════ */

static void log_event(const char *type, int pid, int core, const char *msg) {
    if (nevents >= MAX_EVENTS) return;
    Event *e   = &events[nevents++];
    e->tick    = (int)tick;
    e->pid     = pid;
    e->core    = core;
    strncpy(e->type,  type, 11);   e->type[11]  = '\0';
    strncpy(e->pname, pid >= 0 ? procs[pid].name : "", 15); e->pname[15] = '\0';
    strncpy(e->msg,   msg, 79);    e->msg[79]   = '\0';
}

static void open_run(int pid, int core) {
    if (nruns >= MAX_RUNS) return;
    Run *r = &runs[nruns++];
    r->pid   = pid;
    r->core  = core;
    r->start = (int)tick;
    r->end   = -1;
    strncpy(r->pname, procs[pid].name, 15); r->pname[15] = '\0';
}

static void close_run(int pid) {
    for (int i = nruns - 1; i >= 0; i--) {
        if (runs[i].pid == pid && runs[i].end < 0) {
            runs[i].end = (int)tick;
            return;
        }
    }
}

/* Total load on a core (queue + running) */
static int core_load(int ci) {
    return cores[ci].n + (cores[ci].running != -1 ? 1 : 0);
}

/* Queue: push */
static void q_push(Core *c, int pid) {
    if (c->n < MAX_PROCS) c->q[c->n++] = pid;
}

/* Queue: remove a specific pid (swap with last) */
static int q_remove(Core *c, int pid) {
    for (int i = 0; i < c->n; i++) {
        if (c->q[i] == pid) { c->q[i] = c->q[--c->n]; return 1; }
    }
    return 0;
}

/* Queue: pop highest-priority (lowest number) */
static int q_pop_best(Core *c) {
    if (c->n == 0) return -1;
    int bi = 0;
    for (int i = 1; i < c->n; i++)
        if (procs[c->q[i]].priority < procs[c->q[bi]].priority) bi = i;
    int pid = c->q[bi];
    c->q[bi] = c->q[--c->n];
    return pid;
}

/* ══════════════════════════════════════════════════
   ALGORITHM 1 — Admit newly arrived processes
   ══════════════════════════════════════════════════ */
static void admit_processes(void) {
    for (int i = 0; i < nprocs; i++) {
        PCB *p = &procs[i];
        if (p->state != ST_NEW || p->arrive > tick) continue;

        /* assign to least-loaded core */
        int best = 0;
        for (int c = 1; c < MAX_CORES; c++)
            if (core_load(c) < core_load(best)) best = c;

        p->state = ST_READY;
        p->core  = best;
        q_push(&cores[best], i);

        char msg[80];
        snprintf(msg, sizeof(msg), "P%d (%s) arrived → Core%d [burst=%d, pri=%d]",
                 p->id, p->name, best, p->burst, p->priority);
        log_event("arrive", i, best, msg);
    }
}

/* ══════════════════════════════════════════════════
   ALGORITHM 2 — Work Stealing
   If a core is idle, steal from the busiest core.
   ══════════════════════════════════════════════════ */
static void work_steal(void) {
    for (int idle = 0; idle < MAX_CORES; idle++) {
        if (cores[idle].running != -1 || cores[idle].n > 0) continue;

        /* find busiest */
        int src = -1;
        for (int c = 0; c < MAX_CORES; c++) {
            if (c == idle) continue;
            if (src < 0 || cores[c].n > cores[src].n) src = c;
        }
        if (src < 0 || cores[src].n < 2) continue;

        /* steal the lowest-priority process (least urgent = lowest impact on src) */
        int worst_pri = -1, pid = -1;
        for (int i = 0; i < cores[src].n; i++) {
            if (procs[cores[src].q[i]].priority > worst_pri) {
                worst_pri = procs[cores[src].q[i]].priority;
                pid = cores[src].q[i];
            }
        }
        q_remove(&cores[src], pid);
        q_push(&cores[idle], pid);
        procs[pid].core = idle;
        procs[pid].migrations++;
        steals++;

        char msg[80];
        snprintf(msg, sizeof(msg), "P%d (%s) stolen Core%d→Core%d",
                 pid, procs[pid].name, src, idle);
        log_event("steal", pid, idle, msg);
    }
}

/* ══════════════════════════════════════════════════
   ALGORITHM 3 — Dynamic Migration
   Every 5 ticks: move process if cores differ > threshold.
   ══════════════════════════════════════════════════ */
static void dynamic_migrate(void) {
    for (int h = 0; h < MAX_CORES; h++) {
        for (int l = 0; l < MAX_CORES; l++) {
            if (h == l) continue;
            if (cores[h].n - cores[l].n <= IMBAL_THRESH) continue;

            /* move the lowest-priority waiting process */
            int worst_pri = -1, pid = -1;
            for (int i = 0; i < cores[h].n; i++) {
                if (procs[cores[h].q[i]].priority > worst_pri) {
                    worst_pri = procs[cores[h].q[i]].priority;
                    pid = cores[h].q[i];
                }
            }
            if (pid < 0) continue;
            q_remove(&cores[h], pid);
            q_push(&cores[l], pid);
            procs[pid].core = l;
            procs[pid].migrations++;
            migrations++;

            char msg[80];
            snprintf(msg, sizeof(msg),
                     "P%d (%s) migrated Core%d(%d)→Core%d(%d)",
                     pid, procs[pid].name, h, cores[h].n,
                     l, cores[l].n);
            log_event("migrate", pid, l, msg);
        }
    }
}

/* ══════════════════════════════════════════════════
   ALGORITHM 4 — Priority Aging
   Every 10 ticks: boost priority of waiting processes.
   ══════════════════════════════════════════════════ */
static void age_priorities(void) {
    for (int i = 0; i < nprocs; i++) {
        PCB *p = &procs[i];
        if (p->state == ST_READY && p->priority > 1) {
            p->priority--;
            age_boosts++;
            char msg[80];
            snprintf(msg, sizeof(msg), "P%d (%s) aged → priority %d",
                     p->id, p->name, p->priority);
            log_event("age", i, p->core, msg);
        }
    }
}

/* ══════════════════════════════════════════════════
   SCHEDULE — one tick on each core (Priority Round-Robin)
   ══════════════════════════════════════════════════ */
static void schedule_tick(void) {
    for (int ci = 0; ci < MAX_CORES; ci++) {
        Core *c = &cores[ci];
        c->total++;

        /* tick the running process */
        if (c->running != -1) {
            PCB *p = &procs[c->running];
            p->rem--;
            c->qLeft--;
            c->busy++;

            if (p->rem <= 0) {
                /* DONE */
                p->state   = ST_DONE;
                p->endTick = (int)tick;
                p->tat     = p->endTick - p->arrive;
                p->wt      = p->tat - p->burst;
                if (p->wt < 0) p->wt = 0;
                done_count++;
                close_run(p->id);

                char msg[80];
                snprintf(msg, sizeof(msg),
                         "P%d (%s) DONE on Core%d — TAT=%d WT=%d",
                         p->id, p->name, ci, p->tat, p->wt);
                log_event("done", p->id, ci, msg);
                c->running = -1;

            } else if (c->qLeft <= 0) {
                /* PREEMPT */
                p->state = ST_READY;
                q_push(c, c->running);
                close_run(p->id);

                char msg[80];
                snprintf(msg, sizeof(msg),
                         "P%d (%s) preempted on Core%d — rem=%d",
                         p->id, p->name, ci, p->rem);
                log_event("preempt", p->id, ci, msg);
                c->running = -1;
            }
        }

        /* dispatch next if core is free */
        if (c->running == -1 && c->n > 0) {
            int pid  = q_pop_best(c);
            PCB *p   = &procs[pid];
            p->state = ST_RUNNING;
            p->core  = ci;
            c->running = pid;
            c->qLeft   = QUANTUM;
            if (p->firstTick < 0) p->firstTick = (int)tick;
            open_run(pid, ci);

            char msg[80];
            snprintf(msg, sizeof(msg),
                     "P%d (%s) dispatched to Core%d — pri=%d rem=%d",
                     pid, p->name, ci, p->priority, p->rem);
            log_event("dispatch", pid, ci, msg);
        }
    }
}

/* ══════════════════════════════════════════════════
   JSON OUTPUT
   ══════════════════════════════════════════════════ */
static void escape_json(const char *src, char *dst, int dstlen) {
    int j = 0;
    for (int i = 0; src[i] && j < dstlen - 2; i++) {
        if (src[i] == '"' || src[i] == '\\') dst[j++] = '\\';
        dst[j++] = src[i];
    }
    dst[j] = '\0';
}

static void print_json(void) {
    char buf[128];
    double tot_tat = 0, tot_wt = 0;
    for (int i = 0; i < nprocs; i++) {
        tot_tat += procs[i].tat;
        tot_wt  += procs[i].wt;
    }

    printf("{\n");

    /* ── stats ── */
    printf("  \"stats\": {\n");
    printf("    \"totalTicks\": %ld,\n", tick);
    printf("    \"avgTAT\": %.2f,\n", nprocs > 0 ? tot_tat / nprocs : 0);
    printf("    \"avgWT\":  %.2f,\n", nprocs > 0 ? tot_wt  / nprocs : 0);
    printf("    \"steals\": %ld,\n", steals);
    printf("    \"migrations\": %ld,\n", migrations);
    printf("    \"ageBoosts\": %ld,\n", age_boosts);
    printf("    \"totalProcs\": %d\n", nprocs);
    printf("  },\n");

    /* ── processes ── */
    printf("  \"processes\": [\n");
    for (int i = 0; i < nprocs; i++) {
        PCB *p = &procs[i];
        escape_json(p->name, buf, sizeof(buf));
        int rt = (p->firstTick >= 0) ? p->firstTick - p->arrive : 0;
        if (rt < 0) rt = 0;
        printf("    {\"id\":%d,\"name\":\"%s\",\"burst\":%d,\"priority\":%d,"
               "\"arrive\":%d,\"tat\":%d,\"wt\":%d,\"rt\":%d,"
               "\"core\":%d,\"migrations\":%d}%s\n",
               p->id, buf, p->burst, p->priority,
               p->arrive, p->tat, p->wt, rt,
               p->core, p->migrations,
               i < nprocs - 1 ? "," : "");
    }
    printf("  ],\n");

    /* ── cores ── */
    printf("  \"cores\": [\n");
    for (int i = 0; i < MAX_CORES; i++) {
        double u = cores[i].total > 0 ?
                   100.0 * cores[i].busy / cores[i].total : 0.0;
        printf("    {\"id\":%d,\"utilPct\":%.1f,\"busyTicks\":%ld,\"totalTicks\":%ld}%s\n",
               i, u, cores[i].busy, cores[i].total,
               i < MAX_CORES - 1 ? "," : "");
    }
    printf("  ],\n");

    /* ── gantt runs ── */
    printf("  \"gantt\": [\n");
    for (int i = 0; i < nruns; i++) {
        Run *r = &runs[i];
        if (r->end < 0) r->end = (int)tick;  /* close any open runs */
        escape_json(r->pname, buf, sizeof(buf));
        printf("    {\"pid\":%d,\"name\":\"%s\",\"core\":%d,"
               "\"start\":%d,\"end\":%d}%s\n",
               r->pid, buf, r->core, r->start, r->end,
               i < nruns - 1 ? "," : "");
    }
    printf("  ],\n");

    /* ── events ── */
    printf("  \"events\": [\n");
    for (int i = 0; i < nevents; i++) {
        Event *e = &events[i];
        char etype[24], epname[24], emsg[100];
        escape_json(e->type,  etype,  sizeof(etype));
        escape_json(e->pname, epname, sizeof(epname));
        escape_json(e->msg,   emsg,   sizeof(emsg));
        printf("    {\"tick\":%d,\"type\":\"%s\",\"pid\":%d,"
               "\"name\":\"%s\",\"core\":%d,\"msg\":\"%s\"}%s\n",
               e->tick, etype, e->pid, epname, e->core, emsg,
               i < nevents - 1 ? "," : "");
    }
    printf("  ]\n");

    printf("}\n");
}

/* ══════════════════════════════════════════════════
   MAIN
   ══════════════════════════════════════════════════ */
int main(void) {
    /* read input */
    if (scanf("%d", &nprocs) != 1 || nprocs <= 0 || nprocs > MAX_PROCS) {
        printf("{\"error\":\"Invalid input: expected number of processes\"}\n");
        return 1;
    }
    for (int i = 0; i < nprocs; i++) {
        PCB *p = &procs[i];
        p->id = i;
        if (scanf("%15s %d %d %d", p->name, &p->burst, &p->priority, &p->arrive) != 4) {
            printf("{\"error\":\"Invalid process definition at index %d\"}\n", i);
            return 1;
        }
        /* clamp inputs */
        if (p->burst    < 1)  p->burst    = 1;
        if (p->burst    > 99) p->burst    = 99;
        if (p->priority < 1)  p->priority = 1;
        if (p->priority > 10) p->priority = 10;
        if (p->arrive   < 0)  p->arrive   = 0;
        p->rem      = p->burst;
        p->state    = ST_NEW;
        p->core     = -1;
        p->firstTick = -1;
        p->endTick   = -1;
        p->migrations = 0;
    }

    /* init cores */
    for (int i = 0; i < MAX_CORES; i++)
        cores[i].running = -1;

    /* simulation loop */
    while (done_count < nprocs && tick < 5000) {
        tick++;
        admit_processes();
        if (tick % AGING_EVERY == 0) age_priorities();
        if (tick % 5 == 0)           dynamic_migrate();
        work_steal();
        schedule_tick();
    }

    print_json();
    return 0;
}
