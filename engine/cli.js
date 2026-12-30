#!/usr/bin/env node
// The parallel-pegasus command.
//
// A private run, by a source's path:
//   run --source <path> [--log] [settings]
//                                       serves that one source, and exits when its jobs are over: with 0 when each finished,
//                                       1 when one failed, was refused or can never end. It says where its log is, then how
//                                       it ended; --log prints the log as it goes. Ctrl+C stops it now; unfinished tasks
//                                       run again next time
//   stop --source <path>                asks it to finish what runs and exit
//   status --source <path> [--job <name> | --log] [--json]
// Settings, over the engine's defaults (settings.ts): --settings <file>, --resource <name>=<amount> (any number of
// times), --allow <name>, --forbid <name>.
//
// The service, whose config is in a home folder (service.ts): this package's own, PARALLEL_PEGASUS_HOME or --home <path>:
//   serve                               runs it; exits with RESTART_CODE (control.ts) when it was asked to restart
//   register <path> [--offset <n>]      adds a source, or changes its offset (--offset=-<n> below 0)
//   unregister <id>
//   preset <name>                       every limit, and the switches it names
//   limit <resource> <amount>
//   allow <allowance> on|off            takes_in_new_jobs off leaves dropped job files alone
//   on, off                             the whole queue
//   submit <job file> [--source <folder>] [--wait]
//                                       one job of a folder, this one by default, registered or not: says its place in the
//                                       one order, or why it is refused (1). --wait says how it ended instead: 0 finished,
//                                       1 failed or cancelled
//   checks [<source>] [--wait]          submits a copy of each job file in the `checks` folder of a source (or of any
//                                       folder, as submit does), or of every registered one: as check-<file>-<time>, so
//                                       they can be run again, at scheduler.checks_priority. It exits with 1 when any was
//                                       refused or, with --wait, didn't finish
//   source <source> on|off              on also lets a source whose prepare failed try again
//   project <id> on|off                 every source whose manifest has that id
//   retry <source> <job>                a failed job goes on from where it failed
//   dismiss <source> <job>              a failed job is no longer shown; its folder stays
//   stop-job <source> <job>             what runs of a pending or running job finishes, and no more of it starts
//   resume <source> <job>               a stopped job goes on from where it was
//   cancel <source> <job>               a pending, running or stopped job ends now and goes to error: retry or dismiss it
//   priority <source> <job> <number>    a pending or running job's own priority from now on, before its source's offset
//   restart                             once nothing runs
//   status [--log | --source <source> [--job <name> | --definitions]] [--json]
//                                       --log is the end of the engine's log: about every source, so it takes no source
// A <source> is a registered one's id, or the path of any the service has.
import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { findSource, lockedFrom, lockHolder, offFor, requestStop, runFiles, TAKES_IN } from "./control.js";
import { loadSource, NAME_RE, peekSource } from "./definitions.js";
import { Engine } from "./engine.js";
import { readJson, stamp, tryReadJson } from "./files.js";
import { checksIn, impliedFile, isCancelled, isStopped, jobsIn, stateFile, unfinishedJob } from "./jobs.js";
import { checkRequest, homeFiles, readConfig, register, sendRequest, Service, submit, takeAnswer, unregister } from "./service.js";
import { privateSettings } from "./settings.js";
import { readDefinitions, readJob, readLog, readStatus, statusText } from "./status.js";
const USAGE = `usage: parallel-pegasus <command> [--home <path>]
  serve | restart | on | off | preset <name> | limit <resource> <amount> | allow <allowance> on|off
  register <path> [--offset <n>] | unregister <id> | submit <job file> [--source <folder>] [--wait]
  checks [<source>] [--wait]
  source <source> on|off | project <id> on|off | retry <source> <job> | dismiss <source> <job>
  stop-job <source> <job> | resume <source> <job> | cancel <source> <job>
  priority <source> <job> <number>
  status [--log | --source <source> [--job <name> | --definitions]] [--json]
a private run: run | stop | status --source <path> [--settings <file>] [--resource <name>=<amount>]… [--allow <name>]… [--forbid <name>]… [--job <name> | --log] [--json]`;
const list = { type: 'string', multiple: true, default: [] };
const POLL_MS = 250; // how often a submit looks how things stand
class Usage extends Error {
}
const { values: v, positionals: [cmd, ...args] } = parse();
function parse() {
    // A number below 0 on its own is an argument, not an option: it goes past parseArgs with another minus sign.
    const MINUS = '\u2212';
    const given = process.argv.slice(2).map((a, i, all) => (/^-\d+(\.\d+)?$/.test(a) && !all[i - 1]?.startsWith('--') ? MINUS + a.slice(1) : a));
    try {
        const { values, positionals } = parseArgs({
            args: given,
            allowPositionals: true,
            options: { source: { type: 'string' }, settings: { type: 'string' }, resource: list, allow: list, forbid: list, job: { type: 'string' }, json: { type: 'boolean', default: false }, definitions: { type: 'boolean', default: false }, log: { type: 'boolean', default: false }, wait: { type: 'boolean', default: false }, home: { type: 'string' }, offset: { type: 'string' } },
        });
        return { values, positionals: positionals.map((p) => p.replace(MINUS, '-')) };
    }
    catch (e) {
        console.error(`${e.message}\n${USAGE}`);
        process.exit(2);
    }
}
const home = resolve(v.home ?? process.env.PARALLEL_PEGASUS_HOME ?? join(import.meta.dirname, '..'));
function number(text, what) {
    if (!text?.trim() || !Number.isFinite(Number(text)))
        throw new Error(`${what} must be a number, not '${text ?? ''}'`);
    return Number(text);
}
function onOff(text) {
    if (text !== 'on' && text !== 'off')
        throw new Usage();
    return text === 'on';
}
// Runs an engine until it exits by itself or is interrupted.
async function serve(o, quiet = false) {
    const engine = new Engine({ ...o, log: quiet ? undefined : (l) => console.log(l) });
    engine.start();
    if (quiet)
        console.log(`its log: ${runFiles(o.run).log}`);
    process.once('SIGINT', () => engine.abort('interrupted', 130));
    process.once('SIGTERM', () => engine.abort('terminated', 143));
    const code = await engine.done;
    if (quiet)
        console.log(engine.outcome);
    return code;
}
function status(e, only) {
    if (v.log) {
        const lines = readLog(e.run);
        console.log(v.json ? JSON.stringify(lines, null, 2) : lines.join('\n'));
        return 0;
    }
    if (v.job) {
        const ref = e.steering.sources.find((s) => s.id === only);
        const source = ref && peekSource(ref.path, ref);
        const job = source && readJob(source, ref.priority_offset, v.job);
        if (!job) {
            console.error(`no job '${v.job}'`);
            return 1;
        }
        console.log(JSON.stringify(job, null, 2));
        return 0;
    }
    if (v.definitions) {
        const source = peekSource(e.steering.sources.find((s) => s.id === only).path);
        if (!source) {
            console.error(`${only} has no manifest that can be read`);
            return 1;
        }
        console.log(JSON.stringify(readDefinitions(source), null, 2));
        return 0;
    }
    const s = readStatus(e, only);
    console.log(v.json ? JSON.stringify(s, null, 2) : statusText(s));
    return 0;
}
// ---------- a private run ----------
async function privateRun(path) {
    const resources = Object.fromEntries(v.resource.map((r) => {
        const [, k, n] = /^([^=]+)=(\d+(?:\.\d+)?)$/.exec(r) ?? [];
        if (!k)
            throw new Error(`--resource takes <name>=<amount>, not '${r}'`);
        return [k, Number(n)];
    }));
    const allowances = Object.fromEntries([...v.allow.map((a) => [a, true]), ...v.forbid.map((a) => [a, false])]);
    const settings = privateSettings(...(v.settings ? [readJson(resolve(v.settings))] : []), { resources, allowances });
    // The status starts nothing, so it takes a source that couldn't run here.
    const source = cmd === 'status' ? peekSource(path) : loadSource(path, settings);
    if (!source) {
        console.error(`${resolve(path)} has no manifest that can be read`);
        return 1;
    }
    const { run } = source.folders;
    const deadAfterMs = settings.scheduler.engine_dead_after_ms;
    const steering = {
        on: true, preset: null, preset_changed: false, limits: settings.resources, allowances: settings.allowances,
        sources: [{ id: source.id, project: source.id, registered: true, path: source.root, priority_offset: 0, on: true }],
        submissions: [],
    };
    const holder = lockHolder(run, deadAfterMs);
    if (cmd === 'stop') {
        if (!holder) {
            console.error('nothing is serving this source');
            return 1;
        }
        if (lockedFrom(run) !== run) {
            console.error(`the service serves this source: 'source ${source.id} off' keeps its tasks from starting`);
            return 1;
        }
        requestStop(run);
        console.log('asked to stop: it exits once what runs has finished');
        return 0;
    }
    // The service's heartbeat when it is what serves this source.
    if (cmd === 'status')
        return status({ run: (holder && lockedFrom(run)) || run, steering, totals: settings.resources, presets: {}, deadAfterMs }, source.id);
    return serve({ run, settings, steer: () => steering, untilDone: true }, !v.log);
}
// ---------- the service ----------
const isUp = () => lockHolder(homeFiles(home).run, readConfig(home).settings.scheduler.engine_dead_after_ms) !== null;
// Whether there is a service to submit to; says why not.
function canSubmit() {
    // An installed copy has no service of its own, so it must be told where the service is.
    if (!v.home && !process.env.PARALLEL_PEGASUS_HOME && !existsSync(homeFiles(home).shared)) {
        console.error("nothing was submitted: it doesn't know where the service is. Name the service's home folder with --home <path>, or in the environment variable PARALLEL_PEGASUS_HOME.\nWhere there is no service (a cloud session), use a private run: parallel-pegasus run --source <path>");
        return false;
    }
    if (!isUp()) {
        console.error("the service isn't running, so nothing was submitted");
        return false;
    }
    return true;
}
// The folder a source's name or a path stands for.
const folderOf = (service, name) => findSource(service.steering().sources, name)?.path ?? resolve(name);
async function submitJob(path) {
    const name = basename(path).replace(/\.json$/i, '');
    if (!/\.json$/i.test(path) || !NAME_RE.test(name))
        throw new Error(`${basename(path)} can't be a job file: name it <job>.json, the job with letters, digits, - and _, at most 64`);
    const text = readFileSync(resolve(path), 'utf8');
    if (!canSubmit())
        return 1;
    const service = new Service(home);
    return handOver(service, loadSource(folderOf(service, v.source ?? '.'), service.settings), name, text);
}
// Submits the check jobs of one source or of every registered one, side by side: one that can't be served or refuses its
// own says so and leaves the others going.
async function submitChecks(only) {
    if (!canSubmit())
        return 1;
    const service = new Service(home);
    const refs = service.steering().sources;
    const chosen = only === undefined ? refs.filter((s) => s.registered).map((s) => ({ id: s.id, path: s.path })) : [{ id: findSource(refs, only)?.id ?? only, path: folderOf(service, only) }];
    if (!chosen.length)
        console.log('no source is registered');
    const at = stamp();
    const codes = await Promise.all(chosen.flatMap(({ id, path }) => {
        try {
            const source = loadSource(path, service.settings);
            const checks = checksIn(source);
            if (!checks.length)
                console.log(`${id} has no checks`);
            return checks.map(async (check) => {
                const name = `check-${check}-${at}`;
                try {
                    if (!NAME_RE.test(name))
                        throw new Error('its file can\'t be a check job: name it with letters, digits, - and _, and keep it short');
                    return await handOver(service, source, name, readFileSync(join(source.checks, `${check}.json`), 'utf8'), `${id}/${name}`, service.settings.scheduler.checks_priority);
                }
                catch (e) {
                    console.error(`${id}/${name}: ${e.message}`);
                    return 1;
                }
            });
        }
        catch (e) {
            console.error(`${id} can't be checked: ${e.message}`);
            return [1];
        }
    }));
    return Math.max(0, ...codes);
}
// Hands the service one job. Says what came of its intake or, with --wait, of the job, calling it `label`.
async function handOver(service, source, name, text, label = name, place) {
    const id = submit(home, source.root, source.id, name, text, place);
    const said = new Set();
    const say = (line) => { if (!said.has(line))
        console.log(line); said.add(line); };
    const pause = () => new Promise((r) => { setTimeout(r, POLL_MS); });
    const beat = () => tryReadJson(runFiles(service.run).beat, null);
    let answer = takeAnswer(home, id);
    for (; !answer; await pause(), answer = takeAnswer(home, id)) {
        const b = beat();
        const off = b && !b.on ? 'the queue is off' : b?.allowances[TAKES_IN] === false ? `${TAKES_IN} is off` : null;
        if (off)
            say(`${label} waits to be taken in: ${off}`);
        else if (!v.wait && !isUp())
            say(`${label} waits to be taken in: the service has stopped`);
        else
            continue;
        if (!v.wait) {
            console.log('If it is refused then, the log says so (status --log)');
            return 0;
        }
    }
    if ('refused' in answer) {
        console.error(`${label} is refused:\n${answer.refused.map((l) => `  - ${l}`).join('\n')}`);
        return 1;
    }
    const { source: key, priority, ahead } = answer;
    const mine = () => beat()?.sources.find((s) => s.id === key);
    const sayOff = () => {
        const off = offFor(beat(), key, ['pending', 'running'].some((p) => isStopped(join(source.folders[p], name))));
        if (off)
            say(`${label} waits: ${off}`);
    };
    if (!v.wait) {
        console.log(`${label} is taken in: priority ${priority}, with ${ahead} ${ahead === 1 ? 'job' : 'jobs'} ahead of it`);
        sayOff();
        return 0;
    }
    for (;; await pause()) {
        sayOff();
        const end = endOf(source, name, id, label);
        if (end) {
            console.log(end.said);
            return end.code;
        }
        const held = mine()?.held;
        if (held) {
            console.log(`${label} can't go on: its source is held: ${held}`);
            return 1;
        }
    }
}
// How a submitted job ended, null while it hasn't. Its folder only moves on, so looking in the order it moves misses
// nothing; one that is in none of them finished, since a source may keep no finished job.
function endOf(s, name, id, label) {
    if (!existsSync(s.root))
        return { code: 1, said: `${label} ended: ${s.root} is gone` };
    for (const place of ['in', 'pending', 'running', 'error']) {
        const dir = join(s.folders[place], name);
        if (!existsSync(impliedFile(dir)))
            continue;
        const state = tryReadJson(stateFile(dir), null);
        if (state && state.submission !== id)
            continue; // an older job of its name
        if (place !== 'error')
            return null;
        if (isCancelled(dir))
            return { code: 1, said: `${label} was cancelled` };
        const why = /^ {2}- (.*)$/m.exec(readFileSync(join(dir, 'error.txt'), 'utf8'))?.[1] ?? 'no reason given';
        return { code: 1, said: `${label} failed: ${why} (${join(dir, 'error.txt')})` };
    }
    return { code: 0, said: `${label} finished` };
}
// The request a control command makes, null when it isn't one.
function requestOf(sources) {
    const [a, b, c] = args;
    const source = () => findSource(sources(), a)?.id ?? a;
    const takes = (n) => { if (args.length !== n)
        throw new Usage(); };
    switch (cmd) {
        case 'on':
        case 'off':
            takes(0);
            return { do: 'queue', on: cmd === 'on' };
        case 'preset':
            takes(1);
            return { do: 'preset', name: a };
        case 'limit':
            takes(2);
            return { do: 'limit', resource: a, amount: number(b, 'the amount') };
        case 'allow':
            takes(2);
            return { do: 'allow', allowance: a, on: onOff(b) };
        case 'source':
            takes(2);
            return { do: 'source', id: source(), on: onOff(b) };
        case 'project':
            takes(2);
            return { do: 'project', id: a, on: onOff(b) };
        case 'retry':
        case 'dismiss':
        case 'stop-job':
        case 'resume':
        case 'cancel':
            takes(2);
            return { do: cmd, id: source(), job: b };
        case 'priority':
            takes(3);
            return { do: cmd, id: source(), job: b, priority: number(c, 'the priority') };
        default: return null;
    }
}
async function main() {
    if (cmd === 'run' || cmd === 'stop') {
        if (args.length || !v.source)
            throw new Usage();
        return privateRun(v.source);
    }
    if (cmd === 'status') {
        if (args.length || ((v.job || v.definitions) && (!v.source || v.log)))
            throw new Usage();
        // A source the service has, by its id or its path; any other path is a private run's.
        const service = v.source && !existsSync(homeFiles(home).shared) ? null : new Service(home);
        const steering = service?.steering();
        const source = v.source && steering ? findSource(steering.sources, v.source) : undefined;
        if (v.source && !source)
            return privateRun(v.source);
        if (v.log && v.source)
            throw new Usage();
        return status({ run: service.run, steering: steering, totals: service.settings.resources, presets: service.presets(), deadAfterMs: service.settings.scheduler.engine_dead_after_ms }, source?.id);
    }
    const later = () => (isUp() ? '' : "; the service isn't running, so that is once it starts");
    if (cmd === 'serve') {
        if (args.length)
            throw new Usage();
        const service = new Service(home);
        service.clean();
        return serve({ run: service.run, settings: service.settings, steer: service.steer, answer: service.answer });
    }
    if (cmd === 'register') {
        if (args.length !== 1)
            throw new Usage();
        const s = register(home, args[0], v.offset === undefined ? undefined : number(v.offset, '--offset'));
        console.log(`registered ${s.id} (${s.manifest.name})${later()}`);
        return 0;
    }
    if (cmd === 'unregister') {
        if (args.length !== 1)
            throw new Usage();
        unregister(home, args[0]);
        console.log(`unregistered ${args[0]}`);
        return 0;
    }
    if (cmd === 'restart') {
        if (args.length)
            throw new Usage();
        if (!isUp()) {
            console.error("the service isn't running");
            return 1;
        }
        requestStop(homeFiles(home).run, true);
        console.log('asked to restart: it does once what runs has finished');
        return 0;
    }
    if (cmd === 'submit') {
        if (args.length !== 1)
            throw new Usage();
        return submitJob(args[0]);
    }
    if (cmd === 'checks') {
        if (args.length > 1 || v.source)
            throw new Usage();
        return submitChecks(args[0]);
    }
    let known;
    const all = () => (known ??= new Service(home).steering().sources);
    const request = requestOf(all);
    if (!request)
        throw new Usage();
    const sources = all();
    let wrong = checkRequest(request, readConfig(home), sources);
    if (!wrong && (request.do === 'retry' || request.do === 'dismiss')) {
        const ref = sources.find((s) => s.id === request.id);
        const s = peekSource(ref.path, ref);
        if (!s || !(request.do === 'retry' ? existsSync(impliedFile(join(s.folders.error, request.job))) : jobsIn(s, 'error').includes(request.job)))
            wrong = `${request.id} has no failed job '${request.job}' (a refused job file is fixed and dropped in again)`;
    }
    if (!wrong && (request.do === 'stop-job' || request.do === 'resume' || request.do === 'cancel' || request.do === 'priority')) {
        const ref = sources.find((s) => s.id === request.id);
        const s = peekSource(ref.path, ref);
        const dir = s && unfinishedJob(s, request.job);
        if (!dir)
            wrong = `${request.id} has no pending or running job '${request.job}'`;
        else if (isCancelled(dir))
            wrong = `${request.id}'s job '${request.job}' is being cancelled`;
        else if ((request.do === 'stop-job' || request.do === 'resume') && isStopped(dir) !== (request.do === 'resume'))
            wrong = `${request.id}'s job '${request.job}' ${request.do === 'resume' ? "isn't stopped" : 'is stopped already'}`;
    }
    if (wrong) {
        console.error(wrong);
        return 1;
    }
    sendRequest(home, request);
    console.log(`asked: ${[cmd, ...args].join(' ')}${later()}`);
    return 0;
}
try {
    process.exitCode = await main();
}
catch (e) {
    console.error(e instanceof Usage ? USAGE : e.message);
    process.exitCode = e instanceof Usage ? 2 : 1;
}
