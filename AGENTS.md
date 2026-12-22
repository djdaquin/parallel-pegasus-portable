# Working with Parallel Pegasus

This project's jobs run through Parallel Pegasus, one job queue for the whole PC that several projects share. This project is one of its **sources**. This file comes with the installed engine, so it matches its version. Paths are from this project's root.

| To | Read first |
|---|---|
| Plan, write, change or explain a job kind, its items or its workers | `node_modules/parallel-pegasus/skills/design-a-job/SKILL.md` |
| Change the manifest, intake or launcher, move onto the queue, or find out why a job is held or refused | `node_modules/parallel-pegasus/skills/become-a-source/SKILL.md` |

This project's own docs say what its kinds do and how to write, watch and retry its jobs.

## Which engine runs a job

- **The service** runs the real jobs, from the one checkout registered with it. It runs whatever that folder holds, so keep unfinished code out of it.
- **The service also takes one job from any folder,** such as a worktree with a change to test. It runs by that folder's manifest and code, within the PC's limits and in the one order with everything else, and the folder is forgotten when the job is over:

```powershell
npx parallel-pegasus submit <job file>.json --wait
npx parallel-pegasus status --source . --json
```

- **A private run** is the same engine serving only the folder it is given, on a small budget the service doesn't count. It exits when that folder's jobs are over, with 0 only when every one finished:

```powershell
npx parallel-pegasus run --source .
```

**Where the service is:** the installed package has no service of its own, so `submit`, and `status` about a submitted job, must be told its home folder: with `--home <path>`, or in the environment variable `PARALLEL_PEGASUS_HOME`. This project's docs or local settings may name it; if not, ask the owner. With neither set, as in a cloud session, there is no service to reach: use a private run.

## Submitting

- **`--wait`** prints nothing until the job is over, then one line, with an exit code of 0 when it finished. Run it in the background, and ask `status` when you want to know more.
- **Choose the priority knowingly.** It is the job file's own, else its kind's or the manifest's default, plus this project's offset. The highest goes first, over every project's jobs, and between equals the older task. Without `--wait`, `submit` prints it and how many jobs are ahead. Nothing is refused for being high, so raise it only for a job the owner is waiting for.
- **A failed job stays** in the status until it is retried or dismissed: `retry <folder> <job>` goes on from where it failed, `dismiss <folder> <job>` clears it and frees its name. Dismiss the ones you are done with.
- **Your folder's switch is its own:** `source <folder> off` holds only its jobs, not the registered checkout's.

## Rules

- **In a worktree,** run `npm ci` first, then test with `submit`, on copies of any data the jobs change. Don't register the worktree.
- **Private runs are for cloud sessions and quick automated tests.** The service doesn't count what one uses: keep its jobs small, run one at a time, and don't raise its budget (`--resource`) without asking the owner. Don't start one while a timing test runs.
- **In a cloud session** there is no service, and the owner's can't be reached: use a private run. Files git ignores aren't there, and what a job writes is lost with the session unless you save it somewhere.
- **Ask the owner before** registering or unregistering, restarting the service, or changing a limit, a preset or another project's jobs.
- **Never edit** `node_modules/parallel-pegasus`, the engine's runtime folder, or a job's folder. When the engine lacks something this project needs, tell the owner.
