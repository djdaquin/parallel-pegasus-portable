---
name: become-a-source
description: Move a project onto Parallel Pegasus, the queue service that shares one PC between projects, or change how it uses it. Use when asked to register this repo as a source, replace its own queue with Parallel Pegasus, write or fix parallel_pegasus.source.json, its intake, launcher, task types or runners, choose or write its check jobs, or find out why its jobs are held or refused.
---

# Become a source of Parallel Pegasus

Parallel Pegasus is one queue for a whole PC. A project that brings jobs to it is a **source**. You work in the source's repo, by that repo's rules (branch, checks, PR).

| Parallel Pegasus does | The source keeps |
|---|---|
| Lays jobs out into tasks, chooses what runs next, starts workers, keeps task state, tries, timeouts and crash recovery | Its job kinds, task types, task scripts and results, and **intake**: the command that turns a job file into the job as it will run |
| Owns the machine's resources, limits, presets and on/off | How much each of its tasks takes |

So a source's own scheduler, workers, locks, modes and retry code are deleted, not wrapped. Its task scripts should hardly change.

## Rules

- **Never edit Parallel Pegasus** from here, neither its repo nor `node_modules/parallel-pegasus`. If the source needs something the engine doesn't have, stop and tell the owner what is missing, as a generic field that names nothing of this source.
- **Ask the owner before** registering or unregistering, restarting the service, changing a limit, preset or the source's priority offset, and before stopping or draining a queue that is in use.
- **Two queues never watch the same folders.** Until the switch (step 6), test only with private runs on a copy or a test folder, never on the live job folders.
- Never write in the service's files. In a job's folder only the job's own tasks write, outside [the engine's names](../design-a-job/jobs.md#the-jobs-folder). Control goes through the command; facts come from `status --json`.

## The reference

The package's file headers are the exact formats, and match the version installed. Read them before writing the file they describe (`.ts` instead of `.js` when the package is linked to a checkout):

| In `node_modules/parallel-pegasus/engine/` | Describes |
|---|---|
| `definitions.js` | The manifest, task types, the implied job, command templates |
| `layout.js` | A job's items: tasks, fan-outs, repeats, batches, and what `after` means |
| `task.js`, `task.d.ts` | What a task or runner is given and answers; the helpers `runTask`, `runRunner`, `readFanIn`, `BadInput` |
| `cli.js` | Every command |
| `status.d.ts` | The fields of `status --json` |
| `defaults.json` | A private run's machine |

How to lay out a job's items and choose workers, with examples: [design-a-job](../design-a-job/SKILL.md).

## 1. Survey, then agree on a plan

List what the source has today: job kinds, task types with their costs and timeouts, long-lived workers, steps run before jobs start, single-writer locks, who reads its queue's state (a site, a status command, a skill), and its queue tests. Map each to the table below, note what has no match, and show the owner the plan before building.

| Today | Becomes |
|---|---|
| CPU, memory or GPU budget | `takes` on a task type or worker type, in the machine's own resource names |
| "At most N of these at once" | Its real measured cost in `takes`. Only for something the source alone shares (one writer to its results): a `counters` entry |
| A worker process kept open for many tasks | A `worker_types` entry with a `command` (a runner) |
| Tiny bookkeeping tasks | `"worker": "light"` |
| Shows a window, takes focus | `needs` |
| Setup before the queue starts | `prepare`. It runs each time the source goes from idle to working, so it must end at once when nothing changed |
| A smoke test, or a job run by hand to see that all is well | A [check job](#keep-check-jobs) |
| "These jobs must not overlap" | Nothing: jobs never wait for each other. They prepare what they add without holding anything; one last task takes a `counters` entry, reads what is shared as it is then, picks the next version number and adds to it, or fails and changes nothing when the results no longer fit. To run one job after another, drop the second once the first is done |
| Green, yellow, red modes | Nothing: the owner sets them for the whole machine |

## 2. Get the engine

Depend on a release tag, in `package.json` (Node's version: the package's `engines`):

```json
"dependencies": { "parallel-pegasus": "github:djdaquin/parallel-pegasus-portable#v<version>" }
```

To try an engine that isn't released, link the owner's checkout of Parallel Pegasus: `npm install --no-save <path to the checkout>`. It changes no file of the source, and the next `npm ci` undoes it. Never commit a dependency on a path.

## 3. Write the source's side

A complete small source. `parallel_pegasus.source.json`, at the repo's root:

```json
{
  "contract": 1,
  "id": "my-source",
  "name": "My source",
  "folders": { "in": "queue/in", "pending": "queue/pending", "running": "queue/running", "error": "queue/error", "done": "queue/done", "run": "run/pegasus" },
  "job_kinds": "kinds",
  "task_types": "tasks",
  "intake": { "command": ["node", "intake.ts", "{file}", "{out}"], "timeout_s": 30 },
  "task": { "command": ["node", "{source}/launch.ts", "{task_file}"] },
  "default_priority": 50
}
```

`kinds/hello.json` and `tasks/greet.json`:

```json
{ "pre": [{ "id": "greet", "type": "greet" }], "parts": {}, "post": [] }
```

```json
{ "worker": "light", "timeout_s": 60, "retries": 1 }
```

`intake.ts`:

```ts
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const [file, out] = process.argv.slice(2) as [string, string];
const read = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
const job = read(file);
if (!job.who) { console.error('who is missing'); process.exit(1); } // refused, with this reason
writeFileSync(join(out, 'implied_job.json'), JSON.stringify({
  source: 'my-source', name: basename(file, '.json'), kind: job.kind,
  settings: { who: job.who },
  items: read(`kinds/${job.kind}.json`),
  task_types: { greet: read('tasks/greet.json') }, // every type its items name
}));
```

`launch.ts`, the **launcher**: it hands the engine's values to the source's existing task scripts and turns their answer into a result:

```ts
import { runTask } from 'parallel-pegasus/task';

await runTask((task) => ({ said: `hello ${task.settings.who}` }));
```

What goes wrong most often:

- **A task starts in its work folder,** so its command names scripts as `{source}/…`. Intake, `prepare` and runners start in the source's root.
- **The implied job is the engine's only input.** Resolve every default, sweep and setting in intake; the engine never reads the kind.
- **`folders.run` is the engine's alone.** Don't share it with an old queue or other runtime state. Gitignore it and the job folders.
- **A runner's standard output carries only answers;** its log is standard error. `runRunner` sees to it.
- **A task may be run again** after a stop at any point: it clears its own leftovers first, and never assumes a fixed port or temporary path.
- **Input that can never work** throws `BadInput`, so it isn't retried.
- A task in another language needs no helper: it reads the task file and writes `result.json` in its try folder, last.

## 4. Test with a private run

```powershell
npx parallel-pegasus run --source .              # this source alone, on a small budget; exits when its jobs are done
npx parallel-pegasus status --source . --json    # jobs, tries, failures
```

`run` exits with 0 only when every job finished, and with 1 when one failed or was refused. Try at least: a job of each kind, a refused file, a failing task with its retry, and a stop in the middle (Ctrl+C) followed by another run. To retry in a private run, move the job's folder from `error` back into `in`. `--resource threads=4` and the like change the budget.

Move the source's queue tests onto private runs, each on a throwaway copy with small jobs.

## Keep check jobs

A source's **check jobs** are a few small job files it keeps to prove that the queue can run its work. The owner has them all run to see that every source works with a new version of the engine before relying on it, or at any other time. A source without them finds out from its real jobs, so **recommend them to the owner** when moving a project over.

Put them in a folder of the repo, committed, and name it in the manifest: `"checks": "queue/checks"`. It can't be one of `folders`. Each is an ordinary job file, `<check>.json`:

```json
{ "kind": "hello", "who": "the checks" }
```

```powershell
npx parallel-pegasus checks . --wait     # this folder's, registered or not; 0 only when every one finished
```

A copy of each is submitted as `check-<file>-<time>`, at a high priority of its own. Everything else is as for any job: intake, limits, allowances, and a failed one stays until it is retried or dismissed. With no service to reach, copy the files into `in` and use a private run.

**Which to propose: the bare minimum that proves Parallel Pegasus works with this project,** never that its work is any good. Usually that is two or three jobs:

1. **Its test suite,** if it runs as a job: the job that runs its unit tests.
2. **One tiny job through the real path:** intake, launcher, a task, a result. Prefer a kind that already does little; if none does, a small kind made for this.
3. **A kept-open worker's runner,** if it has one and the tiny job doesn't use it: a job of two or three entries.

Add another only for a way of using the engine that none of these goes through and that the project can't work without. **Never a real piece of work:** no whole render, batch or data run, and nothing that takes hours. Minutes for all of them together is the aim, the test suite aside. If a kind can't be made that small, leave it out and tell the owner so.

Show the owner the list, with how long each takes, and let them choose.

**What makes a good one:**

- **It proves its own result.** The engine knows only whether the job finished. End with a task that reads what the others made and fails, saying why, if it is wrong.
- **It is small.** It goes ahead of other work, so give it the fewest entries and the shortest input that still go through the real path (a few frames, not a video): no fake launcher, no special case for checks in intake.
- **It leaves nothing in the real results,** and can be run any number of times: results go in the job's folder or a place for tests. If a kind can only write to the real ones, give it a setting for where.
- **It stands alone.** Its input is in the repo, or made by its first task, and its job file names nothing by a path relative to itself, since a copy is run.

An engine from before check jobs holds a source whose manifest has `checks`. So add it once both the version this project depends on and the one the service runs know the field (`checksIn` is in the package's `engine/jobs.js`; `parallel-pegasus` lists `checks` among its commands). Ask the owner which version the service runs.

## 5. Point its tools at the queue

- Its site and status command take queue facts from `status --source <id> --json` and add their own. They may drop jobs in, switch the source itself on or off, and retry, dismiss, stop, resume, cancel or change the priority of its own jobs, and nothing else. Offer the ones that are useful; none is required.
- **Say where the service is:** the installed package has no service of its own, so every service command needs `PARALLEL_PEGASUS_HOME` (or `--home`) set to the owner's Parallel Pegasus checkout. Keep that path in the source's untracked local settings, never in git.
- Rewrite its docs, `CLAUDE.md` and skills that describe the old queue, including any rule to ignore other queues. Its own job skill keeps what is the source's: its kinds, results and failures.
- **Add one line to its root `CLAUDE.md`:** `@node_modules/parallel-pegasus/AGENTS.md`, outside backticks. It loads this package's rules for agents into every session and points at these skills, since agents don't find skills in `node_modules` by themselves. Don't copy its rules into the source.

## 6. Switch over

With the owner's go-ahead, in this order:

1. Let the old queue finish everything, then stop it and whatever starts it (a logon task, a shortcut). No job is carried over half done.
2. Merge, and update **the checkout that will be served**: the permanent one on its main branch, never a worktree. The service runs whatever that folder holds.
3. `npm ci` there, then register it:

```powershell
npx parallel-pegasus register . --home <Parallel Pegasus checkout>
npx parallel-pegasus status --home <Parallel Pegasus checkout>
```

It refuses with every problem at once: fix them all and run it again. A running service picks the source up without a restart, and the source shows on the Sources page of the Parallel Pegasus site.

4. Run one small real job through the service and check its result where the source keeps results. Then run its [check jobs](#keep-check-jobs). Only then call it done.

To undo: `unregister <id>`, once it has no job pending or running.

## When something is wrong

| Seen | Meaning |
|---|---|
| The source is **held** | Its definitions no longer pass, its `prepare` failed, or a private run is serving it. The status says which. After a failed `prepare`: fix it, then `source <id> on` |
| A job file sits in `in` | Intake is waiting: the queue is off, `takes_in_new_jobs` is off, or the source's definitions no longer pass |
| A job in `error` | Its `error.txt` says what failed and how to fix it. A refused file is fixed and dropped in again; a failed job goes on with `retry <id> <job>` |
| A ready task doesn't start | What it takes doesn't fit the limits now, or an allowance it needs is off |

Definitions are read again when no job of the source runs, so an edit takes effect then.
