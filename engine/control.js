// The engine's runtime folder and the files that steer it: the lock (a source is served by one engine at a time: the
// service, which holds every registered source's, or a private run), the engine's heartbeat and the stop request.
// Whoever wants something writes a file; only the engine acts on it. The service's own files: service.ts.
import { closeSync, openSync, rmSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ensureDir, samePath, tryReadJson, writeJson } from "./files.js";
import { hostName, isAlive } from "./platform.js";
export const runFiles = (run) => ({
    beat: join(run, 'engine.json'),
    log: join(run, 'engine.log'),
    state: join(run, 'state.json'),
    stop: join(run, 'stop.json'),
    workers: join(run, 'workers'),
    runners: join(run, 'runners'), // each runner's log
});
const lockFile = (run) => join(run, 'engine.lock');
// Where a source asks for parts of a job to be dropped, in its own runtime folder: a file of any name ending in .json,
// { job, parts: [<part name>] }. A part none of whose tasks has started is cancelled; any other plays to its end. The
// engine removes the file once it has done so, and logs what came of it. One for a job that is pending or stopped waits
// until that job goes on.
export const cancelFolder = (sourceRun) => join(sourceRun, 'cancel');
export const RESTART_CODE = 75; // the engine's exit code when it was asked to restart
// The one allowance the engine itself needs: while it is off, job files wait untouched in their source's `in`.
export const TAKES_IN = 'takes_in_new_jobs';
// The source of a name: what the engine calls it, or any spelling of its path.
export const findSource = (sources, name) => sources.find((s) => s.id === name) ?? sources.find((s) => samePath(s.path, name));
// The off that keeps a job from going on, for people, null when none does.
export function offFor(beat, source, stopped) {
    if (beat?.on === false)
        return 'the queue is off';
    if (beat?.sources.find((s) => s.id === source)?.on === false)
        return 'its source is off';
    return stopped ? 'it is stopped' : null;
}
// Who holds a source's lock, null when nobody does. A live process id could be a reused one, so the holder's
// heartbeat must be fresh too.
export function lockHolder(sourceRun, deadAfterMs) {
    const info = tryReadJson(lockFile(sourceRun), null);
    if (!info)
        return null;
    if (info.host !== hostName())
        return `an engine on ${info.host}`;
    if (!isAlive(info.pid))
        return null;
    const beat = tryReadJson(info.beat, null);
    const last = Math.max(Date.parse(info.started), beat?.pid === info.pid ? Date.parse(beat.at) : 0);
    return Date.now() - last > deadAfterMs ? null : `process ${info.pid}`;
}
// The runtime folder of the engine that holds a source's lock.
export function lockedFrom(sourceRun) {
    const info = tryReadJson(lockFile(sourceRun), null);
    return info && dirname(info.beat);
}
// Takes the lock of a source, or of the engine's own runtime folder (a private run's is its source's), taking over a
// dead engine's. Throws when a live one holds it.
export function acquireLock(sourceRun, engineRun, deadAfterMs) {
    ensureDir(sourceRun);
    const file = lockFile(sourceRun);
    const mine = { pid: process.pid, host: hostName(), started: new Date().toISOString(), beat: runFiles(engineRun).beat };
    const create = () => {
        try {
            const fd = openSync(file, 'wx');
            writeSync(fd, JSON.stringify(mine));
            closeSync(fd);
            return true;
        }
        catch (e) {
            if (e.code !== 'EEXIST')
                throw e;
            return false;
        }
    };
    if (create())
        return;
    if (tryReadJson(file, null)?.pid === process.pid) {
        writeJson(file, mine);
        return;
    }
    const holder = lockHolder(sourceRun, deadAfterMs);
    if (holder)
        throw new Error(`already being served, by ${holder} (${file})`);
    rmSync(file, { force: true });
    if (!create())
        throw new Error(`another engine just took it (${file})`);
}
export function releaseLock(sourceRun) {
    if (tryReadJson(lockFile(sourceRun), null)?.pid === process.pid)
        rmSync(lockFile(sourceRun), { force: true });
}
// Asks the engine to finish what runs, start nothing more, and exit: with RESTART_CODE when it is to start again.
export function requestStop(run, restart = false) {
    writeJson(runFiles(run).stop, { at: new Date().toISOString(), restart });
}
