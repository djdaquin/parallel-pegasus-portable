// Taking jobs in from a source's `in` folder. A job file goes to the source's intake command ({file}, and {out}, an
// empty folder to write implied_job.json into): exit 0 accepts it, anything else refuses it with its last line as the
// reason. A job's folder dropped back is resumed without intake. Files that aren't .json, and folders that aren't a
// job's, are left alone. A submitted job file is taken in the same way from the service's copy of it (Submission,
// control.ts), and refusing it leaves nothing in the source.
import { copyFileSync, existsSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { runCommand } from "./commands.js";
import { checkImplied, NAME_RE, runBy } from "./definitions.js";
import { ensureDir, isDir, listDir, move, readJson, removeTree, stamp, tryReadJson, writeJson, writeText } from "./files.js";
import { cancelledFile, dismissedFile, impliedFile, isOurs, partialDir, partialsIn, stateFile, stoppedFile, submissionOf, taskDir, taskFile, whereIsName, writeErrorText } from "./jobs.js";
// What `in` holds to take, in order: job files, and the folders of jobs put back. The other job folders may be inside it.
// Of a folder that is only submitted to, no more than its own jobs put back by a retry.
export function waitingIn(s) {
    const own = new Set(Object.values(s.folders));
    return listDir(s.folders.in).sort().filter((n) => {
        const full = join(s.folders.in, n);
        return !own.has(full) && (isDir(full) ? isOurs(s, full) : !s.submitted && /\.json$/i.test(n));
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
function refuse(s, path, name, what, fix, log, over) {
    const base = join(s.folders.error, name);
    const dest = existsSync(base) ? `${base}.${stamp()}` : base;
    if (isDir(path))
        move(path, dest);
    else
        move(path, join(dest, 'job.json'));
    writeErrorText(dest, what, [fix]);
    log(`intake: ${s.key}/${name} refused: ${what[0]}`);
    over(name, what);
}
// Undoes an intake a crash cut short: its job file goes back into `in`, unless it never left. A submitted one's is
// still with the service.
export function undoPartials(s) {
    for (const name of partialsIn(s)) {
        const dir = partialDir(s, name);
        const back = join(s.folders.in, `${name}.json`);
        if (existsSync(join(dir, 'job.json')) && !existsSync(back) && submissionOf(dir) === undefined)
            move(join(dir, 'job.json'), back);
        removeTree(dir);
    }
}
// Takes in a job file or folder (nextIn's). Returns the intake command while one runs, null when there is nothing to
// wait for.
export function takeIn(s, path, submission, machine, log, over) {
    if (isDir(path)) {
        resume(s, path, log, over);
        return null;
    }
    const name = path.split(/[\\/]/).pop().replace(/\.json$/i, '');
    const no = (as, what, fix) => {
        if (!submission) {
            refuse(s, path, as, what, fix, log, over);
            return;
        }
        log(`intake: ${s.key}/${name}, submitted, refused: ${what[0]}`);
        over(name, what);
    };
    const rename = 'Rename it, then drop it in again.';
    if (!NAME_RE.test(name)) {
        no(`unnamed.${stamp()}`, [`'${name}' can't be a job's name: use letters, digits, - and _, at most 64`], rename);
        return null;
    }
    const where = whereIsName(s, name);
    // Taken in just before a crash that kept the service from hearing of it.
    if (where && submission && submissionOf(where) === submission.id) {
        over(name, null);
        return null;
    }
    if (where) {
        no(`${name}.${stamp()}`, [`the name '${name}' is already used by ${relative(s.root, where).replaceAll('\\', '/')}`], rename);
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
                const implied = readJson(impliedFile(out));
                what = checkImplied(s, name, implied, machine);
                if (implied?.run_by !== undefined)
                    what.push('the implied job: run_by is for the engine to add');
                if (!what.length)
                    writeJson(impliedFile(out), { ...implied, run_by: runBy(s) });
            }
            catch (e) {
                what = [`intake wrote no usable implied_job.json: ${e.message}`];
            }
        }
        if (what.length) {
            removeTree(out);
            no(name, what, 'Fix the job file, then drop it in again.');
            return;
        }
        const state = { taken_in: new Date().toISOString(), runs: {} };
        if (submission) {
            // Its state first: that is how a crash from here on tells it from a dropped one. The service's copy goes last.
            writeJson(stateFile(out), { ...state, submission: submission.id, ...(submission.priority === undefined ? {} : { priority: submission.priority }) });
            copyFileSync(path, join(out, 'job.json'));
        }
        else {
            move(path, join(out, 'job.json'));
            writeJson(stateFile(out), state);
        }
        move(out, join(s.folders.pending, name));
        log(`intake: ${s.key}/${name} taken in`);
        over(name, null);
    };
    return { kill: running.kill, done: running.done.then((r) => { finish(r.ok, r.lines, r.reason); return r; }) };
}
// A job's folder dropped back: its unfinished and failed tasks start over with fresh tries, its done ones are kept.
function resume(s, dir, log, over) {
    const name = dir.split(/[\\/]/).pop();
    const implied = tryReadJson(impliedFile(dir), null);
    const again = 'Rename nothing in a job\'s folder: drop back the whole folder, as it was.';
    if (!NAME_RE.test(name) || implied?.name !== name || implied.source !== s.id) {
        refuse(s, dir, `${name}.${stamp()}`, ['its implied_job.json names another job'], again, log, over);
        return;
    }
    const where = whereIsName(s, name);
    if (where) {
        refuse(s, dir, `${name}.${stamp()}`, [`the name '${name}' is already used by ${relative(s.root, where).replaceAll('\\', '/')}`], again, log, over);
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
    removeTree(dismissedFile(dir));
    removeTree(stoppedFile(dir));
    removeTree(cancelledFile(dir));
    move(dir, join(s.folders.pending, name));
    log(`intake: ${s.key}/${name} resumed`);
    over(name, null);
}
// Puts the stop mark in a job's folder, or takes it away.
export function markStopped(dir, stopped) {
    if (stopped)
        writeText(stoppedFile(dir), `${new Date().toISOString()}\n`);
    else
        removeTree(stoppedFile(dir));
}
// Puts the cancel mark in a job's folder.
export function markCancelled(dir) {
    writeText(cancelledFile(dir), `${new Date().toISOString()}\n`);
}
// Gives a job that no JobRun has in memory another priority. Returns its state.
export function givePriority(dir, priority) {
    const state = { ...readJson(stateFile(dir)), priority };
    writeJson(stateFile(dir), state);
    return state;
}
// Takes a failed job out of what is shown, and leaves the rest of its folder.
export function dismiss(dir) {
    writeText(dismissedFile(dir), `${new Date().toISOString()}\n`);
}
