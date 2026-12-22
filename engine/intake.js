// Taking jobs in from a source's `in` folder. A job file goes to the source's intake command ({file}, and {out}, an
// empty folder to write implied_job.json into): exit 0 accepts it, anything else refuses it with its last line as the
// reason. A job's folder dropped back is resumed without intake. Files that aren't .json, and folders that aren't a
// job's, are left alone.
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { runCommand } from "./commands.js";
import { checkImplied, NAME_RE } from "./definitions.js";
import { ensureDir, isDir, listDir, move, readJson, removeTree, stamp, tryReadJson, writeJson } from "./files.js";
import { impliedFile, partialDir, partialsIn, stateFile, taskDir, taskFile, whereIsName, writeErrorText } from "./jobs.js";
// What `in` holds to take, in order: job files, and the folders of jobs put back. The other job folders may be inside it.
export function waitingIn(s) {
    const own = new Set(Object.values(s.folders));
    return listDir(s.folders.in).sort().filter((n) => {
        const full = join(s.folders.in, n);
        return !own.has(full) && (isDir(full) ? existsSync(impliedFile(full)) : /\.json$/i.test(n));
    }).map((n) => join(s.folders.in, n));
}
// The next of them that has settled, null when none has.
export function nextIn(s, settleMs) {
    for (const full of waitingIn(s))
        try {
            if (Date.now() - statSync(full).mtimeMs >= settleMs)
                return full;
        }
        catch { /* just moved away */ }
    return null;
}
// Whether anything is left to take in, settled or not.
export const anyIn = (s) => nextIn(s, -Infinity) !== null;
// Moves a job file or folder into `error`, with why.
function refuse(s, path, name, what, fix, log) {
    const base = join(s.folders.error, name);
    const dest = existsSync(base) ? `${base}.${stamp()}` : base;
    if (isDir(path))
        move(path, dest);
    else
        move(path, join(dest, 'job.json'));
    writeErrorText(dest, what, [fix]);
    log(`intake: ${s.id}/${name} refused: ${what[0]}`);
}
// Undoes an intake a crash cut short: its job file goes back into `in`, unless it never left.
export function undoPartials(s) {
    for (const name of partialsIn(s)) {
        const dir = partialDir(s, name);
        const back = join(s.folders.in, `${name}.json`);
        if (existsSync(join(dir, 'job.json')) && !existsSync(back))
            move(join(dir, 'job.json'), back);
        removeTree(dir);
    }
}
// Takes in a job file or folder (nextIn's). Returns the intake command while one runs, null when there is nothing to
// wait for.
export function takeIn(s, path, machine, log) {
    if (isDir(path)) {
        resume(s, path, log);
        return null;
    }
    const name = path.split(/[\\/]/).pop().replace(/\.json$/i, '');
    const rename = 'Rename it, then drop it in again.';
    if (!NAME_RE.test(name)) {
        refuse(s, path, `unnamed.${stamp()}`, [`'${name}' can't be a job's name: use letters, digits, - and _, at most 64`], rename, log);
        return null;
    }
    const where = whereIsName(s, name);
    if (where) {
        refuse(s, path, `${name}.${stamp()}`, [`the name '${name}' is already used by ${where}`], rename, log);
        return null;
    }
    const out = partialDir(s, name);
    removeTree(out);
    ensureDir(out);
    const { command, timeout_s } = s.manifest.intake;
    const running = runCommand(s, command, { file: path, out }, timeout_s);
    const finish = (ok, lines, reason) => {
        let what = ok ? [] : [reason, ...lines.slice(0, -1).filter((l) => l !== reason)];
        if (ok) {
            try {
                what = checkImplied(s, name, readJson(impliedFile(out)), machine);
            }
            catch (e) {
                what = [`intake wrote no usable implied_job.json: ${e.message}`];
            }
        }
        if (what.length) {
            removeTree(out);
            refuse(s, path, name, what, 'Fix the job file, then drop it in again.', log);
            return;
        }
        move(path, join(out, 'job.json'));
        writeJson(stateFile(out), { taken_in: new Date().toISOString(), runs: {} });
        move(out, join(s.folders.pending, name));
        log(`intake: ${s.id}/${name} taken in`);
    };
    return { kill: running.kill, done: running.done.then((r) => { finish(r.ok, r.lines, r.reason); return r; }) };
}
// A job's folder dropped back: its unfinished and failed tasks start over with fresh tries, its done ones are kept.
function resume(s, dir, log) {
    const name = dir.split(/[\\/]/).pop();
    const implied = tryReadJson(impliedFile(dir), null);
    const again = 'Rename nothing in a job\'s folder: drop back the whole folder, as it was.';
    if (!NAME_RE.test(name) || implied?.name !== name || implied.source !== s.id) {
        refuse(s, dir, `${name}.${stamp()}`, ['its implied_job.json names another job'], again, log);
        return;
    }
    const where = whereIsName(s, name);
    if (where) {
        refuse(s, dir, `${name}.${stamp()}`, [`the name '${name}' is already used by ${where}`], again, log);
        return;
    }
    for (const from of ['running', 'failed', 'pending']) {
        for (const f of listDir(taskDir(dir, from))) {
            const old = join(taskDir(dir, from), f);
            const t = readJson(old);
            writeJson(taskFile(dir, 'pending', t.id), { ...t, failed_tries: 0, free_retry_used: false, worker: null, started: null, ready: new Date().toISOString() });
            if (from !== 'pending')
                removeTree(old);
        }
    }
    removeTree(join(dir, 'error.txt'));
    move(dir, join(s.folders.pending, name));
    log(`intake: ${s.id}/${name} resumed`);
}
