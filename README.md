# parallel-pegasus-portable

The built engine of Parallel Pegasus, a job queue that shares one machine's resources between several projects.

**This repo is build output.** Every commit and tag is written by the release command of the source repo. Don't edit anything here by hand, and don't open pull requests against it.

A project that uses the queue depends on a tag of this repo and starts the engine from it:

```json
"dependencies": { "parallel-pegasus": "github:djdaquin/parallel-pegasus-portable#v<version>" }
```

`npx parallel-pegasus run --source .` runs the project's jobs. How a project moves onto the queue, step by step: `skills/become-a-source/SKILL.md`, written as a skill for a coding agent. How its jobs are built, with every operator and worker type: `skills/design-a-job/SKILL.md`. Its `CLAUDE.md` imports the rules for coding agents with the line `@node_modules/parallel-pegasus/AGENTS.md`. The formats are described at the top of `engine/definitions.js` (the manifest, task types, implied jobs) and `engine/task.js` (what a task gets and answers).
