// The service's own side of the engine: its config, the controls the owner moves while it runs, and the requests that
// move them. All it gives the engine is its Steering (control.ts). Why each exists: knowledge/engine-notes/control-and-status.md.
//
// It lives in a home folder:
//   parallel_pegasus.json         the defaults: { machine: { resources, allowances }, presets, scheduler? }
//   parallel_pegasus.local.json   this machine's own values, laid over the defaults key by key, and its sources:
//                                 { machine?, presets?, scheduler?, sources: { <id>: { path, priority_offset } } }
//   run/                          the engine's runtime folder (control.ts), and here also:
//   run/controls.json             Controls: what was moved, kept over a restart. Only the service writes it
//   run/requests/<time>.json      Request: one per control command, removed once it is done
//
// A preset, all of it optional: limits (a resource it leaves out is at its total), allowances, and on, for the whole
// queue. An allowance or on it leaves out stays as it is.
//
// The config's sources and presets are read again whenever a file of it changes; its machine and scheduler at a start.
import { rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isObject, loadSource, NAME_RE, peekSource } from "./definitions.js";
import { listDir, readJson, stamp, tryReadJson, writeJson } from "./files.js";
import { jobsIn } from "./jobs.js";
import { settingsFrom } from "./settings.js";
const START = { on: true, preset: null, limits: {}, allowances: {}, sources_off: [] };
export const homeFiles = (home) => ({
    shared: join(home, 'parallel_pegasus.json'),
    local: join(home, 'parallel_pegasus.local.json'),
    run: join(home, 'run'),
    controls: join(home, 'run', 'controls.json'),
    requests: join(home, 'run', 'requests'),
});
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
// Adds a source once everything it defines passes against the machine; one already there gets the new offset. Throws
// with every problem.
export function register(home, path, offset) {
    const { settings, sources } = readConfig(home);
    const source = loadSource(path, settings);
    for (const [id, s] of Object.entries(sources)) {
        const same = resolve(s.path) === source.root;
        if (id === source.id && !same)
            throw new Error(`the id '${id}' is taken, by ${s.path}`);
        if (id !== source.id && same)
            throw new Error(`${source.root} is already registered, as '${id}': unregister that first`);
    }
    writeSources(home, (all) => { all[source.id] = { path: source.root, priority_offset: offset ?? all[source.id]?.priority_offset ?? 0 }; });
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
export function checkRequest(r, c) {
    const oneOf = (what, name, all) => (Object.hasOwn(all, name) ? null : `there is no ${what} '${name}' (there is ${Object.keys(all).join(', ') || 'none'})`);
    switch (r.do) {
        case 'preset': return oneOf('preset', r.name, c.presets);
        case 'limit': {
            const total = c.settings.resources[r.resource];
            return oneOf('resource', r.resource, c.settings.resources) ?? (r.amount >= 0 && r.amount <= total ? null : `${r.resource} takes a number from 0 to its total, ${total}`);
        }
        case 'allow': return oneOf('allowance', r.allowance, c.settings.allowances);
        case 'source': return oneOf('source', r.id, c.sources);
        case 'retry': return oneOf('source', r.id, c.sources) ?? (NAME_RE.test(r.job) ? null : `'${r.job}' can't be a job's name`);
        case 'queue': return null;
        default: return `it can't do '${String(r.do)}'`;
    }
}
let asked = 0;
export function sendRequest(home, r) {
    writeJson(join(homeFiles(home).requests, `${stamp()}-${process.pid}-${asked++}.json`), r);
}
// ---------- steering ----------
export class Service {
    home;
    settings; // as they were at the start
    config;
    controls;
    seen;
    now;
    constructor(home) {
        this.home = home;
        this.seen = this.configStamp();
        this.config = readConfig(home);
        this.settings = this.config.settings;
        this.controls = { ...START, ...tryReadJson(homeFiles(home).controls, {}) };
        this.now = this.steering();
    }
    // What the engine asks for each tick: does what was requested meanwhile, and says how things stand.
    steer = (engine) => {
        const reread = this.rereadConfig(engine.log);
        if (this.doRequests(engine) || reread)
            this.now = this.steering();
        return this.now;
    };
    // How things stand by the config and the controls.
    steering() {
        const { on, preset, sources_off } = this.controls;
        const limits = this.limitsOf(this.controls.limits);
        const allowances = Object.fromEntries(Object.entries(this.settings.allowances).map(([k, v]) => [k, this.controls.allowances[k] ?? v]));
        const p = preset === null ? undefined : this.config.presets[preset];
        const differs = (want, have) => Object.keys(want).some((k) => k in have && want[k] !== have[k]);
        const changed = !!p && (differs(this.limitsOf(p.limits ?? {}), limits) || differs(p.allowances ?? {}, allowances) || (p.on ?? on) !== on);
        return {
            on, preset, preset_changed: changed, limits, allowances,
            sources: Object.entries(this.config.sources).map(([id, s]) => ({ id, path: resolve(s.path), priority_offset: s.priority_offset, on: !sources_off.includes(id) })),
        };
    }
    // Every preset as it would set things.
    presets() {
        return Object.fromEntries(Object.entries(this.config.presets).map(([name, p]) => [name, { limits: this.limitsOf(p.limits ?? {}), allowances: p.allowances ?? {}, on: p.on ?? null }]));
    }
    limitsOf(set) {
        return Object.fromEntries(Object.entries(this.settings.resources).map(([k, total]) => [k, Math.min(total, set[k] ?? total)]));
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
                const wrong = isObject(r) ? checkRequest(r, { ...this.config, settings: this.settings }) : 'it must be an object';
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
            if (r.amount < this.settings.resources[r.resource])
                limits[r.resource] = r.amount;
            this.controls = { ...c, limits };
        }
        else if (r.do === 'allow')
            this.controls = { ...c, allowances: { ...c.allowances, [r.allowance]: r.on } };
        else if (r.do === 'queue')
            this.controls = { ...c, on: r.on };
        else if (r.do === 'source') {
            this.controls = { ...c, sources_off: [...c.sources_off.filter((id) => id !== r.id && id in this.config.sources), ...(r.on ? [] : [r.id])] };
            if (r.on)
                engine.release(r.id);
        }
        else
            engine.retry(r.id, r.job);
    }
    get run() { return homeFiles(this.home).run; }
}
