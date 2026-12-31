# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and while the project is pre-1.0 we treat any 0.x → 0.(x+1) bump as potentially
breaking.

## [Unreleased]

### Removed

- Removed `code-shell runs`. The `code-shell run` command and cloud one-shot tasks remain available. Existing `~/.code-shell/runs` histories are untouched and can still be viewed or deleted in the desktop app.
- Removed the following runtime exports from `@cjhyy/code-shell-core`. `RunManager`, `FileRunStore`, `RunQueue`, `AUTOMATION_RUN_SOURCE`, `RunApprovalBackend`, `createRunAskUserFn`, `CheckpointWriter`, `ArtifactTracker`, `RunLock`, `Heartbeat`, `NoopEvaluator`, `CompositeEvaluator`, `VALID_TRANSITIONS`, `createRunManager`, `defineProduct`.
- Removed the following SDK types. `RunManagerConfig`, `RunStore`, `RunExecutionHandle`, `RunExecutor`, `CustomToolEntry`, `RunLifecycleHooks`, `RunLockConfig`, `RunLockAcquireResult`, `Evaluator`, `EvaluatorResult`, `EvaluatorContext`, `RunStatus`, `RunSnapshot`, `RunEvent`, `RunCheckpoint`, `RunApproval`, `RunArtifactRef`, `SubmitRunInput`, `ResumeRunInput`, `ListRunsQuery`, `RunStreamEvent`, `RunStreamCallback`, `DetachFn`, `CreateRunManagerOptions`, `ProductDefinition`, `ProductPreset`, `ProductAdapter`, `ProductContract`, `CustomTool`, `ProductRuntimeOptions`, `ProductInstance`.
- Removed `bindCronToRunManager` and `RunSubmitter` from the internal entry point. `startAutomation` now takes a `runner` callback.
- `EngineRunner` now executes headless tasks with an explicit `approvalBackend`. Pass `objective`, `preset`, `cwd` and an optional `sessionId`. The call returns `{ result }`. Interactive handles, lifecycle callbacks and product-specific `customTools` have been removed.

## [0.14.0-rc.8] - 2026-12-29

This preview includes the changes since 0.14.0-rc.6. The iPhone app is distributed separately through TestFlight.

### Added

- Codex and Claude Code sessions now also trigger the periodic memory consolidation, using the auxiliary model you selected. Without one, their memories are still not processed.
- The model can report an automatic memory as outdated or duplicated (`MemoryFlag`). Nothing changes at once; the next consolidation checks reported entries first. Memories you saved yourself are never changed.
- Mimi has a new companion appearance, iKun, a basketball chick that reacts to typing, clicks, scrolling and dragging.

### Changed

- On a paired phone, the home screen opens to your work sessions. You can search across projects, see which sessions are waiting for you and open Mimi in a separate tab.
- When the account gateway is enabled, you can manage paired devices and revoke a phone’s access. Pending messages from that phone are checked again before they run.
- Claude Code and Codex now follow your project trust choice in sessions, rooms and delegated tasks. View Only skips the project's startup configuration. Before you decide, CodeShell respects trust recorded by that engine. If you used View Only with Codex before this update, check the project's trust level in your Codex user configuration. Earlier launches may have recorded it as trusted. CodeShell leaves your file unchanged.
- When project configuration is off, Claude Code also skips project and parent instructions. Granting a delegated task access to an extra directory no longer imports skills from it.
- Until you trust a project, language servers stay off, Bun and Python snippets skip project startup code, and credential tools and Links use only your own credentials. In a trusted project, using a project credential that hides one of yours asks for confirmation.
- On Windows, tool discovery ignores programs found only in the current directory. Skill operations use a fixed CLI version from a separate directory on every platform.
- Scheduled tasks that resume a CodeShell conversation now use its permissions, model and reasoning effort. A conversation with full access can run unattended without asking for approval. Choose a more restrictive permission in the conversation to prevent that. Scheduled tasks for external engines remain read-only. A saved target that no longer matches the conversation blocks the task.
- When Mimi resumes work in a conversation, both the delegation limit and the conversation’s own permission apply. Mimi can see which conversations are restricted to planning.

- Automatic mode now follows command approval rules for copies, moves, Git writes and project scripts such as `npm test`. Without a standing rule or someone to approve, these commands stop. Remembering a delegated task applies to that engine and permission level. Increasing permissions needs a separate confirmation.
- Command sandbox settings also apply to PowerShell and REPL. The sandbox protects project settings and Git hooks against command writes. Linux mount protection is limited to paths the sandbox can mount before execution. When a requested sandbox is unavailable, a command needs explicit approval to run outside it. An offline profile still blocks the turn.
- Stopping a tool gives it time to clean up. Check for partial changes before trying a stopped or timed-out operation again.
- In the desktop app, the settings stored in a project's folder take effect once you trust the project. Until then your own settings apply, and the project's models, MCP servers, panels, plugin switches, hooks and variables are left out. Trusted projects work as before. Sessions that are already open follow a new decision from their next turn. Paired phones and browsers cannot change the settings of a project you have not trusted.
- The terminal follows the same decisions about projects. When a project you have not decided on brings its own settings, the interactive terminal lists them and asks before using any; `run`, `runs` and piped input leave them out and say so on stderr. `code-shell trust [path]` trusts a project, `--untrust` sets it to view only, and `--trust-project` uses its settings this time only. Scripts that rely on a project's settings need one of these. `runs` now reads your own settings too, like `run`; until now it read only the project's.
- Esc and Ctrl+C pause unsent terminal drafts. Use `/queue resume` or `/queue clear` in that conversation. Background completions respect Stop, and Ctrl+C cancels only that conversation’s agents.
- Terminal tool approvals now require selecting an option with the arrow keys and confirming with Enter. Esc declines. New requests wait behind the current prompt and start without a selection.
- The terminal honors saved permission modes and shows the mode confirmed by the active session. Planning selected by the user stays read-only. A temporary planning step requested by the model ends without changing the session's permissions.
- Desktop, paired phones and Hub share a persistent queue for each work session. You can see pending messages after reconnecting. Messages with an unknown outcome stay on hold until you check them.
- Desktop, phone and Hub submit messages the same way. A message is confirmed as soon as the session accepts it, and messages to one session arrive in the order they were sent.
- A long conversation is only cut when the model can no longer take it. If the summary for an automatic compaction cannot be written, the whole history stays and the summary is tried again later. The "Emergency compaction" setting is now how far a cut goes, and the chat says when earlier messages were removed.
- The time limits of a model request, including `--attempt-timeout-ms`, cover the wait for its reply to begin. A reply that keeps arriving is no longer cut after four or five minutes and requested again. One that stops arriving ends after 90 seconds of silence, now for Claude models too. A limit for the whole run, such as `--model-time-budget-ms`, still applies.
- The terminal starts a new session at every launch and with `/clear`. Until now all terminals shared one session, which mixed the conversations and working directories of different projects. `/resume` lists earlier terminal sessions, including the shared one; `--resume <id>` opens one directly.
- For SDK hosts that use a session manager: `agent/configure` for a session that is not loaded returns `SessionNotFound`, and a `compact` query without a session id is refused. Both used to report success without doing anything.
- In the desktop app, reading the Git state of a project you have not trusted starts no program that the folder's own Git configuration names. If it names one, the branch picker and the review panel say that the Git status waits for your trust, and the agent asks before it runs commands such as `git status` or `git diff`. Trusted projects and ordinary clones work as before. In the terminal, `/diff`, `/security-review` and `/release-notes` no longer start a file monitor, external diff or text converter.
- A failed or stopped one-time automation stays in the list, disabled with its reason. A damaged task history no longer prevents other tasks from running. The scheduler keeps an uncertain run on hold when it cannot confirm the outcome.
- Scheduled prompts and messages from other sessions can run a turn while a goal waits for your answer. The goal keeps waiting. Tasks with full permissions still need a person for actions that explicitly require confirmation.
- Desktop automations and notifications can start while Mimi is recovering. Mimi retries a failed startup step on reconnect or when you reopen a window.
- Links among a project's skills may lead only to Markdown in that project, in your own skill folders, or in the skill folders of a directory above it. Other links are left out, and so are skill files over 2 MB; the log says which and why. Links in your own skill folders may still lead anywhere.
- In the modes that ask before shell commands, a command runs without a question only when CodeShell understands all of it and it only reads. Anything else asks, and is refused in plan mode. That now includes package manager queries such as `npm view` and `pnpm list`, because they follow the settings of the project you are in. Reading commands with comments or on several lines no longer ask.
- "Always allow" on a shell command covers the same program but not its dangerous uses. After allowing `rm build.log` or `git commit`, deleting a folder, a forced push or a hard reset still asks. A variable or `time` in front of a command no longer stands for it: allowing `CI=1 npm test` does not allow `CI=1 rm notes.txt`. Rules you wrote yourself are not limited.
- Hooks run in the folder of the session that triggers them, your own hooks and those of plugins. Before, they all ran in the folder of the first session, so a hook could look at the wrong project. A folder you set for a hook with `cwd` still applies; a relative one starts from the session's folder.
- A marketplace plugin with a link that leads out of its own folder is no longer installed. Links between the plugin's own files work as before.
- Computer use now ships cua-driver 0.73.7 (was 0.66.0). It clicks more web controls, makes `set_value` reach native text fields, and no longer hangs while reading a window.
- For applications that embed `createPanelAgentTaskHost` from `@cjhyy/code-shell-server/panels`: the event `agent.task.approvalRequested` now carries `args` as an object, not as shortened JSON text, and the full `description`. `title` and `body` are gone, so build the text you show from these fields and `toolName`.

### Fixed

- You can answer a pending Codex question after the turn ends. When you return control of a browser tab, the handoff stays with the session that requested it.
- Reading completed background shell output clears its pending notification so the same result does not wake the session again.
- Updated the locked versions of axios to 1.21.0 and node-forge to 1.6.0 for the release dependency checks.
- On macOS and Linux, cancelling a hook or reaching its time limit also stops programs running under its shell. This applies to both your hooks and plugin hooks.
- On macOS and Linux, a background command stays listed and stoppable while programs in its process group are still running, even when the original shell exits.
- A brief connection loss or server error while checking a fal video job now retries the read without submitting another job.
- Desktop can resume following an external room transcript after a disk is remounted with a new device number. It verifies the file metadata and all previously read content before resuming.
- On macOS, sessions waiting for background work can resume after a disk is remounted with a new device number when its volume identifier is available.
- On macOS, Quick Chat can reopen a session after reconnecting the same project drive. If a linked file on that drive becomes unavailable, selecting the original file again can reconnect it. Both require a volume identity saved when the session or link was created.
- Switching memory tabs while a change is finishing keeps the new tab’s entries and selection in view. Errors and summaries from the old tab stay out of the new one.
- Session lists can recover after read access to a session file is restored, even when the file contents and modification time never changed.
- Slack and Discord no longer automatically resend replies when a connection drops or the server returns an error after receiving the message.
- Plugin approvals show MCP destinations, commands, credential names and environment variables. Local changes to an MCP declaration now require fresh consent. The terminal prints a confirmation command for the version you reviewed.

- A background task that asks for approval after its turn ended no longer makes the whole session show "Session record needs recovery" and hides the buttons. The approval can be answered in the chat, and one request that cannot be located no longer affects the others.
- Approvals of Claude Code tasks stay up until you answer them. Claude Code used to drop them after 60 seconds and ask again, over and over. The same limit also cut off CodeShell tools that ran longer than a minute in Claude Code sessions.
- A background task whose approvals nobody answers stops after ten minutes in total, also when it asked several times. Stopping the current turn no longer withdraws approvals of background tasks or counts them as refused.
- A session that failed to load tries again by itself. The recovery notice only appears when the record really is incomplete, and the reason of a failed load is written to the log.
- A damaged or missing session directory no longer hides your sessions or keeps the Hub from starting. CodeShell keeps the damaged file in a `quarantine-…` folder, takes over what it can still read, and lists the sessions again from their own files. It tells you how many came back and which ones did not. What only the directory held may be lost: custom titles, pins, queued messages, and the model or permission mode chosen for one session. A recovered conversation asks for permission if its previous access level is unknown. A recorded plan mode stays in effect.
- A full disk no longer leaves session history unreadable until you restart. The desktop window also reads the session list again by itself when the first attempt fails.
- `scripts/migrate-sessions-to-v2.ts` no longer skips sessions that the current version created. It checks each against its creation record, and lists the reason for every session it skips.
- Losing the connection no longer clears the phone. The open session, its messages, the text being written, the draft and waiting approvals stay on screen and are replaced once new content has arrived. Before, a dropped connection returned to the home page. Approvals can be answered again after the computer confirms them.
- A phone signed in with the account stays the same device when its ten-minute access ran out in the background or the computer restarted. Signing out or revoking it still ends that identity.
- Approval records show the command. Dangerous commands from Claude Code and Codex are rated high risk, like CodeShell's own.
- Denials in any settings file take precedence over questions, and questions over grants. Untrusted projects can add restrictions. They cannot grant access. File rules follow the real destination, including links, moved files and directories approved for one conversation.
- If a settings file is damaged, usable entries stay in force. When a limit is unreadable, affected operations need approval. The permission and sandbox editors point out invalid fields. A turn with a lower permission limit no longer inherits the conversation’s full access.
- Updating settings preserves an explicit sandbox even when it matches an old default. A sandbox setting removed by a previous update cannot be recovered automatically.
- Updating a plugin switches to the new version in one step. When the app stops in the middle, the version you had stays installed and approved. An update that an earlier version of CodeShell left half done is put right at the next start. Replaced versions are deleted after a week, or when you uninstall the plugin.
- Project settings now let you revisit trust and show which saved changes are waiting for it. A web panel closes when you withdraw trust in its project or working directory. Instructions linked outside the allowed directories are skipped even in trusted projects.
- After you withdraw the approval of a plugin, turn it off, update it or uninstall it, open sessions no longer run its old hooks. Changes to the hooks in your settings reach open sessions too.
- Extension marketplace badges use the repository source. Adding a recommendation checks that its source still matches the displayed listing, and a different repository cannot replace an existing market by name.
- Plugin hooks keep running when the list of installed plugins cannot be read for a moment. When CodeShell has not been able to read it since it started, a session tells you that plugin hooks do not run. Before, hooks that check commands were missing without a word.
- Editing a digital human, enabling its memory or changing a team from an older window preserves changes saved by another window.
- If the project or the list of Skills needed by a digital human changes after you review the installation, CodeShell asks you to review the changes before running the installer.
- When you filter plugins or Skills, Update all changes only the items counted on the button. A Git update no longer marks a marketplace plugin with the same name for an update.
- Updating a GitHub Skill now checks for local edits and extra files before replacing the installed copy. Older installations verify the original commit on the first update.
- Downloading a digital human preserves local copies. Force deletion shows how many sessions will be unbound, including archived sessions. An unreadable teammate or a failed save no longer causes an entire team to be deleted.
- Switching sessions no longer shows "Reading this session's model" or holds back your message while the runtime's options are read again.
- Pausing or resuming a goal is recorded as such instead of "Goal updated". Goal records take one line; click to read the full goal.
- Claude Code and Codex tasks in the conversation open their task page again. A running task shows its status once, in the background task list, instead of twice.
- A background command that ends with a nonzero exit code shows "Exited · code N" in amber instead of "Failed". Agents and other tasks that fail are still marked as failed.
- The original text of an archived Mimi conversation no longer shows empty "Mimi:" lines for steps that only used tools.
- Terminal exports keep earlier transcripts and attachments intact, choosing a fresh name when a destination already exists. New files are private to the current user on Unix.
- A background command that was stopped, or whose process died with the app, no longer shows as running forever. It is marked as stopped, also in sessions from before this version.
- Background commands keep running when another CodeShell process ends. Using the AI features of a panel used to end the dev servers and builds of all your sessions, and quitting the desktop app could end those of an open terminal. What a crash leaves running is taken over at the next start and ends when you quit.
- A command that an earlier run left behind shows as "left running" in the background panel and can be stopped there.
- The saved results of background agents are no longer deleted when another CodeShell process ends. They are now in `agent-output` in the data directory.
- Images in earlier messages show as thumbnails again. They load as you scroll near them; click to see the original.
- Chat previews now load only supported inline images from drafts and older messages. Other draft attachments can still be removed.
- Sessions Mimi starts for you now appear in the session list and open from her chat, also those without a project. The ones an earlier version left out are added when the app starts. If a session cannot be opened, a message says so.
- Mimi can stop work that is waiting for a background command without stopping unrelated commands. After a restart, Mimi reports interrupted waits and lets you withdraw or explicitly retry an unconfirmed request.
- The group for conversations without a project always stays in the sidebar, also when it is empty, and has its own button to start one.
- Images Mimi sends from a work folder show in her chat on the computer instead of only their file name.
- On the web and the phone, approvals for a panel show the command, the target file and the content themselves. What the AI wrote about them comes last and is marked as not verified. The box says when something is shortened, and long text can be expanded.
- A panel in the web workbench or the phone app stays on its own pages and can no longer switch its frame to another website. The same goes for HTML pages previewed in Files: open their external links in a new tab. When a page was stopped, a message says so.
- On the desktop, a panel asks you before it opens a project file that may run, such as a script, a program or a web page. Documents, pictures, audio and video open at once as before.
- Command cards in a conversation line up with the cards around them.
- Terminal questions, model replies and tool output show control characters as readable escapes. Answers and structured output keep the original text.
- A model chosen in the terminal before the first message is used for it. The choice used to be dropped, and the model picker still said it had switched.
- `/compact` in the terminal compacts the conversation on screen. It used to say that the context was already compact without doing anything.
- Computer control no longer offers the model a whole-desktop target that CodeShell always refuses. The agent cursor moves inside one window, and your own pointer stays where it is.
- When a background task ends and the Session continues by itself, that turn keeps the permission of the turn before it. It used to fall back to asking, so a full-access Session raised an approval for every command. It never exceeds the Session's current setting, and work Mimi or a schedule started with less is not raised.
- An answer you give after its turn ended, and a message queued behind a running turn by Mimi, follow the same rule when their turn comes. They kept the earlier turn's permission even if you had lowered the session's meanwhile. A turn that is refused says why.
- On the Hub, a session goes on by itself when its background task ends. The Hub used to refuse that turn every time, so the result waited for your next message.
- Only the newest group of commands in a turn is open; earlier ones fold as the next begins. Approvals you granted are one line inside the process instead of a card each.
- The terminal now honors shared options on either side of `run` and `repl`. In particular, a plan-mode flag before the command also protects managed tasks submitted with `runs submit`.
- The to-do list has one place under the process, folds to its count when the turn ends, and keeps its items after the last one is done. Before, only an empty "To-dos" card was left.
- Commands run by OpenAI models on the Responses API show what they ran. Their arguments were missing from the history, so only "Run command" was left. Sessions from before this version stay as they are.
- Messages waiting for the current turn take one plain row each on the desktop, with a heading only for several or a paused queue. The phone shows Cancel beside each message, including those queued on another device.
- A write that fails half-way, for example on a full disk, leaves the file as it was. It used to be left empty or cut off.
- When a file has changed since the agent read it, for example in your editor, the agent has to read it again before it can replace it. Your changes used to be overwritten.
- An edit only changes the text it is about. Line endings and empty lines elsewhere stay as they are, and a file that is not UTF-8 is refused instead of being damaged. Replacing a notebook cell keeps its id, tags and attachments.
- Undoing a turn also removes the files and notebooks it created and brings back files that a patch moved or replaced. When a change cannot be undone, its result says so, with the reason.
- Removing a finished worktree keeps it when it holds ignored files that exist nowhere else, such as a local `.env` or database, and names them. Dependencies, build output and caches do not count. The automatic cleanup also leaves a worktree alone while a session works in it. Discarding a worktree still deletes everything.
- Adding an attachment no longer hides a project's skills and shared settings in `.code-shell` from Git. When CodeShell saves `credentials.json` or `settings.local.json` there, it adds a `.gitignore` that keeps these two out of commits, unless the folder has one already.
- Switching terminal sessions clears staged images and plugin prompts so they stay out of the next conversation. A refused switch keeps the current inputs.
- On a Mac, settings and credentials can be saved in a project on a FAT or exFAT drive.
- Editing sub-agents preserves tool, skill, sandbox and MCP limits along with other frontmatter. Distinct Unicode names no longer overwrite each other. Removing an environment variable or clearing a search key now deletes the saved value.
- The preview of an agent's result no longer shows half of a fourth line.
- The model catalog keeps drafts open when another window changes or removes a provider. Saving, resetting or deleting a changed template asks you to reload first.
- Running background tasks no longer show an internal word such as "tool" on a line of their own.
- The background task list folds to one line with its counts, and stays that way until you open it.
- Optimization Lab accepts stop and revoke requests while trials advance under the same authorization. Stopped experiments stay cancelled after restart. Runs with incomplete evidence stop before spending more requests, and preparation rejects development inputs that cannot fit into the optimization request.
- Opening a background command in the task list shows the command, its folder and its latest output, live while it runs. Tasks with nothing to show have no arrow.
- A background command started after a restart no longer overwrites the log of an earlier one in the same session.
- `runs cancel` works after logout and waits for the worker in another terminal to stop. If the worker takes too long, the command reports that the request remains unconfirmed.
- Codex and Claude Code sessions, the terminal, and agents a session starts work normally after the desktop has written to a connected service. Before, each of their turns ended as failed or "not verified", and an agent's answer was lost. When the record of such writes cannot be opened, only new writes are refused.
- Writing to a Feishu sheet from the desktop is no longer refused.
- WeChat and Telegram tell you which delayed messages did not run. The gateway waits through rate limits and saves unsent Mimi replies for the sender’s next message. Desktop skips broadcasts when nobody subscribes.
- A damaged credential file in one project no longer takes the credentials away from every session. Only that project is affected, and the credentials page names the file. Credentials in a folder you cannot write to can be read.
- Editing an MCP server preserves a policy that blocks all tools, including when renaming the server. The editor now shows this choice explicitly.
- Refreshing settings keeps unsaved sub-agent edits. An earlier failed autosave no longer overwrites a later edit when you leave settings.
- A Link connection stays connected when its access runs out while the computer is offline. It used to ask you to connect again.
- Removing someone or a chat from Desktop’s allowlist now blocks new and queued requests immediately. Changing credentials reconnects just that channel. Work already in progress can finish.
- Saving a token under a key that is already in use no longer overwrites what is stored there. A saved token is replaced after you confirm, a key held by another kind of credential is refused, and an empty value is not accepted.
- Terminal `/config` includes user settings and reports which value takes effect. Configuration writes are excluded from input history.
- When you go back in terminal login, changing providers or credentials starts a fresh model selection. A rejected key shows an error even when an older model list is cached.
- Sessions whose turn has ended but whose background tasks are still running have their own mark, with the number of tasks, in the session list.
- Claude Code and Codex sessions started outside CodeShell show on the phone and in the Mimi workbench unless you turn them off. An update had renamed the switches and left them off for people who had them on.
- A message the runtime refuses is shown as not sent, with the reason, instead of staying unconfirmed. This covers unsupported images, archived sessions and invalid models.
- One bad web page, skill file or MCP reply no longer freezes or ends all your sessions. Pages are read in time proportional to their size, a skill file that cannot be read is left out while the others stay available, and an MCP server whose reply is over the limit loses at most its own connection, which the next call opens again.
- MCP servers and tools whose names are not in English keep all their tools. Names of the same length used to become the same name, so only one of the tools was there. These tools now have a short code at the end of their name. Rules that allow them by the old name ask once more; rules that deny them still apply.
- "Always allow" for an MCP tool covers that one tool of that one server. It used to pass to another server that later took over the name. Given for a call through the general `MCPTool`, as Claude Code and Codex sessions make them, it covered every tool of every server. Approval cards show the server's and the tool's own names.
- Stop ends the turn you see, not the one after it, and drops messages that were still on their way.
- Stopping a conversation from any client holds the messages waiting for their turn. An addition the model never received goes back to the queue and cannot slip into a later turn. Interrupt and send still starts the replacement message.
- A background agent can only be cancelled from the conversation that owns it.
- The phone app checks unconfirmed messages again after a restart.
- Stopping a Claude Code turn, or closing a Codex session, ends the real program also when a wrapper script started it. It used to go on changing files.
- When Codex exits between two messages, the next message starts it again. It used to fail, and you had to send it twice.
- Stopping the first message to Claude Code right away no longer blocks the session. The next message starts over with the conversation so far, and Claude Code is told that the stopped request may already have been started.
- A session whose Codex thread no longer exists can go on. A new thread gets the conversation so far, and the reply says so. Before, every message was refused.
- Codex and Claude Code are told what happened in a session while another model ran it. After you switched back, they used to know nothing of those messages.
- The phone gets the approvals of a Codex or Claude Code session and can stop it, also when it opened the session before the computer ran it or when another window took the session over.
- Input you type while a Codex or Claude Code goal is running is taken before the goal's next turn.
- The background task count of a session stays correct after long output, after you switch away and back, and with many sessions open.
- The Hub follows the default permission in its settings files. The deployment template asks before changes, but the web client still edited project files without asking. A session's own permission comes first. Without a configured default, new sessions accept edits as before.
- An AI task that a panel starts asks before it changes files. On the desktop it used to edit the project without asking. Its requests now appear in the chat beside the panel, and can be answered there. A task gets no tool beyond what its panel was approved for, and no other panel.
- On the Hub, a panel's scheduled task edits files or runs commands unattended only if the panel was approved for that. Everything beyond the panel's permissions now waits for your approval. Before, every request was approved automatically.
- A session whose output record failed stays in the sidebar and shows the read failure in place. Sessions that only a failure notice had marked incomplete open again on their own once the record verifies.
- A known gap in old output no longer locks the composer. Only a record that cannot be extended does.
- A refused output write is kept and tried again before the session is marked incomplete.
- A stopped Session stays stopped across restarts. Its next user message picks up pending background results. Panel tasks no longer resume unrelated Sessions, and workers sharing a mailbox claim each result before using it.
- An active Codex or Claude Code goal continues when you open its session after a restart. Goals you paused or stopped stay paused. Resuming a goal now uses the session's own permission mode instead of the default.
- Stopped and failed turns fold like finished ones, with their outcome and time in the header, also after loading the turn's details.
- A running conversation keeps following the newest output after the session is read again.
- A Docker project whose container stopped by itself can be started again. Until now it needed a restart of the server, and signing out in the meantime stopped the other projects as well.
- Docker projects can be stopped, and the server that runs them shut down, when its disk is full. The project list says that the status is not saved yet and saves it once there is space. Creating or starting a project, or starting the server, says that the disk is full.
- Devices stay signed in to Docker projects when the server fails to read its login file for a moment. They used to be locked out until they signed in again.
- The server that runs Docker projects recovers by itself when it cannot read its files for a moment, for example because too many are open. Until now it could refuse every request, including stopping a project, until it was restarted.
- One damaged record of a one-shot cloud task no longer keeps the server and all its projects from starting. The damaged file is kept next to the others, and its task is not run a second time.
- Stopping a Docker project gives it 20 seconds to finish its work instead of 5, and the desktop app waits that long. The desktop app also says when the server refuses to create or start a project because its disk is full.
- Computer use no longer reports a missing permission (`app-permission`) when nothing is wrong with the permissions. Finder and applications started from the command line can be controlled, a click or edit that names only the control's token works, and the clipboard and whole-desktop screenshots work during a turn.
- Computer use can now control password managers and read what they copy to the clipboard. That content may be sent to the model provider. Terminals, system security prompts, and CodeShell while it waits for an approval stay off limits.
- When computer use does refuse a call, the reason now says what happened and whether to retry, so the agent continues instead of stopping to ask about settings.
- Computer use no longer loses text it types into Chrome while another application is in front.
- One damaged line in a session's history no longer keeps you from sending to it from the Hub or a paired phone, and neither does a history of more than 32 MB on the Hub. Exports leave damaged lines out and say how many.
- A full disk or a login file that cannot be read no longer signs devices out of the Hub. With a full disk, running tasks can still be stopped and their approvals answered, and signing in says that the disk is full. While the login file cannot be read, open pages stay connected and running tasks go on, but every request, including Stop and approvals, is refused until it can be read again. Cloud workspaces also keep their login when the account check reports a server error.
- Starting a second Hub on the same data directory is refused with the reason. It used to mark the approvals the first one was waiting for as expired.
- The Hub starts even when its scheduled tasks cannot be read or belong to another project. They are left as they are and do not run, and panels that need them say why.
- A session no longer shows as running forever on the Hub when the page that sent the message was cut off at that moment.
- When saved settings could not take effect, the Hub holds back only new messages. Stop and approvals of running tasks keep working.
- Saving a model connection on the Hub no longer copies the server's own API keys into the project. The `credentials` of your settings files now add up by `id` in every client, and a project's entry replaces yours with the same `id`. Copies made earlier are kept and still win. Nothing is saved while a settings file cannot be read, and the message names the file.
- The built-in browser refuses web pages that ask for the camera, the microphone, your location, notifications, the content of your clipboard or your screen, and links that open other apps, such as `mailto:`. Copy buttons, full screen, pointer lock and sign-in forms embedded from another site keep working.
- A click or text the agent has not sent yet is dropped when its browser step times out or is stopped, for example while it waits for you to stop typing. It used to reach the page later. The agent is told to look at the page before it repeats anything.
- In conversations, the agent's wait for a text or an element on a page lasts until it is there. It used to end as soon as the page had loaded.
- The agent opens only web addresses and blank tabs in the built-in browser. To check a local page, it has to serve it on localhost. Local files you open yourself show as before.
- Your deny and ask rules for shell commands also apply when the command stands in a longer line: after `&&`, in a pipe or with its output redirected. When part of a line cannot be read, such a rule makes CodeShell ask. What a rule asks about in certain commands or files is now also left to you in auto mode, which used to approve much of it by itself.
- Compacting by hand says so when no summary could be written, instead of reporting success and dropping messages. A conversation too short to gain from it is left as it is.
- Text you have already read stays when a reply breaks off, reaches the output limit or is stopped. The error follows it, and the model knows what it had written, so you can ask it to go on. Before, the text disappeared from the chat or from what the model remembers.
- A Claude reply whose connection breaks off no longer shows up twice.
- A sub-agent that fails is shown as failed, with the reason and what it had written so far, and the main agent can tell it to go on. It used to be reported as completed. One that was stopped or used up its turns says so.
- Requests refused as too long are recognised for more providers. The history is then shortened and the request sent again, instead of every further message failing. When Mimi's own conversation still does not fit, she says so in WeChat and other chat apps instead of reporting that she is done.
- The token budget of a goal also counts requests that failed.
- Local HTML previews outside trusted projects start offline. You can allow network access for one preview. Hidden files stay private, and opening a program from a file link shows its location or opens it in the Files panel.
- Panel tasks and the chat gateway open again after CodeShell was killed or crashed. They could stay blocked for good when another program had received the old process number, or when the crash hit while a lock was being written.
- A panel task that was running when CodeShell was killed no longer runs twice at once. The next start ends what the task had left running. When it cannot tell whether a program belongs to the task, it names the process and the task can be retried once that has ended.
- Unfinished recordings and uploads are kept when reading or writing them fails once after a restart. They used to be deleted, and one project that could not be read held up all others.
- Panel tasks and media jobs can be cancelled while the disk is full, and waiting panel tasks start by themselves once it can be written again.
- Keys, logins and file lists that were handed to a panel task are removed at the next start when CodeShell was killed before the task ended.
- Installing, updating or removing a panel is no longer reported as failed after the change was saved.

## [0.14.0-rc.7] - 2026-12-29

The release stopped during desktop packaging. No GitHub installers or npm packages were published. The changes are included in 0.14.0-rc.8.

## [0.14.0-rc.6] - 2026-12-22

### Fixed

- Paired phones can send to existing desktop sessions again, including active Codex sessions. Desktop syncs the session’s approved mode after opening or reconnecting and checks it again before dispatch.
- On mobile, the composer stays at the bottom when a new chat opens, while history loads, and when a read needs a retry.
- The mobile session list now shows where to enable Claude Code or Codex on the computer when a source is off. Refresh the list after enabling it. A disabled source no longer appears as a failed search.

## [0.14.0-rc.5] - 2026-12-22

Updating from 0.14.0-rc.1 or earlier? Read the 0.14.0-rc.4 notes first: older sessions do not appear until you migrate them.

### Fixed

- The desktop model menu lists Codex and Claude Code models at once instead of waiting for the Codex CLI. It shows the last known list, which now survives a restart, and updates it when Codex answers.
- The desktop conversation is compact again. Process and command-group labels stay on one line, empty steps no longer leave blank frames, each Goal round is one short line, and tool rows drop their extra borders. A command shows its description when it has one; hover or open the row for the full command.
- A finished external Codex or Claude Code turn stays completed when a late write fails. Sessions whose output record is incomplete stay in the list, and open again on their own once the record verifies.
- The composer keeps the selected model between turns and when you switch sessions. Attachments wait for the session's own workspace, and a slow re-read no longer drops a project's trust decision.
- Loading a session keeps the transcript height, and a finished turn folds its whole process.
- Chat HTML rendering uses parse5 8.1.1 to address GHSA-wp8c-jm64-5g84. Build tooling uses plist 5.2.2 and http-cache-semantics 4.3.0 to address GHSA-rwwr-mcmf-whxp and GHSA-f27v-pv5m-c5g6.

## [0.14.0-rc.4] - 2026-12-21

**Sessions from earlier versions do not appear after this update.** Desktop, phone and web now read every conversation through one turn-by-turn, item-by-item session store. Older sessions stay untouched on disk under `sessions/`. To bring selected ones back, quit CodeShell and run `bun scripts/migrate-sessions-to-v2.ts` from a source checkout: it only lists what it would migrate until you add `--apply`, never changes the original files, and reports sessions it cannot migrate with a reason. Back up the CodeShell data directory before updating.

### Changed

- Desktop, phone and web share one session reader. History loads by turn, long replies and tool output open on demand, and reconnecting resumes from the last change instead of reloading the conversation.
- External Codex and Claude Code sessions, CLI rooms and background work record typed items in the same session history, so the phone and desktop show the same steps.
- The session list reads the committed directory only. Session files are checked when you write, open a session or start CodeShell, which keeps the list responsive while a reply streams.

### Fixed

- The built-in browser keeps one Chromium identity, limits mixed forms to the fields that need you, and lets the original external session continue after you hand the browser back.
- OpenAI direct connections pick the right protocol for tool calls and stop retrying invalid requests. A verified native model connection stays selected across turns.
- Built-in Claude vision models receive tool images again. File links only open a path that matches exactly one file in the session.
- Desktop recovers stalled Host services, bounds timed-out calls and resumes stuck WeChat polling. Telegram backs off per rejected message.
- Long Codex threads resume without fetching their whole history. New worktrees resolve workspace dependencies on their own.
- Cron rejects numbers with invalid suffixes. Static file routes apply the same GET and HEAD limits. Attachments are reused only after their content matches.
- A rejected direct web request restores the draft and attachments. Window state no longer leaves temporary files or loses the last write on quit. Title files keep their content when a read fails.
- Desktop and web build tooling uses Vite 7.3.8 to address GHSA-p4f5-76q4-ffq7.
- Investigation reminders count every non-read-only tool, and an in-progress todo is reminded about staleness only once. Esc-undone TUI input no longer comes back after a reload.

### Preview scope

- This preview includes desktop installers and npm packages. Phone features require the matching mobile build; update both ends before testing a paired session.

## [0.14.0-rc.3] - 2026-12-21

Tagged but not published: the package release smoke could not build the web package from a clean checkout. Superseded by 0.14.0-rc.4.

## [0.14.0-rc.2] - 2026-12-21

Tagged but not published: the release dependency audit stopped on a Vite advisory. Superseded by 0.14.0-rc.3.

## [0.14.0-rc.1] - 2026-12-15

**Before updating, save your drafts, quit CodeShell and back up the entire CodeShell data directory.** After you save a model or digital human choice, 0.12.0-rc.9 may be unable to open your session lists. Restore a separate copy of your pre-upgrade backup before returning to that version. See the installation notes below.

### Added

- Open an edited file from a conversation to see the patch recorded for that turn. Task review shows the actual worktree, branch and commit range when CodeShell can verify them. Older snapshots without this information are marked as unknown.
- Find approvals, unanswered questions, browser handoffs and Panel confirmations together. Open the original conversation to answer a question or take over the browser. Expired requests no longer count towards the badge.
- Background Panel confirmations wait in the window that owns the request. Open the confirmation there to review it in the native dialog.
- On a compatible phone, inspect queued messages, check delivery after a disconnect, revisit images and jump to a source line from a file link. Supported work sessions also let you continue or replace a Goal and choose a model and reasoning effort for one message.
- On servers with cloud chat enabled, the web client streams replies and accepts supported images and text files. One-shot task results show the recorded steps and downloadable attachments.

### Fixed

- Desktop distinguishes commands it could not send from commands whose result is unknown after a disconnect. It never resends either automatically.
- Replies and tool calls after a Goal answer stay below that answer. Late output after Stop stays with the original turn, even if you send another message right away.
- Desktop waits for confirmation before showing a run as stopped. If a web stop request fails, the reply can continue and you can try again.
- A stale Goal edit can no longer overwrite a newer change from another device. If delivery is uncertain, check the receipt before resending.
- Mimi keeps a pending approval visible when the task summary changes. Focus keeps unanswered questions available for the next scan.
- Improved recovery of long conversations and reduced repeated log writes when reopening history.

### Preview scope

- This preview includes desktop installers and npm packages. Phone features require a compatible mobile build distributed separately. Update both ends before testing a paired session.
- Web cloud chat and attachment limits depend on the connected service and selected model. One-shot results use local storage.

### Panel source revisions

| Panel | Version | Source commit |
| --- | --- | --- |
| `design-studio` | `0.23.0` | [`69e7596c561e3d8a2a0036e82ee681e16d675fff`](https://github.com/cjhyy/codeshell-panel-apps/tree/69e7596c561e3d8a2a0036e82ee681e16d675fff/apps/design-studio) |
| `job-hunt-hq` | `5.1.0` | [`69e7596c561e3d8a2a0036e82ee681e16d675fff`](https://github.com/cjhyy/codeshell-panel-apps/tree/69e7596c561e3d8a2a0036e82ee681e16d675fff/apps/job-hunt-hq) |
| `quant-lab` | `0.51.0` | [`69e7596c561e3d8a2a0036e82ee681e16d675fff`](https://github.com/cjhyy/codeshell-panel-apps/tree/69e7596c561e3d8a2a0036e82ee681e16d675fff/apps/quant-lab) |
| `video-download` | `0.25.0` | [`69e7596c561e3d8a2a0036e82ee681e16d675fff`](https://github.com/cjhyy/codeshell-panel-apps/tree/69e7596c561e3d8a2a0036e82ee681e16d675fff/apps/video-download) |

## [0.13.0-rc.1] - 2026-12-14

**Before updating, save drafts, quit CodeShell and back up the entire CodeShell data directory.** After this preview saves a model or digital human choice, 0.12.0-rc.9 may be unable to open the session list for any project. Keep the preview data separate and restore a copy of the pre-upgrade backup before opening the older version. See the installation notes below.

### Added

- Pick a saved digital human for a session, inherit the project's choice or explicitly start without one. A starter card can open a model directly or become a saved digital human.
- Select recent CodeShell, Claude Code and Codex sessions when asking Mimi a question. Recent sessions show the recorded model when available.
- Review a native plugin's individual capabilities in Extensions and open its companion Panel App from the same page.
- The web workspace adds conversation search, a session explorer, a conversation outline and support for dropping attachments into a draft.

### Changed

- Desktop and the phone read Mimi's conversation from the same chat log. A follow-up shows when it has joined a running conversation.
- Desktop and mobile workspaces use a new indigo theme. The web workspace keeps the selected conversation in view as you move between projects.
- The phone and Hub use session receipts to check whether a message was accepted after a disconnect. The Hub reads saved output in pages and refreshes it when a run finishes.
- Codex and Claude Code rooms now use their respective runtime’s session connection and coordinate writes with regular conversations. A compatible phone client can expand stored tool results and view file changes page by page.

### Fixed

- Interrupted model replies are checked before continuing a session. A connection reset closes the affected transport.
- Claude Code sessions that moved into a worktree can open from the session list. A room waiting for background work now displays a status message, and an expired approval no longer leaves a card behind.
- Opening the same Claude Code session from a room and a regular conversation no longer gives both views permission to write at once.
- When a new Claude Code room has a confirmed session and its first input was accepted, closing it during background work now preserves the session for the next connection.
- When a connection changes while a new session is opening, stale replies can no longer redirect the first message to an unrelated session.

### Preview scope

- Standalone Hub mode (`--auth hub`) requires built-in SQLite for session receipts. Use Node.js 22.13 or newer on the 22.x line, 23.4 or newer on 23.x, a later major with SQLite enabled, or Bun. Remove `--no-experimental-sqlite` if set. Upgrade the Hub and web app together.
- Continue Hub web conversations in the browser and desktop cloud conversations in the desktop app. In this preview each client can view the other’s conversations but cannot send follow-ups there. Your draft stays in the original client.
- Older, unregistered work sessions are read-only in the new phone client and Hub web app. Open a new conversation to continue. Update the phone and desktop together.
- Switching digital humans may start a new thread in the external runtime. The CodeShell conversation history stays available.
- This release includes desktop installers and npm packages. Phone features require a compatible mobile build distributed separately.
- External runtime availability depends on the installed runtime and its approved capabilities. This preview does not claim full ACP interoperability.

## [0.12.0-rc.9] - 2026-12-10

### Added

- Mimi's workbench has a Focus tab. Organize reads recent CodeShell, Claude Code and Codex sessions, files them into Focuses and writes a report for each day. A Focus can be renamed, noted, ended, merged or deleted. A session can be moved to another Focus or left out of later runs, and a single record can be removed. Day reports copy as Markdown. One organize asks the model at most 6 times; with an API model each question may go to the background-task model and then the main model, so at most 12 calls. With nothing new, no model is called.
- Organize in Recent sessions starts the same run, shows its result with a link to the Focus tab and today's summary, and each row can be added to a Focus or counted in again.
- Focus can organize once a day. Mimi settings › Memory › Focus & daily reports has the switch (off by default), the time (22:30 by default) and the model every organize uses (follows Mimi unless one is chosen). The daily run is one of Mimi's own rules in Mimi settings › Rules, where it can also be switched. A night the computer slept through is caught up once when CodeShell is next open, within 24 hours. A chosen model that can no longer be used makes organizing fail with that reason instead of switching to another model. The Focus tab's header says whether and when it runs and with which model, with a link to change it, and its row in Rules links to Memory as well.
- The Focus tab's day reports start with a weekly report for this week or last week, Monday to Sunday by the local calendar. It is written from the week's day reports and records grouped by Focus, never from the notes, by the model organize uses: one question per report. A model chosen for Focus is asked alone, and one that can no longer be used makes the report fail with that reason instead of switching to another model; following Mimi with an API model, the question may go to the background-task model and then the main model. A week without records calls no model. Writing a week again keeps the older report in the log and shows the newest. A weekly report copies as Markdown.
- Mimi has a read-only Focus tool. When the owner asks what they have been busy with or how a piece of work is going, she reads the open Focuses, one Focus's note and latest records, the day reports, or this or last week's weekly report. Its answers give today's date and this week's dates, counted by code. It answers only Mimi's own session during the owner's turn, also on an external Mimi runtime, and cannot change a note, create a Focus or start organizing.
- The iPhone session list follows the Codex app: a project badge, the title, up to two lines of the newest message and its time. Only sessions started outside CodeShell carry a mark, "外部" with their Claude Code or Codex icon; the filters are 全部, CodeShell, Claude Code and Codex.
- Mimi's briefs, notices and reports have their own page on the iPhone, newest first and apart from her conversation, opened from her avatar at the top, which shows a dot while one is unread.
- On the iPhone, a message from WeChat is marked as such in Mimi's conversation, and so is the reply that went back to WeChat: what WeChat actually received.
- The morning brief has a 【昨天做了】 part from the closure summaries of yesterday's sessions, including Claude Code and Codex sessions, and reports interrupted work once. A brief sent to WeChat is also kept in Mimi's Desktop conversation.
- Phone notifications go through the CodeShell account the computer is signed in to; no push gateway or credential file is needed. A phone that sent Mimi a message is told when she has replied, or could not finish, and the notification opens her conversation.
- The approvals page records the approvals and answers people make, wherever they make them. Automatic approvals are not recorded.
- The task center has an Interrupted group. Work interrupted more than 7 days ago is no longer listed, and finished sub-agents are titled by their task instead of the raw prompt.
- A history-gap notice can be dismissed; the choice is remembered per conversation on that client.

### Changed

- The iPhone chat folds tool steps by default. The composer can attach from the camera, photos or files, images show as thumbnails that open full size, and the draft survives leaving the page. Mimi opens from the centre of the tab bar; her avatar at the top opens her activity.
- iPhone settings are split into Account (with the current computer and disconnect), Computer (models, default permissions, Mimi and usage), Project (plugins, Skill, MCP and models) and Phone.
- Mimi's page on the iPhone shows only the owner's messages and Mimi's final replies, like the Desktop chat, without her reasoning, tool calls or sub-agents. The Recent activity list was removed; Claude Code and Codex sessions open from the session list.
- Viewing a Claude Code session on the iPhone no longer starts the CLI; it starts with the first message. Opening it reads the transcript from its end and needs two round trips instead of four.
- A browser task shows as one card that collects its actions and progress and keeps its handoff actions in view.
- AI review lists the reviewed scope first, explains the difference between an independent review and a draft in the chat, and shows running, partial coverage, empty results and finding counts.
- Skill listings share their description budget across namespaces, so skills from Panel Apps and plugins keep a description.

### Removed

- The old Focus page in Activity, its usage per Focus and its summary. The summary's cache and usage receipts are deleted at startup, so they no longer mark usage totals as incomplete.
- The old summary section in Recent sessions.

### Fixed

- The hidden sessions that Mimi's notice replies, importance checks, briefs and heartbeats leave in CodeShell when it runs on Claude Code or Codex are deleted at the next start, once 15 minutes old, like leftover Focus questions.
- Creating a session on the iPhone while the connection was coming back did nothing. It now waits for the computer, says so, and reports a failure instead of returning silently.
- Mimi on the iPhone could stay at "已送达" without a reply. The phone now asks the computer for the reply of every delivered message that has none, and shows why when there is no reply.
- On the iPhone, Mimi's live output arrives without a Desktop window showing her session, and her page keeps the last conversation while it reloads.
- Every native Mimi turn on an API model and every hosted automation run ended as an unverified external write, with the reply replaced by a warning.
- A native Desktop session with computer use reported it as unavailable, because its prompt named the tools differently from how they are registered.
- An external Mimi runtime could end a turn without an answer after its tool budget; images sent from the phone are shown as images.
- Phones showed sessions waiting for approvals nobody could answer.
- On the iPhone, usage and quota work over the account relay, a transient failure no longer asks to verify the computer again, and Settings opens without waiting for the configuration.
- Phone conversations keep their photos and draft across retries, and an external file change is shown as such.
- A Desktop started from a Claude Code terminal no longer passes that session's variables to the Claude Code runtime.
- Closing the image preview after keyboard use no longer leaves a focus ring on its close button, and its toolbar no longer drags the window.

## [0.12.0-rc.8] - 2026-12-09

### Added

- The iPhone app can start a Claude Code or Codex session hosted on the computer.
- The Mimi tab on the iPhone opens Mimi's own session read-only, with its history and live output, and shows Mimi's avatar.
- Desktop Account settings list trusted phones and can revoke one phone or all of them.
- The codeshell.site homepage shows the public security filing next to the ICP filing.

### Changed

- New computer passcodes need at least 10 characters.
- Account relay continuity and the computer passcode are kept, encrypted, across Desktop restarts and registered again after a reconnect.
- Model questions are drawn from their recorded calls, so a question card stays in place after the session is rebuilt or the window reloads.
- When a launcher sets `CODE_SHELL_HOME`, user settings, hooks, onboarding and browser policy resolve from that home.
- The synced-preferences panel was removed from Settings.

### Fixed

- After a Desktop restart, phones that enter the restored computer passcode can connect again. Before, every such connection failed with "这台电脑的授权已失效".
- On the iPhone, the composer stays above the keyboard. Photos are re-encoded before sending, and image attachments are no longer sent empty. Relay renewal no longer briefly shows the computer as offline. When renewal expires, the app first tries to reconnect with the remembered passcode.
- Mimi no longer reports a false "处理失败" after a successful reply, and accepts image-only WeChat messages from external runtimes.
- A session runs only one live turn at a time across the worker and external runtimes. Mimi tasks left running after a runtime switch are repaired at startup.
- Quitting Desktop during an account credential refresh no longer signs the account out on the next launch.
- At launch, the saved account shows as restoring instead of signed out.

## [0.12.0-rc.7] - 2026-12-07

### Added

- Desktop code review can review a patch in batches in a separate read-only session. Findings link to the lines in the reviewed patch, and a repair can be checked against the updated patch.
- Web can start one-shot cloud tasks. Authorized GitHub events and configured schedules can also start tasks. Finished tasks retain their results and logs after the container is removed.
- MCP can request structured form replies or ask permission to open an authorization page. The native runtime updates the available tools when a server reports changes.
- Trusted Codex and Claude Code sessions can call CodeShell-configured MCP tools through the Host under the session's tool and approval policies.
- OpenAI model connections can opt in to the native Responses API, with local replay of tool results and encrypted reasoning supplied by the provider.
- Native sessions can wait for background work or a service they started, then resume when the selected condition is met. Long waits can resume from a persisted receipt.
- Native plugins can receive separate grants to send desktop notifications, open HTTPS links, reveal workspace files, and manage workspace automations. External actions use the owning session's approval policy. Creating an automation always asks the user, including in full-access mode, and the prompt names the plugin and the permission level.
- Native plugin tools with an explicit installation grant can call tools through the owning session's permissions, hooks, and cancellation.
- A separate grant lets native plugin tools use the session's configured main or auxiliary model. The worker handles credentials and records usage for the session and plugin.
- With a session-read grant, native plugin tools can list visible sessions in the current workspace and read their recent conversation text.
- With a lifecycle-events grant, native plugins can subscribe to turn starts, turn ends, and explicit session closes.
- With a session-injection grant, native plugins can record attributed conversation text or queue one follow-up turn in an authorized session. The model sees that text as the plugin's, never as the user's. Text for a busy session is written when its turn ends.
- Native plugin tools can discover panels and call explicitly granted Panel App tools through their owning session. Writable calls require session confirmation.
- On iOS and Android, demo mode is available before pairing. Pairing help is available before granting camera access.
- The built-in browser keeps long downloads running after the turn ends. When a download finishes, the Host resumes the session with the saved path.
- When a page needs the user's sign-in, two-factor code or verification, the agent hands that tab over with a card in the conversation. "Done, return control" gives the page back to the original session with a fresh observation, and the card can cancel the handoff. Scheduled tasks with the browser turned on can continue after the login.
- Consecutive browser steps appear as one activity card. The Host-captured preview is shown only to the user, and the agent's next sentence states the result.
- The browser panel and pop-out windows show the agent's pointer where it clicks and types.
- The iOS and Android apps can choose the model and permission mode, send images, render Markdown replies, answer timed questions, open Claude Code and Codex sessions, open workspace Panels (also over account relay), and follow the phone's language.
- The Web workbench can mention skills, files and directories in the composer, compact the current session, and dock a Panel beside the conversation. Its interface follows the account's language and appearance, with a per-device override.
- Desktop and Web can review the changes a native sub-agent or DriveAgent task delivered from its worktree.
- Desktop Account settings can set or rotate the computer passcode and show a pairing QR. The iPhone app can sign in, verify that passcode with the account service and remember the computer.
- Mimi replies to the user first and folds the completion report of the same task into that reply, and starts delegated work immediately with a launch receipt.
- Desktop can fork a session into a one-shot cloud sandbox.
- Feishu sheet writes and GitHub writes are read back and verified against the original sheet or repository.
- The trace explorer lists executions that made no model request.

### Changed

- macOS builds are signed with Apple Developer ID and notarized for Apple Silicon and Intel. Follow the current installation instructions when upgrading from an older signing identity. Enable Computer Use again in Settings if you use it after upgrading.
- Desktop Workbench can take over and manage a Claude Code or Codex room. It shows when a disconnected runtime leaves the delivery status of a message unknown.
- Desktop Workbench can group related sessions into a Focus item, track an acceptance checklist, and link back to evidence in those sessions.
- Web registration needs a username and password. Profile settings show active sessions and login methods. Administrators can see registrations in the past seven days on compatible Account services.
- Mobile 1.0.1 adds a browser entry for account relay, limits HTTP pairing to local addresses, and saves pairing credentials for the exact Host origin. Scan a new pairing code once when upgrading.
- The self-hosted Docker image includes the Host workspace and locked dependency patches.
- Scheduled tasks get built-in browser tools only when the browser is turned on for the task.
- A tool card closes as soon as its tool finishes, before the rest of the batch.
- Browser and desktop actions follow one confirmation policy. The agent asks before it sends, pays, deletes or discloses something, names the recipient, account or amount, and leaves credentials and human checks to the user.

### Fixed

- On iOS and Android, reconnecting preserves the selected conversation. Retrying an unconfirmed send reuses its message ID, and late acknowledgements preserve later edits.
- `code-shell run` returns when its tracked background work settles. At the deadline, it reports pending work and includes any results already available.
- DriveAgent checks the actual working directory against the caller's path permissions, including on resume. For writable runs in a worktree, extra directories resolve inside that checkout.
- Goal completion and confirmed cancellation are saved when the same tool batch commits a host reply.
- A buffered native Goal control expires if the Host has not accepted it by its deadline. The Host also rechecks the caller's authority before accepting the control.
- When a model request exceeds its time budget, the turn ends with an error instead of looking like a user stop. Session titles and summaries no longer fail on providers without a separate auxiliary connection.
- Tools loaded through ToolSearch also accept their arguments in an `arguments` field, and the error names the expected `args` field.
- Rules you write for an individual MCP tool also apply when the agent calls it through MCPTool.
- Sub-agents in an isolated worktree can commit their work under the sandbox. The result says when uncommitted changes remain, and the delivery review shows every deletion.
- Pushing a cloud fork runs the repository's push hooks and refuses the default branch. The confirmation names the branch and the remote.
- Mimi keeps its runtime context in the conversation and sends it again only when it changes, so each turn reuses the previous turn's prompt cache.
- A background result is delivered even when the wake-up turn fails or the workspace changed during the wait, and a woken session can wait again. Browser handoffs and downloads keep their completion notice across worker restarts and temporary Host errors.
- In the terminal UI, `/review`, `/commit`, `/autofix-pr`, `/security-review` and `/init` stream their reply, and keep the partial reply when the connection drops.

### Panel source revisions

| Panel | Version | Source commit |
| --- | --- | --- |
| `design-studio` | `0.23.0` | [`6036db38c713ed9c84591c0ec9eb547af37249bd`](https://github.com/cjhyy/codeshell-panel-apps/tree/6036db38c713ed9c84591c0ec9eb547af37249bd/apps/design-studio) |
| `job-hunt-hq` | `5.1.0` | [`6036db38c713ed9c84591c0ec9eb547af37249bd`](https://github.com/cjhyy/codeshell-panel-apps/tree/6036db38c713ed9c84591c0ec9eb547af37249bd/apps/job-hunt-hq) |
| `quant-lab` | `0.51.0` | [`6036db38c713ed9c84591c0ec9eb547af37249bd`](https://github.com/cjhyy/codeshell-panel-apps/tree/6036db38c713ed9c84591c0ec9eb547af37249bd/apps/quant-lab) |
| `video-download` | `0.24.3` | [`6036db38c713ed9c84591c0ec9eb547af37249bd`](https://github.com/cjhyy/codeshell-panel-apps/tree/6036db38c713ed9c84591c0ec9eb547af37249bd/apps/video-download) |

## [0.12.0-rc.6] - 2026-12-04

### Changed

- macOS builds use Apple Developer ID signing and notarization on Apple Silicon and Intel.
- Desktop groups terminal shells in a panel and asks before closing a busy shell.

### Fixed

- Terminal history is stored per session, and switching terminal tabs preserves keyboard focus.
- Closing a window while quitting lets pending saves finish.
- Desktop sends Goal choices directly to the running Codex turn. Repeated clicks submit one answer and leave the follow-up queue empty.
- Desktop computer control now requires a fresh opt-in after upgrading from per-application grants. To allow control across supported apps, enable Computer Use in Settings and restart. The host continues to block restricted applications and protected approval surfaces.

## [0.12.0-rc.5] - 2026-12-01

### Changed

- Desktop computer use now runs cua-driver 0.66. Mimi can follow a target
  control across displays, show when work moves behind another window, and
  wait while you type in the target window. Computer Use settings include
  controls for highlights, motion intensity, and pausing for user input.
- Desktop can preview local HTML files and forward selected chat messages.

### Fixed

- Computer input waits for the host's initial activity state. Once Mimi has
  paused for you, an incomplete window list keeps the pending input on hold.
- Element clicks can identify a window from its observed control, and matching
  accessibility updates retain the window outline.
- A queued image appears once in the chat composer.

## [0.12.0-rc.4] - 2026-11-28

Same requirements as 0.12.0-rc.1.

### Added

- The desktop code review panel has file navigation, folding for the files in
  view, and word wrap. The current file's header stays visible while you
  scroll, and opening a file is a separate control you can reach with the
  keyboard.

### Changed

- Native plugins are on by default. Approved native plugins load in the
  desktop app without turning on a feature flag; set
  `featureFlags.native_plugins` to `false` in your user settings to turn them
  all off.
- Switching sessions in the desktop app asks its background service for less.
  Repeated settings, profile, plugin and Git reads are combined, and bulk
  reads wait their turn so the commands you run stay responsive.

### Fixed

- A new conversation no longer shows "this conversation's history needs
  recovery" right after its first message. Loading its history could start
  before the conversation had written its output record, most often with
  Claude Code or Codex, and treated the record as lost. The desktop app, the
  phone and the Hub web app now read the record again once it is known to
  exist. If the desktop app still cannot read it, the history keeps showing as
  loading and is tried again for a few seconds before it is reported lost.
  Damaged or incomplete records are still reported at once.
- The plugin detail page reads an open log again after you restart the
  plugin or refresh its status, so it no longer shows the previous process.
- A native plugin's log keeps the output its process wrote just before it
  exited, such as a crash message on stderr, and stopping a plugin returns
  only once its log is complete. That output could be dropped before.
- `code-shell plugin install <directory>` waits for the install to finish: it
  prints where the plugin went instead of `[object Promise]`, and a failed
  install is reported as an error instead of a success followed by a crash.
- Sending the first message of a new conversation no longer logs a failed
  browser registration. The conversation's browser is registered when its run
  starts, as before.
- Refreshing a file in the review panel shows its new contents.
- A busy background service no longer shows a passing error in the project
  trust dialog. The read is retried while the project stays selected.

## [0.12.0-rc.3] - 2026-11-27

Same requirements as 0.12.0-rc.1.

### Upgrade notes

- Plugin command hooks and plugin MCP servers approved in an earlier version
  stop until you approve them once more: approval now covers the version of
  the plugin that was installed, and older approvals are not carried over.
  Open the plugin in Extensions and approve it, or reinstall it.

### Added

- Native plugins (experimental, off by default). A plugin can ship code that
  runs in a process of its own and adds tools, hooks, presets, prompt
  sections, context and background logic. Turn on the `native_plugins`
  feature flag and restart to load the ones you approved. See
  `docs/native-plugins.md`.

### Changed

- Background memory extraction makes far fewer model requests. It now runs
  once a work session has been quiet for 30 minutes instead of after every
  turn, reads only what was said since it last ran, and skips stretches in
  which nobody typed anything (background-task notices, automatic
  continuation, sub-agents, scheduled automations). The per-turn session
  summary is gone.
- Claude Code and Codex sessions extract memories only with the background-task
  model you selected, never with the session's own model. With none selected
  they are not extracted, and Settings > Memory says so.
- Plugin approval covers the version you downloaded. Installing or updating a
  plugin from git, npm or an archive asks for approval again unless its files
  are identical to a version you already approved; installs and updates from
  a local directory keep their approval. Editing an installed plugin
  afterwards does not withdraw it: what runs is what is on disk.
- File and diff views scroll continuously. The file page searches the whole
  file, wraps lines on request and takes line comments; Markdown files render
  whole; Review and the files-changed dialog no longer split large diffs into
  pages.

### Fixed

- Some archived sessions showed the history recovery card on every open, and
  reloading brought it back. They open normally again.

## [0.12.0-rc.2] - 2026-11-24

Same requirements and upgrade notes as 0.12.0-rc.1.

### Fixed

- A new session no longer asks to recover its history after the first
  message. The workbench now waits for the session to be ready, including a
  slow Claude Code or Codex start, instead of treating the first read as
  damaged history and blocking input.
- The execution process card keeps its expanded or collapsed state when
  subagent transcripts refresh.

### Changed

- Queued follow-ups show their attachments: image thumbnails you can zoom
  and file chips under the message text. While a turn runs, a note says the
  attachments go out after it ends.
- Chat, settings and panel tabs use thin, theme-aware native scrollbars. On
  macOS the app defaults to scrolling-only indicators unless you chose a
  system preference.
- The composer no longer shows a background subagent count. Each agent
  still reports progress in the transcript.

## [0.12.0-rc.1] - 2026-11-23

Desktop moves to Electron 45.4.1. macOS 13.5 or newer is required for both
Apple Silicon and Intel. Users on earlier macOS versions stay on the 0.11
line. On supported Macs, older self-signed builds may request a one-time
manual installation from the DMG. Install the new app in Applications using
the same account to retain existing sessions and settings. Send or copy any
unsent text you want to keep before quitting 0.11. Restarting clears its composer.

### Changed

- The workbench reconnects to the local Host after a window reload. It catches
  up on saved output and asks for the current pending approvals. If the Host
  exits during a run, an interrupted task remains available for review.
- Closing the last workbench keeps Desktop running. On Windows and Linux, use
  the tray to reopen the workbench or quit. The workbench menu also has a
  Quit command.
- In Task center you can hide a task, show hidden tasks, delete an ended
  or interrupted task record, and clear ended records in bulk. Removing a
  record keeps its conversation and execution history. Archiving a session
  hides its tasks. Unarchiving restores tasks hidden by the archive. Sending
  a new message can bring that session's task back. Background activity and
  title changes preserve your choice.

### Upgrade and rollback

- This candidate uses the existing RC update channel. Stable installations
  continue to follow the stable channel.
- Desktop builds an index from your existing session files. Your sessions,
  saved transcripts and catalog drafts remain readable by 0.11. If you
  reinstall 0.11, tasks hidden or deleted in 0.12 can reappear there. When
  you return to 0.12 with the same data, it restores your saved choices.

## [0.11.0-rc.11] - 2026-11-22

Remote (phone and web) work from #410, #412, #414 and #416, and the Bun 1.4.5
toolchain upgrade (#407).

### Added

- Phone and web remote can open the same terminal the Desktop shows, including
  running `claude` interactively. Viewers attach to the same terminal session
  and see the same output; the Desktop terminal tab shows how many remote
  viewers are attached. Off by default.
- Phone and web remote list a session's subagents and open a read-only view of
  each, as Desktop does.
- Phone and web remote can take over a Claude Code or Codex session that is
  only being observed, and load its earlier history page by page.

### Fixed

- Phone and web remote no longer show a Claude Code or Codex room as running
  after it was closed on Desktop, at Host shutdown, or when the CLI exited;
  approvals from another room, unread markers and the context of a failed
  approval are reported correctly.

### Changed

- Build: Bun 1.4.5 (was 1.3.11) for development, CI and the Docker image. This
  removes the intermittent `EBADF` spawn failures that Bun 1.3.x caused in long
  test runs; the test suites that start real worker threads now run under Node,
  as the app does.

## [0.11.0-rc.10] - 2026-11-21

### Fixed

- Hooks: a shell or plugin hook that never reads its input, or exits before
  the input arrives, is now judged by its exit code and output. Before, a fast
  `echo reason >&2; exit 2` hook could randomly lose its block and let the tool
  run, and a hook that closed its input early could crash the process with an
  uncaught "broken pipe" error. A Codex drive or computer-use driver that exits
  while still being sent input no longer crashes its host either.

### Changed

- CI: every test job stops after 60 minutes, so a hung test process fails
  within the hour instead of running for up to six hours.

## [0.11.0-rc.9] - 2026-11-20

Computer use for Codex sessions and `set_value` were accepted against the real,
already-authorized driver (background accessibility actions in test-launched
apps, read back; deny and Stop refuse). A web smoke that had never run on CI is
fixed and now runs there.

### Fixed

- Computer use: with two CodeShell apps running at once (for example a
  development build next to the installed one), only one can own the ⌘⇧Esc
  stop shortcut. macOS lets both register it
  but delivers the key to only one, so the other used to promise a shortcut
  that might never reach it. The second one now reports the shortcut as
  unavailable in Settings → Computer use and points to the Stop button; it
  takes the shortcut over once the first stops using computer use, quits or
  crashes. Versions before this one do not take part.

## [0.11.0-rc.8] - 2026-11-20

Fixes found while root-causing intermittent CI failures, each reproduced on
demand and shown fixed. Computer use for Claude Code sessions was also accepted
against the real, already-authorized driver (an approved accessibility press
landing in a background app and read back; Stop refusing the next press).

### Fixed

- Web: while a panel is opening, its "opening" status no longer pushes the panel
  down and then lets it jump back when the status clears, so a tap made during
  that moment lands on the control under the finger.
- Computer use: when the ⌘⇧Esc stop shortcut cannot be registered while
  computer use is running, Settings → Computer use now says so and points to
  the Stop button instead of still promising the shortcut. Before, the failure
  was only written to the log.
- A message sent while a Claude Code turn was still working could stay queued
  until the turn's background shell finished, however long that took: the
  request to end the idle turn was sometimes dropped when its timer fired a
  moment early. The idle check now retries until it ends the turn.
- Web: a tap in the message list could open a different row when new output
  or a layout change (such as the approval bar appearing) moved the list while
  the finger was down, because the view kept following the latest output. A
  touch press now holds the pressed row in place and the view catches up with
  the latest output once the tap's click has been delivered.

## [0.11.0-rc.7] - 2026-11-20

Small follow-up to rc.6. Computer use for Codex and Claude Code sessions was
accepted in the real desktop app with a stand-in driver (offer, approval card,
deny, session pinning, input gate, stop and interrupt, and the cases where it
is not offered); the actual on-screen action still needs a person at the
machine. Unanswered browser panel requests, Codex session-scoped approval and
a real Claude Code run inside the app were also checked, with no defects.

### Changed

- A DriveAgent Codex worker counts the commands that ended failed, and the
  task view shows the count. When Codex reports that the worker's sandbox has
  no network access and at least one command failed, the result says so in one
  sentence ("N command(s) failed; this sandbox has no network access."). It
  states the two facts only: Codex gives a failed command no cause, so the
  result does not say the sandbox caused the failure and the run still counts
  as completed. Checked against `codex-cli 0.162.0`, where no sandbox or
  network setting turns a cut-off network call into an approval request.
- A Codex tool row for an MCP call shows the tool that was called
  (`mcp__<server>__<tool>`) instead of the item type.

## [0.11.0-rc.6] - 2026-11-20

Second follow-up for Codex and Claude Code sessions run from the desktop. The
session browser, Goal question banner, Goal state across a restart, DriveAgent
task view and partition cleanup were accepted in the real desktop app, in an
isolated instance with scripted stand-in CLIs. Computer use and real provider
runs inside the app have still not been accepted on a real device.

### Changed

- A command that the sandbox of a DriveAgent Codex worker stops is no longer
  silent: Codex now asks to run it outside the sandbox, so it reaches the
  calling session's approval prompt and a refusal is counted. Checked against
  `codex-cli 0.162.0`. A network call cut off by the sandbox is still reported
  only as a failed command unless the worker asks for network access.
- A Codex worker that finishes in a sandbox without asking for anything and
  without a recorded file change says which sandbox it ran in.
- A DriveAgent run in its own worktree (`isolation: "worktree"`) also counts
  files written by shell commands as changed, for Claude Code and Codex, by
  comparing the git work tree before and after the run. Ignored files are left
  out and at most 100 files are listed.
- Approval cards in a Codex or Claude Code session offer only the scopes that
  session honors: "this project" is no longer shown, and computer-use calls,
  Codex patches, network access and permission requests are approved one at a
  time.

- A Goal question that is still open, and a Goal that stopped on its own, now
  survive an app restart: the reply banner is restored and a Mimi notice that
  was not delivered before the restart is raised once.

### Fixed

- After you declined a browser panel access request, a Codex or Claude Code
  session could never ask again; your next message now allows one new request.

- "Allow for this session" is honored in Codex and Claude Code sessions. For a
  CodeShell tool (`browser_act`, DriveAgent worker requests, …) and for Claude
  Code's own tools the grant is remembered with the same rule as a native
  session (a shell command by its head command, other tools by name) until the
  session's runtime ends; a Codex command is accepted for Codex's own session.
  The choice used to be answered once and asked again on the next call.
- The inline row of a background DriveAgent worker in the parent session
  follows the worker to its end state as soon as it is stopped or ends, instead
  of reading "running" until the next poll, and says when the worker was
  blocked by permissions or finished with refused operations.

## [0.11.0-rc.5] - 2026-11-20

Follow-up to rc.4 for Codex and Claude Code sessions run from the desktop. The
Claude Code turn handling, computer-use wiring and DriveAgent approval routing
were checked against the real `claude` and `codex` CLIs; the desktop app itself
has still not been accepted on a real device.

### Changed

- A Codex worker started with DriveAgent outside full access can now ask: it
  runs in a read-only (`default`) or workspace-write (`acceptEdits`) sandbox
  and sends each approval request to the calling session's approval prompt,
  labelled with the task title. Denials are counted and reported the same way
  as for a Claude Code worker, including the early stop.
- Why a Goal stopped (no progress, a budget you set, or your own pause) is kept
  across app restarts, so the Goal bar and the resume-on-next-message rule stay
  correct after reopening the app.
- Computer-use approvals in Codex and Claude Code sessions say what is about to
  be done instead of naming a generic native tool.
- Interrupting a run to send a new message also cancels a computer-use action
  that is in flight; the Goal and queued messages are kept.
- Browser storage left behind by the per-session isolation that Codex and Claude
  Code sessions used before rc.4 is removed at startup.

### Fixed

- Token usage for a Claude Code turn that produced more than one result was
  under-counted; each result's usage is now added.
- Codex approval cards for computer use showed a placeholder tool name and no
  arguments; they now show the tool being called and its arguments.
- An approval card for a DriveAgent worker that was cancelled, timed out or
  stopped early is withdrawn on every client instead of staying until answered.
- Files changed by a Codex worker were not listed for Codex 0.162, which runs
  its patch tool from a script; changed files are now read from Codex's own
  file-change records. Files written by shell commands are still not listed.
- A Codex worker whose patch or command was declined by its sandbox without an
  approval request reports it as blocked instead of plain completed. A command
  the sandbox stops silently still cannot be detected with Codex 0.162.

## [0.11.0-rc.4] - 2026-11-19

Release candidate focused on Codex and Claude Code sessions run from the desktop
(external runtimes), plus the web workbench, website and admin console polish.
The external-runtime changes are covered by automated tests but have not been
accepted on a real device yet. Account relay session resume needs the matching
Services deployment (live on codeshell.site).

### Added

- Computer use for Codex and Claude Code sessions: when computer use is enabled,
  these sessions get the same gated driver native sessions use, with an approval
  for each action unless the session has full access. Plan mode, read-only and
  Mimi-hosted sessions do not get it.
- Background workers started with DriveAgent take a short `title`, shown in
  notifications, the Goal bar and the task view. The task view shows when a
  worker is waiting for approval or had operations denied.
- `wait_for_background` for Goals: a Goal only parks on background work when the
  agent says nothing else is left to do; otherwise it keeps working.
- Web workbench: search conversations in the sidebar and pin conversations
  (per browser and workspace).
- Web workbench: a bar above the composer when an approval or question card is
  scrolled out of view, jumping back to it.
- "立即重连" for both direct Server and account relay connections when offline.
- Follow system / light / dark theme switch in the workbench, website account
  menu and sign-in page.
- Paste or drag files into the web composer to attach them.

### Changed

- When a Codex or Claude Code Goal stops to ask you something, the question is
  shown once in a banner above the composer, as short questions with option cards
  (recommended first) instead of one long paragraph. Pick the options, or type any
  other answer in the composer; several questions are sent as one reply. A step
  that needs your consent offers explicit agree / disagree. Long background text
  starts collapsed.
- Goals ask less: reversible engineering decisions are made without asking,
  preferences with a sensible default are stated and acted on, and only
  irreversible, outward-facing, production, credential or spending steps require
  explicit consent. At most one question per turn.
- Codex and Claude Code Goals no longer pause after 30 minutes or a fixed number
  of turns. A Goal stops on its own only when it makes no progress three turns in
  a row, or when a budget you set runs out, and says which.
- A Goal paused by a limit resumes when you (or Mimi on your behalf) send the
  next message. A Goal you paused yourself stays paused.
- Codex and Claude Code sessions share the project's browser sign-ins, and can
  ask for a tab you have open in the browser panel. Driving a panel tab still
  needs your grant. Sites signed in from earlier sessions of this kind need one
  more sign-in.
- `browser_navigate` waits for the page to load (up to 10 seconds) and reports
  whether it finished; a blank screenshot comes with a hint to wait.
- DriveAgent workers inherit the calling session's permission mode. Outside full
  access, a Claude worker's permission requests are routed to the session's
  approval prompt. A session that is not in full access no longer gets a
  full-access worker by default.
- Mimi notices: a Goal paused by a limit sends a "paused" notice with the reason;
  "needs your decision" is sent only with an actual question and its options.
- Web composer and question card follow desktop keys: Enter sends or answers,
  Shift+Enter adds a line, and confirming an input method candidate (including
  Safari) never sends.
- Edit/Write tool cards on the web show removed/added/content blocks instead of
  raw JSON.
- Website and admin console use the desktop accent colour for primary actions;
  the admin account list becomes cards on phones and the audit log names the
  signed-in administrator.

### Fixed

- Claude Code sessions: a message sent after a pause, restart or resume could run
  with none of its output shown, or appear to do nothing. A turn now ends when
  the process ends, not at its first result.
- Pausing or resuming a Goal no longer replaces the running session, and requests
  queued behind a replacement are carried over instead of failing.
- A DriveAgent worker whose operations were denied is no longer reported as
  completed; it stops early after repeated denials and the result says how many
  operations were denied.
- Mimi's failure receipt for a delegated request says which request it is about.
- iOS safe-area padding now applies (viewport-fit=cover) and focusing inputs on
  phones no longer zooms the page.

## [0.11.0-rc.3] - 2026-11-19

Release candidate for the desktop, website and account computer flow, plus the
prompt-cache context ledger. Public remote access requires the matching Services
deployment, device DNS and TLS. 0.11.0-rc.2 was versioned but never tagged; its
changes ship here.

### Added

- Default desktop account service at `https://codeshell.site`, with browser sign-in,
  registration and explicit confirmation of the computer being signed in.
- Public website separated from the signed-in account workbench, with account
  onboarding and protection for unsaved workspace drafts when leaving an account.
- After explicit desktop sign-in confirmation, enter a shared remote workbench
  that offers Cloud or an online computer on the current account. Computer access
  uses a Passkey confirmation on the controlling phone or computer; the target
  computer does not need someone to approve the connection.
- Automatically associate this computer after desktop sign-in and restore the
  association when the app reopens. Remote control has a separate explicit switch
  and is off by default. Signing out removes the computer from the account list.
- Account security settings for Passkeys, with fingerprint, Face ID or device PIN
  verification. First enrollment verifies the existing account password or linked
  GitHub identity; adding credentials or login methods requires an existing Passkey.
- Keep run context in history as an append-only context ledger, so dynamic
  context, reminders, skills and memory no longer rewrite the cached prefix
  between runs. Mimi's lists, notes and tool table go through the same ledger.
- Usage page charts cache hit rate over time; usage summaries bucket by time and
  attribute cache-read drops to the message changes that caused them.
- Remote web workbench: progressive project groups for remote sessions, grouped
  process narration with collapsible completed activity, and opening an existing
  chat or workbench directly from the computer chooser.
- Model and permission controls for Codex and Claude Code sessions in the desktop
  and web composer, with changes fenced against pending sends.
- Standalone account administration console on the website.
- Claude Code image attachments are sent natively; Codex and Claude Code models
  accept images.
- Mimi setting for the permission mode of delegated work sessions: inherit the
  default mode (default), auto, or ask.

### Security

- Require an operation-specific Passkey proof for browser and desktop remote
  connections and browser approval of desktop sign-in. A website cookie or native
  account token alone cannot create a new remote authorization.
- Remote grants last at most ten minutes and are bound to the account session,
  selected computer and its current connection. Expiry requires another Passkey
  confirmation. Browser Host credentials stay in a short-lived HttpOnly cookie
  and memory instead of creating a permanent browser pairing.
- LAN, tunnel and standalone pairing keep their existing passcode behavior.

### Fixed

- Replace the manual computer registration step with automatic account sync and
  a clear **My computers** entry. A computer can connect to another computer
  without enabling incoming remote control on itself.
- Keep recovery and connection attempts scoped to the current account; late
  responses after sign-out cannot restore its computer list or open a computer.
- Account relay sessions renew without a new Passkey prompt, survive brief
  reconnects and Host restarts, bound grants across clock differences, and stop
  reconnect loops once authorization expires.
- Prompt cache: stable breakpoints stay off volatile tail context, wire content
  shape no longer depends on cache markers, fingerprints stay comparable across
  restarts, and retroactive rewrites are batched. Memory extraction, session
  summaries and the goal judge get their own cacheable prefixes.
- OpenRouter requests are priced with published cache prices and size tiers for
  every model, and the catalog is fetched only after a real OpenRouter request.
- Engine context messages stay out of summarizer input, rollover checkpoints,
  exports and user-message consumers.
- Final goal reports stay outside process folds; copying a final answer uses one
  visible-content action.
- Read-only shell commands with input redirection from a plain path, output
  discarded to `/dev/null`, stream merges, or a leading `cd <dir>` are classified
  as read-only instead of asking for approval.

## [0.11.0-rc.1] - 2026-11-12

Release candidate. Mimi's notice system phase 2 and the settings rework have not
been verified on a real device yet.

### Changed (breaking)

- Mimi follow-ups are now schedule rules in the notice rule table. On first
  start the old `follow-ups.json` store and its scheduled jobs are removed;
  existing follow-ups are not migrated.

### Added

- Mimi notices for Codex / Claude Code sessions run by the desktop and for
  sub-agents: `NotifyMe`, `ReportToMimi`, completion outcomes, and approvals and
  questions answerable over IM. Codex permission approvals now grant the
  requested permissions for the turn (previously "allow" granted nothing).
- Owners answer IM prompts in their own words: replies are interpreted by a
  model, checked by the host, and never parsed with fixed commands. Goal pauses,
  limit stops and failures can be continued, stopped, retried or handed to Mimi
  from IM, and finished results can be opened on the desktop.
- Recurring follow-ups, morning and evening briefs, a heartbeat, fixed digest
  slots and "not now" deferral, all as rules on one scheduler (briefs and
  heartbeat off by default).
- Mimi settings page with sections; IM channel binding moved into Mimi settings;
  one trigger list to pause, resume or delete every rule.
- Mimi tools `Notices`, `Triggers`, `ManageTrigger` and `NotificationSettings`
  (including a temporary snooze), available only in the owner's own turns.
- External providers as defaults for new chats and WeChat; local usage provider
  discovery with independent quota queries; bounded Anthropic native tool
  discovery.

### Changed

- Follow-up reminders, `ReportToMimi` replies and `WatchSession` go through the
  notice router, so quiet hours and rate limits apply.
- Tool schemas are frozen per session and discovery results are appended;
  unified usage reporting; a more stable question composer.
- Faster cron next-occurrence search; at the DST fall-back, fixed-time
  expressions fire once.

### Fixed

- Goal lifecycle authority and remote Goal controls; Goal tool eligibility and
  session routing; Claude tool caching through OpenRouter; mixed native
  references in complex schemas; external runtime workspace switching; removed
  synchronous history scans from send and maintenance.

## [0.10.1] - 2026-11-11

### Fixed

- Derive Desktop Core and Optimization Lab production dependencies from the root
  Bun lock, retaining transitive and optional dependencies and root overrides.
  Reject missing or drifted production manifests and locks before packaging.
- Isolate each macOS target's Computer Use helper files before signing so shared
  files cannot invalidate a previously signed target. Preserve the signing order
  and Node integrity checks, and strictly verify the helper executable.

## [0.10.0] - 2026-11-11

### Changed (breaking)

- Web cloud workspaces now require explicit account-service feature declarations
  in both deployment status and account overview responses. Services that only
  return the former `cloudTarget` contract no longer enable the workspace. To
  retain access, advertise `features["cloud.projects"]` with `version: 1`,
  `enabled: true` and `params.cloudOrigin` matching the cloud target. Missing,
  disabled or unsupported declarations keep the feature hidden.

### Added

- Persist session notification rules through `NotifyMe` and the session bell,
  route approval/question decision codes through bound IM channels, and deliver
  owner notices through an expiring, revocable outbox with stable client IDs.
- Show Goal-level progress, rounds and active time, park Goals while awaiting
  user replies or finite background work, and offer recommended answers, Skip
  and Keep waiting across clients.
- Add optional native account commands and secure credential storage, browser
  sign-in and account management, account computer discovery and dispatch, and
  phone pairing entry points.
- Add selectable Mimi companion characters, computer-work routing and phone
  control, with faster turn preparation and topic-segment rollover.

### Changed

- Allow reads outside the project while retaining approval boundaries for writes
  outside authorized workspaces and to protected configuration or secret paths.
- Share reviewed Host tool policy and background-result delivery with external
  runtimes, and move execution traces into Settings.
- Remove the retired private Arena and CDP workspaces. Arena was already absent
  from the v0.9.52 public SDK, default tools and shipped TUI; the existing Core
  public/extension/internal entries and Pet package entry points remain available.

### Fixed

- Reduce long-session recovery and rendering work, preserve prompt-cache
  boundaries across runs, and keep external-agent file references readable after
  worktree cleanup.
- Reuse explicitly selected browser tabs within their authorized session, retain
  closed-tab state, honor Cookie auto-use, and improve remote controls and queued
  turns on Web.
- Keep Goal waits and Stop authoritative across background completions, retain
  pending decisions through missed snapshots, and distinguish rejected,
  unconfirmed and expired notice deliveries.
- Serialize durable settings updates and keep application logs under
  `CODE_SHELL_HOME`.

Source: [v0.9.52…c8e0ff356](https://github.com/cjhyy/codeshell/compare/v0.9.52...c8e0ff356f942f8202a1ed50973623355944eb5f).

## [0.9.52] - 2026-11-02

### Added

- Browse and select existing subdirectories inside an authorized project from Web
  Panels, using Host-owned directory tokens.
- Select scoped native model connections and supported parameters on mobile.

### Fixed

- Unify docked and moving Mimi under one visibility controller, share chat and work
  badges, and preserve placement and appearance across displays with different DPI.
- Compact completed mobile tool records while preserving transcript segments.

Source: [v0.9.51…v0.9.52](https://github.com/cjhyy/codeshell/compare/v0.9.51...v0.9.52).

### Previously unfiled baseline notes

These notes were already present under Unreleased in the
[v0.9.52 tag](https://github.com/cjhyy/codeshell/blob/v0.9.52/CHANGELOG.md).
They are retained as baseline history, not changes introduced in 0.10.0.

#### Added

- Share Host skill inventory, bounded MCP probes and safe session file metadata
  between Desktop and Hub. MCP SDK connections remain behind a narrow Core
  internal interface; adapters keep authorization, DTOs and cache policy.

#### Changed

- Move Hub's existing single-request model connection test into Host ownership,
  retaining its compatibility entry and Core clients. Core model listing and
  Desktop model metadata retain their existing behavior. Output replay remains
  deferred until both journal cursor and stateVersion resumptions exist.

#### Fixed

- Persist external CLI background-completion and Goal events before display,
  preserving execution history when long sessions reopen and keeping each
  session's output in its owning window.
- Restore older saved tool activity when complete output recovery is unavailable,
  retaining historical-gap warnings and protecting saved caches after navigation.
- Keep successful MCP POST probes usable after optional GET/SSE diagnostics,
  preserve Desktop launcher-banner and structured-logger compatibility, and
  redact explicit credentials at any length plus longer private env/argv values
  without corrupting ordinary short launcher/env values or protocol text.
- Retry ordinary session-state atomic replacements only in lists, retain strict
  authorization reads, and expose a narrow Host storage entry. Desktop catalog
  state over 2 MiB now emits a safe diagnostic when omitted.
- Reject mismatched external accounting references with actionable Native recovery
  guidance while preserving historical costs and keeping a healthy CLI retryable.
- Avoid a second renderer failure terminal/toast after the current run has already
  streamed its terminal, including cancellation from another client.
- Keep Link account menus visible in scrolling dialogs, give authorized Figma
  files clear names and open actions, and separate alternative connections and
  authorization-service diagnostics from everyday account management.

## [0.9.51] - 2026-10-30

### Added

- Switch projects directly from the Web Panel workspace.

### Fixed

- Preserve external background output and process history when reopening Desktop sessions.
- Bind Panels to canonical sessions and retire stale confirmation feedback.
- Keep Mimi's pending decisions synchronized across its surfaces.

Source: [v0.9.50…v0.9.51](https://github.com/cjhyy/codeshell/compare/v0.9.50...v0.9.51).

## [0.9.50] - 2026-10-30

### Added

- Load verified mobile history windows and compressed tool details on demand.
- Present Mimi's computer operations on their target surfaces using a character pack.

### Fixed

- Share cross-device confirmation lifecycle and retain unsent drafts through reconnects.
- Keep mobile back navigation, model selection, Skills and Link management usable on touch screens.
- Display verified paged history from sessions created before output journals.

Source: [v0.9.49…v0.9.50](https://github.com/cjhyy/codeshell/compare/v0.9.49...v0.9.50).

## [0.9.49] - 2026-10-29

### Added

- Review and explicitly recover verified output history with checkpoints, preserving
  pending input without replaying it as a new run.
- Isolate macOS Computer Use in a dedicated helper application.

### Fixed

- Load Desktop Panels through mobile tunnels and stream authorized workspace downloads.
- Journal external background and Goal output, retaining session and viewer authority.
- Keep external file references usable when only filesystem ctime changes.

Source: [v0.9.48…v0.9.49](https://github.com/cjhyy/codeshell/compare/v0.9.48...v0.9.49).

## [0.9.48] - 2026-10-28

### Added

- Show live DriveAgent task pages and move bound projects to installed Panel catalog updates.

### Fixed

- Preserve package pins when rebinding and expire Link steps when their deadlines fire.
- Retain uncertain mobile message identities on retry and improve account recovery.
- Recheck native process identity after transient query failures before sending signals.

Source: [v0.9.47…v0.9.48](https://github.com/cjhyy/codeshell/compare/v0.9.47...v0.9.48).

## [0.9.47] - 2026-10-27

### Added

- Maintain memory for external runtime sessions using isolated auxiliary inference.
- Explain which active resources prevent a Panel update and offer to close them.

### Fixed

- Preserve verified history recovery and Windows launch diagnostics across the integrated release.
- Handle failed external CLI input pipes, LSP shutdown and process transport stdin failures.
- Wait for durable duplicate chat acceptance and preserve delivery retry order.

Source: [v0.9.46…v0.9.47](https://github.com/cjhyy/codeshell/compare/v0.9.46...v0.9.47).

## [0.9.46] - 2026-10-22

### Added

- Let external runtime Goals wait for user replies and background shells.
- Forward Mimi chat images into delegated Work Sessions.

### Fixed

- Preserve Claude developer instructions, permission mode, thinking and usage; stop
  interrupted Claude turns and settle Codex turns when their app server exits.
- Route external runtime Stop through Main after renderer reloads.
- Preserve exact Windows directory identities and integrate themed native title bars.

Source: [0.9.45 release commit…v0.9.46](https://github.com/cjhyy/codeshell/compare/33c9834a7...v0.9.46).

## [0.9.45] - 2026-10-16

### Added

- Record local model calls with available prompts, responses, transport attempts,
  token usage and timings, including auxiliary and reviewed Panel/native calls.
  Browse recorded calls by conversation and execution in Desktop and Web, with
  recording and retention controls and explicit limits on external CLI coverage.
- Classify recorded calls by execution, subtask, Panel, auxiliary or media purpose,
  with type filters. Distinguish runtime input snapshots from provider requests
  and label System instructions, user-role input, history and tool results.
- Add portable Link operation contracts and persisted connection recipes, with
  immutable operation validation, resource authority and Host-derived routing.
- Open installed Panel Apps in separate windows and provide a Panel launcher from
  the new-tab button.

### Changed

- Move cloud account management into a dedicated Settings page opened directly
  from the sidebar, with separate profile, login and authorization sections.
- Group configured models by provider in a simpler model picker while preserving
  connection identity, complete labels and keyboard navigation.
- Manage Link applications and their connections in dedicated dialogs, with
  clearer account authorization, provider discovery and connection status.
- Keep Task center search and advanced filters compact in narrow and short windows.
- Use the file panel's available width for readable previews and keyboard-visible
  actions, with a return path to the file list on small screens.
- Add a return-to-latest control and new-output count to Web conversations while
  preserving the reader's position during streaming.
- Keep Web sidebar navigation and account controls reachable in short windows.

### Fixed

- Avoid a source import cycle between credential metadata and MCP tool execution
  that could prevent the Host from starting.
- Verify wrapped Figma MCP account identities while rejecting explicit failures
  and conflicting identities before saving the connection.
- Ship the Link provider bootstrap with packaged Desktop workers so provider
  execution remains available outside development checkouts.
- Keep independent Link grants separate, preserve shared credential custody, and
  reject stale connection creation after account changes. Retain bounded status
  receipts and diagnostics when remote actions fail or are cancelled.
- Show consumed follow-up messages between activity cards and keep them visible
  when activity is collapsed, without leaving an empty card body.
- Show recoverable file-loading errors and prevent stale directory responses from
  replacing the current location in Desktop and Web.
- Keep composer suggestion accessibility targets synchronized with their actual
  options and provide a stable input name.
- Preserve the selected theme when removal fails, report the error, and restore
  keyboard focus without interrupting another control.
- Preserve Context settings drafts through read/save/reset failures and support
  normal numeric editing with named keyboard-accessible sliders.
- Close suggestions after accepted submissions and cancel stale composer caret
  restoration when the reader edits, changes focus or switches conversations.
- Recover failed update-status reads and actions with visible errors and retries;
  keep newer pushed state and contain long diagnostics on small screens.
- Make inline questions keyboard accessible, preserve answers through failed
  submissions, and keep questions and approvals usable in short chat panes.
- Wrap complete question-answer receipts and long tool identities while keeping
  approval risk, execution status and action controls visible.
- Keep Desktop navigation, sessions and account controls reachable in short
  windows, including keyboard focus after resizing.
- Keep long drafts and queued messages within the main chat pane while retaining
  visible conversation output and access to input and Stop.
- Preserve Settings search and navigation focus through clearing, result
  selection, responsive layouts, zoom and closing navigation popups.
- Keep search results and full search-mode labels usable in short windows.
- Keep complete run usage, session history and recovery actions reachable in
  short panes, preserving rename drafts and the user's current focus.
- Preserve search-connection drafts and persisted defaults through failed or
  delayed operations, and keep connection cards within narrow Settings panes.
- Make MCP tool and error details keyboard-operable dialogs with visible Close
  controls, complete scrollable content and focus return to their opener.
- Keep cloud project status and long errors within a keyboard-scrollable region
  while preserving visible conversation output, draft input and status actions.
- Bring Web model editors into view, return focus after cancel/discard, and keep
  failed-save drafts editable without interrupting focus moved elsewhere.
- Keep cloud project dialogs within short windows and recover owned failed
  operations without interrupting another control, account or project.
- Keep digital-human editing, memory and switch review dialogs usable in short
  windows, retaining visible actions and safe focus return through asynchronous
  previews, nested confirmations and rapid reopening.
- Preserve Web skill-editor drafts and focus through delayed loads, cancellation
  and failed saves without interrupting another control.
- Keep Web model defaults, deletion errors and MCP edit/removal recovery visible
  in short windows, including refreshed entries that have disappeared elsewhere.
- Support keyboard navigation and selection in the Desktop model picker, keep
  complete names readable, and close an open picker when selection is disabled.
- Make the conversation permission picker keyboard accessible and close stale
  options when selection becomes unavailable.
- Show project-trust read and save failures with retries, keep trust choices
  visible in short windows, and ignore results belonging to an earlier project.
- Point the empty model picker to model connections in Settings.
- Keep Web history errors and focused actions visible, preserve rename drafts
  and restore/open intent through refreshes, and recover failed pagination.
- Support keyboard navigation in the project picker, preserve deliberate list
  scrolling, and return focus through project selection and adding a project.
- Keep Link management errors and actions inside short dialogs, retain failed
  edit drafts, and avoid stealing focus after delayed operations.
- Preserve the current control's focus when the Web sidebar collapses, while
  retaining focus return after deliberate mobile navigation and closing it.
- Return focus after staying on a page with unsaved edits in development mode,
  without overriding a newer focus choice or navigation.
- Keep account-device actions and complete errors visible in short windows,
  recover failed reads, and preserve focus and authentication behavior through
  delayed operations and closing the dialog.

## [0.9.44] - 2026-10-15

### Changed

- Refine forwarding selected conversation turns into a new session, including
  selection controls, progress and error states, and transferred-context details.

### Fixed

- Use the currently selected model's configured vision capability consistently
  across provider requests, image input, Browser, ViewImage and MCP image results.
- Refresh auxiliary clients when model settings change, and retain the selected
  model identity and capability when resolving pooled connections.
- Refresh active model settings after saving, deleting or restoring model
  catalog entries.

## [0.9.43] - 2026-10-15

### Added

- Read Figma nodes, exported images and image-fill assets through Link with
  on-demand content loading, bounded responses and account authorization guidance.
- Open sub-agent conversations in the side dock while keeping the parent chat
  available.
- Add `@cjhyy/code-shell-host`, a Core-only HostRuntime foundation with capability
  registration, adapter lifecycle and a shared worker request interceptor used by
  Desktop, serve and Panel task hosts. Larger service migrations remain pending.

### Changed

- Unify themed dropdowns across Desktop and keep theme music local, including
  imported MP3/WAV tracks and playback that continues outside Appearance settings.
- Improve Quick Chat layout and composer usability in short panels.
- Refresh the curated OpenRouter model catalog.
- Return a reusable `agent_id` with synchronous Agent reports and guide related
  follow-up work through `AgentSendInput` using saved context and incremental input.
- Persist sub-agent role scopes for continuation after restart. Legacy sessions
  without saved scope metadata require a new Agent after restarting.
- Extract protocol request dispatch and ingress validation without changing the
  legacy wire contract; reduce the AgentServer architecture budget to 4,949 lines.
- Reserve tool names beginning with `__` for internal host loopbacks, including
  extension tool catalogs and late registration.
- REPL uses the sandboxed-Bash environment allowlist plus explicit project env,
  including credential env exposures. Proxy variables, `NODE_PATH`, `PYTHONPATH`,
  `VIRTUAL_ENV` and `CONDA_*` are not inherited. Bash with sandboxing disabled
  still inherits the full environment. This allowlist does not prevent theft of
  files or environment data accessible to the same OS user; REPL remains outside
  the OS sandbox.
- TypeScript REPL reuses the host's Bun executable under Bun, and requires an
  already available PATH Bun under Node, with `--no-env-file` in both cases.
  REPL now advertises the workspace write protocol. Windows shell env overrides
  merge without case-sensitive PATH/Path duplicates.

### Fixed

- Preserve external runtime output across restarts, adopted cost snapshots and
  turn timing; keep reopened autocomplete suggestions focused.
- Make GitHub data access opt-in at sign-in and distinguish local logout from
  unconfirmed remote revocation.
- Expose verified Node runtime fallbacks to Panel CLIs.
- Track resumed sub-agents as running, route further input to their existing
  runtime, and preserve cancellation until that runtime fully exits, including
  across the automatic background threshold.
- Enforce sub-agent role tool allowlists at execution time on both initial and
  resumed runs, while retaining parent-disabled tools and the flat agent hierarchy.
- Keep the bundled Host package in Desktop devDependencies, and derive the
  production workspace packaging guard from predist's actual materialization list.
- Include a unique JSON-RPC id in Desktop unsupported-loopback replies so Core
  consumes the pending request immediately; keep known authority notifications private.
- Enable workspace IPC only when the host explicitly installs it. Desktop keeps
  its bridge; serve and Panel workers use Core's disk fallback for cross-session
  messages, asynchronous AskUser and mailbox wakeups.
- Panel task workers immediately answer unsupported `desktop/*` and internal
  loopbacks with typed failures instead of timing out or reporting user denial;
  private loopback IDs are kept out of client approval events. Ordinary approvals
  and installed Panel callbacks keep their routes. Panel tasks have no text-answer
  UI: AskUser now returns an explicit host-unavailable failure without displaying
  a yes/no approval or supplying a fake answer; asynchronous questions retire
  without injecting an answer or waking a follow-up run.
- Clear inherited host MCP/IPC switches from serve and Panel workers, and clear
  the remote Link client secret even when a Panel host supplies a custom env.

## [0.9.42] - 2026-10-15

### Added

- Add a minimal `initialize` handshake to AgentServer that returns the protocol
  version and the contract table, and export `CONTRACTS` from core.
- Include `contracts` in the serve `/health` response.
- Combine account actions and Settings in a grouped sidebar menu with direct
  access to common settings pages.
- Make the shared source library and each project's selected sources separate
  destinations, with a project chooser and a return path between them.

### Changed

- Run REPL with the sandboxed-Bash environment allowlist plus project env.
  Proxy variables, `NODE_PATH`, `PYTHONPATH`, `VIRTUAL_ENV`, `CONDA_*` and the
  cwd `.env` no longer reach REPL; set them in project env instead.
- Add Windows and CA-certificate variables to the shared shell allowlist.
- Explicit project env, including configured credential env exposures, also
  reaches REPL. REPL remains unsandboxed; Bash with sandboxing disabled still
  inherits the full host environment.
- Retire demonstration data sources from production and provide an opt-in
  cleanup script for legacy source mock data.

### Fixed

- Serve now answers Desktop-only host requests with `unsupported` immediately
  instead of hanging, and no longer broadcasts worker `desktop/*` requests to
  Web tabs.
- Keep account, settings, source dialogs and context menus usable in narrow
  windows and themed surfaces, including focus, scrolling and menu handoff.
- Improve source-add forms with generated identifiers, and open the Link account
  page from the source settings destination.

## [0.9.40] - 2026-10-13

### Fixed

- Import theme ZIP files directly from Appearance, including packs inside a
  single wrapping folder. Keep a separate action for extracted theme folders.
- Validate and clean up extracted theme files before installation, and require
  another review if the pack changes after its preview.
- Resolve theme image paths correctly on Windows.

## [0.9.39] - 2026-10-13

### Added

- Bundle the Maki Scarlet Stage desktop theme with local character artwork,
  rose-white and burgundy palettes, and a scarlet window frame. Select it directly
  in Appearance without importing a theme pack.
- Let theme packs style the window, title bar, sidebar, chat, composer and panel
  backgrounds independently, with image placement, opacity and frame controls.
- Preview theme backgrounds and window styling in the Appearance picker.

### Fixed

- Display installed theme images through the desktop content security policy and
  keep legacy wallpaper visible behind chat content.
- Clear every surface decoration and frame when switching back to the default
  theme, while preserving transparent Mimi popout windows.

## [0.9.38] - 2026-10-13

### Added

- Open the real CodeShell project and conversation workbench after website sign-in.
  Keep profile, password, sessions, connections, and administrator tools in settings
  behind the compact account menu.
- Give each registered account separate cloud project ownership and browser
  sessions, with continuous Account authority checks and operator resource limits.
  Multi-account mode requires a new installation and explicit configuration.

### Fixed

- Preserve the existing standalone Hub sign-in flow when cloud browser support is
  unavailable. Keep its authentication and workspace separate from cloud accounts.
- Restore and focus the originating desktop window after successful GitHub login.

## [0.9.37] - 2026-10-13

### Added

- Explain all 19 Panel Host permissions in Chinese and English, with expandable
  capability details in Extensions and project Settings. Show bundled Agent tools
  with their descriptions and read/write declarations, Skills, and native entries.
- Mark added and removed permissions in installation/update reviews using the
  project's selected package as the baseline. Clearly identify unavailable prior
  permissions rather than inferring them from the global package catalog.

### Fixed

- Show the selected Panel version in project Settings and clear previous-project
  capability details while the next project's configuration loads.
- Reuse the same permission explanations in project version restoration reviews.

## [0.9.36] - 2026-10-13

### Added

- Edit the display nickname and password login username independently in the
  sidebar account dialog, preserving the account's GitHub, device and Link ownership.
- Open the browser account profile portal from the cloud account menu without
  passing credentials in its URL.

### Fixed

- Serialize conditional workspace writes across Desktop, Server and cooperating
  package CLIs using a shared file lock, preventing simultaneous saves from
  silently overwriting one another. Bash advertises the running Host's protocol
  for package Skills to check before writing.
- Include bound Panel package Skills in the TUI `/skills` list, respecting the
  project's selected package version and disabled Panels without opening a page.
- Compact the sidebar account entry into an avatar icon beside Settings, with
  account details on hover and in accessible descriptions.
- Remove the duplicate cloud account form from General settings; manage the
  account through the sidebar avatar.

## [0.9.35] - 2026-10-12

### Added

- Optionally connect GitHub alongside account sign-in using one upstream OAuth
  authorization. First-time GitHub users receive a CodeShell account automatically;
  the default connection option can be unchecked. Repository and action consent
  remains explicit, with account sessions and Link credentials stored independently.
- Show independent GitHub connection progress after login. Canceling or failing
  the connection preserves the signed-in account; repeated login reuses the same
  connection and retires the previous Desktop grant.

### Fixed

- Retain dismissed notifications in a persistent history with diagnostic details,
  and open the originating chat from actionable background notifications.
- Honor an explicitly selected full-access mode for Host file tools, attachments,
  and external runtimes while retaining tool deny rules and attachment custody checks.

## [0.9.34] - 2026-10-12

### Added

- Open the cloud account dialog from a persistent sidebar entry, with the current
  account and sign-in state visible alongside Settings.

### Fixed

- Put GitHub sign-in before the password forms and explain that first-time
  authorization creates a CodeShell account when the service allows registration.
  Separate password login from account creation, confirm registration passwords,
  support Enter submission, and prevent duplicate submissions.
- Check the selected cloud service's registration and GitHub availability before
  enabling those actions. Explain missing OAuth configuration, allow retrying
  discovery, and preserve password login when discovery is unavailable.
- Explain username conflicts, incorrect passwords, closed registration, and
  GitHub linking conflicts with specific messages while keeping upstream error
  details and credentials private.

## [0.9.33] - 2026-10-12

### Added

- Query explicitly selected files in one shared document collection together,
  with unified lexical ranking and exact source references. Each file retains
  its own approval and version checks; existing uploaded-file queries remain compatible.

### Fixed

- Preserve Panel project work across chat changes using Host-verified environment,
  project and execution-root identities. Project changes permanently revoke the
  old page, while prompt submission and automation operations retain their original
  session. Download and Video Studio support this in their matching Panel update.

- Preserve recovery coverage for visible output without a journal cursor across
  memory eviction, Run completion and Host restart. Desktop, Mobile and Hub verify
  the current Session and journal before replacing displayed history; pending
  input anchors remain recoverable, and background results do not end an active Run.

- Reload changed MCP transport declarations on the next Run while preserving
  current Runs, sibling sessions and explicit SDK connections. Reuse identical
  handshakes, retain the captured configuration across directory changes and
  finalization hooks, and release transports after their last consumer settles.

- Unbind every persistent Session before deleting a digital human, including
  archived history and more than 100 references. Scan asynchronously, preserve
  concurrently selected profiles, and keep the definition on failed writes or
  newly observed bindings.

## [0.9.32] - 2026-10-11

### Added

- Create reusable document collections in Settings from local files, a folder's
  current file list, or public HTTPS static-file links. Projects select the files
  they use, while existing project uploads remain private to that project. Local
  originals stay in place, and no additional sidebar is introduced.
- Read and query authorized collection documents through the existing bounded
  text, PDF and Office parsers. Static links retain explicit content versions;
  extensionless download addresses and same-origin redirects select the supported
  parser from the verified response.
- Review and copy a project memory into a selected digital human's portable
  memory, with editable content, a new identity and the original memory preserved.
- Choose initial tool definitions from preset task rules without an additional
  model request. Authorized tools remain discoverable through ToolSearch.

### Fixed

- Share Panel directory bookmarks between a registered Git worktree and its main
  project while preserving the actual working directory, existing bookmark IDs
  and project authorization checks.
- Handle asynchronous background Shell startup errors and release sandbox spawn
  resources exactly once after process closure, including failed launches.

## [0.9.31] - 2026-10-10

### Added

- Connect a Figma account before choosing files. Add individual design links
  later while preserving existing file grants and requiring explicit consent.
- Authorize a Figma file from its locally submitted chat link, then continue
  reading in the same conversation with the selected account. File access stays
  limited to explicitly authorized resources.
- Include the public CodeShell Link deployment in packaged Desktop apps across
  platforms, with complete environment overrides and an explicit disable option.
  Provider credentials remain on the service.

### Fixed

- Bound GitHub Panel source-ref checks and show source refresh progress and
  errors while reviewing updates.
- Preserve specific file-authorization guidance through Desktop worker IPC and
  Link-backed Source reads.

## [0.9.30] - 2026-10-10

### Added

- Register durable Mimi reminders or explicitly authorized continuation of the
  original task; inspect, reschedule and cancel them in one follow-up list.
  Recall memories by the current question and task objectives. Desktop startup
  recovers due items within the default 24-hour window without replaying
  uncertain sends or launches. Wakes require the desktop app to be running.
- Recover committed native and owned external CLI output in paired Mobile
  sessions across gaps and reconnects, with selected-viewer authority and
  idempotent input handling.
- Query up to eight explicitly selected uploaded documents with local lexical
  ranking and exact source/chunk references. Preserve each file's authorization
  checks and bounded parsing.
- Record camera or screen video through a trusted Web Panel chooser, with
  preview, explicit project save and bounded device and transfer lifetimes.
- Add optional Desktop cloud-account sign-in and explicit account-authorized
  device registration while preserving anonymous local use. Account and relay
  credentials remain in native encrypted custody; service deployment and real
  account acceptance remain separate.
- Add approved GitHub Issue close/reopen actions and independent review of
  uncertain writes without resending them. Preserve sealed operation receipts
  in bounded authenticated archives.
- Support explicitly authorized finite Node/sh Hook resource plans for
  independent operation review through a configured local Docker runtime.

### Fixed

- Apply Profile MCP switches consistently to each Run's connection, tool and
  source snapshot; report failed or unparseable external tool-version checks
  separately.
- Preserve concurrent Session usage during Run saves, cancel pending service
  initialization when Sessions close, restore Mimi control messaging reliably
  during startup, and negotiate Link catalog capabilities without granting new
  actions to existing connections.

## [0.9.28] - 2026-10-09

### Added

- Discover eligible tools progressively: select tools before exposing their full
  definitions to subsequent model requests, and recheck permissions before use.
- Recover committed long output for persistent Desktop/Web sessions through a
  Session-owned journal, durable cursors and bounded pages across disconnects and
  worker/Main restarts. The journal is capped at 128 MiB per Session and 16 MiB per
  logical event; old peers, mobile, retention and repair retain separate limits.

### Fixed

- Raise the Core/Server/Desktop MCP SDK floor to 1.31.0 and preserve OAuth issuer
  binding in Desktop. Existing client secrets cannot follow replacement endpoints;
  legacy credentials can still refresh at their saved endpoint.
- Preserve normal message, attachment and queued steering identities during live
  delivery and output recovery. Child Agent input no longer creates or overwrites
  a parent user message; machine-injected inputs remain hidden.
- Confirm accepted npm submissions against public exact-version and requested-tag
  metadata under one bounded batch budget. Delayed visibility never triggers
  another publish command or a dist-tag write.

## [0.9.27] - 2026-10-09

### Added

- Complete the configured remote Link adapters for ten providers, retain exact
  account/resource grants, and support rotating local GitHub/GitLab OAuth tokens
  and system-browser authorization handoffs. Real account acceptance and service
  deployment remain separate from these Host changes.
- Add verified GitHub issue creation and single-repository Star/Unstar actions
  with durable operation receipts, independent readback and no automatic resend
  after an unknown result. New Star actions require explicit grants.
- Parse bounded Office and PDF uploads and search authorized local text chunks.
  Desktop uses its verified managed Node runtime for PDF parsing; Core PDF support
  requires Node 22.13+ and the optional parser dependency.
- Add cross-session request receipts and cost estimates to existing activity
  records and TUI usage views, with visible unknown usage and pricing coverage.
- Add durable model request boundaries and Host-owned signing of actual provider
  request projections. Desktop requires available OS key storage and rejects
  plaintext backends before sending; Node/TUI retain explicit plaintext custody.
- Add isolated, tool-free Optimization Lab Agent trials, frozen instruction
  revisions, native scope-specific adoption and revocation. The Lab remains off
  by default; authorized reports and budget evidence remain durable.

### Changed

- Simplify Desktop navigation: move Task center into Settings → Activity, and
  move credentials, Cloud workbench and the optional Optimization Lab into the
  settings menu. Keep their existing pages, controls and feature flags available.
- Bound Skill metadata by model context budget and provide permission-filtered
  search and pagination without loading Skill bodies into the initial context.
- Manage Host/Engine/Session/run resources with explicit ownership and cleanup.
- Restrict CLI Link bindings to reads: reviewed HTTP adapters handle writes.

### Fixed

- Require complete zero-failure Bun shard reports and private test environments.
  Native packed consumers and spawned workers receive isolation before Core loads.
- Exercise actual Linux SecretService in Electron acceptance instead of
  Playwright's default plaintext and mock-keychain switches.

## [0.9.26] - 2026-10-08

### Added

- Add a complete Optimization Lab dataset form with case creation, copying and
  removal, rubric editing, all three hard assertion types and per-case validation.
  Preserve optional fields, JSON scalar types, segmented paths and multiline text
  when switching between the form and raw JSON.
- Import and export local dataset JSON through native file dialogs, with bounded
  UTF-8 reads, project/trust rechecks and protection for immutable Lab artifacts.
  Keep drafts isolated per project for the current window; export to retain them
  across application restarts. These operations make no model requests.

### Fixed

- Prevent Optimization Lab materials and late asynchronous replies from carrying
  across projects. Invalidate old validation immediately when samples change.

## [0.9.25] - 2026-10-08

Version 0.9.24 was tagged but not published because its Windows installer build
encountered an incompatible Visual Studio 2026 runner. This release pins the
Windows packaging environment to Windows 2022 with Visual Studio 2022.

### Added

- Add a local task center for sessions, automation runs, sub-agents, Mimi work,
  background jobs and observed external runtime activity. Reopen original task
  details and expose controls supported by each authoritative task source.
- Add an experimental Desktop optimization lab for authorized single-Skill text
  experiments, with request and time budgets, original/candidate comparisons,
  blind human grading, durable recovery and effect/cost reports. It defaults off
  behind `featureFlags.optimization_lab`; adopting or rolling back candidates is
  not yet available.
- Edit Digital Human dependency declarations and display isolated sub-agent
  TODO snapshots in the terminal UI.

### Fixed

- Simplify Link connection and authorization. Support GitHub authorization without
  an administrator login with compatible Link services, enforcing bounded
  navigation and callback validation in the isolated native authorization window.
- Refresh memory write context, compare bounded previous content, and use
  verified resource cloning for managed file handoffs where supported.
- Stop stdio workers when their controlling parent closes, and preserve task
  history, cancellation authority and recovery across restarts.

### Changed

- Stop loading Arena in application hosts and retain its source as an unpublished
  private workspace.

## [0.9.23] - 2026-09-28

### Added

- Open cloud workspaces from Desktop with an explicit project and execution
  location; register computers with a configured self-hosted relay and retain
  pairing, passcode and device revocation controls.
- Pin Panel package versions per project, review updates, restore retained
  versions and repair missing packages while keeping running tasks attached to
  their original package identity.
- Manage shared background tasks and directory bookmarks from paired Web clients,
  persist cloud project automations, and connect Desktop and Web accounts through
  an independently configured Link service.
- Preview individual local text, Markdown and image files outside the current
  project. Allow reviewed native tools with explicit permission to read selected
  original files without copying them into every job.

### Fixed

- Return delegated Mimi questions and tool approvals to their originating private
  chat, handling confirmation replies before bound-session routing and rejecting
  expired, duplicate and cancelled decisions.
- Revalidate original-file references after approval and during native execution;
  stop forgotten, relinked or revoked inputs and clean private per-run manifests.
  Cache successful Panel policy lookups briefly with explicit invalidation to
  avoid repeated settings work during large transfers.
- Improve project settings repair, package and cloud volume recovery, task replay,
  account isolation and device-owned upload/download cancellation across relay
  reconnects and restarts.
- Correct turn token totals and expand execution traces; improve browser actions
  on slow pages, stalled frames and delayed scrolling.

## [0.9.22] - 2026-09-21

### Fixed

- Stop repeated sensitive-path approvals when reading saved tool results from
  main, child and Mimi work sessions. Allow ordinary individual files under
  CodeShell home while protecting credential containers, key files and backups.
- Route image-only WeChat messages through the gateway to Mimi without requiring
  accompanying text, preserving attachments and queued delivery.
- Keep accepted Mimi turns connected until completion instead of dropping their
  results after a fixed wait. Retry interrupted WeChat delivery without losing
  pending messages or duplicating accepted work.
- Return a repairable tool-argument error when a model supplies incomplete JSON
  instead of executing the tool with empty arguments.

## [0.9.21] - 2026-09-20

### Fixed

- Preserve Goal identity, budgets and deadline anchors when Mimi continues an
  existing task. Reject automatic continuation after the Goal is paused, ended
  or changed, including changes while the continuation is queued.
- Wait for the original session to finish its end hooks before deciding whether
  to continue work or send its completion report, retaining the final response.
- Cancel Web Panel task input preparation when its login is revoked, the app is
  invalidated or the Host shuts down. Prevent cancelled preparations from
  launching native tools, including cancellation during durable publication.

## [0.9.19] - 2026-09-18

### Added

- Add optional asynchronous user questions across Desktop, TUI and remote clients,
  allowing work to continue while a later answer returns to its original session.
- Add persisted goals and bounded continuation for external coding runtimes, with
  version checks for updates, completion and cancellation.
- Add a versioned failure-case evaluation harness with isolated Desktop scenarios,
  live-model adapters, evidence collection and separate deterministic and semantic
  checks; historical reports remain distinct from new evaluation results.

### Fixed

- Preserve user-message identity, interrupted replies, pending approvals and live
  transcript prefixes across refreshes, queued turns and application restarts.
- Restore Mimi's accepted inputs and attachments after reload, clear stale busy
  state after worker exits, and keep Stop and session-binding feedback attached to
  the intended conversation.
- Restrict bound IM sessions to identified private chats and prevent ambiguous
  delivery timeouts from sending the same input to both a work session and Mimi.
- Keep project and worktree authority consistent when navigating sessions,
  selecting branches and opening review panels.
- Make the bundled Puppeteer Chrome extension compatible with restrictive
  extension content security policies.

### Changed

- Bound tool-output text by estimated tokens as well as characters, preserve
  multimedia block order and persisted result references, and deduplicate only
  complete successful reads of the same file range. Keep the prompt's tool index
  compact instead of repeating descriptions already supplied to the provider.
- Allow read-only access to registered Skill resources in sandboxed commands while
  retaining credential exclusions, explicit denials and filesystem identity checks.
- Reuse Panel package inspections while package and registry identities remain
  unchanged, retaining live authorization and native entry verification.

## [0.9.15] - 2026-09-16

### Added

- Bundle a private Node.js 24.21.0 runtime in macOS, Windows, and Linux desktop
  installers, with pinned official archive checksums and complete license notices.
- Expose verified runtime discovery to trusted Desktop hosts without changing
  system PATH or automatically selecting a runtime for existing consumers.

### Changed

- Verify packaged runtime integrity and macOS signatures before publishing, and
  exercise the native runtime with an empty PATH on each release platform.

## [0.9.13] - 2026-09-14

- Give whole-file Panel resource capture, materialization and upload completion a
  separate 30-minute transfer budget, so large files can return their saved resource
  receipt instead of failing at the ordinary 15-second interface timeout.
- Abort outstanding resource transfers on their deadline, guest revocation and
  Host shutdown, preserving staged-file cleanup and authorization checks.
- Reduce streaming-copy overhead with a bounded 1 MiB buffer while retaining
  per-block and final source identity, authorization and content checks.

## [0.9.11] - 2026-09-13

- Move Video Studio processing and model installers out of Desktop into reviewed
  Panel tools, so updating a video or voice engine no longer requires Host changes.
- Add API 14 resource upload/direct hand-off, package entry hashes, bounded process
  stdin and exit receipts, Desktop background tasks, selected connection handoffs,
  and permission-aware capabilities with structured transport errors.
- Preserve existing media IDs, project/worktree resource scope, document revisions
  and historical job recipes while the Panel takes over processing and retries.
- Validate with local package-release, resource/process isolation and Desktop bridge
  checks, plus real FFmpeg extraction and capture through the installed Panel entry.

## [0.9.10] - 2026-09-11

### Fixed

- Preserve run identity and completion kind through queued starts, background yields,
  concurrent session updates, GoalClear, and late task watchers; reject stale lifecycle events.
- Serialize Mimi conversations and internal task reports, scope Stop and steering to the
  intended input, and retain incoming IM order while attachments download.
- Persist successful retry results independently of earlier failure receipts, and show
  corrected task results and unread indicators without repeating delivery side effects.
- Reconcile chat history with overlapping live events without duplicate replies, expose
  rejected input clearly, and preserve text and attachment drafts across settings navigation.

### Changed

- Add Stop, retry, and restore-draft actions to Mimi chat; keep scrolling anchored while
  reading earlier messages and provide a button to return to the latest reply.
- Make task artifacts accessible and collapse the task overview on narrow windows so
  the chat composer stays within reach.

## [0.9.9] - 2026-09-11

### Added

- Added the standalone Hub's shared web workbench and persistent Docker project sandboxes.
- Added Host-managed Panel media APIs for authorized asset import, speech, transcription,
  audio processing, video preparation and rendering, with persistent scoped media records.
- Added text-to-speech connections independently from voice-input transcription settings.

### Fixed

- Preserve desktop conversation history and pending input through reloads, late snapshots,
  earlier-history expansion, and application shutdown; pair stream cursors with the Main
  process generation for desktop and mobile recovery.
- Prevent directory-lock contention from freezing the desktop process or losing trust,
  settings, credentials, Panel storage, and remembered process approvals.
- Isolate stale MCP and digital-human editor operations; preserve disabled connections,
  remove cleared fields correctly, and retain drafts after failed saves.
- Keep memory operations in their configured storage root and prevent similarity-based
  fallback decisions from overwriting different facts.
- Revoke partial streaming attempts before fallback, surface reasoning deltas separately,
  and restore native Codex session bindings and external-runtime launch diagnostics.
- Fence cancelled runs, remote connections, rooms, approvals, and browser actions against
  delayed callbacks; improve cleanup when media preparation or cancellation fails.
- Keep Skill staging, replacement backups, and deletion work inside the managed Skill root,
  including Linux installations whose parent directory is not writable.
- Release all temporary browser handles when observation or cleanup fails, preserving the
  original error and the handles owned by successful references.
- Correct TUI search highlighting for wide and combining characters, preserve case-sensitive
  model identifiers, and make rendering benchmarks measure actual frame updates.

### Changed

- Upgrade the bundled Chrome extension to 0.2.1 with the shared browser-handle cleanup
  fixes, retaining protocol 2 compatibility and the Chrome 125 minimum.
- Reconciled the roadmap with implementation and test evidence, and documented remaining
  account-dependent checks and recovery limits.

## [0.9.8] - 2026-09-10

### Added

- Added permission-gated browser inspection for DOM geometry, console messages,
  network metadata, and performance timings on the task's authorized page.

### Changed

- Use Puppeteer for built-in Electron and Chrome extension browser actions,
  retaining Playwright for independent task browsers.
- Upgrade the bundled Chrome extension to 0.2.0 with target-scoped high-level
  actions, explicit takeover/resume, and protocol compatibility reporting.

### Fixed

- Capture the complete browser viewport on Retina displays and preserve correct
  element clipping and coordinates at different page zoom levels.
- Scroll nested content areas, frames, and canvases using library mouse APIs;
  observe delayed rendering without repeating the wheel input.
- Bind element references to exact nodes and frames, rejecting stale references
  after replacement, navigation, or control changes.
- Cancel stale queued actions and resumes when browser control is taken over or
  authorization ends, preserving the original page and login state.
- Show newly delegated work Sessions in the sidebar immediately and keep Mimi
  replies attached to the user messages that triggered them.
- Keep foreground tasks waiting for background Agent notifications instead of
  prematurely recording the work as complete.
- Avoid renderer stalls while detecting attachment paths in large screenshot results.

## [0.9.7] - 2026-09-07

### Added

- Added searchable automation session binding, rebinding, and execution-mode controls.
- Added continuation notes, context rollover checkpoints, and original-history retrieval.
- Persisted the latest 200 local approval decisions for the activity history page.

### Changed

- Improved child-session capabilities, browser ownership and lifetime, and workspace-scoped MCP roots.
- Discover installed Codex runtime models and cache desktop model choices.
- Merged the Hub deployment research and remote-task design drafts.

### Fixed

- Restored activity history from current session files, completed run receipts, and desktop logs.
- Kept settings submenus open while moving the pointer between a submenu and its parent.
- Preserved conversation titles and kept temporary internal sessions out of activity history.
- Showed live CLI login state on Link cards and centered the desktop ask-user card.
- Let the macOS sandbox reach the keychain and corrected Mimi's delivered-message receipts.
- Serialized concurrent saves of the same agent definition through replacement and read registration.
- Improved session reuse, delegation receipt handling, and test isolation.

## [0.9.3] - 2026-09-01

### Added

- Persisted completed background-agent, shell, video, and coding-runtime results so they can
  wake the originating conversation after an application restart.

### Changed

- Unified desktop notifications behind one focus-aware, rate-limited delivery path with durable
  semantic-key deduplication.
- Treat work that is still executing when the desktop process exits as resumable `interrupted`
  work; independently hosted execution is deferred to the local task center.

### Fixed

- Quarantined malformed notification and Mimi receipt stores without permanently disabling later
  delivery, and made transient read failures retryable.
- Removed notification persistence races and duplicate Mimi reports, transcript messages, closure
  side effects, and system notifications across process restarts.
- Retried missing Mimi work-memory distillation independently from the closure watermark.
- Serialized onboarding settings updates, made memory-body writes atomic, and bounded headless
  WebSocket payloads and pending requests.

## [0.9.2] - 2026-08-31

### Added

- Added Panel API v11's Host-managed `app-data` process directory so every
  reviewed Panel App can keep large local indexes, snapshots, and databases
  outside the bound project and Git, isolated by stable app id and retained
  across app updates.

### Fixed

- Added durable completion subscriptions for Mimi-watched work Sessions so a
  finished, failed, or cancelled background task is reported back to the
  originating desktop or IM conversation without duplicate replay notices.

## [0.8.9] - 2026-08-11

### Added

- Added Panel API v7's permission-gated process capability so reviewed Panel
  Apps can run declared executables without shell access and stream progress.
- Added Panel API v8's `agent.task` capability for small, bounded AI jobs with
  per-run tool and Skill allowlists, cancellation, status events, and results
  returned directly to the owning Panel App.
- Added process-local ephemeral Sessions for Quick Chat and Panel Tasks so they
  stay out of normal Session lists and do not inherit unrelated conversation,
  project, memory, source, hook, MCP, or Skill context.

### Fixed

- Allowed installed Panel App Skills to read their declared package resources
  while retaining path and symlink escape protections.
- Recovered update checks when a local directory package has no
  `app-update.yml` by selecting the public GitHub update provider explicitly.
- Reported an unreachable update feed as an update status instead of a raw
  startup error, and made transcript fork event handling exhaustive.

## [0.8.8] - 2026-08-10

### Added

- Added Panel API v6's permission-gated `audio.transcribe` capability so
  reviewed Panel Apps can request microphone access and use the configured
  speech-to-text provider without persisting recordings.
- Added a dedicated second-level Mimi personalization page for response
  language, user profile, communication style, and custom instructions.
- Added image attachment rendering to Mimi manager chat.

### Changed

- Made Mimi's conversation archive boundary durable in the transcript, with a
  one-time migration for older journal summaries and project-scoped reusable
  manager sessions.
- Reduced Mimi manager-chat preflight latency and trimmed stale reusable
  sessions before reuse.

### Fixed

- Kept per-session model switches isolated from the shared model pool.
- Anchored range archives to stable message IDs so trimming, restart replay,
  and prior-summary merging preserve the intended conversation window.
- Tightened Panel Cookie credential access in the desktop host.

## [0.8.7] - 2026-08-07

### Added

- Added Panel API v5's `automations.manage` capability for reviewed Panel Apps
  to create and manage recurring jobs scoped to the bound workspace and task.
- Added Panel API v4's permission-gated, Host-owned Cookie login flow so a
  Panel App can list matching masked accounts, open an isolated login-and-save
  window, and restore a selected login without receiving Cookie values.
- Added an explicit Browser Runtime takeover action that reveals the exact page
  already operated by the Agent for login, CAPTCHA, or another manual step.

### Fixed

- Kept long Panel App and plugin review dialogs scrollable with their action
  buttons visible.
- Allowed declared references inside installed Panel App Skills to load without
  a second sensitive-path prompt while preserving credential and symlink guards.

## [0.8.1] - 2026-08-05

### Fixed

- Restored Panel App session ownership and browser-bucket routing, including
  external-runtime isolation, so panel tools no longer fail with an unregistered
  session bucket or get rebound when switching conversations.
- Qualified CodeShell MCP tools for Claude Code even when their names overlap
  Claude built-ins such as `Read`, `Bash`, `Write`, and `Edit`.
- Kept model choices local to each conversation, refreshed the Codex picker to
  GPT-5.6 Sol/Terra/Luna, and migrated saved 0.8.0 GPT-5.1 selections to Sol.
- Allowed registered Skill reference files under user, plugin, and installed
  Panel App Skill roots to be read without a repeated sensitive-path approval,
  while retaining credential and symlink-escape protections.
- Replaced Mimi's stale "no active task" delivery text with the authoritative
  Work Session launch result after delegation succeeds.
- Kept the desktop pet visible when double-clicking it to open Mimi; the pet now
  closes only through its right-click close action.

## [0.8.0] - 2026-08-05

### Added

#### Unified input attachments

- The desktop composer now uses one attachment pipeline for paste, drag/drop,
  file and directory mentions, and local image inputs, so files and screenshots
  reach the agent consistently across entry points.
- Local image attachments can flow through the same request path as other
  inputs for vision-capable model runs.

#### Reusable sub-agent roles (`.code-shell/agents`)

- The `Agent` tool now accepts an optional `agent_type` parameter. When set, it
  loads a reusable role definition from `<cwd>/.code-shell/agents/<name>.md`
  (YAML frontmatter + body), supplying the sub-agent's model, tool allowlist,
  turn cap, and system prompt. Omitting `agent_type` preserves the existing
  ephemeral behavior — fully backward compatible.
- Per-role **model routing** via `ModelPool` keys (unknown key → soft fallback
  to the parent model), per-role **tool allowlists**, and per-role **turn caps**.
- Background sub-agents are now capped at `MAX_BACKGROUND_AGENTS` (default 6);
  synchronous sub-agents have a wall-clock timeout (default 5 minutes).
- Sub-agent spawns emit `subagent_start` / `subagent_finish` / `subagent_error`
  lifecycle events through the existing `notification` hook.
- Ships sample roles under `packages/desktop/resources/agents/`: `researcher` and `explorer`
  (read-only), `planner` (read-only planning), and `general-purpose` (full
  tools). Their `model` is left unset so they reuse the parent model — set
  `model:` in the frontmatter to route a role to a specific pool key.

#### Unified model catalog + `EditModelCatalog`

- A single catalog drives text/image/video model connections (one template per
  vendor, parameters declared in the catalog drive both the UI controls and the
  tool description). Built-in entries ship in core; user entries live in
  `~/.code-shell/model-catalog.user.json`. The connections page supports
  multiple instances and credential reuse (`credentialId`) with a per-tag default.
- New `EditModelCatalog` builtin tool lets the agent add/update a user catalog
  entry and echoes a structured summary (every param's options/default) so you
  can verify it against the provider's official docs.
- Reasoning `effort` is now a free-form, catalog-driven string (e.g. `xhigh`,
  `max`) instead of a closed enum, so a model gaining a new level no longer
  crashes the app on boot.
- **Generic parameter pass-through**: catalog-declared params (beyond reasoning)
  flow into the request body via `extraBody`, filtered per-provider against
  `rejectedParams` — so a vendor-specific knob can be exposed in the UI and sent
  on the wire without a code change.
- Connections that require an API key but have no credential now surface a clear
  "credential not configured" error at resolve time instead of an opaque 401
  when the first message is sent.

#### Browser automation + built-in browser panel

- Semantic `browser_observe` / `browser_act` / `browser_navigate` tools now use
  a task-owned background target in the built-in browser profile by default,
  sharing that profile's login state without silently taking over a tab the
  user opened. The exact same target can be revealed for login or human
  takeover.
- User-opened built-in tabs and regular Chrome tabs require an explicit claim;
  dedicated Playwright remains an explicit isolated option for scheduled or
  unattended work. Image/vision observation, multi-tab control, URL extraction,
  trace visibility, and stale-snapshot folding are available across the runtime
  control plane.

#### Credentials: cookie login, multi-account, inject

- Standalone login window captures session cookies for sites the embedded
  webview can't log into (Google/YouTube/etc.), stored as cookie credentials.
- Same-domain multi-account cookie credentials with a `UseCredential` tool
  (materializes a temporary Netscape `cookies.txt` for HTTP scraping) and a new
  `InjectCredential` tool (restores cookies into the built-in browser). Both are
  gated by a three-tier approval, with per-credential auto-use/auto-inject opt-in.

#### Plugins / MCP / extensions

- Local plugin install from a directory or `.zip`, with same-name **overwrite
  upgrade** (using the authoritative manifest name) and **uninstall** that also
  prunes orphaned `disabled` entries from settings.
- Plugin-bundled MCP servers accept a user supplement layer (extra
  credentials / env vars / forwarded system env) without touching the plugin
  manifest. Extensions page unifies icons and surfaces a marketplace "refresh"
  (git fetch) action and an "official" badge.

#### Desktop & engine

- Full Chinese/English i18n of the desktop renderer; YAML config read support.
- SDK-only `settingsJsonSchema()` / `writeSettingsSchemaFile()` exports for
  embedders that want to generate a JSON-Schema for `settings.json` (not wired
  into the desktop/CLI UI — call it explicitly from a host).
- Step-gap **steering**: guidance injects between turn steps without
  interrupting the current turn by default.
- A single notification-driven wake path unifies background video / shell /
  sub-agent completion (replaces engine busy-loops).
- Dedicated sandbox settings tab + per-tool-card sandbox badge.

### Security

- `settings.json` (which may hold plaintext API keys) is now written
  owner-only (`0o600`), matching `credentials.json`; pre-existing
  world-readable files are tightened on the next write.
- Cookie capture filters by a proper registrable-domain match, so a bare
  public-suffix cookie domain (e.g. `.co`) can no longer be captured for an
  unrelated host. Cookie lease files live in an owner-only (`0o700`) directory.
- Plugin/marketplace update checks pass a git `--` separator on every
  `ls-remote`/`fetch`/`sparse-checkout`, closing an argument-injection vector
  where a crafted git URL could be treated as a git flag.
- `WebSearch` and `web-fetch` now carry a request timeout and honor the user's
  Stop signal, so a hung provider can no longer block a turn indefinitely.
- Mobile-remote device authentication compares the device secret in constant
  time (`timingSafeEqual`) instead of `===`, removing a timing side-channel on
  the bearer credential.
- `GenerateImage` / `GenerateVideo` local file inputs (`referenceImages` /
  `images` / `image`) now go through the path-policy layer like `Read`, so an
  out-of-workspace path (`../../etc/passwd`) prompts for approval instead of
  being read and shipped silently.
- A credential's masked hint no longer reveals a short secret in full
  (`"ab".slice(-4)` used to return the whole secret).

### Fixed

- Link Actions now preserve the dedicated `link` credential-access purpose
  through the desktop bridge, so provider-owned credentials remain
  non-agent-exposable while still being usable by the approved Link tool.
- Browser device authorization now encrypts the access token, refresh token,
  token and refresh expiries, token endpoint, and public client ID together.
  Only the access token crosses the Link execution boundary; expired or invalid
  connections are hidden from Link Actions and surfaced in the UI for a clean
  reconnect.
- Link connection cards isolate state per provider and connection method,
  cancel pending device flows on close/unmount, clear abandoned local secrets,
  derive gateway totals from the live channel list, and leave browser-login
  status retryable after a transient status-check failure.
- Clean-checkout CI now builds workspace exports before package-boundary tests,
  resolves the agent stdio source subpath during typechecking, recognizes the
  packaged Chrome extension globals, and gives coverage tests the same timeout
  budget as the full suite.
- Desktop packaging now derives its workspace build order from one tested list,
  including the Web, Server, and Chat packages introduced by the monorepo
  split. npm publication also waits for all three native installer jobs, so a
  failed desktop package cannot leave a half-published release.
- Addressed the latest core/desktop architecture review findings around stream
  routing, permission/session scoping, and event coalescing, reducing
  wrong-session routing, duplicated events, and hard-to-cancel operations in
  multi-session desktop use.
- **Cookie credentials now target the browser panel's per-session partition.**
  The credential service was hardcoded to the shared `persist:browser`
  partition while browser tabs run under per-session `persist:browser:<bucket>`
  partitions, so captured/injected/switched cookies never reached the session
  the user was actually driving. Capture, restore, and the AI-driven
  `InjectCredential` path now resolve the active guest's real partition
  (`restoreCookiesToBrowser` accepts a live `Session`), and the main-process
  partition builder matches the renderer's cleaning rule exactly. Default
  restore mode is now `merge` (only `clear` on an explicit "clean switch").
- **New-conversation Goal / permission / model toggles are no longer dropped on
  the first send.** A draft's pre-send toggles live under the shared draft
  bucket, but the first send read them from the freshly-created real session
  bucket (empty) — so enabling Goal, then typing and sending, silently failed to
  set the goal even though the Goal icon stayed lit. The send now reads the
  draft bucket's overrides before migrating them onto the real session.
- **Compaction keeps shrinking when one summary pass isn't enough.** After a
  summary compaction the context manager returned even if the re-estimated
  token count was still over the gate; it now continues down the
  snip → window → emergency ladder until under budget, using the real
  prompt-token anchor when available instead of a pure heuristic.
- **Concurrent sessions no longer cross log session IDs.** `Engine.run()` no
  longer writes a module-level `setCurrentSid` fallback before the
  AsyncLocalStorage context is established, so two sessions running at once
  can't overwrite each other's sid on disk vs. in the logs.
- **TUI `run` / `runs` honor the model connection's context window.** Both
  non-REPL entry points now use the active model connection's
  `maxContextTokens` (falling back to the global default) instead of always
  using `settings.context.maxTokens`, matching the REPL path.
- Step-gap steering no longer leaves a duplicate user bubble: a queued
  steer entry that is interrupted (or that survives into the next turn) is
  withdrawn before the message is re-sent.
- `AgentSendInput` refuses to resume a sub-agent that is still running,
  preventing two engines from writing the same child transcript concurrently.
- Non-finite / non-positive numeric guards on several paths: the browser
  `waitForLoad` no longer spins forever on a `NaN` timeout; `scroll` ignores a
  `NaN` amount (and a negative amount no longer flips direction); terminal
  resize clamps `NaN`/`<1` dimensions to 1; a `"0s"` cron interval is rejected
  instead of busy-spinning a 0ms timer; and run-list pagination clamps negative
  `offset`/`limit` instead of returning a surprise tail window.
- `ListMcpResources` / `ReadMcpResource` forward the run's Stop signal so a
  hung MCP server call can be cancelled promptly.
- The phone remote no longer white-screens if the host sends a `room.history`
  payload whose `messages` is not an array — the history replay guards the
  shape before mapping.

### Changed

- The core installer, marketplace, onboarding, and updater implementation
  exports have moved to the `/internal` subpath. Embedders importing these
  implementation details must update their import path for 0.8.0.
- The short-lived personal todo UI has been replaced by Mimi follow-ups. Existing
  `userData/pet/todos.json` files are intentionally left untouched and are not
  auto-imported; users of that preview should back up or copy any remaining text
  manually.
- Refreshed beta-release documentation and repository hygiene: README badges and
  status copy now reflect the public beta track, obsolete handoff notes are
  archived under `docs/archive/`, and generated build artifacts are covered by
  `.gitignore`.

## [0.7.1] - 2026-07-11

Hardening release. No breaking changes from 0.7.0 — 71 of the 119 commits are
fixes, concentrated in usage accounting, tool failure semantics, permission
boundaries and session lifecycle.

### Added

- **Full-context session forks** — fork a session and keep the entire context
  instead of restarting from a summary.
- **MCP HTTP OAuth** — the login and token-refresh flow is now complete, so
  OAuth-protected HTTP MCP servers stay authenticated across restarts.
- Send images from the mobile remote.
- Jump from a `DriveAgent` job straight to its CLI session.
- Browser panel address-bar actions.

### Fixed

- **Unified usage accounting** — billing and visibility are now split, and
  aux / Arena / sub-agent / `maxTurns` usage is recovered instead of being
  dropped. Image token estimation was also corrected.
- **Tool failure and abort semantics** are enforced consistently: a failed tool
  reports as failed, and an abort propagates instead of being swallowed.
- **Permission modes defer to run boundaries**, so a mode change mid-run can no
  longer apply to a tool call that was already in flight.
- **Session close is serialized** with close-only generation fencing, removing a
  race between closing a session and its in-flight work.
- Hook stdin is protected against `EPIPE`, and transcript flush failures are
  surfaced rather than silently lost.
- Approvals are bounded and plugin denials propagate correctly.
- Background media jobs are hardened: timed-out video URLs are retained, stream
  fetches are capped, and MCP image names are unique.
- Duplicate mobile uploads are serialized; review requests are scoped by
  workspace.

## [0.7.0] - 2026-07-10

### Added

- **Quick chat dock panel** — a lightweight always-available chat surface in the
  desktop app.
- **Live CC room transcripts** stream into the desktop client.
- **Goal judge reads run evidence** (tool results, progress, previous gaps) on
  the primary model, so goal evaluation is grounded in what the run actually did.
- `DriveAgent` job inspection and cancellation.
- `DriveAgent` accepts an optional per-job model override for claude/codex.
- OAuth MCP credentials.

## [0.6.0-rc.14]

### Fixed

- **Cross-session message misdelivery**: a message typed in one session could be
  delivered to another if you sent it while switching sessions. Sends now pin the
  source session's bucket at submit time; the queued-input steer path also
  resolves the engine session from the active bucket instead of the last-started
  run.
- **Historical `view_image` by number**: image-bearing tool results are now
  persisted to the transcript and restored on resume, so retrieving a past image
  by number returns the correct image instead of a missing/misnumbered one.
- **File tree auto-scroll**: the files panel no longer snaps back to the selected
  file on every refresh — it scrolls into view only when a file becomes selected.
- Mobile approval card / composer layout hardening.

### Added

- The update settings row now shows the current app version.

## [0.5.0-rc.0] - 2026-05-23

> ⚠️ Breaking. The repo is now a monorepo with three published packages.
> The single-package install path still works (`@cjhyy/code-shell` re-exports
> everything from core), but direct deep imports into `src/...` are gone.
> Migrate to the public package APIs before upgrading.

### Changed

#### Monorepo split — three packages

The codebase was split into a Bun workspace with three publishable packages
plus one private Electron POC:

- **`@cjhyy/code-shell-core`** — the engine. Engine, AgentServer, hooks,
  tool system, LLM clients, session, protocol types, presets. Zero UI
  dependencies. Headless and embeddable in any host (TUI, Electron main,
  server). No React, no Ink, no chalk.
- **`@cjhyy/code-shell-tui`** — the terminal client. Owns the React/Ink
  render layer, the `code-shell` CLI bin, themes, key bindings, all
  terminal-only utilities. Imports core; nothing else imports it.
- **`@cjhyy/code-shell`** (meta) — thin re-export shim. `import { Engine }
from "@cjhyy/code-shell"` still works for SDK users; the `code-shell`
  bin loads the TUI CLI. Ships three files total: `index.js`, `index.d.ts`,
  `cli.js`.
- **`@cjhyy/code-shell-desktop`** (private) — Electron POC. Currently a
  build-pipeline skeleton (main + preload + renderer + esbuild/vite
  orchestration). Not published.

Existing users on `@cjhyy/code-shell` see no API change; deep-import users
(`@cjhyy/code-shell/src/...`) must migrate to the public surface.

#### Core decoupled from chalk

`@cjhyy/code-shell-core` no longer depends on `chalk`. ~70 chalk call sites
across cost-tracker, arena render, theme, and CLI-shared modules were
replaced with an injected `Colorizer` interface. Hosts pass a colorizer
implementation (TUI uses chalk; Electron / headless use `NOOP_COLORIZER`).
This removes core's last terminal-formatting dependency and lets non-TTY
hosts render the same data structures with their own styling.

### Added

- ESLint architectural guards: renderer cannot import core directly;
  no-engine-bypass check enforced.
- `scripts/build-meta.ts` — produces the meta package's three-file dist.
- `packages/desktop/scripts/{dev,build}.ts` — three-process orchestrator
  (vite renderer + esbuild main + esbuild preload).

### Removed

- `chalk` dependency from `@cjhyy/code-shell-core`.
- All deep-import paths under `src/...`. Use `@cjhyy/code-shell-core`'s
  public surface (`@cjhyy/code-shell` for SDK users).

## [0.3.0] - 2026-05-20

### Added

#### Hook system — Claude Code parity

The HookRegistry skeleton that landed earlier now has actual emit points,
result consumption, and two new ways for users to register handlers.
After this release, every event Claude Code exposes has a codeshell
equivalent that is actually emitted, handler return values are fully
consumed, and users can wire shell-command hooks via `settings.json` or
plugin `hooks.json` files.

- **New lifecycle emits.** `on_session_start`, `on_session_end`,
  `user_prompt_submit`, `post_compact`, `on_permission_check`,
  `notification`. The first three carry `messages`, `decision`, and
  the new mutation fields into the conversation as a single
  `<system-reminder>` block.
- **Decision semantics complete.** `pre_tool_use` handlers can now
  return `decision: "allow"` to skip the PermissionClassifier entirely,
  or `decision: "ask"` to route through ApprovalBackend with the
  handler's messages threaded into the prompt description.
- **HookResult mutations.** New fields `updatedInput` (rewrite tool
  args, re-validated against the schema), `additionalContext` (append
  text to a successful tool's output), and `updatedPrompt` (replace the
  user's prompt text on `user_prompt_submit`). Registry aggregation is
  last-write-wins for input/prompt, newline-joined for additionalContext.
- **`settings.json` shell hooks.** New `hooks: [{event, command,
matcher?, timeout_ms?, cwd?}]` schema. Engine spawns the command per
  emit with the CC wire protocol — stdin is the HookContext JSON,
  stdout is a HookResult JSON, exit 2 = deny with stderr surfaced to
  the model. `CODESHELL_HOOK_EVENT` / `CODESHELL_HOOK_CWD` env vars
  are passed to the child; default 60s timeout with SIGTERM → SIGKILL
  cleanup.
- **CC plugin `hooks.json` auto-load.** `loadPluginHooks` scans every
  installed plugin's `hooks/hooks.json` and registers the
  command-type entries. PascalCase event names (SessionStart,
  UserPromptSubmit, PreToolUse, …) are mapped to codeshell's
  snake_case. SubagentStop is dropped (codeshell doesn't surface that
  event). `pluginCommandHook` normalizes the three known plugin
  stdout shapes (`hookSpecificOutput.additionalContext`,
  `additional_context`, `additionalContext`) into HookResult.messages.
- **`varRewrite` at install time.** Plugin trees materialized through
  `installPlugin` get `${CLAUDE_PLUGIN_ROOT}` rewritten to
  `${CODESHELL_PLUGIN_ROOT}` across every text file, so CC-authored
  plugin scripts that branch on host detection pick the codeshell
  path. `InstallResult.varRewrite` reports counts and `/plugin
install` prints a `rewrote: N file(s)` line so the modification is
  visible.
- **`ToolContext.hooks`.** Tools that need to emit lifecycle events
  (currently `notification` on background sub-agent terminal states)
  reach the registry without going through Engine.
- **User guide.** `docs/hooks.md` documents the full event surface,
  HookResult fields, shell protocol, priority chain, and CC migration
  notes.

#### Arena

- `/arena-status` now reads `settings.arena.participants` and uses it
  when present, mirroring how the actual Arena execution path already
  resolves participants. Fixes a divergence where the diagnostic
  preview showed the auto-derived pool while real runs used the
  curated list.

### Changed

- **`isSubAgent` auto-merged into hook ctx.data.** All Engine-side
  emits go through `Engine.emitHook` / `TurnLoop.emitHook`, which
  injects `isSubAgent` (and `sessionId` for turn-loop) into
  `ctx.data` so handlers can skip noisy injections for spawned
  children with one consistent check.
- **`PermissionClassifier.handleAsk(toolName, args, reason?)`.** Third
  arg is appended to the approval description so users see why a hook
  asked for confirmation.
- **`hooks/events.ts` comment block** rewritten to reflect the
  actual emit surface and the reserved-vs-emitted split.
- **`pluginCommandHook` child env strips `CLAUDE_PLUGIN_ROOT`.** A
  CC-authored script that branches on `[ -n "$CLAUDE_PLUGIN_ROOT" ]`
  now reliably picks the codeshell branch, regardless of whether the
  parent shell happened to have that var set.

### Removed

- **In-tree superpowers injector** (`src/hooks/builtin/`). The CC
  plugin `hooks.json` path is now authoritative: the superpowers
  plugin's own `hooks/hooks.json` drives `SessionStart` injection of
  the `using-superpowers` SKILL.md body. `preset.strictSkills` and the
  `CODESHELL_STRICT_SKILLS` env switch are gone — toggle by uninstalling
  the plugin or editing its `hooks.json`.

### Fixed

- **`agent-dock` test alignment.** The "blank-line between rows"
  assertion was failing since the marginTop=1 was removed in favor of
  a compact list; surviving invariants (both rows render, startedAt
  order preserved) are kept.
- **Intentional unicode regex literals.** `INVISIBLE_CHARS` and
  `FULLWIDTH_SPACE` in `api-key-sanitize.ts` deliberately contain
  zero-width / CJK characters; ESLint flagged them as
  `no-irregular-whitespace` errors. Annotated with inline disables.

## [0.2.0] - 2026-05-15

Capability layer + per-(provider, model) request-shape adapter. No
public API changes; meaningful enough architectural increment to
warrant a minor bump. (CHANGELOG was not maintained for this release;
see git log between v0.1.6 and v0.2.0 for the detailed change set.)

## [0.1.6] - 2026-05-13

### Added

- **Built-in skills bundled with the package.** The skill scanner now also
  reads `skills-builtin/` shipped inside the installed npm package. First
  built-in is `codeshell-help` — answers questions about code-shell itself
  (slash commands, provider/model setup, settings keys, hooks, MCP,
  debugging flags) so a fresh install can self-document without the user
  having to write their own help skill.
- **Headless mode in Engine.** New `headless: true` config flag (set by the
  `run` command) puts InvestigationGuard into soft mode: the third re-read
  of the same target turns into a stronger reminder instead of a hard
  block, since unattended automations have no human to retry the task.

### Fixed

- `code-shell run` now resolves API keys / baseUrl / model from
  `settings.providers[]` and `settings.models[]` in addition to the legacy
  `settings.model.*` mirror — matches what Engine reconciles at startup,
  fixes "no API key found" false negatives for users on the new shape.
- Read-only filesystem (CI containers) no longer floods the log with
  `tool_result.persist_failed` warnings — demoted to debug.
- **Boot crash on machines with Claude Code installed.** Settings loader
  previously merged `~/.claude/settings.json` into our own config for
  "zero-migration from Claude Code", but CC's schema diverges (`model` is
  a string there, an object here) and the merge crashed startup before
  the onboarding wizard could even render. Dropped the cross-read in
  `SettingsManager`, `hasApiKey()`, and the updater's autoUpdates probe.
  File-level compat (CLAUDE.md scanning, `.claude/skills/` discovery) is
  unaffected — only the settings.json cross-read is removed.

## [0.1.5] - 2026-05-13

### Added

- **Auto-installing updater.** Background update check probes `npm config get
prefix` for write permission; if writable, registers a detached `npm i -g`
  on process exit so the next launch picks up the new version. File lock at
  `~/.code-shell/.update.lock` (5min stale-takeover) prevents concurrent
  installs from corrupting each other. Disable with `DISABLE_AUTOUPDATER=1`,
  `settings.autoUpdates: false`, or dev mode. New `UpdateBanner` UI
  surfaces "will install on exit" or the manual `sudo` command.
- **Provider/model two-layer redesign.** `providers[]` is now the source of
  credentials/baseUrl; `models[]` references a provider by key. Legacy
  flat `models[]` config auto-migrates on startup (with `.bak` snapshot).
  New `ProviderModelFlow` unifies `/login` onboarding and the
  ModelManager's add/refresh flows.
- **Per-provider model fetcher + cache.** `model-fetcher.ts` queries each
  provider's models endpoint with a 20s timeout; `model-cache.ts` persists
  results with a 7-day TTL under `~/.code-shell/cache/`.
- **/init redesign.** New per-scenario templates (create / improve /
  migrate / empty / rules-scaffold) driven by a repo-state detector.
- **Tool-result-storage.** Content-addressed store keeps large tool outputs
  out of in-memory history while remaining retrievable.
- **AskUser options.** The `__ask_user__` tool now supports header /
  multi-choice options / multiSelect, rendered as an option picker.
- **Investigation guard.** Runtime enforcement of the "investigation has a
  budget" rule from `coding.md`: re-reading the same target prepends a
  reminder; a third re-read is hard-blocked. Four+ consecutive read-only
  calls (or three+ silent turns) inject a strategy-change reminder.
- **Per-session verbose recorder.** Dev-only JSONL trace under `log/<date>/
session-<sid>.jsonl` capturing every LLM request/response, tool call, and
  engine event. Gated on `CODE_SHELL_DEV=1` / `--debug` / running from src.
  7-day retention, argv secrets redacted, per-record output clipped to 256 KB.
- **Pasted-noise sanitizer.** Engine rejects tasks that are >70% ANSI/box
  characters (typical pasted terminal output) instead of running on them.
- **Slimmer `/export markdown`.** Reasoning blocks are collapsible, tool_use
  shows tool name + formatted args, tool_result over 2 KB spills to a
  sidecar file alongside the markdown.
- **Live session heartbeat.** `state.json` is now flushed every turn with
  current `turnCount` and token usage, so external observers see live
  progress instead of a stale snapshot from the last completed run.

### Changed (breaking)

- `SessionStatus` is now `"active" | "paused" | TerminalReason` instead of
  `"active" | "paused" | "completed" | "errored"`. `state.json` records the
  raw terminal reason (e.g. `aborted_streaming`, `model_error`,
  `prompt_too_long`) so callers can distinguish user cancellation from real
  failures. Downstream code that narrows the old four-value union will
  need to widen its match.

### Changed

- API key resolution centralized into `resolveApiKey()` (one canonical
  fallback chain: option → settings → all provider env vars). Replaces five
  drifting copies in `repl.ts`, `run.ts`, `runs.ts`, `main.ts`,
  `core-commands.ts`. Side effect: `runs` and `/doctor` now also pick up
  provider env vars they previously ignored (e.g. `OPENROUTER_API_KEY`).
- Refreshed `openrouter-models.json` (367 → 365; dropped retired Claude 3.7
  Sonnet variants; corrected Kimi K2.5 / Pareto Code / MiniMax M2.5 context
  windows).

## [0.1.4] - 2026-05-09

### Fixed

- **Multi-model `apiKey` ignored on startup.** When `settings.json` defined
  a model in `models[]` (with its own `apiKey`/`baseUrl`) and the top-level
  `model.apiKey` was empty, the runtime fell through to
  `OPENROUTER_API_KEY` env, producing 401s against non-OpenRouter
  endpoints (e.g. DeepSeek direct). Engine constructor now merges the
  active pool entry's `apiKey`/`baseUrl` back into `config.llm` —
  matching the existing `/model` switch path.
- **Banner version hardcoded.** `Banner.tsx`, `printBanner`, and
  `commander.version()` all displayed `v0.1.0` regardless of
  `package.json`. Now read dynamically via `getCurrentVersion()`.
- **`updater.ts` ESM crash.** `require("../../package.json")` is unavailable
  in ESM builds. Replaced with a walk-up + `createRequire` fallback that
  works in both ESM and CJS bundles. Also corrected the npm package name
  used by the update check (`@cjhyy/code-shell`, not `code-shell`).

## [0.1.0-alpha.1] - 2026-04-30

### Changed (breaking)

- **Tool timeout system rewritten.** Removed the hardcoded
  `LEGACY_LONG_TIMEOUT_TOOLS = {Agent, Arena}` whitelist in
  `tool-system/registry.ts`. Tools now declare their own timeout via
  `RegisteredTool.timeoutMs` at registration time. Precedence:
  `executeTool(opts.timeoutMs)` > `tool.timeoutMs` > `DEFAULT_TOOL_TIMEOUT_MS`
  (120s). Custom long-running tools registered via `engine.registerCustomTool`
  can now set a higher timeout instead of being silently capped at 120s.
- **Bash internal 600s cap removed.** `bash.ts` no longer clamps the
  user-supplied `timeout` argument. The outer registry caps via the tool's
  declared `timeoutMs` (default 1h for Bash). Long-running shell loops
  (`until cond; do ...; done`) are now feasible.
- **Agent `max_turns` upper bound (30) removed.** Sub-agents that need to do
  more turns (deep research, large refactors) are no longer artificially
  capped. Default remains 15.
- **Sub-agent LLM call timeout (60s) removed.** `agent.ts` no longer clamps
  `subAgentConfig.llm.timeout` to 60s, which was breaking slow models
  (e.g. extended thinking).

### Added

- **`Agent(run_in_background: true)`** — fire-and-forget sub-agents. Returns
  an `agent_id` immediately instead of blocking the parent turn. The agent
  runs detached in the same process; restarting loses its state.
- **`AgentStatus(agent_id?)`** — query background agent state
  (running / completed / failed / cancelled), or list all when `agent_id` is
  omitted. Returns the result text once completed.
- **`AgentCancel(agent_id)`** — abort a running background agent.
- New module `src/tool-system/builtin/agent-registry.ts` — in-process
  registry for async agent handles.

### Notes

- Cross-process / restart-survivable long tasks still belong to `RunManager`
  in `@cjhyy/code-shell/run`, not to `Agent(run_in_background)`. The split
  mirrors Claude Code's REPL/Agent-tool/Routines architecture.

## [0.1.0-alpha.0] - 2026-04-28

### Added

- **`IterativeArena` — multi-model authoring loop.** Pipeline: tournament v1
  (every participant writes a draft, the author merges anonymized drafts into
  v1) → critique-revise rounds (parallel critics produce anchored critiques
  with severity/category, author rewrites). Two formats out of the box: `code`
  and `document`. Configurable convergence (default: stop when no blockers
  remain and either all critiques are minor/praise or the draft barely moved),
  optional `humanCheckpoint` for interactive use, and `authorRotation` of
  `fixed` / `round-robin` / `best-critic`. Public API exported from
  `src/index.ts`. New types: `IterateConfig`, `IterateResult`, `Draft`,
  `Critique`, `ConvergenceSignal`, `Round`, etc.
  - Use `IterativeArena` to **produce** a draft from scratch (PRD, design doc,
    code module). Use the existing `Arena` to **review** an existing artifact.
- `eslint.config.js` (ESLint v9 flat config) with typescript-eslint preset.
- `LICENSE` (MIT) and `CHANGELOG.md` at the repository root.
- `prepublishOnly` script to run typecheck + tests + build before publish.
- `node >= 20` engine constraint alongside the existing `bun >= 1.3` hint.

### Fixed

- TypeScript compilation is now clean (was 50+ errors).
  - Removed zombie `cli/transports/`, `cli/handlers/`, `cli/remoteIO.ts`,
    `cli/structuredIO.ts`, `cli/ndjsonSafeStringify.ts` — these were copied
    from the Claude Code source tree but depended on modules that were never
    ported and had no active callers.
  - `engine/model-facade.ts`: aligned field names with the real `TokenUsage`
    interface (`promptTokens`/`completionTokens`/`cacheCreationTokens`) and
    used `LLMClientBase.model` instead of the non-existent `modelName`.
  - `utils/env.ts`, `ink/termio/osc.ts`, `utils/fullscreen.ts`: small type
    drift fixes.
- Test suite is green (was 3 failing):
  - Plan-mode tests were asserting an old `plan_file` parameter shape.
  - `estimateTokens` test hard-coded an outdated char→token ratio.
- `SavePRD` and `LoadTemplate` custom tools in `examples/prd-agent` now reject
  filenames that resolve outside the intended directory (path-traversal fix).
- `WebFetch` rejects non-HTTP(S) URLs and URLs whose literal hostname matches
  loopback / link-local / RFC1918 / cloud-metadata (`169.254.169.254`) ranges,
  and strips client-supplied `Authorization` / `Cookie` / `Host` headers.
  Note: this does not defeat DNS rebinding or IPv4-decimal (e.g.
  `http://2130706433/`) encoding — a defense-in-depth proxy is still
  recommended for untrusted LLM input.
- Bash read-only classifier no longer auto-approves commands that contain
  `;`, `&&`, `||`, backticks, `$(...)`, or redirections. Removed `node -e`,
  `python -c`, and `sed -n` from the read-only prefix list — those can execute
  arbitrary code.
- LSP client (`lsp/client.ts`) now `unref()`s the spawned process, clears its
  per-request 30s timeout on resolve/reject, and fully removes listeners +
  drains pending requests on `shutdown()`.
- `SessionManager.saveState` performs an atomic `.tmp` → rename instead of a
  bare `writeFileSync`, so two processes writing the same session no longer
  corrupt each other.
- MCP connect now times out after 15 s so a misbehaving server can't hang the
  whole startup sequence.
- OpenAI/OpenRouter 401 "Provider returned error" now surfaces a clearer
  message hinting the model may not support function calling on the current
  provider, instead of the opaque SDK message.
- Context manager `recordActualUsage` is now actually invoked from the turn
  loop after each model response, so the hybrid estimator has real API data
  instead of always falling back to character-count heuristics.
- `examples/prd-agent/src/chat.ts` picks `openai/gpt-4.1-mini` as the default
  model when using OpenRouter, because `openai/gpt-4o-mini` gets routed to an
  Azure backend that rejects tool calls with 401.

### Removed

- `TodoWrite` tool. It was a 6-line wrapper around `TaskCreate` and its
  presence confused models into using two equivalent interfaces. Use the
  `Task*` family (`TaskCreate`, `TaskUpdate`, `TaskList`, `TaskGet`, etc.).

### Changed

- Arena research-phase prompts no longer hard-cap output at "exactly 3 to 6
  findings". The new instruction asks for "as many findings as the topic
  warrants — typically 5-15", with each `summary` field expected to be 80+
  words with concrete evidence. Debate-turn prompts likewise replaced
  "Be concise" with a 150-300 word target. This addresses persistent reports
  that Arena output was too thin for non-trivial topics.
- IterativeArena critics can now use web search via the `enableWebSearch`
  config flag. When enabled (and a SERPER_API_KEY / TAVILY_API_KEY /
  SEARXNG_URL is configured), each critic runs a tool-use loop and may call
  `web_search` / `web_fetch` up to `maxArgueToolRounds` times before
  emitting critiques. New `Critique.evidence` field carries the URLs they
  consulted. New `fabrication` value in `CritiqueCategory`. Format prompts
  (draft / merge / revise / argue, both `code` and `document`) now ban
  invented numbers, citations, and URLs; unknowable specifics must be
  marked `[需调研]` / `[TBD: ...]`.

### Fixed

- IterativeArena: `extractTag` now tolerates LLM responses where the
  closing `</v1_content>` / `</v_next_content>` marker is missing (e.g. due
  to max_tokens truncation). Previously the parser fell back to "use the
  whole response as content", which left literal `<v1_content>` text at the
  start of v1.md.
- IterativeArena: tournament draft / merge / single-author v1 / revise all
  now request `maxTokens: 32000`. The previous 8k default truncated
  long-form drafts mid-sentence and broke downstream parsing.
- IterativeArena: convergence no longer treats "zero critiques" as
  "all_minor_or_praise". Zero is almost always a parsing or timeout
  failure on the critic side, not a sign the draft is done. The loop now
  continues to the next round (and naturally stops at `maxRounds`).
  Convergence also requires at least 3 critiques before declaring success
  on the "no blockers / no majors" branch.
