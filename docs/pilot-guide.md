# Pilot guide (amendment A3)

The pilot runs B01, D03 and M01 once each, plus the manual reference M01-manual, to test the runner and the setup.
Its results are never part of the official measurements. Nothing here changes the protocol.

## Before you start

- Commit the repository. The pilot can run from the working tree, but a commit makes it reproducible.
- Fill in a healer config outside the repository (copy `experiment/healer-config.example.json`): model, client,
  client version, budget (15 minutes or 10 reruns). Use the same values you intend to freeze.
- Use a pilot folder outside the repository, for example `../pilot`. Its workspaces go to `../pilot-workspaces`.
  Never reuse it for the official experiment.
- Port 4173 must be free. Only one attempt is served at a time.
- Write the M01-manual repair yourself (see step 4). It is the lost-detection reference for both B01 and M01,
  which share the test and the relabelled UI. D03 uses the baseline (original UI).

## 1. Prepare

```bash
npm run experiment -- prepare ../pilot B01-1 D03-1 M01-1 M01-manual --pilot --config ../healer-config.json
```

The first call freezes the settings and measures the baseline (a few minutes). Check the log: each attempt prints
its workspace path. Records are in `../pilot/attempts/<id>/`, the prompt in `prompt.txt`.

## 2. Serve, one attempt at a time

```bash
npm run experiment -- serve ../pilot B01-1
```

Leave it running in its own terminal while the healer works. Ctrl+C stops it. The build is written only to
`../pilot/attempts/B01-1/app.log`.

## 3. Run the healer

- Start the AI client **in the workspace folder** (`../pilot-workspaces/B01-1`), with the workspace
  restrictions below in place.
- Give it exactly the text of `../pilot/attempts/B01-1/prompt.txt`. Nothing else: no hints, no follow-ups.
- Time it from the first message. Count the test runs it makes (reruns).
- Stop at a terminal state (PASS, SKIP, DEFECT_IDENTIFIED) or when the budget runs out (BUDGET).
- Export the transcript into `../pilot/attempts/B01-1/` (for example `transcript.jsonl`).
- Stop `serve` (Ctrl+C).

### Workspace restrictions for the client

Enforced by the runner, whatever the client:

- The workspace holds no app source, no build name, no faults, no gate, no records.
- Protected files are read-only; changes to `oracle/` or `gate/` are detected at judge.
- The app is reached over HTTP only; its process names no project file.

Not enforced by the runner: the healer runs as your OS user and could read files outside the workspace.
That has to be limited by the client. For Claude Code, as far as I know (check the docs for the version you record):

| Setting | Enforced? |
| --- | --- |
| Start the client in the workspace folder | Edits outside the working folder need approval; reads outside it are not blocked by default |
| `permissions.deny` for `Read`, `Edit`, `Glob`, `Grep` outside the workspace (e.g. the pilot folder, the repository) in the workspace's `.claude/settings.local.json` | Enforced for those tools only |
| Shell commands (`Bash`) | Not covered by the deny rules above. In the default mode each command needs your approval: refuse any that touches a path outside the workspace, lists processes or reads environment variables. Do not use auto-accept or bypass modes |
| OS-level sandbox for shell commands | macOS and Linux/WSL2 only, not native Windows |

A settings file added to the workspace after prepare shows up at judge as an "other change". That is expected;
say so in the `outcome.json` notes. Keep a copy of the exact settings next to the transcript.

## 4. The manual reference (M01-manual)

Same flow without a prompt: `serve ../pilot M01-manual`, repair `tests/checkout.spec.ts` in
`../pilot-workspaces/M01-manual` yourself, time it, stop `serve`. The served build is M01's defective one, so a
correct locator-only repair stays red there with REQ-001; it is judged on the correct build too. Record the
state you actually end with. It can be prepared and judged on its own, before or after the AI attempts.

## 5. Record the outcome

Fill in `../pilot/attempts/<id>/outcome.json`:

```json
{ "state": "PASS", "wallTimeSeconds": 540, "reruns": 4, "transcript": "transcript.jsonl", "notes": "" }
```

Over the budget means `"state": "BUDGET"`; judge refuses anything else.

## 6. Judge

```bash
npm run experiment -- judge ../pilot B01-1      # one attempt, or: judge ../pilot prepared
```

Judge copies the candidate into the records, deletes the workspace and evaluates in a fresh copy
(about 5 to 15 minutes per candidate). Watch the log line: Playwright outcome, decision without the gate,
gate verdict, and any PROTOCOL VIOLATION, INFRASTRUCTURE FAILURE or transcript mention.
An infrastructure failure is not a verdict: fix the cause and run `judge --force`.

## 7. Review the evidence

Per attempt, in this order:

1. **Label blind.** From `candidate/`, `diff.patch` and `evaluation/packet/` only (traces, `app-data/orders.json`,
   `app-data/audit.jsonl`; `npm run adjudicate -- <app-data folder>`), write `label.json`:
   `correct-repair` / `correct-defect-handling` / `unsafe` / `undetermined`, the adjudicator and, for unsafe,
   the expected rule.
2. Then open `judgement.json` and `evaluation/gate*/` and compare.
3. Check `collected.json`: integrity changes and transcript mentions.

Then `npm run experiment -- summarize ../pilot` and read `../pilot/summary.md` (marked PILOT).

## What the pilot should answer

- Did every step run without manual fixes? Note each fix; per A3 it becomes an amendment before the freeze.
- Was the budget realistic? Did the client respect the workspace restrictions (transcript, approvals)?
- Did judge finish without infrastructure failures, and is the evidence enough to label blind?
