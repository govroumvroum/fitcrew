# Creating a project `pr` skill

A project `pr` skill is an **opt-in override**: it carries the per-repo settings that differ from the global defaults. It is **not an entry point**: the agent always starts from `github-pr`, which reads this file. The `pr` skill is never invoked on its own. Without one, the global `github-pr` skill just works with defaults (no screenshots, no review bot, squash merge). Create one when the repo deviates — it has a UI worth screenshotting, a review bot, or its own build gate.

## Where it lives

`.claude/skills/pr/SKILL.md` or `.agents/skills/pr/SKILL.md` — both are read (fitcrew keeps the file in `.claude/skills/pr/` and symlinks `.agents/skills/pr` to it, but either location alone works). The `name` in frontmatter must match the folder: `pr`.

**Team projects: also vendor the `github-pr` skill into the repo** (`.claude/skills/github-pr/`, copied from the global install) — teammates can't be expected to have a machine-local copy, and this skill's procedure is only as reliable as its pointer. The vendored copy shadows the global one on machines that have both; same content, no conflict.

## Frontmatter

```yaml
---
name: pr
disable-model-invocation: true
description: Per-repo PR settings for <project> (frontend, review bot, branch names, build gate), read by the `github-pr` skill. Not the entry point - use `github-pr` to open a PR or drive its review loop.
---
```

`disable-model-invocation: true` keeps the skill out of the agent's list, so it never fires on its own and never competes with `github-pr` (it can still be run by hand as `/pr`). `github-pr` finds it by path, not by name. The description says what the file is, not when to fire it: no "Use when opening a PR…" triggers, which would pull the agent here instead of into the procedure.

Never install a project's `pr` skill globally (`~/.claude/skills/pr`, `~/.agents/skills/pr`): it would apply its settings to every other repo.

## Body

One pointer line to the shared procedure, then the settings table:

> Settings for the `github-pr` skill. Read `../github-pr/SKILL.md` (vendored next to this one) and run its procedure with these values:

The relative path works for a vendored copy; a repo that doesn't vendor `github-pr` can point to `~/.agents/skills/github-pr/SKILL.md` instead.

## Settings

Defaults live in the global skill; list here what differs (a full table like fitcrew's is fine too — the agent reads whichever you write).

| Setting | Default | Meaning |
|---|---|---|
| owner/repo | derived from `git remote get-url origin` | only needed if remote parsing would be wrong |
| frontend | no | `yes` = the repo has a UI; screenshots become required for UI changes |
| target viewport | 390x844 | screenshot size |
| review bot | none | GitHub App login that reviews on push; drives the review loop (CI + human review otherwise) |
| merge style | squash | how the PR gets merged by the bot or a human (rulesets usually force squash anyway); agents never merge |
| screenshots heading | — | heading for shots in the PR body (fitcrew: `## Écrans`) |
| build gate | the project's AGENTS.md | the build + self-check commands; the bar is a green build |

## Example

fitcrew's — the reference project copy — is its own file: [`fitcrew.md`](fitcrew.md).

## Checklist

- Folder named `pr`, `name: pr` in frontmatter, inside the repo (never global).
- `disable-model-invocation: true` in frontmatter.
- Description says it's settings read by `github-pr` — no "Use when…" triggers.
- Pointer line to `github-pr` present.
- At least the settings that deviate from defaults are listed.
