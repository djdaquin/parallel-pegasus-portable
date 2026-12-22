// The engine: the one process that writes task files. Each tick it takes in jobs, reads workers' replies, deals with
// dead workers, lays jobs out into tasks (job-run.ts), starts what fits in the one order (schedule), and closes
// finished jobs. Each tick it is told which sources to serve and how much of the machine it may use (Steering), the one
// thing that differs between a private run and the service. How it chooses: knowledge/engine-notes/resources.md.
import { spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { extname, join } from 'node:path';
import { runCommand } from "./commands.js";
import { acquireLock, releaseLock, RESTART_CODE, runFiles, TAKES_IN } from "./control.js";
import { checkImplied, definitionsStamp, fillCommand, fillEnv, isKeptOpen, loadSource, NAME_RE, needsOf, takesOf, workerOf } from "./definitions.js";
import { appendLine, ensureDir, listDir, move, readJson, removeTree, samePath, stamp, tryReadJson, writeJson } from "./files.js";
import { anyIn, dismiss, nextIn, takeIn, undoPartials } from "./intake.js";
import { JobRun } from "./job-run.js";
import { impliedFile, jobsIn, stateFile, tryDir, whereIsName, workDir, writeErrorText } from "./jobs.js";
import { layOut } from "./layout.js";
import { isAlive, keepAwake, killTree } from "./platform.js";
import { openEnded } from "./settings.js";
const counter = (s, name) => `${s.root}:${name}`;
// What a task lacks, as people read it.
const named = (s, k) => (k.startsWith(counter(s, '')) ? `${s.submitted ? '' : `${s.key}:`}${k.slice(counter(s, '').length)}` : k);
const again = (s) => (s.submitted ? 'Submit it again.' : 'Drop its job file in again.');
const EPSILON = 1e-9;
const WORKER = join(import.meta.dirname, `worker${extname(import.meta.filename)}`);
export class Engine {
    o;
    files;
    sources = [];
    steering;
    jobs = new Map();
    workers = new Map();
    generation = 0;
    workerCount = 0;
    timer = null;
    awake = null;
    stopping = false;
    restarting = false;
    exiting = false;
    failed = new Set(); // the jobs that failed or were refused, less those that finished after all
    outcome = ''; // why it exited, in a line
    lastError = '';
    lastBeat = 0;
    short = []; // the ready tasks last tick found no room for
    resolve = () => { };
    done;
    constructor(o) {
        this.o = o;
        this.files = runFiles(o.run);
        this.done = new Promise((r) => { this.resolve = r; });
    }
    get cfg() { return this.o.settings.scheduler; }
    log = (msg) => {
        const line = `${new Date().toISOString()} ${msg}`;
        appendLine(this.files.log, line);
        this.o.log?.(line);
    };
    // ---------- start and stop ----------
    start() {
        acquireLock(this.o.run, this.o.run, this.cfg.engine_dead_after_ms);
        this.generation = tryReadJson(this.files.state, { generation: 0 }).generation + 1;
        writeJson(this.files.state, { generation: this.generation });
        rmSync(this.files.stop, { force: true });
        this.log(`engine started (process ${process.pid}, generation ${this.generation})`);
        this.clearOldWorkers();
        this.timer = setInterval(() => this.safeTick(), this.cfg.tick_ms);
        this.safeTick();
    }
    // Stops now: kills everything running, whose tasks start again on the next start.
    abort(reason, code) {
        if (this.exiting)
            return;
        this.outcome = reason;
        this.log(`stopping now: ${reason}`);
        for (const s of this.sources) {
            s.intake?.kill();
            s.step?.kill();
        }
        for (const w of this.workers.values())
            this.kill(w);
        this.exit(code);
    }
    exit(code) {
        if (this.exiting)
            return;
        this.exiting = true;
        if (this.timer)
            clearInterval(this.timer);
        const finish = () => {
            for (const w of this.workers.values())
                this.kill(w);
            this.awake?.();
            this.beat(true);
            for (const { source: s } of this.sources)
                if (s)
                    releaseLock(s.folders.run);
            releaseLock(this.o.run);
            this.log('engine stopped');
            this.resolve(code);
        };
        // Idle workers and runners end by themselves, given a moment.
        const gone = [];
        for (const w of this.workers.values()) {
            this.stopWorker(w);
            if (w.proc.exitCode === null && w.proc.signalCode === null)
                gone.push(new Promise((r) => w.proc.once('exit', r)));
        }
        if (!gone.length) {
            finish();
            return;
        }
        const late = setTimeout(finish, this.cfg.worker_dead_after_ms);
        void Promise.all(gone).then(() => { clearTimeout(late); this.workers.clear(); finish(); });
    }
    // Workers of an engine that is gone end by themselves. Those still beating haven't noticed yet, so they and what
    // they run are killed; an old heartbeat's process ids may belong to anyone by now, so they are left alone.
    clearOldWorkers() {
        for (const id of listDir(this.files.workers)) {
            const dir = join(this.files.workers, id);
            const beat = tryReadJson(join(dir, 'heartbeat.json'), null);
            if (beat && Date.now() - Date.parse(beat.at) < this.cfg.worker_dead_after_ms) {
                if (beat.child_pid)
                    killTree(beat.child_pid);
                killTree(beat.pid);
            }
            removeTree(dir);
        }
    }
    // ---------- the tick ----------
    safeTick() {
        if (this.exiting)
            return;
        try {
            this.tick();
            this.lastError = '';
        }
        catch (e) {
            const text = String(e.stack ?? e);
            if (text !== this.lastError)
                this.log(`error in the engine's loop: ${text}`);
            this.lastError = text;
        }
    }
    tick() {
        this.stopping = existsSync(this.files.stop);
        this.restarting = this.stopping && tryReadJson(this.files.stop, { restart: false }).restart;
        const before = this.steering;
        this.steering = this.o.steer(this);
        const steered = this.steering !== before;
        if (steered)
            this.followSources();
        for (const s of [...this.sources])
            this.guard(s, () => { this.refresh(s, false); this.takeIn(s); this.closeIfLeft(s); });
        this.readReplies();
        this.checkWorkers();
        for (const job of [...this.jobs.values()])
            this.guard(this.stateOf(job.source), () => this.advance(job));
        this.drainOver();
        const started = !this.stopping && this.steering.on && this.schedule();
        this.endIdle();
        for (const w of this.workers.values())
            this.flush(w);
        const working = this.tasksRun() || this.sources.some((s) => s.intake || s.step);
        const active = working || [...this.jobs.values()].some((j) => this.mayStart(this.stateOf(j.source)));
        if (active && !this.awake && this.cfg.keep_awake)
            this.awake = keepAwake();
        else if (!active && this.awake) {
            this.awake();
            this.awake = null;
        }
        if (started || steered || Date.now() - this.lastBeat >= this.cfg.heartbeat_ms)
            this.beat(false);
        if (working || started)
            return;
        if (this.stopping) {
            rmSync(this.files.stop, { force: true });
            const left = this.jobs.size + this.sources.reduce((n, s) => n + s.waiting.size, 0);
            this.outcome = `asked to ${this.restarting ? 'restart' : 'stop'}: what ran has finished${left ? `, ${left} ${left === 1 ? 'job is' : 'jobs are'} left` : ''}`;
            this.log(this.outcome);
            this.exit(this.restarting ? RESTART_CODE : this.o.untilDone && (left || this.failed.size) ? 1 : 0);
        }
        else if (this.o.untilDone)
            this.exitWhenDone();
    }
    get takesIn() { return this.steering.allowances[TAKES_IN] !== false; }
    tasksRun() {
        return [...this.workers.values()].some((w) => w.busy || w.runner?.held.size);
    }
    // One source's trouble (a folder that can't be read, a file held open) is logged and leaves the others going.
    guard(s, step) {
        try {
            step();
        }
        catch (e) {
            const text = String(e.stack ?? e);
            if (text !== s.trouble)
                this.log(`${s.ref.id}: ${text}`);
            s.trouble = text;
        }
    }
    // A private run's end: every job over, or nothing left that could ever start.
    exitWhenDone() {
        const end = (code, why) => { this.outcome = why; this.log(why); this.exit(code); };
        const held = this.sources.find((s) => s.broken ?? s.held);
        if (held) {
            end(1, `${held.ref.id} is held: ${held.broken ?? held.held}`);
        }
        else if (this.short.length && ![...this.workers.values()].some((w) => w.runner) && !(this.takesIn && this.sources.some((s) => anyIn(s.source)))) {
            const never = this.short.map(({ t, for: why }) => `${t.job.key}: task ${t.id} can never start here: it waits for ${why}`);
            for (const line of never.slice(1))
                this.log(line);
            end(1, never[0]);
        }
        else if (!this.jobs.size && this.sources.every((s) => !s.waiting.size && !(this.takesIn && anyIn(s.source)))) {
            if (this.failed.size)
                end(1, `failed: ${[...this.failed].join(', ')}`);
            else
                end(0, 'every job finished');
        }
    }
    // ---------- the sources it serves ----------
    stateOf(s) {
        return this.sources.find((x) => x.ref.id === s.key);
    }
    // Whether tasks of a source may start, room aside.
    mayStart(s) {
        return !this.stopping && !this.exiting && this.steering.on && s.ref.on && !s.broken && !s.held;
    }
    followSources() {
        let left = false;
        for (const s of this.sources)
            if (!s.leaving && !this.steering.sources.some((r) => r.id === s.ref.id && r.path === s.ref.path))
                s.leaving = left = true;
        // A submitted folder is left with a job still there only when the folder is gone.
        if (left)
            for (const s of this.sources)
                if (s.leaving && !s.ref.registered && (this.uses(s) || this.jobsOf(s).length || s.waiting.size))
                    this.abandon(s);
        for (const ref of this.steering.sources) {
            const s = this.sources.find((x) => x.ref.id === ref.id);
            // One folder is served once: what it was called before is closed first.
            if (!s && !this.sources.some((x) => x.leaving && samePath(x.ref.path, ref.path)))
                this.sources.push({ ref, source: null, stamp: '', looked: 0, broken: null, trouble: '', leaving: false, intake: null, prepared: 'no', preparing: null, step: null, held: null, waiting: new Map() });
            else if (s?.ref.path === ref.path) {
                s.ref = ref;
                s.leaving = false;
                for (const j of this.jobsOf(s))
                    j.offset = ref.priority_offset;
            }
        }
    }
    // Ends what runs of a source whose folder is gone, writing nothing there.
    abandon(s) {
        this.log(`${s.ref.id} is gone: its jobs end`);
        s.intake?.kill();
        s.step?.kill();
        for (const w of [...this.workers.values()]) {
            if (w.busy?.job.source.key !== s.ref.id && w.runner?.source.key !== s.ref.id)
                continue;
            this.kill(w);
            removeTree(w.dir);
        }
        for (const j of this.jobsOf(s))
            this.jobs.delete(j.key);
        s.waiting.clear();
    }
    closeIfLeft(s) {
        if (!s.leaving || this.uses(s) || (!(s.broken ?? s.held) && (s.waiting.size || this.jobsOf(s).length)))
            return;
        for (const w of this.workers.values())
            if (w.runner?.source.key === s.ref.id) {
                w.runner.draining = true;
                return;
            }
        for (const j of this.jobsOf(s))
            this.jobs.delete(j.key);
        if (s.source && s.source.folders.run !== this.o.run)
            releaseLock(s.source.folders.run);
        this.sources.splice(this.sources.indexOf(s), 1);
        this.log(`${s.ref.id} is no longer served`);
        // Its id may already be registered again, from another place.
        this.followSources();
    }
    // Whether anything of a source runs now.
    uses(s) {
        return !!s.intake || s.prepared === 'running' || [...this.workers.values()].some((w) => w.busy?.job.source.key === s.ref.id || (w.runner?.held.size && w.runner.source.key === s.ref.id));
    }
    // Looks at a source's definitions, now or each heartbeat, while no job of it runs, and loads them when they changed.
    // One that can't be served is looked at again until it can: what it misses may not be in its own files.
    refresh(s, now) {
        if (this.uses(s) || (s.prepared === 'yes' && this.jobsOf(s).length) || (!now && Date.now() - s.looked < this.cfg.heartbeat_ms))
            return;
        s.looked = Date.now();
        const stamp = definitionsStamp(s.ref.path);
        if (s.source && !s.broken && stamp === s.stamp)
            return;
        try {
            const source = loadSource(s.ref.path, this.o.settings, s.ref);
            if (source.id !== s.ref.project)
                throw new Error(`its manifest's id is now '${source.id}': ${s.ref.registered ? `unregister ${s.ref.id}, then register it again` : `put '${s.ref.project}' back, or submit a job by the new one`}`);
            this.open(s, source);
            if (s.broken)
                this.log(`${s.ref.id} is served again`);
            s.broken = null;
            s.stamp = stamp;
        }
        catch (e) {
            const why = e.message;
            if (why !== s.broken)
                this.log(`${s.ref.id} is held: ${why}`);
            s.broken = why;
        }
    }
    // Serves a source by these definitions: its lock, its folders, and its half-done jobs read from their files.
    open(s, source) {
        const old = s.source;
        acquireLock(source.folders.run, this.o.run, this.cfg.engine_dead_after_ms);
        if (old && old.folders.run !== source.folders.run && old.folders.run !== this.o.run)
            releaseLock(old.folders.run);
        for (const w of this.workers.values())
            if (w.runner?.source === old)
                w.runner.draining = true;
        for (const j of this.jobsOf(s))
            this.jobs.delete(j.key);
        s.source = source;
        s.held = null;
        s.prepared = 'no';
        s.waiting.clear();
        for (const f of Object.values(source.folders))
            if (f)
                ensureDir(f);
        undoPartials(source);
        for (const name of jobsIn(source, 'running'))
            this.load(s, name);
    }
    // Lets a source whose prepare failed try it again.
    release(id) {
        const s = this.sources.find((x) => x.ref.id === id);
        if (s)
            s.held = null;
    }
    // Puts a failed job back into its source's `in`, to go on from there.
    retry(id, name) {
        const s = this.sources.find((x) => x.ref.id === id)?.source;
        if (!s)
            throw new Error(`${id} isn't served now`);
        const from = join(s.folders.error, name);
        if (!NAME_RE.test(name) || !existsSync(impliedFile(from)))
            throw new Error(`${id} has no failed job '${name}'`);
        move(from, join(s.folders.in, name));
        this.log(`${id}/${name} is put back for another go`);
    }
    // Takes a failed job out of what is shown.
    dismiss(id, name) {
        const s = this.sources.find((x) => x.ref.id === id)?.source;
        if (!s)
            throw new Error(`${id} isn't served now`);
        if (!NAME_RE.test(name) || !jobsIn(s, 'error').includes(name))
            throw new Error(`${id} has no failed job '${name}'`);
        dismiss(join(s.folders.error, name));
        this.log(`${id}/${name} is dismissed`);
    }
    // ---------- taking jobs in, starting and closing them ----------
    // Intake takes nothing of the machine and waits for no room, so a bad job file is refused soon after it is dropped
    // however busy the queue is. It goes on while a stop waits for what runs. Job files wait only while the queue is off or
    // the allowance TAKES_IN is.
    takeIn(s) {
        if (s.intake)
            return;
        const opens = this.steering.on && this.takesIn && !s.leaving && (!this.stopping || this.tasksRun());
        const submission = opens ? this.steering.submissions.find((x) => x.source === s.ref.id && existsSync(x.file)) ?? null : null;
        // Whoever submits is there to be told, so a source that can't be served refuses it instead of keeping it waiting.
        if (submission && s.broken)
            this.o.answer?.(submission, { refused: [s.broken] });
        if (!s.source)
            return;
        if (opens) {
            const path = submission?.file ?? nextIn(s.source, this.cfg.intake_settle_ms);
            if (path && !s.broken)
                this.refresh(s, true);
            const over = (name, refused) => {
                if (submission)
                    this.o.answer?.(submission, refused ? { refused } : this.placeOf(s.source, s.ref, name));
                else if (refused)
                    this.failed.add(name);
            };
            const run = path && !s.broken ? takeIn(s.source, path, submission, this.o.settings, this.log, over) : null;
            if (run) {
                s.intake = run;
                void run.done.catch((e) => {
                    this.log(`intake of ${s.ref.id}: ${e.message}`);
                    if (submission)
                        this.o.answer?.(submission, { refused: [e.message] });
                }).finally(() => { s.intake = null; });
            }
        }
        const names = jobsIn(s.source, 'pending');
        for (const n of s.waiting.keys())
            if (!names.includes(n))
                s.waiting.delete(n);
        for (const n of names) {
            if (s.waiting.has(n))
                continue;
            const dir = join(s.source.folders.pending, n);
            try {
                s.waiting.set(n, { implied: readJson(impliedFile(dir)), state: readJson(stateFile(dir)) });
            }
            catch (e) {
                this.toError(s.source, n, dir, [`its folder can't be read: ${e.message}`], [again(s.source)]);
            }
        }
        const jobs = this.jobsOf(s).length;
        if (s.prepared === 'no' && this.mayStart(s) && Object.values(this.steering.limits).some((n) => n > 0) && (s.waiting.size || jobs))
            void this.prepare(s, s.source);
        if (s.prepared === 'yes' && !s.waiting.size && !s.intake && !jobs)
            s.prepared = 'no';
    }
    // Where a job just taken in stands: its priority in the one order, and the jobs not over that are ahead of it.
    placeOf(source, ref, name) {
        const priorityOf = (j, s, r) => (j.priority ?? s.manifest.default_priority) + r.priority_offset;
        const at = whereIsName(source, name);
        const priority = priorityOf(readJson(impliedFile(at)), source, ref);
        const waiting = this.sources.flatMap((s) => (s.source ? [...s.waiting].filter(([n]) => s.ref !== ref || n !== name).map(([, w]) => priorityOf(w.implied, s.source, s.ref)) : []));
        const running = [...this.jobs.values()].filter((j) => !j.failed && !(j.source === source && j.name === name)).map((j) => j.priority);
        return { source: ref.id, priority, ahead: [...waiting, ...running].filter((p) => p >= priority).length };
    }
    jobsOf(s) {
        return [...this.jobs.values()].filter((j) => j.source.key === s.ref.id);
    }
    // Runs a source's prepare steps in order. One that fails holds the source.
    async prepare(s, source) {
        s.prepared = 'running';
        for (const p of source.manifest.prepare ?? []) {
            if (!this.mayStart(s)) {
                s.prepared = 'no';
                return;
            }
            this.log(`${source.key}: preparing: ${p.name}`);
            s.preparing = p.name;
            let failure;
            try {
                s.step = runCommand(source, p.command, {}, p.timeout_s, (l) => this.log(`[${source.key} ${p.name}] ${l}`));
                const r = await s.step.done;
                failure = r.ok ? null : r.reason;
            }
            catch (e) {
                failure = e.message;
            }
            s.step = null;
            s.preparing = null;
            if (failure !== null) {
                s.held = `${p.name} failed: ${failure}`;
                s.prepared = 'no';
                this.log(`${source.key} is held: ${s.held}`);
                return;
            }
        }
        s.prepared = 'yes';
    }
    // Reads a running job's folder. Its source's worker types and the machine may have changed since it was taken in, so
    // it is checked again. Returns whether it runs.
    load({ source, ref }, name) {
        const s = source;
        const dir = join(s.folders.running, name);
        let what;
        try {
            const job = new JobRun(s, name, dir, ref.priority_offset, this.log);
            what = checkImplied(s, name, job.implied, this.o.settings);
            if (!what.length) {
                job.noteRunBy();
                this.jobs.set(job.key, job);
                return true;
            }
        }
        catch (e) {
            what = [`its folder can't be read: ${e.message}`];
        }
        this.toError(s, name, dir, what, [again(s)]);
        return false;
    }
    toError(s, name, dir, what, fix) {
        const dest = join(s.folders.error, name);
        if (existsSync(dest))
            move(dest, `${dest}.${stamp()}`); // an older refusal of the same name
        writeErrorText(dir, what, fix);
        move(dir, dest);
        this.failed.add(name);
        this.log(`${s.key}/${name} failed: ${what[0]}`);
    }
    // Makes a job's next tasks, and closes it once it is complete, or has failed and nothing of it runs.
    advance(job) {
        let complete = false;
        try {
            complete = job.advance(this.cfg.ready_low, this.cfg.ready_high);
            job.rollUp();
        }
        catch (e) {
            job.problem = e.message;
            job.failed = true;
        }
        if (!complete && !job.failed)
            return;
        for (const w of this.workers.values()) {
            if (w.busy?.job === job)
                return;
            for (const h of w.runner?.held.values() ?? [])
                if (h.job === job)
                    return;
        }
        for (const { runner: r } of this.workers.values()) {
            for (const [key, j] of r?.told ?? [])
                if (j === job) {
                    r.told.delete(key);
                    r.lines.push({ type: 'forget', key });
                }
        }
        if (job.failed) {
            const { what, fix } = job.whatFailed();
            this.toError(job.source, job.name, job.dir, what, fix);
            this.jobs.delete(job.key);
            return;
        }
        const { done } = job.source.folders;
        if (done) {
            const dest = join(done, job.name);
            if (existsSync(dest))
                move(dest, `${dest}.${stamp()}`);
            move(job.dir, dest);
        }
        else
            removeTree(job.dir);
        this.jobs.delete(job.key);
        this.failed.delete(job.name);
        this.log(`${job.key} finished`);
    }
    // ---------- workers ----------
    spawnWorker() {
        const id = `w${this.generation}-${++this.workerCount}`;
        const dir = join(this.files.workers, id);
        const proc = spawn(process.execPath, [WORKER, '--dir', dir, '--engine-pid', String(process.pid), '--heartbeat-ms', String(this.cfg.heartbeat_ms), '--flush-ms', String(this.cfg.flush_ms)], { stdio: 'ignore', windowsHide: true });
        proc.on('error', (e) => this.log(`worker ${id} couldn't start: ${e.message}`));
        const w = { id, dir, proc, seq: 0, busy: null, runner: null, since: Date.now(), idleSince: Date.now(), stopping: false };
        this.workers.set(id, w);
        return w;
    }
    freeWorker() {
        for (const w of this.workers.values())
            if (!w.busy && !w.runner && !w.stopping)
                return w;
        return this.spawnWorker();
    }
    send(w, m) {
        const seq = ++w.seq;
        writeJson(join(w.dir, 'inbox', `${seq}.json`), { ...m, seq });
        return seq;
    }
    stopWorker(w) {
        if (w.stopping)
            return;
        this.flush(w);
        w.stopping = true;
        this.send(w, { kind: 'stop' });
    }
    kill(w) {
        const child = tryReadJson(join(w.dir, 'heartbeat.json'), null)?.child_pid;
        if (child && (w.busy || w.runner))
            killTree(child);
        if (w.proc.pid && w.proc.exitCode === null && w.proc.signalCode === null)
            killTree(w.proc.pid);
        this.workers.delete(w.id);
    }
    // Applies what each worker wrote, a runner's answers in order and its end last.
    readReplies() {
        for (const w of this.workers.values()) {
            const out = join(w.dir, 'outbox');
            const replies = listDir(out).map((f) => ({ f, r: readJson(join(out, f)) }));
            const order = (r) => (r.kind === 'answers' ? r.n : Infinity);
            for (const { f, r } of replies.sort((a, b) => (order(a.r) < order(b.r) ? -1 : 1))) {
                if (r.kind === 'answers')
                    for (const a of r.answers)
                        this.applyAnswer(w, a);
                else if (r.kind === 'runner_over' && w.runner) {
                    const how = r.asked ? 'ended' : `exited on its own (code ${r.code})`;
                    this.log(`runner ${w.id} of ${w.runner.type} ${how}`);
                    this.runnerLost(w, `its runner ${how}`, !r.asked);
                    w.runner = null;
                    w.idleSince = Date.now();
                }
                else if (r.kind === 'task' && w.busy?.seq === r.seq) {
                    w.busy.job.endTry(w.busy.task, w.busy.try, r);
                    w.busy = null;
                    w.idleSince = Date.now();
                }
                rmSync(join(out, f), { force: true });
            }
        }
    }
    applyAnswer(w, { answer, ended }) {
        const r = w.runner;
        const h = r?.held.get(answer.seq);
        if (!r || !h)
            return;
        r.held.delete(answer.seq);
        const at = Date.parse(ended);
        const busy_ms = Math.max(0, at - Math.max(h.sent, r.lastAnswer));
        r.lastAnswer = at;
        r.progress = r.idleSince = Date.now();
        if (answer.ok) {
            const line = { i: h.i, entry: h.fanOut.entries[h.i] ?? null, result: answer.result ?? {}, runner: w.id, try: h.try, sent: new Date(h.sent).toISOString(), ended, busy_ms };
            h.job.fanIn(h.fanOut, h.task, line);
        }
        else
            h.job.endTry(h.task, h.try, { outcome: answer.bad_input ? 'bad_input' : 'failed', error: answer.error ?? 'failed', fix: answer.fix ?? null, log: r.log });
    }
    // A runner is over: what it held goes back to pending. With `blame`, the task it was running counts a failed try:
    // the highest priority one, then the first it was sent (task.ts), which is a guess when a higher one came meanwhile.
    runnerLost(w, why, blame) {
        const r = w.runner;
        const held = [...r.held.values()].sort((a, b) => b.job.priority - a.job.priority); // stable: then as sent
        held.forEach((h, n) => h.job.endTry(h.task, h.try, blame && n === 0
            ? { outcome: 'runner_lost', error: why, log: r.log }
            : { outcome: 'interrupted', error: `${why} while it held this task`, log: r.log }));
        r.held.clear();
    }
    // A worker that exited, went silent, or ran past its task's timeout (a runner: held tasks that long without
    // finishing one) is killed and its task handled.
    checkWorkers() {
        const now = Date.now();
        for (const w of [...this.workers.values()]) {
            const exited = w.proc.exitCode !== null || w.proc.signalCode !== null || !isAlive(w.proc.pid ?? -1);
            if (w.stopping && exited && !w.busy && !w.runner) {
                this.workers.delete(w.id);
                removeTree(w.dir);
                continue;
            }
            const beat = tryReadJson(join(w.dir, 'heartbeat.json'), null);
            const silent = now - (beat ? Date.parse(beat.at) : w.since) > this.cfg.worker_dead_after_ms;
            const r = w.runner;
            const limit = r?.held.size ? r.progress + Math.max(...[...r.held.values()].map((h) => h.timeout_s)) * 1000 : w.busy?.deadline ?? Infinity;
            const late = now > limit + this.cfg.timeout_grace_ms;
            if (!exited && !silent && !late)
                continue;
            if (exited && listDir(join(w.dir, 'outbox')).length)
                continue; // its last words are read next tick
            const why = exited ? 'exited' : silent ? 'stopped answering' : 'ran past its time';
            this.log(`worker ${w.id} ${why}`);
            this.kill(w);
            if (r)
                this.runnerLost(w, late ? 'its runner held tasks too long without finishing one' : `its runner's worker ${why}`, true);
            if (w.busy)
                w.busy.job.endTry(w.busy.task, w.busy.try, late ? { outcome: 'timeout', error: "timed out, and its worker didn't stop it" } : { outcome: 'worker_crash', error: `its worker ${why}` });
            removeTree(w.dir);
        }
    }
    // ---------- choosing what runs ----------
    amounts(s, takes) {
        return Object.fromEntries(Object.entries(takes).map(([k, n]) => [k in s.counters ? counter(s, k) : k, n]));
    }
    used() {
        const used = {};
        for (const w of this.workers.values())
            for (const [k, n] of Object.entries(w.busy?.takes ?? w.runner?.takes ?? {}))
                used[k] = (used[k] ?? 0) + n;
        return used;
    }
    // The most of each resource and counter that may be used now.
    limits() {
        const limits = { ...this.steering.limits };
        for (const { source: s } of this.sources)
            if (s)
                Object.assign(limits, this.amounts(s, s.counters));
        return limits;
    }
    // Every ready task in the one order: priority, then age.
    line() {
        const line = [];
        for (const s of this.sources) {
            if (s.prepared !== 'yes' || !this.mayStart(s))
                continue;
            for (const job of this.jobsOf(s)) {
                if (!job.failed)
                    for (const id of job.pending)
                        line.push({ job, id, type: job.typeOf(id), age: Date.parse(job.tasks.get(id).file.ready) });
            }
        }
        return line.sort((a, b) => b.job.priority - a.job.priority || a.age - b.age);
    }
    // Runners that need an allowance that is off, or that hold what is used over a limit, drain: those holding the least
    // first, until what is left fits.
    drainOver() {
        const limits = this.limits();
        const used = this.used();
        const drain = (r, why) => {
            if (why)
                this.log(`a runner of ${r.type} drains: ${why}`);
            r.draining = true;
            for (const [k, n] of Object.entries(r.takes))
                used[k] -= n;
        };
        const runners = [...this.workers.values()].flatMap((w) => w.runner ?? []).sort((a, b) => a.held.size - b.held.size);
        for (const r of runners)
            if (r.draining || r.ending)
                drain(r, '');
        for (const r of runners) {
            if (r.draining)
                continue;
            const off = r.wt.needs?.find((a) => !this.steering.allowances[a]);
            const over = Object.keys(r.takes).find((k) => r.takes[k] > 0 && used[k] > (limits[k] ?? 0) + EPSILON);
            if (off)
                drain(r, `${off} is off`);
            else if (over)
                drain(r, `more ${over} is used than its limit`);
        }
    }
    // Goes down the line and starts each task that fits; one that doesn't is passed over, except that an exclusive task
    // at the front keeps everything behind it waiting. One that wouldn't fit the limits even alone holds back nothing. While a task waits for room, no new kept-open worker takes what
    // it lacks from behind it. Then makes room by draining, and starts the next pending job. Returns whether it started
    // anything.
    schedule() {
        const used = this.used();
        const limits = this.limits();
        const lacks = (t) => Object.keys(t).filter((k) => t[k] > 0 && (used[k] ?? 0) + t[k] > (limits[k] ?? 0) + EPSILON);
        const take = (t) => { for (const [k, n] of Object.entries(t))
            used[k] = (used[k] ?? 0) + n; };
        const workers = () => [...this.workers.values()];
        const inUse = () => workers().some((w) => w.busy || w.runner);
        let started = false;
        this.short = [];
        if (workers().some((w) => w.busy?.exclusive))
            return false;
        const reserved = new Set(); // what the tasks passed over lack
        const noRoom = [];
        let drainAll = false;
        for (const t of this.line()) {
            const s = t.job.source;
            const off = needsOf(s, t.type).filter((a) => !this.steering.allowances[a]);
            if (off.length) {
                this.short.push({ t, for: `the allowance ${off[0]}` });
                continue;
            }
            const takes = this.amounts(s, takesOf(s, t.type));
            const never = Object.keys(takes).find((k) => takes[k] > (limits[k] ?? 0) + EPSILON);
            if (never) {
                this.short.push({ t, for: `a higher limit of ${named(s, never)}` });
                continue;
            }
            if (t.type.exclusive && inUse()) {
                this.short.push({ t, for: 'the machine to itself' });
                if (!noRoom.length) {
                    drainAll = true;
                    break;
                }
                noRoom.push({ t, lacks: [] });
                continue;
            }
            const kept = isKeptOpen(s, t.type);
            if (kept) {
                const w = workers().find((x) => x.runner && this.hasRoom(x.runner, t));
                if (w) {
                    this.begin(w, t, () => this.feed(w, t));
                    started = true;
                    continue;
                }
            }
            const missing = lacks(takes);
            if (kept)
                for (const k of reserved)
                    if (takes[k] > 0 && !missing.includes(k))
                        missing.push(k);
            if (missing.length) {
                this.short.push({ t, for: missing.map((k) => named(s, k)).join(', ') });
                noRoom.push({ t, lacks: missing });
                for (const k of missing)
                    reserved.add(k);
                continue;
            }
            const w = this.freeWorker();
            this.begin(w, t, () => { if (kept) {
                this.startRunner(w, t);
                this.feed(w, t);
            }
            else
                this.assign(w, t, takes); });
            take(takes);
            started = true;
            if (t.type.exclusive)
                return true;
        }
        this.drain(drainAll, noRoom);
        return (!drainAll && this.startJob(lacks)) || started;
    }
    // Starts a task; one that can't be (its program is gone, say) counts a failed try, so it doesn't stop the others.
    begin(w, { job, id }, start) {
        try {
            start();
        }
        catch (e) {
            const t = job.tasks.get(id);
            const n = t.state === 'running' ? t.file.try : job.startTry(id, w.id);
            job.endTry(id, n, { outcome: 'failed', error: `couldn't start the task: ${e.message}` });
        }
    }
    // Every runner when an exclusive task waits; else, one at a time, a runner that holds what a waiting task lacks and
    // works for a lower priority than it (an idle one works for none). A runner that could run a waiting task itself is
    // kept for it: it isn't drained for that task, nor for one behind it.
    drain(all, noRoom) {
        let runners = [...this.workers.values()].filter((w) => w.runner && !w.runner.ending);
        if (all) {
            for (const w of runners)
                w.runner.draining = true;
            return;
        }
        if (runners.some((w) => w.runner.draining))
            return;
        const priority = (w) => Math.max(-Infinity, ...[...w.runner.held.values()].map((h) => h.job.priority));
        runners.sort((a, b) => priority(a) - priority(b) || a.runner.held.size - b.runner.held.size);
        for (const { t, lacks } of noRoom) {
            runners = runners.filter((x) => !this.canRun(x.runner, t));
            const w = runners.find((x) => priority(x) < t.job.priority && lacks.some((k) => (x.runner.takes[k] ?? 0) > 0));
            if (!w)
                continue;
            w.runner.draining = true;
            this.log(`runner ${w.id} of ${w.runner.type} drains to make room for ${t.job.key}'s ${t.id}`);
            return;
        }
    }
    // Starts the first pending job, in the one order, that outranks every running one or has room for a first task.
    startJob(lacks) {
        const waiting = this.sources.flatMap((s) => (s.source && s.prepared === 'yes' && this.mayStart(s) ? [...s.waiting] : []).map(([name, w]) => ({ s, source: s.source, name, ...w, priority: (w.implied.priority ?? s.source.manifest.default_priority) + s.ref.priority_offset })));
        waiting.sort((a, b) => b.priority - a.priority || a.state.taken_in.localeCompare(b.state.taken_in));
        const top = Math.max(-Infinity, ...[...this.jobs.values()].filter((j) => !j.failed).map((j) => j.priority));
        for (const { s, source, name, implied, state, priority } of waiting) {
            if (priority <= top && !this.hasRoomForFirst(source, implied, state, lacks))
                continue;
            move(join(source.folders.pending, name), join(source.folders.running, name));
            s.waiting.delete(name);
            if (this.load(s, name))
                this.log(`${source.key}/${name} started (priority ${priority})`);
            return true;
        }
        return false;
    }
    hasRoomForFirst(s, j, state, lacks) {
        if (Object.keys(state.runs).length)
            return true; // resumed part way: where it goes on is only known once it runs
        const items = { pre: j.items.pre ?? [], parts: j.items.parts ?? {}, post: j.items.post ?? [] };
        const first = layOut(items, j.parts ?? [], () => undefined, (t) => isKeptOpen(s, j.task_types[t])).filter((r) => r.kind === 'task' && !r.start.length && !r.after.length);
        return !first.length || first.some((r) => !lacks(this.amounts(s, takesOf(s, j.task_types[r.item.type]))).length);
    }
    // Starts one task on a free worker: its try's folder with the task file, then the message.
    assign(w, t, takes) {
        const { job, id, type } = t;
        const s = job.source;
        const n = job.startTry(id, w.id);
        const folders = { source: s.root, work: workDir(job.dir, id), try: tryDir(job.dir, id, n), scratch: join(w.dir, 'scratch') };
        const input = job.input(id);
        const file = join(folders.try, 'task.json');
        writeJson(file, { ...input, try: n, folders });
        const values = { source: s.root, task_file: file, work_dir: folders.work, try_dir: folders.try, scratch: folders.scratch, try: String(n), type: input.type };
        const seq = this.send(w, {
            kind: 'task', command: fillCommand(s, type.command ?? s.manifest.task.command, values), cwd: folders.work, env: fillEnv(s, values), log: join(folders.try, 'log.txt'),
            try_dir: folders.try, timeout_ms: type.timeout_s * 1000, low_priority: type.low_priority ?? s.workerTypes[workerOf(type)]?.low_priority ?? false,
        });
        w.busy = { job, task: id, try: n, seq, takes, exclusive: !!type.exclusive, since: Date.now(), deadline: Date.now() + type.timeout_s * 1000 };
    }
    // ---------- runners ----------
    startRunner(w, t) {
        const s = t.job.source;
        const type = workerOf(t.type);
        const wt = s.workerTypes[type];
        const log = join(this.files.runners, `${w.id}-${w.seq + 1}.log`);
        const values = { source: s.root, scratch: join(w.dir, 'scratch') };
        const seq = this.send(w, { kind: 'runner', command: fillCommand(s, wt.command, values), cwd: s.root, env: fillEnv(s, values), low_priority: !!wt.low_priority, log });
        const now = Date.now();
        w.runner = { source: s, type, wt, takes: this.amounts(s, wt.takes), seq, log, since: now, held: new Map(), sent: 0, told: new Map(), progress: now, lastAnswer: now, idleSince: now, draining: false, ending: false, lines: [] };
        this.log(`runner ${w.id} of ${type} started`);
    }
    // Whether a task is of a runner's worker type, and the runner still takes tasks.
    canRun(r, t) {
        return !r.draining && !r.ending && r.source === t.job.source && r.type === workerOf(t.type);
    }
    // Whether a runner may be given a task now: what it holds, the running one included, adds up to less than one worker.
    // The task's own share doesn't matter.
    hasRoom(r, t) {
        let full = 0;
        for (const h of r.held.values())
            full += h.share;
        return this.canRun(r, t) && full < 1 - EPSILON;
    }
    feed(w, { job, id, type }) {
        const r = w.runner;
        const file = job.tasks.get(id).file;
        const fanOut = job.fanOuts.get(id.slice(0, id.lastIndexOf('.', id.lastIndexOf('.') - 1)));
        const i = file.entry_index;
        const key = `${job.key}/${fanOut.key}`;
        if (!r.told.has(key)) {
            r.told.set(key, job);
            r.lines.push({ type: 'job', key, input: fanOut.input, priority: job.priority });
        }
        const n = job.startTry(id, w.id);
        const seq = ++r.sent;
        const now = Date.now();
        if (!r.held.size)
            r.progress = now;
        r.lines.push({ type: 'task', seq, key, i, try: n, entry: fanOut.entries[i] ?? null });
        r.held.set(seq, { job, fanOut, i, task: id, try: n, sent: now, share: type.share, timeout_s: type.timeout_s });
    }
    flush(w) {
        const r = w.runner;
        if (!r?.lines.length || r.ending || w.stopping)
            return;
        this.send(w, { kind: 'lines', lines: r.lines });
        r.lines = [];
    }
    // Ends the runners that hold nothing: the last of its type after its linger, and any other at once, as is one that
    // drains or whose source may start nothing. A worker with nothing to do ends after a while too.
    endIdle() {
        const now = Date.now();
        const live = [...this.workers.values()].filter((w) => w.runner && !w.runner.ending);
        for (const w of live) {
            const r = w.runner;
            if (r.held.size)
                continue;
            const last = !live.some((x) => x !== w && x.runner.source === r.source && x.runner.type === r.type && !x.runner.draining && !x.runner.ending);
            if (this.mayStart(this.stateOf(r.source)) && !r.draining && last && now - r.idleSince < r.wt.linger_s * 1000)
                continue;
            this.flush(w);
            r.ending = true;
            this.send(w, { kind: 'end' });
        }
        for (const w of this.workers.values())
            if (!w.busy && !w.runner && now - w.idleSince > this.cfg.worker_idle_ms)
                this.stopWorker(w);
    }
    // ---------- heartbeat ----------
    beat(stopped) {
        this.lastBeat = Date.now();
        const used = this.used();
        const iso = (ms) => new Date(ms).toISOString();
        const beat = {
            pid: process.pid, at: iso(this.lastBeat), stopping: this.stopping, restarting: this.restarting, stopped,
            on: this.steering.on, preset: this.steering.preset, preset_changed: this.steering.preset_changed,
            resources: Object.fromEntries(Object.entries(this.o.settings.resources).map(([k, total]) => [k, { total, limit: this.steering.limits[k] ?? total, used: used[k] ?? 0, open_ended: openEnded(k) }])),
            allowances: this.steering.allowances,
            sources: this.sources.map(({ ref, source: s, preparing, broken, held }) => ({
                ...ref, name: s?.manifest.name ?? ref.id, preparing, held: broken ?? held,
                counters: Object.fromEntries(Object.entries(s?.counters ?? {}).map(([k, size]) => [k, { size, used: used[counter(s, k)] ?? 0 }])),
            })),
            waiting: this.short.map(({ t, for: why }) => ({ source: t.job.source.key, job: t.job.name, task: t.id, for: why })),
            workers: [...this.workers.values()].map(({ id, proc, busy: b, runner: r }) => ({
                id, pid: proc.pid ?? -1,
                task: b && { source: b.job.source.key, job: b.job.name, task: b.task, try: b.try, since: iso(b.since) },
                runner: r && { source: r.source.key, type: r.type, since: iso(r.since), holding: r.held.size, draining: r.draining || r.ending },
            })),
        };
        writeJson(this.files.beat, beat);
    }
}
