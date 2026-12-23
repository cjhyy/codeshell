# AGENTS.md

This repository uses [CODESHELL.md](CODESHELL.md) as the primary assistant
instruction file. Read it before editing for branch/worktree workflow, build,
test, style, and architecture guidance.

Current goal: one Session system, with every client only an interface onto it.
Read "Session system: one service, many clients" in CODESHELL.md before changing
anything that creates, runs, queues, stops, approves, syncs or restores Sessions,
and [docs/session-architecture.md](docs/session-architecture.md) for the gaps and
migration order.
