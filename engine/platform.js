// The only file with operating-system specific calls: process priority, keeping the machine awake, killing a process
// tree, finding a program, a drive's free space, spawn options, whether a process is alive, and a task that starts at logon.
import { spawn, spawnSync } from 'node:child_process';
import { accessSync, existsSync, statfsSync, statSync } from 'node:fs';
import { constants, hostname, setPriority } from 'node:os';
import { delimiter, join, parse, resolve } from 'node:path';
const isWindows = process.platform === 'win32';
export const hostName = () => hostname();
// True while a process with this id exists. EPERM means it exists but belongs to someone else.
export function isAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (e) {
        return e.code === 'EPERM';
    }
}
// Lowers a process's priority so the machine stays responsive.
export function setLowPriority(pid) {
    try {
        setPriority(pid, constants.priority.PRIORITY_BELOW_NORMAL);
    }
    catch {
        // the process may already be gone; priority is a courtesy, not a requirement
    }
}
// Options for spawning a child whose whole tree can be killed later with killTree.
export function treeSpawnOptions() {
    return isWindows ? { windowsHide: true } : { detached: true };
}
// Kills a process and everything it started. Synchronous so it can run during shutdown.
export function killTree(pid) {
    if (!isAlive(pid))
        return;
    if (isWindows) {
        spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    }
    else {
        try {
            process.kill(-pid, 'SIGKILL');
        }
        catch {
            try {
                process.kill(pid, 'SIGKILL');
            }
            catch { /* already gone */ }
        }
    }
}
// Whether a file is there. existsSync says no to a Microsoft Store app's program, an alias that Windows can start but
// not follow.
function isThere(file) {
    try {
        accessSync(file);
        return true;
    }
    catch {
        return false;
    }
}
// The program a command's first word starts: `node` is the Node running the engine, a path is from `root`, and any
// other name is looked up on the PATH. Null when it isn't there.
export function findProgram(name, root) {
    if (name === 'node')
        return process.execPath;
    const endings = isWindows ? ['', '.exe', '.com'] : [''];
    const find = (base) => endings.map((e) => base + e).find(isThere) ?? null;
    if (/[\\/]/.test(name))
        return find(resolve(root, name));
    for (const dir of (process.env.PATH ?? '').split(delimiter)) {
        const hit = dir ? find(join(dir, name)) : null;
        if (hit)
            return hit;
    }
    return null;
}
// Null when it can't be read.
export function readDisk(folder) {
    try {
        const { bavail, bsize } = statfsSync(folder);
        return { drive: String(statSync(folder).dev), name: parse(resolve(folder)).root, free_gb: (bavail * bsize) / 2 ** 30 };
    }
    catch {
        return null;
    }
}
// Keeps the machine from sleeping until the returned function is called. The helper watches this process and exits on
// its own if we die, so a crash never leaves the machine awake for good. Best effort: without it work still runs.
export function keepAwake() {
    let child = null;
    const me = process.pid;
    try {
        if (isWindows) {
            const ps = [
                "$sig = '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint f);'",
                'Add-Type -MemberDefinition $sig -Name Power -Namespace ParallelPegasus | Out-Null',
                '[ParallelPegasus.Power]::SetThreadExecutionState([uint32]2147483649) | Out-Null', // ES_CONTINUOUS | ES_SYSTEM_REQUIRED
                `while (Get-Process -Id ${me} -ErrorAction SilentlyContinue) { Start-Sleep -Seconds 20 }`,
            ].join('; ');
            child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'ignore', windowsHide: true });
        }
        else if (process.platform === 'darwin') {
            child = spawn('caffeinate', ['-i', '-w', String(me)], { stdio: 'ignore' });
        }
        else if (existsSync('/usr/bin/systemd-inhibit')) {
            const sh = `while kill -0 ${me} 2>/dev/null; do sleep 20; done`;
            child = spawn('systemd-inhibit', ['--what=idle:sleep', '--why=parallel-pegasus', 'sh', '-c', sh], { stdio: 'ignore', detached: true });
        }
        child?.on('error', () => { child = null; });
        child?.unref();
    }
    catch {
        child = null;
    }
    return () => {
        if (child?.pid)
            killTree(child.pid);
        child = null;
    };
}
// Creates (or replaces) a task that runs a command, without a window, at every logon of this user and in their own
// session, so what it starts can use the desktop and the GPU.
export function addLogonTask(name, [program, ...args], cwd) {
    if (!isWindows)
        throw new Error('a logon task can only be made on Windows');
    const quote = (s) => `'${s.replaceAll("'", "''")}'`;
    const line = ['--headless', ...[program, ...args].map((a) => `"${a}"`)].join(' ');
    const ps = [
        "$ErrorActionPreference = 'Stop'",
        '$me = [Security.Principal.WindowsIdentity]::GetCurrent().Name',
        `$action = New-ScheduledTaskAction -Execute conhost.exe -Argument ${quote(line)} -WorkingDirectory ${quote(cwd)}`,
        '$trigger = New-ScheduledTaskTrigger -AtLogOn -User $me',
        '$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit 0 -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew',
        '$who = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited',
        `Register-ScheduledTask -TaskName ${quote(name)} -Action $action -Trigger $trigger -Settings $settings -Principal $who -Force | Out-Null`,
    ].join('; ');
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true });
    if (r.status !== 0)
        throw new Error(`the logon task wasn't made: ${r.stderr || r.error?.message}`);
}
