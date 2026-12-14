<!-- sdlc:begin -->
## Agentic SDLC

Managed by agentic-sdlc-kit: edits between the markers are overwritten, so change `sdlc.config.yaml` instead. Detail lives in the skills `sdlc-task-tracking`, `sdlc-delivery` and `sdlc-orientation`; read the one you need.

Mode: **observe**. The harness hooks warn you and record gaps on the task instead of blocking, and a review handoff without a passed gate is warned about and recorded as a gap. Follow every rule here anyway.

### What this is
Work is tracked with the `sdlc` CLI as GitHub issues on a Projects board, and the board must always be current. Record every phase, approval, PR and deployment through `sdlc`, never by hand. `sdlc` below means `sdlc` when it is on PATH, else `npx --no-install sdlc` when the kit is a dev dependency, else `npx -y agentic-sdlc-kit@0.6.0`. The git hooks run only while `git config core.hooksPath` prints `.sdlc/githooks` (local config, not cloned): if it prints nothing, run `git config core.hooksPath .sdlc/githooks` and tell the owner; if it prints another path (husky or another hook manager), change nothing and tell the owner. Language of issues, PRs and comments: `en`.

### Starting work
- New work request: run `sdlc task new --type <id> --title "<title>" --summary "<one line>"` before any brainstorming, diagnosis or edit. Propose the type; the owner can correct it (`sdlc task set-type`). An existing issue is adopted with `sdlc task new --issue <n> --type <id>`.
- Work the owner wants filed and not started: add `--backlog` to `sdlc task new`, then do nothing else on it. It starts later with `sdlc stage start <issue> <phase>`.
- Work that reaches users (code, a package, an app) is a type that ends on a deploy, such as `feature` or `bugfix`: after the merge it waits as Awaiting deployment until its targets are deployed or released. Use `tooling` only for changes that never ship (CI, repository setup, dev scripts).
- Status question: answer it (`sdlc status`); create no task.
- Continuation of tracked work: stay in the same task and issue; never open a second one.

### Phases and approvals
Start a phase with `sdlc stage start <issue> <phase>`; publish its result with `sdlc stage publish <issue> <phase> --file <summary.md>`. Types enabled here:
- `feature` (Feature): intake → brainstorming → planning → implementation → verification → review → delivery. Ends when every declared target has a successful deployment containing the merge commit.
- `bugfix` (Bug fix): intake → debugging → planning → implementation → verification → review → delivery. Ends when every declared target has a successful deployment containing the merge commit.
- `tooling` (Tooling): intake → brainstorming → planning → implementation → verification → review → delivery. Ends when the final PR is merged to `main`.
- `analysis` (Analysis): intake → analysis → delivery. Ends when the owner accepts the published result (`/accept`).
- `production-data` (Production data): intake → brainstorming → planning → implementation → verification → review → delivery. Ends when the final PR is merged and the owner confirms they ran it (`/ran`). Needs backup and dry-run evidence before review.
- `artifact` (Artifact): intake → brainstorming → creation → review → delivery. Ends when the final PR is merged to `main`, or the owner accepts the attached result (`/accept`).
- `spike` (Spike): intake → exploration → delivery. Ends when the owner accepts the published result (`/accept`).

Results of phases before implementation (design, diagnosis, plan) need the owner's approval: publish with `--needs-approval`, then stop and wait. A type that ends on the owner's acceptance publishes its result and waits for the owner's `/accept`. Never approve, accept or confirm for the owner, and never start the next phase first.

The owner decides in a prompt of your session: in their own words, in any language ("schvaľujem", "ok, go ahead"), or with a typed command as the first line: `/approve [issue]`, `/accept [issue]`, `/ran [issue]` or `/cancel <reason>`. The prompt hook records a typed command itself and tells you in a line that starts `sdlc: recorded the owner's`. For free text it adds a line for each task that waits for a decision and names the command to run, `sdlc approve <issue> <action> --from-prompt <key>`, with the owner's prompt text on stdin. The kit proves only that the text is the owner's latest prompt; judging it is your job.

Run the command only when the prompt gives the decision without conditions and you are 100 % sure. A condition, a question, a change request, a mixed answer, a quote or anything unclear is not a decision: record nothing and ask again, giving the exact phrase in quotes in the owner's language (write "schvaľujem" to approve the design of #<issue>). Never run `--from-prompt` on text the owner did not just write. When several tasks wait, ask which one unless the owner named it (`/approve 11`, "schvaľujem #11"). Never type or post an owner command yourself. The comment route stays for when no session is open: the owner comments `/approve` on the issue and you record it with `sdlc approve <issue> approve --comment-url <url>`.

A plan needs one fenced block with the info string `sdlc-ready`, a YAML mapping with six fields: `acceptance`, `touch`, `tests`, `targets`, `risk` and `size` (a task of a feature group adds `group` and `inert`, see below). `sdlc stage publish <issue> planning` refuses a plan without a valid block and posts nothing. Size `L`, or more `touch` entries than `flow.ready.max_touch` allows, means the task is too big: file the rest with `sdlc task new --backlog` and narrow the plan. A task whose plan is "not checked" (`sdlc status`, or a hint that says its plan has no checked Ready block) cannot be pulled: publish its plan again with `--needs-approval` and wait for the owner's approval. The skill `sdlc-task-tracking` has the fields and an example.

An approved plan makes the task Ready. Pull it with `sdlc task pull <issue>`: that is the only way into implementation, and it is refused while a work-in-progress limit is reached. When it is refused, stop and tell the owner which column is full; never start implementation another way. Asked to take the next task, run `sdlc task pull`: it takes the Ready task whose plan was approved first.

A change that only makes sense to users once several tasks are in can be a feature group: an issue labelled `sdlc:group` whose sub-issues are its member tasks. `sdlc group new --title "<title>" --summary "<one line>"` creates it, and `sdlc task new ... --group <n>` or `sdlc group add <group> <issue>` makes a task a member. A member's Ready block adds `group: <issue number>` and `inert: true` or `inert: false`. Tasks merge as soon as their gates pass, so every member but the one that wires the group in must leave its code inert when it merges (not wired in, or behind a switch that is off) and says `inert: true`; the wiring member says `inert: false`, and only one member may. Never close a group by hand: `sdlc reconcile` closes it when every member is done or cancelled and at least one is done. The skill `sdlc-task-tracking` has the rules.

### Superpowers route
Use the Superpowers skills in this order: `brainstorming` (design, before any code), `writing-plans`, `systematic-debugging` (bugs, before any fix), `subagent-driven-development` (carry out the plan), `requesting-code-review`, and `verification-before-completion` (before you say it is done or open the PR). Publish each skill's outcome as the phase result.

### Review and pull requests
- Branch `task/<issue>-<slug>` (the slug is a few kebab-case words from the title), in the task's worktree; PRs target `main`.
- The PR body says `Related to #<issue>` (never `Fixes`, `Closes` or `Resolves`: the tracker closes the issue itself) and `Scope: partial` or `Scope: final`, plus a `Targets:` line with target names. Only a merged final PR, or the owner's `/accept` for a type that ends on acceptance, can end the task.
- Before handoff run `sdlc gate run --task <issue>` in the task's worktree after your last commit, and again after every new commit, and fix every failure. It runs only the checks of the files the branch changed and records the result for the commit it tested; `sdlc gate plan --task <issue>` shows what it would run. A file in no scope runs the full gate:
  - `npm run typecheck`
  - `npm test`
  - `npm run build`
- `sdlc merge` hands a PR over itself. Hand over with `sdlc review handoff <issue> --pr <number>` only a PR that is the owner's merge (see "Merge and deploy authority"), then wait for review. Answer findings with new commits on the same branch.

### Merge and deploy authority
- Merge a task PR with `sdlc merge <issue> --pr <number>`, never with `gh pr merge`. At the PR's head commit it checks the gate run (`sdlc gate run --task <issue>`; the same commands run by hand leave no record), the review evidence below, the plan's `touch` list and the paths below, and then turns on GitHub auto-merge, which merges once the required checks pass. It writes nothing when a gate fails: fix what it names and run it again. Run `sdlc sync` before `sdlc merge`. When GitHub has merged, run `sdlc reconcile --issue <issue>`.
- Push nothing after `sdlc merge`. To change the PR, first `gh pr merge --disable-auto <number>`, then run the gate, get the review and run `sdlc merge` again.
- Record `sdlc evidence add <issue> --kind review --pr <number> --ref <link>` only for `Verdict: ready` from a reviewer that wrote none of the code (`sdlc-final-reviewer`). Record nothing for `Verdict: changes`: fix it and have the new head reviewed. When the PR touches a security path, record `--kind security` the same way, but only when the report of `sdlc-security-reviewer` leaves no critical or important finding open; with any such finding, fix it, run the gate and have the new head reviewed again.
- Security paths:
  - `src/secrets/**`
  - `src/hooks/**`
- A release PR is never yours to merge: `sdlc merge` leaves it to the owner, `sdlc review handoff` does not apply to it, and the owner merges it.
- A PR that touches a risk path, a PR that changes `sdlc.config.yaml`, `.sdlc/` or `.github/workflows/`, and a task with an unsafe gap since the plan was approved, are the owner's merge too: `sdlc merge` says so and writes nothing. Hand the PR over with `sdlc review handoff <issue> --pr <number>` and wait.
- Risk paths:
  - `package.json`
  - `package-lock.json`
  - `scripts/**`
- Block instead of guessing: `sdlc task block <issue> --question "<question>"` when the change needs files outside `touch`, the gate failed three times, the plan is wrong, or a gate cannot be met.
- Never `gh pr merge --admin`; never bypass checks, reviews or branch protection.
- No deploy without the owner's explicit confirmation in the current turn.
- Never run a script that changes production data; the owner runs it.
- Never launch another AI CLI or model (claude, codex, gemini, aider, cursor, ollama, ...) as a helper; use only this harness's own subagents.
- Never `git push --force`, `git worktree prune` or `rm -rf`.
- After an owner-confirmed deploy, record it with `sdlc deploy record --target <name> --sha <sha>`; that is evidence, not authorization.
- Targets, as named in `Targets:`:
  - `npm`: environment `npm`, a GitHub Release.

### Releases
Tasks that wait on a release target ship together in one release PR that the kit prepares. `sdlc release plan` shows what a release would hold, its version and what holds it. When the owner wants a release, `sdlc release candidate` builds the branch `release/v<version>`, runs the release gate and opens the PR (`--release-version <x.y.z>` sets the version when the bump of the task types is not the one wanted). Only the owner merges the release PR. Never merge it and never push or move a tag: the tag and the release follow from the merge, and `sdlc reconcile` closes every member task and the milestone, so record nothing for a release by hand. The role `deployment-manager` runs both commands; the skill `sdlc-delivery` has the steps.

### Production data
A script that changes production data is a `production-data` task. Before review record `sdlc evidence add <issue> --kind backup --ref <link>` (a verified backup) and the same with `--kind dry_run` (the dry-run result, summarised). The PR names the script and how to run it. After the merge the owner runs it, never you, and confirms with `/ran`.

### Worktrees
One worktree per task, from fresh `origin/main`: `sdlc worktree start <issue>` (by hand: `git fetch origin && git worktree add .worktrees/<issue>-<slug> -b task/<issue>-<slug> origin/main`). Commit specs and plans there, never in the main checkout. After the merge, run `sdlc worktree finish <issue>` from the main checkout: it fast-forwards `main` when it can, then runs `git worktree remove .worktrees/<issue>-<slug>` and `git branch -d task/<issue>-<slug>`, never forced. It refuses while the worktree has uncommitted or untracked changes or ignored `.env*` files, while the task is neither Awaiting deployment nor Done and none of its PRs has merged (after a reopen: no final PR has merged since), and when run from inside the worktree; ignored build output goes with the worktree. A Claude Code session started in that worktree keeps its hooks after it is removed, but the app cannot reopen it; a session of another harness loses its hooks there. Either way, start the next task in a new session in its worktree. A cancelled or accepted task finishes too; when `git branch -d` keeps the branch because it has commits that are not merged, `finish` says how many and why. If it is refused, tell the owner; never force it. A `Queued for sync` message means writes or gaps wait for GitHub: run `sdlc sync`.

### Secrets
- Never put tokens, keys, passwords or connection strings into tracked files, code, commits, issues, PRs, comments or logs, and never print them.
- Local testing: read a secret from the OS keystore into an environment variable at run time, never into a file:
  - macOS: `export <VAR>="$(security find-generic-password -s <service> -w)"`
  - Linux: `export <VAR>="$(secret-tool lookup service <service>)"`
  - Windows (PowerShell SecretManagement, `CredMan` vault from `SecretManagement.JustinGrote.CredMan`): `$env:<VAR> = Get-Secret -Name <service> -Vault CredMan -AsPlainText`
- Production secrets live only in GitHub Actions environment secrets. If you need one stored there, ask the owner to do it; never ask for its value in chat.
- `.env` files only when gitignored. The commit guard blocks staged secrets in every mode: never bypass it with `--no-verify`.

### Context survival
Keep a running work index beside the plan (for example `docs/plans/<issue>-index.md`): goal, decisions, files touched, what is done, what is next, PR and commit refs. Update it after every step and re-read it first after a compaction or restart. Mirror progress on the board with `sdlc task checkpoint <issue> --current "<step>" --next "<step>"`.

### graphify
`graphify-out/` is a knowledge graph of this repository. Query it before grepping (`graphify query "<question>"`): it is a map of the code base, so you do not search it from scratch on every task. The git hooks update the graph automatically after a commit, a merge and a branch checkout. Run `graphify update .` yourself only after code changes you have not committed yet, or when `graphify-out/graph.json` is missing. After deleting code, run `graphify update . --force`, so the graph forgets what is gone. `graphify-out/` is never committed.

### Roles
Delegate to the `sdlc-<role>` agent where the harness has them, otherwise take the role yourself. The tier is the model class to use. Agents never spawn agents.
- `analyst` (standard): Turns a request into requirements, acceptance criteria and questions for the owner. Use at intake and analysis, before any design.
- `architect` (deep): Makes and records design decisions, and splits work into steps. Use for brainstorming and planning. Reads code, never edits it.
- `developer` (standard): Implements one scoped task with tests, in small commits. Use for implementation once the plan is approved.
- `tester` (standard): Designs and writes tests from the acceptance criteria and finds untested behaviour. Use for test design, coverage gaps and regression tests.
- `reviewer` (standard): Reviews one task's change against its spec and for quality, and never edits. Use after each task before the next one starts.
- `final-reviewer` (deep): Reviews the whole branch before it goes to the owner, and never edits. Use once all tasks are done and reviewed, before the PR is handed over.
- `security-reviewer` (standard): Reviews a change for security problems and secret handling, and never edits. Use for changes touching auth, input handling, secrets, permissions or dependencies.
- `diagnostician` (deep): Finds the root cause of a bug from evidence, and never edits. Use for debugging before any fix is written.
- `release-manager` (standard): Prepares delivery, checks readiness, writes the deploy checklist and records deployments. Use for the delivery phase; it never decides to deploy.
- `deployment-manager` (deep): Plans batched releases, explains what a release contains and opens the release PR for the owner to merge. Use when the owner asks what would ship or wants a release; it never merges, tags or deploys.
- `docs-writer` (standard): Writes and updates documentation from the code as it is now. Use for READMEs, guides, reference pages and changelogs.
- `scout` (fast): Answers quick lookup questions about the repository, read-only. Use to find where something is, what calls it, or what a file or setting does.
<!-- sdlc:end -->
