// File helpers the whole engine uses. Every write goes to a temporary name and is renamed into place, so a reader
// never sees half a file; renames retry briefly, because Windows refuses one while another program (a virus
// scanner, an indexer) has a file in it open.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
let tmpCounter = 0;
export function ensureDir(dir) {
    mkdirSync(dir, { recursive: true });
}
export function writeText(file, text) {
    ensureDir(dirname(file));
    const tmp = `${file}.tmp-${process.pid}-${tmpCounter++}`;
    writeFileSync(tmp, text);
    renameRetry(tmp, file);
}
export function writeJson(file, value) {
    writeText(file, JSON.stringify(value, null, 2) + '\n');
}
export function readJson(file) {
    return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}
// Reads JSON, or returns the fallback when the file is missing or doesn't parse.
export function tryReadJson(file, fallback) {
    try {
        return readJson(file);
    }
    catch {
        return fallback;
    }
}
export function appendLine(file, line) {
    ensureDir(dirname(file));
    appendFileSync(file, line.endsWith('\n') ? line : line + '\n');
}
// The lines of a JSON lines file. A line that doesn't parse (torn by a crash) is left out.
export function readJsonLines(file) {
    if (!existsSync(file))
        return [];
    const out = [];
    for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim())
            continue;
        try {
            out.push(JSON.parse(line));
        }
        catch { /* torn */ }
    }
    return out;
}
function sleepSync(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function renameRetry(from, to) {
    for (let i = 0;; i++) {
        try {
            renameSync(from, to);
            return;
        }
        catch (e) {
            const code = e.code;
            if (i >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? ''))
                throw e;
            sleepSync(50 * (i + 1));
        }
    }
}
// Moves a file or folder, creating the destination's parent. Fails if the destination exists.
export function move(from, to) {
    if (existsSync(to))
        throw new Error(`can't move ${from}: ${to} already exists`);
    ensureDir(dirname(to));
    renameRetry(from, to);
}
// A folder's entries, [] when it isn't there. Half-written files are left out.
export function listDir(dir) {
    try {
        return readdirSync(dir).filter((n) => !n.includes('.tmp-'));
    }
    catch {
        return [];
    }
}
export function isDir(p) {
    try {
        return statSync(p).isDirectory();
    }
    catch {
        return false;
    }
}
// Whether two paths name one folder, however each is spelled.
export function samePath(a, b) {
    const real = (p) => { try {
        return realpathSync.native(resolve(p));
    }
    catch {
        return resolve(p);
    } };
    return resolve(a) === resolve(b) || real(a) === real(b);
}
export function removeTree(p) {
    rmSync(p, { recursive: true, force: true, maxRetries: 5 });
}
// A sortable UTC stamp for names, with milliseconds: 20260102T030405678Z.
export function stamp(d = new Date()) {
    return d.toISOString().replace(/[-:.]/g, '');
}
