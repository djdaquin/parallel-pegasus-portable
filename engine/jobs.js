// Where a job's files live and what they hold. A source's folders (its manifest's) are the job's states:
//   in/<name>.json           a dropped job file, or in/<name>/: a job's folder dropped back to be resumed
//   pending/<name>/          taken in, waiting to start
//   running/<name>/          its tasks are being made and run
//   error/<name>/            failed, or refused at intake (then it holds no implied_job.json); error.txt says why
//   done/<name>/             finished, for a source that keeps them
//
// Inside a job's folder, everything but job.json and implied_job.json is written by the engine:
//   job.json                       the job file as dropped
//   implied_job.json               the job as it runs, from the source's intake
//   tasks/<state>/<task>.json      one file per task; its folder is its state
//   tasks/job.json                 JobState: when it was taken in, and its layout as expanded so far
//   dismissed                      there once a failed job was dismissed: it is no longer shown, and its name is free
//   tasks.jsonl                    done tasks, rolled up from tasks/done/, one JSON line each
//   fan_in/<key>.entries.json      a runner fan-out: every task's entry, by position
//   fan_in/<key>.input.json        what its tasks share (task.ts TaskInput, entry null)
//   fan_in/<key>.jsonl             one line per finished task (task.ts FanInLine), appended as each ends
//   work/<task>/                   the task's work folder. A runner's task has none
//   work/<task>/input.json         what every try of it gets
//   work/<task>/deps/<key>.jsonl   a copy of a runner fan-out's fan-in it waited for (a batch task: its batch's lines)
//   work/<task>/try<n>/            one folder per try: task.json (the task file), log.txt, result.json
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { listDir, readJsonLines, tryReadJson, writeText } from "./files.js";
export const TASK_STATES = ['pending', 'running', 'done', 'failed'];
export const impliedFile = (job) => join(job, 'implied_job.json');
export const dismissedFile = (job) => join(job, 'dismissed');
export const stateFile = (job) => join(job, 'tasks', 'job.json');
export const taskDir = (job, state) => join(job, 'tasks', state);
export const taskFile = (job, state, id) => join(job, 'tasks', state, `${id}.json`);
export const fanInFile = (job, key, what) => join(job, 'fan_in', `${key}.${what}`);
export const workDir = (job, id) => join(job, 'work', id);
export const tryDir = (job, id, n) => join(job, 'work', id, `try${n}`);
export const readRolledUp = (job) => readJsonLines(join(job, 'tasks.jsonl'));
const PARTIAL = '.partial'; // a job folder intake is still filling
export const partialDir = (s, name) => join(s.folders.pending, name + PARTIAL);
export const partialsIn = (s) => listDir(s.folders.pending).filter((n) => n.endsWith(PARTIAL)).map((n) => n.slice(0, -PARTIAL.length));
// The submission a job came by, undefined when it was dropped.
export const submissionOf = (job) => tryReadJson(stateFile(job), {}).submission;
// Whether a job's folder is one the engine may run and show: any of a source it watches, a submitted one of another.
export const isOurs = (s, job) => existsSync(impliedFile(job)) && (!s.submitted || submissionOf(job) !== undefined);
// The names of a source's jobs in one place. A refused job file's folder in error isn't a job, and a dismissed one is
// over.
export function jobsIn(s, place) {
    const dir = s.folders[place];
    return dir ? listDir(dir).filter((n) => !n.endsWith(PARTIAL) && isOurs(s, join(dir, n)) && !(place === 'error' && existsSync(dismissedFile(join(dir, n))))) : [];
}
// The folder of the job that has a name, null when it's free.
export function whereIsName(s, name) {
    for (const p of ['pending', 'running', 'error', 'done']) {
        const dir = s.folders[p] && join(s.folders[p], name);
        if (dir && existsSync(impliedFile(dir)) && !(p === 'error' && existsSync(dismissedFile(dir))))
            return dir;
    }
    return null;
}
// The last lines of a text file, '' when it isn't there.
export function tail(file, lines) {
    try {
        return readFileSync(file, 'utf8').trimEnd().split(/\r?\n/).slice(-lines).join('\n');
    }
    catch {
        return '';
    }
}
// error.txt: what's wrong, then how to fix it.
export function writeErrorText(dir, what, fix) {
    const list = (l) => l.map((x) => `  - ${x.replace(/\n/g, '\n    ')}`);
    writeText(join(dir, 'error.txt'), ['What is wrong:', ...list(what), '', 'How to fix it:', ...list(fix), ''].join('\n'));
}
