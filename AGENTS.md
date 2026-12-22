# Working with Parallel Pegasus

This project's jobs run through Parallel Pegasus, one job queue for the whole PC that several projects share. This project is one of its **sources**. This file comes with the installed engine, so it matches its version. Paths are from this project's root.

| To | Read first |
|---|---|
| Plan, write, change or explain a job kind, its items or its workers | `node_modules/parallel-pegasus/skills/design-a-job/SKILL.md` |
| Change the manifest, intake or launcher, move onto the queue, or find out why a job is held or refused | `node_modules/parallel-pegasus/skills/become-a-source/SKILL.md` |

This project's own docs say what its kinds do and how to write, watch and retry its jobs.

## Which engine runs a job

- **The service** runs the real jobs, from the one checkout registered with it. It runs whatever that folder holds, so keep unfinished code out of it.
- **A private run** is the same engine serving only the folder it is given. It needs no registering, and exits when that folder's jobs are done:

```powershell
npx parallel-pegasus run --source .
npx parallel-pegasus status --source . --json
```

## Rules

- **In a worktree,** run `npm ci` first. This version's service can't run a job from a folder that isn't registered, so for now test with a private run there, on copies of any data the jobs change. Don't register the worktree.
- **The service doesn't count what a private run uses.** Keep its jobs small, run one at a time, and don't raise its budget (`--resource`) without asking the owner. Don't start one while a timing test runs.
- **In a cloud session** there is no service, and the owner's can't be reached: use a private run. Files git ignores aren't there, and what a job writes is lost with the session unless you save it somewhere.
- **Ask the owner before** registering or unregistering, restarting the service, or changing a limit, a preset or another project's jobs.
- **Never edit** `node_modules/parallel-pegasus`, the engine's runtime folder, or a job's folder. When the engine lacks something this project needs, tell the owner.
