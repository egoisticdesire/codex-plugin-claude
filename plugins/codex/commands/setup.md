---
description: Check Codex readiness, set the default task thread mode, or toggle the stop-time review gate
argument-hint: '[--enable-review-gate|--disable-review-gate] [--thread-mode <mark-read|unread|archive|ephemeral>]'
allowed-tools: Bash(node:*), Bash(npm:*), AskUserQuestion
---

The thread mode applies to all workspaces. The review gate applies only to the current workspace. Report the current thread mode even if the user only checks setup.

Run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" setup --json $ARGUMENTS
```

If the result says Codex is unavailable and npm is available:
- Use `AskUserQuestion` exactly once to ask whether Claude should install Codex now.
- Put the install option first and suffix it with `(Recommended)`.
- Use these two options:
  - `Install Codex (Recommended)`
  - `Skip for now`
- If the user chooses install, run:

```bash
npm install -g @openai/codex
```

- Then rerun:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" setup --json $ARGUMENTS
```

If Codex is already installed or npm is unavailable:
- Do not ask about installation.

Output rules:
- Present the final setup output to the user.
- If installation was skipped, present the original setup output.
- If Codex is installed but not authenticated, preserve the guidance to run `!codex login`.
