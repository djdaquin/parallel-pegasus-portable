// The service's own side of the engine: its config, the controls the owner moves while it runs, and the requests that
// move them. All it gives the engine is its Steering (control.ts). Why each exists: knowledge/engine-notes/control-and-status.md.
//
// It lives in a home folder:
//   parallel_pegasus.json         the defaults: { machine: { resources, allowances }, presets, scheduler? }
//   parallel_pegasus.local.json   this machine's own values, laid over the defaults key by key, and its sources:
//                                 { machine?, presets?, scheduler?, sources: { <id>: { path, priority_offset } } }
//   run/                          the engine's runtime folder (control.ts), and here also:
//   run/controls.json             Controls: what was moved and submitted, kept over a restart. Only the service writes it
//   run/requests/<time>.json      Request: one per control command, removed once it is done
//   run/submits/<id>/<job>.json   a submitted job file, until it is taken in or refused. The command puts it there before
//                                 its request
//   run/submits/<id>.json         Answer (control.ts): what came of it, for the command, which removes it
//
// A preset, all of it optional: limits (a resource it leaves out is at its total, and only an open-ended one, see
// settings.ts, goes over it), allowances, and on, for the whole queue. An allowance or on it leaves out stays as it is.
//
// The config's sources and presets are read again whenever a file of it changes; its machine and scheduler at a start.
import { existsSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { findSource } from "./control.js";
import { isObject, loadSource, MANIFEST, NAME_RE, peekSource } from "./definitions.js";
import { isDir, listDir, readJson, removeTree, samePath, stamp, tryReadJson, writeJson, writeText } from "./files.js";
import { waitingIn } from "./intake.js";
import { jobsIn } from "./jobs.js";
import { openEnded, settingsFrom } from "./settings.js";
const START = { on: true, preset: null, limits: {}, allowances: {}, sources_off: [], submitted: {}, submissions: [] };
const STALE_MS = 24 * 3600 * 1000; // what a submit command that was cut short left is removed after this long
export const homeFiles = (home) => ({
    shared: join(home, 'parallel_pegasus.json'),
    local: join(home, 'parallel_pegasus.local.json'),
    run: join(home, 'run'),
    controls: join(home, 'run', 'controls.json'),
    requests: join(home, 'run', 'requests'),
    submits: join(home, 'run', 'submits'),
});
const readControls = (home) => ({ ...START, ...tryReadJson(homeFiles(home).controls, {}) });
// ---------- the config ----------
function readConfigFile(file, keys, missing, problems) {
    let c;
    try {
        c = readJson(file);
    }
    catch (e) {
        if (e.code === 'ENOENT' && missing)
            return missing;
        problems.push(`${file}: ${e.message}`);
        return {};
    }
    if (!isObject(c)) {
        problems.push(`${file} must be an object`);
        return {};
    }
    for (const [k, v] of Object.entries(c)) {
        if (!keys.includes(k))
            problems.push(`${file}: unknown key '${k}'`);
        else if (!isObject(v)) {
            problems.push(`${file}: ${k} must be an object`);
            delete c[k];
        }
    }
    return c;
}
// The home's config. Throws with every problem in it.
export function readConfig(home) {
    const files = homeFiles(home);
    const problems = [];
    const shared = readConfigFile(files.shared, ['machine', 'presets', 'scheduler'], null, problems);
    const local = readConfigFile(files.local, ['machine', 'presets', 'scheduler', 'sources'], {}, problems);
    const fail = () => new Error(`the service's config can't be used:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    if (problems.length)
        throw fail();
    let settings = { resources: {}, allowances: {}, scheduler: {} };
    try {
        settings = settingsFrom({ resources: {}, allowances: {} }, ...[shared, local].map((c) => ({ ...c.machine, ...(c.scheduler ? { scheduler: c.scheduler } : {}) })));
    }
    catch (e) {
        problems.push(e.message);
    }
    const presets = {};
    for (const c of [shared, local])
        for (const [name, p] of Object.entries(c.presets ?? {})) {
            if (!isObject(p)) {
                problems.push(`presets.${name} must be an object`);
                continue;
            }
            const under = presets[name] ?? {};
            presets[name] = { ...under, ...p, limits: { ...under.limits, ...p.limits }, allowances: { ...under.allowances, ...p.allowances } };
        }
    for (const [name, p] of Object.entries(presets)) {
        for (const k of Object.keys(p))
            if (!['limits', 'allowances', 'on'].includes(k))
                problems.push(`presets.${name}: unknown key '${k}'`);
        if (p.on !== undefined && typeof p.on !== 'boolean')
            problems.push(`presets.${name}.on must be true or false`);
        for (const [k, n] of Object.entries(p.limits)) {
            if (!(k in settings.resources))
                problems.push(`presets.${name}.limits: the machine has no resource '${k}'`);
            else if (!(typeof n === 'number' && n >= 0))
                problems.push(`presets.${name}.limits.${k} must be a number, 0 or more`);
        }
        for (const [k, v] of Object.entries(p.allowances)) {
            if (!(k in settings.allowances))
                problems.push(`presets.${name}.allowances: the machine has no allowance '${k}'`);
            else if (typeof v !== 'boolean')
                problems.push(`presets.${name}.allowances.${k} must be true or false`);
        }
    }
    const sources = local.sources ?? {};
    for (const [id, s] of Object.entries(sources)) {
        if (!isObject(s) || typeof s.path !== 'string' || !Number.isFinite(s.priority_offset))
            problems.push(`sources.${id} must be { path, priority_offset }`);
    }
    if (problems.length)
        throw fail();
    return { settings, presets, sources };
}
// ---------- registering ----------
function writeSources(home, change) {
    const { local } = homeFiles(home);
    const c = tryReadJson(local, {});
    const sources = { ...c.sources };
    change(sources);
    writeJson(local, { ...c, sources });
}
// Adds a source once everything it defines passes against the machine; one already there gets the new offset and keeps
// its path as first spelled, so the engine goes on serving it. Throws with every problem.
export function register(home, path, offset) {
    const { settings, sources } = readConfig(home);
    const source = loadSource(path, settings);
    for (const [id, s] of Object.entries(sources)) {
        const same = samePath(s.path, source.root);
        if (id === source.id && !same)
            throw new Error(`the id '${id}' is taken, by ${s.path}`);
        if (id !== source.id && same)
            throw new Error(`${source.root} is already registered, as '${id}': unregister that first`);
    }
    if (Object.keys(readControls(home).submitted).some((p) => samePath(p, source.root)))
        throw new Error(`${source.root} has a submitted job that isn't over: wait for it to finish, or retry or dismiss it, then register`);
    writeSources(home, (all) => { all[source.id] = { path: all[source.id]?.path ?? source.root, priority_offset: offset ?? all[source.id]?.priority_offset ?? 0 }; });
    return source;
}
// Removes a source that has no job pending or running. One that isn't there any more has none.
export function unregister(home, id) {
    const entry = readConfig(home).sources[id];
    if (!entry)
        throw new Error(`no source '${id}' is registered`);
    const s = peekSource(entry.path);
    const jobs = s ? ['pending', 'running'].flatMap((p) => jobsIn(s, p)) : [];
    if (jobs.length)
        throw new Error(`${id} still has jobs pending or running: ${jobs.join(', ')}`);
    writeSources(home, (all) => { delete all[id]; });
}
// ---------- requests ----------
// What is wrong with a request, null when it can be done.
export function checkRequest(r, c, sources) {
    const oneOf = (what, name, all) => {
        const names = Array.isArray(all) ? all : Object.keys(all);
        return names.includes(name) ? null : `there is no ${what} '${name}' (there is ${names.join(', ') || 'none'})`;
    };
    const source = (id) => oneOf('source', id, sources.map((s) => s.id));
    switch (r.do) {
        case 'preset': return oneOf('preset', r.name, c.presets);
        case 'limit': {
            const total = c.settings.resources[r.resource];
            const unknown = oneOf('resource', r.resource, c.settings.resources);
            if (unknown || openEnded(r.resource))
                return unknown ?? (Number.isInteger(r.amount) && r.amount >= 0 ? null : `${r.resource} takes a whole number, 0 or more`);
            return r.amount >= 0 && r.amount <= total ? null : `${r.resource} takes a number from 0 to its total, ${total}`;
        }
        case 'allow': return oneOf('allowance', r.allowance, c.settings.allowances);
        case 'source': return source(r.id);
        case 'project': return oneOf('project', r.id, [...new Set(sources.map((s) => s.project))]);
        case 'retry':
        case 'dismiss':
        case 'stop-job':
        case 'resume':
        case 'cancel':
        case 'priority':
            return source(r.id) ?? (!NAME_RE.test(r.job) ? `'${r.job}' can't be a job's name` : r.do === 'priority' && !Number.isFinite(r.priority) ? 'a priority must be a number' : null);
        case 'submit':
            if (r.place !== undefined && !Number.isFinite(r.place))
                return 'a priority must be a number';
            return /^[\w-]+$/.test(r.id) && NAME_RE.test(r.job) ? null : `'${r.job}' can't be a job's name: use letters, digits, - and _, at most 64`;
        case 'queue': return null;
        default: return `it can't do '${String(r.do)}'`;
    }
}
let asked = 0;
export function sendRequest(home, r) {
    writeJson(join(homeFiles(home).requests, `${stamp()}-${process.pid}-${asked++}.json`), r);
}
const answerFile = (home, id) => join(homeFiles(home).submits, `${id}.json`);
// Hands the service a job file's text, as a job of a folder. Returns the submission's id.
export function submit(home, path, project, job, text, place) {
    const id = `${stamp()}-${process.pid}-${asked}`;
    writeText(join(homeFiles(home).submits, id, `${job}.json`), text);
    sendRequest(home, { do: 'submit', id, path, project, job, ...(place === undefined ? {} : { place }) });
    return id;
}
// What came of a submission, null while it waits. Once read it is gone.
export function takeAnswer(home, id) {
    const file = answerFile(home, id);
    const answer = tryReadJson(file, null);
    if (answer)
        rmSync(file, { force: true });
    return answer;
}
// ---------- steering ----------
export class Service {
    home;
    settings; // as they were at the start
    config;
    controls;
    seen;
    looked = 0; // when the submitted folders were last looked through
    missing = new Map(); // since when a submitted folder has no manifest
    now;
    constructor(home) {
        this.home = home;
        this.seen = this.configStamp();
        this.config = readConfig(home);
        this.settings = this.config.settings;
        this.controls = readControls(home);
        this.now = this.steering();
    }
    // Removes what submit commands that were cut short left behind.
    clean() {
        const { submits } = homeFiles(this.home);
        for (const n of listDir(submits)) {
            const at = statSync(join(submits, n), { throwIfNoEntry: false })?.mtimeMs ?? Infinity;
            if (Date.now() - at > STALE_MS && !this.controls.submissions.some((x) => x.id === n))
                removeTree(join(submits, n));
        }
    }
    // What the engine asks for each tick: does what was requested meanwhile, and says how things stand.
    steer = (engine) => {
        const reread = this.rereadConfig(engine.log);
        const asked = this.doRequests(engine);
        if (this.forget() || asked || reread)
            this.now = this.steering();
        return this.now;
    };
    // Told by the engine. The answer is written first: a crash before the file goes only has it asked and answered again.
    answer = (s, answer) => {
        writeJson(answerFile(this.home, s.id), answer);
        removeTree(join(homeFiles(this.home).submits, s.id));
    };
    // How things stand by the config and the controls.
    steering() {
        const { on, preset, sources_off } = this.controls;
        const limits = this.limitsOf(this.controls.limits);
        const allowances = Object.fromEntries(Object.entries(this.settings.allowances).map(([k, v]) => [k, this.controls.allowances[k] ?? v]));
        const p = preset === null ? undefined : this.config.presets[preset];
        const differs = (want, have) => Object.keys(want).some((k) => k in have && want[k] !== have[k]);
        const changed = !!p && (differs(this.limitsOf(p.limits ?? {}), limits) || differs(p.allowances ?? {}, allowances) || (p.on ?? on) !== on);
        const isOn = (id) => !sources_off.includes(id);
        const registered = Object.entries(this.config.sources).map(([id, s]) => ({ id, project: id, registered: true, path: resolve(s.path), priority_offset: s.priority_offset, on: isOn(id) }));
        const submitted = Object.entries(this.controls.submitted).map(([path, project]) => ({ id: path, project, registered: false, path, priority_offset: this.config.sources[project]?.priority_offset ?? 0, on: isOn(path) }));
        return {
            on, preset, preset_changed: changed, limits, allowances,
            sources: [...registered, ...submitted],
            submissions: this.controls.submissions.map((x) => ({ ...x, file: this.fileOf(x) })).filter((x) => existsSync(x.file)),
        };
    }
    fileOf(s) { return join(homeFiles(this.home).submits, s.id, `${s.name}.json`); }
    // Drops the submissions that are over, and the submitted folders with nothing of them left: at once when the folder is
    // gone, and otherwise looked at each heartbeat. One that has only lost its manifest gets as long as an engine does.
    // Returns whether any was dropped.
    forget() {
        const { submitted, submissions } = this.controls;
        if (!submissions.length && !Object.keys(submitted).length)
            return false;
        const waiting = submissions.filter((x) => existsSync(this.fileOf(x)));
        const { heartbeat_ms, engine_dead_after_ms } = this.settings.scheduler;
        const look = Date.now() - this.looked >= heartbeat_ms;
        if (look)
            this.looked = Date.now();
        const isGone = (path) => {
            if (!isDir(path))
                return true;
            if (existsSync(join(path, MANIFEST))) {
                this.missing.delete(path);
                return false;
            }
            if (!this.missing.has(path))
                this.missing.set(path, Date.now());
            return Date.now() - this.missing.get(path) > engine_dead_after_ms;
        };
        const isOver = (ref) => {
            if (waiting.some((x) => x.source === ref.id))
                return false;
            const s = peekSource(ref.id, ref);
            return !!s && !waitingIn(s).length && ['pending', 'running', 'error'].every((p) => !jobsIn(s, p).length);
        };
        const gone = Object.keys(submitted).filter(isGone);
        const over = look ? Object.keys(submitted).filter((p) => !gone.includes(p) && isOver({ id: p, registered: false })) : [];
        const known = (id) => id in this.config.sources || (id in submitted && !gone.includes(id) && !over.includes(id));
        const kept = waiting.filter((x) => {
            if (known(x.source))
                return true;
            this.answer({ ...x, file: this.fileOf(x) }, { refused: [`${x.source} is gone`] });
            return false;
        });
        if (!gone.length && !over.length && kept.length === submissions.length)
            return false;
        for (const p of [...gone, ...over])
            this.missing.delete(p);
        this.controls = { ...this.controls, submissions: kept, submitted: Object.fromEntries(Object.entries(submitted).filter(([p]) => known(p))), sources_off: this.controls.sources_off.filter(known) };
        writeJson(homeFiles(this.home).controls, this.controls);
        return true;
    }
    // Every preset as it would set things.
    presets() {
        return Object.fromEntries(Object.entries(this.config.presets).map(([name, p]) => [name, { limits: this.limitsOf(p.limits ?? {}), allowances: p.allowances ?? {}, on: p.on ?? null }]));
    }
    limitsOf(set) {
        return Object.fromEntries(Object.entries(this.settings.resources).map(([k, total]) => [k, openEnded(k) ? set[k] ?? total : Math.min(total, set[k] ?? total)]));
    }
    configStamp() {
        const { shared, local } = homeFiles(this.home);
        return [shared, local].map((f) => { const st = statSync(f, { throwIfNoEntry: false }); return st ? `${st.mtimeMs} ${st.size}` : ''; }).join(', ');
    }
    // A config that can't be used changes nothing until it is fixed.
    rereadConfig(log) {
        const seen = this.configStamp();
        if (seen === this.seen)
            return false;
        this.seen = seen;
        try {
            this.config = readConfig(this.home);
        }
        catch (e) {
            log(`${e.message}\nIt goes on with what it had.`);
            return false;
        }
        if (JSON.stringify(this.config.settings) !== JSON.stringify(this.settings))
            log("the config's machine or scheduler changed: that takes effect at the next restart");
        return true;
    }
    // Requests are done in the order they were made. The controls are saved before the requests are removed, so a crash
    // between the two only sets the same values again.
    doRequests(engine) {
        const { requests, controls } = homeFiles(this.home);
        const names = listDir(requests).sort();
        if (!names.length)
            return false;
        for (const n of names) {
            try {
                const r = readJson(join(requests, n));
                const wrong = isObject(r) ? checkRequest(r, { ...this.config, settings: this.settings }, this.steering().sources) : 'it must be an object';
                if (wrong)
                    throw new Error(wrong);
                this.apply(r, engine);
                engine.log(`asked: ${Object.values(r).join(' ')}`);
            }
            catch (e) {
                engine.log(`the request ${n} can't be done: ${e.message}`);
            }
        }
        writeJson(controls, this.controls);
        for (const n of names)
            rmSync(join(requests, n), { force: true });
        return true;
    }
    apply(r, engine) {
        const c = this.controls;
        if (r.do === 'preset') {
            const p = this.config.presets[r.name];
            this.controls = { ...c, preset: r.name, limits: { ...p.limits }, allowances: { ...c.allowances, ...p.allowances }, on: p.on ?? c.on };
        }
        else if (r.do === 'limit') {
            const { [r.resource]: _, ...limits } = c.limits;
            if (r.amount !== this.settings.resources[r.resource])
                limits[r.resource] = r.amount;
            this.controls = { ...c, limits };
        }
        else if (r.do === 'allow')
            this.controls = { ...c, allowances: { ...c.allowances, [r.allowance]: r.on } };
        else if (r.do === 'queue')
            this.controls = { ...c, on: r.on };
        else if (r.do === 'source' || r.do === 'project') {
            const { sources } = this.steering();
            const ids = r.do === 'source' ? [r.id] : sources.filter((s) => s.project === r.id).map((s) => s.id);
            this.controls = { ...c, sources_off: [...c.sources_off.filter((id) => !ids.includes(id) && sources.some((s) => s.id === id)), ...(r.on ? [] : ids)] };
            if (r.on)
                for (const id of ids)
                    engine.release(id);
        }
        else if (r.do === 'submit') {
            const ref = findSource(this.steering().sources, r.path);
            const source = ref?.id ?? r.path;
            if (c.submissions.some((x) => x.id === r.id))
                return; // done before a crash kept the request from going
            const offset = ref?.priority_offset ?? this.config.sources[r.project]?.priority_offset ?? 0;
            const own = r.place === undefined ? {} : { priority: r.place - offset };
            this.controls = { ...c, submissions: [...c.submissions, { id: r.id, source, name: r.job, ...own }], submitted: ref?.registered ? c.submitted : { ...c.submitted, [source]: r.project } };
        }
        else if (r.do === 'retry')
            engine.retry(r.id, r.job);
        else if (r.do === 'dismiss')
            engine.dismiss(r.id, r.job);
        else {
            const ref = this.steering().sources.find((s) => s.id === r.id);
            if (r.do === 'priority')
                engine.setPriority(ref, r.job, r.priority);
            else if (r.do === 'cancel')
                engine.cancel(ref, r.job);
            else
                engine.setStopped(ref, r.job, r.do === 'stop-job');
        }
    }
    get run() { return homeFiles(this.home).run; }
}
