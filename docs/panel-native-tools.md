# Native Panel tools (API 14)

A Panel ships standalone Node programs in its installation package. The Host
validates permissions, files, executable approvals and lifetimes. It never
imports a Panel's JavaScript into the Host process. Model installers, providers,
media formats, project schemas, templates and workflow decisions remain in the
Panel package.

## Model observations

All reviewed native entries may report inference over the Host-owned FD 3 channel
when `CODESHELL_MODEL_TRACE_FD=3` is present. Use the shared Panel SDK helper at the
actual execution boundary, after cache checks. It keeps normal stdout/stderr and
standalone CLI behavior intact. Start reports the actual model inputs; finish
reports textual/structured results or binary-result metadata. The Host supplies
the installed app/revision, workspace, task, record ID, timestamp and storage.
See [local observability](model-observability.md) for defaults and coverage.

The browser bridge advertises write-only `modelTraces.start` and
`modelTraces.finish`. Start accepts `{provider,model,purpose?,input,stream?}` and
returns an opaque `{id,recorded}`. Finish accepts `{id,status,output?,error?,usage?}`.
Input has `{systemPrompt?,messages?,tools?,parameters?}`; output has optional
`text`, `thinking`, `toolCalls`, `stopReason` and structured `data`. Report
`inputState/outputState: "truncated"` when a local bound removed content.
Each observation is limited to 256 KiB, with 64 active calls per owner and 240
events per minute. These methods grant no history, credential or policy access.
Discover methods from capabilities; older Hosts can run the model operation
without recording. Model/provider and retry policy remain Panel-owned.

## Browser Wasm assets

An installed Panel may include `.wasm` files under its browser asset tree. They
are reviewed and hashed with the rest of the package, served as `application/wasm`,
and retain the existing package size, path and revision checks. Discover support
through `context.capabilities.packageAssets.wasm`; older Hosts do not advertise it.

Browser loaders may fetch from their own package asset scope. Desktop limits this
to the guest's `cspanel:` origin, and Web limits it to the current grant's asset
URL prefix. External network destinations remain blocked. CSP permits
`wasm-unsafe-eval`, while JavaScript `unsafe-eval`, arbitrary blob scripts and Node
access remain disabled. Wasm does not grant native process or workspace access.
Choose graceful browser-rendering fallback when Wasm or WebGL is unavailable.

## Reviewed entries

The optional manifest field `nativeEntries` maps up to 16 names to
`{entry: "app/tools/<name>.mjs", sha256: "<64 lowercase hex>"}`. Declaring entries
requires `process`. Installation checks each declared file's digest; the same
review token covers the manifest and all package bytes. The process service
checks the installed revision, file identity and hash again at launch.

`process.resolveEntry({name, executableHandle})` returns an opaque entry handle.
Pass it to `process.spawn` with the approved executable and working-directory
handles. The Host inserts the reviewed script path. A Guest does not need to
copy script source into its data directory or discover the installation path.

## Resources

`resources` requires `context.workspace` and a trusted project. It provides
`resources.list`, `get`, `read`, `upload.begin/write/get/finish/cancel`,
`materialize` and `capture`. Binary resources include documents, fonts, CSV,
images and audio/video; format interpretation belongs to the Panel.

- `list({offset?,limit?})` returns `{assets,total}`; `get({id})` returns `{asset}`.
- `read({assetId,offset,length})` returns bounded Base64 bytes and `eof`.
- `materialize({assetId,directoryHandle,path})` copies an authorized immutable
  resource into a relative tool-input path. Same-volume managed assets prefer a
  private copy-on-write clone (macOS system `cp -c`, Linux reflink), followed by
  one full destination hash check before atomic publication. Unsupported filesystems,
  cross-volume targets and cross-mount hard-link failures use the existing checked
  streaming copy. Tool edits never modify the library inode; grants, cancellation,
  no-overwrite rules and the returned resource shape are unchanged.
- `capture({directoryHandle,path,name?,mimeType?,expectedBytes?,expectedSha256?})`
  validates a complete tool output and atomically returns `{asset}`.
- Web-only `open({assetId})` asks the authenticated workbench to preview a resource
  and offer a browser download. Discover it through `availableMethods`; the
  opaque Panel receives only `{opened:true}`, never an authenticated file URL.
  The parent renders supported video/audio/raster images and provides download
  only for other types, including HTML/SVG. Browser codec support still applies.
  URLs retain the original project and exact page grant, support GET/HEAD/ranges,
  and are reauthorized before and during streaming. Closing the Panel or revoking
  its login invalidates these URLs even if another page still has resource access.

Materialization and capture also require `process`. Directory grants retain
filesystem identity; each path component, source identity, digest and scope is
checked. Existing `asset-<sha256>` IDs, resource scopes and storage paths remain
compatible. Desktop stores resources and tasks under the stable bound project;
a worktree's current directory is checked for trust and used for relative source
selection, without creating a separate resource store. A different bound project
or Panel app cannot read those resources. The preview endpoint limits active-content rendering independently
of the Panel's MIME declaration. Process approval is not an OS sandbox.

## Lifetimes and results

Ordinary `process.spawn` still belongs to a Guest. Closing it terminates its
processes. `process.get({processId,afterSequence?,limit?})` returns running,
stopping or exited state, ordered retained events and the terminal receipt.
Cancellation requests termination; only the exit receipt confirms completion.
Receipts have advertised retention and capacity limits. `stdin: "pipe"` enables
bounded `process.write` and `process.end`; stdin is ignored by default.

Desktop also provides opt-in `tasks.start/list/get/find/cancel/retry`, independent of
Guest lifetime. Start with `{entry,input,recovery,requestKey?}`. The entry is an
installed name, not a path or source string. Input is a generic tool envelope:

```json
{
  "request": { "action": "the-panel-operation" },
  "resources": [{ "assetId": "asset-<digest>", "path": "inputs/source.bin" }],
  "directoryArguments": [
    { "argumentName": "--job-dir", "directory": "job" },
    { "argumentName": "--runtime-dir", "directory": "app-data", "path": "runtime" }
  ]
}
```

The Host freezes input resources before admitting the task, starts the reviewed
entry as a child process, and writes request JSON to stdin with Host-bound
`jobId` and `scopeKey`. Directory arguments are sealed launch arguments. Tools
write NDJSON `progress`, `result` or `error` messages. Progress content and
fractions come from the tool. A result's optional `artifacts` inventory names
relative files and their sizes/digests; the Host captures them before publishing
the successful receipt, adding each captured `asset` to its inventory entry.

### Reading originals in place

Copying a multi-gigabyte external reference into every job is slow and doubles
disk use. A Panel that declares `resources.directRead` (which requires
`resources` and `process`) may mark a resource `"access": "read"` and name a
launch argument for the Host's sealed manifest:

```json
{
  "request": { "action": "the-panel-operation" },
  "resources": [{ "assetId": "external-<digest>", "path": "source", "access": "read" }],
  "originalsArgument": "--originals"
}
```

The tool receives `--originals <file>`, an owner-only JSON file
`{"originals":{"source":{"path":"/absolute/original","bytes":123}}}`. For a
read resource `path` is only a key: nothing is written into the job directory.

The grant is deliberately narrow:

- Only `external-` references qualify: files the user selected through the
  Host. Library `asset-` resources are Host custody and are always copied.
- Only the reviewed tool process sees the manifest; the Guest and the persisted
  job input never contain the path. The manifest is removed when the run ends, or
  at the next Host start if the Host was killed.
- There are no links, so a Guest-chosen name cannot redirect a tool's writes
  onto the user's file. The tool opens an original only on purpose, and must
  treat it as read-only.
- Admission verifies availability. Each launch, including a retry, re-verifies
  the original's identity: `INPUT_MISSING` (retryable, e.g. a disconnected
  drive) or `INPUT_CHANGED` (not retryable) fails the job before the tool starts.
- The sealed argument is validated again after process approval and every second
  while running. Forgetting a reference or relinking it away from the sealed
  original stops the current process; an explicit retry obtains a new manifest.
- After the tool exits the Host verifies the original again and fails the job
  with `INPUT_CHANGED` if it changed. Process approval is not an OS sandbox:
  this reports a tool that wrote to its original, it cannot prevent it.

`capabilities.tasks.directRead` is `true` only for Panels holding the grant.

Jobs bind app, workspace, installation revision and entry hash. New Desktop and
Hub jobs also persist Host-selected `package: {version, packageDigest}`; the
request cannot choose or replace this identity. Package selection is inspected
before input preparation, checked again before admission, and verified before
execution and explicit retry. An equal version label with a different digest is
not the same package. Missing or changed packages reject retry without rewriting
the original record; restoring the original authorized package permits retry.
This does not bypass revision, entry, project binding or permission checks.

Legacy records without package identity remain readable and are returned as
`readOnly` by package-aware Hosts. Their original package cannot be inferred;
create a new explicitly reviewed request after checking the inputs. Standalone
embedders may omit the package resolver for legacy unversioned jobs, but they
cannot execute or retry an identity-bearing record without verification.

Guest closure
allows them to continue; uninstall/update/revocation stops execution. Host
shutdown waits for native exit and records interruption. `recovery: "retry"`
permits explicit retries after interruption; it never blindly resumes or repeats
an external operation. Old-revision history is readable but cannot execute as
the new version. Retry compatibility decisions belong to the Panel.

`tasks.list({offset?,limit?})` returns recent summaries (maximum 50 per page),
while `tasks.get({id})` returns input and result. `tasks.changed` delivers a
summary with a monotonically increasing sequence; readers reconcile with get.
Bounded retention evicts old terminal task directories, so permanent outputs
must be captured into resource custody.

## Existing connections

With `credentials.connections`, `credentials.connections.list` returns public
configured connection metadata, model parameters and credential readiness.
No API key is returned. `authorizeProcess` seals only explicitly selected
connections to an approved executable. Tools can request the equivalent task
handoff through `connectionIds` and `connectionArgument` in the input envelope.
Keys are neither stored in task JSON nor sent to the Guest. A Panel interprets
its provider-specific model parameters and constructs its own requests.
The Host removes the sealed file when the program is done with it; if the Host
is killed first, the next one removes it when it starts.

## Background Cookie custody (unpublished)

The generic executor accepts an optional `cookieArgument` envelope containing
`credentialId`, `url`, `revision`, and `argumentName`. It rejects this input unless
the Host explicitly configures a Cookie custody adapter. Desktop, paired Desktop
Web and standalone Hub expose `credentials.cookies.listForTask({url})` and
`capabilities.tasks.cookieCredentials` when the installed app has `process`,
`resources` and `credentials.cookies`. Legacy Desktop Cookie process calls remain supported.
The new list returns `{accounts:[{id,label,domain,revision}]}`. Use the selected
account's ID and revision in the task envelope; never pass a Cookie value or path.
Desktop uses its existing Host vault, paired Web shares the Desktop's frozen
execution revision, and Hub reads only the current project's saved credentials.

`PanelTaskCookieService` supplies safe account metadata, keyed credential versions,
current-authorization checks, and private Netscape Cookie files. Its vault adapter
and authorization callback are Host-owned. A revision is scoped to the app,
project, package and saved account contents, using a private Host key; it is not
an authorization token or proof of user consent. `PanelTaskCookieHost` persists
the key privately under exclusive Host ownership. Desktop dialogs and authenticated
Web confirmations name the selected account, target site and reviewed tool at
start and retry, with authorization rechecked after the decision. Web also shows
the input the Panel passes to the tool. A changed or
removed account requires a new selection rather than silently adopting its new
contents. Files contain only valid, unexpired cookies beneath the saved account
domain; unrelated cookies from an all-sites browser capture are omitted.

Task JSON contains the selection only. The executor creates the temporary file
outside task/resource directories at launch, passes its path through a sealed
native argument, and rechecks authorization before launch, during execution and
before accepting the result. Cleanup is awaited after native exit on success,
failure, cancellation or revocation. Host shutdown stops native tasks before closing
the Cookie host. A new exclusive owner removes abandoned managed leases after a
crash; it does not remove a live Host's files or regenerate a corrupted key.
The key survives restart so unchanged account selections remain valid for explicit
retry. After a Host crash, the next Host ends a task's program and what that program
had started, also when the program itself is already gone, before the task can run
again. While something may still run and the Host cannot tell that it belongs to the
task, the task reports `PROCESS_UNCONFIRMED` with the process IDs in question and
refuses to be retried. A program that a tool puts into a process group of its own is
not found. On Windows the system ends a tool and the programs it started together with
the Host; what those programs had started may go on unnoticed.
Download's development package now uses these background handoffs; complete
four-environment business acceptance remains separate. Reviewed tools must not copy
credentials into progress, output or artifacts; this custody mechanism does not
sandbox their code. Web login capture/browser restoration remain unavailable;
the new Web method selects previously saved accounts only.

For short account-authenticated processes, discover both
`credentials.cookies.authorizeProcess` and `capabilities.process.cookieCredentials`.
Pass `{credentialId,url,revision,executableHandle}` using the selected list revision.
Desktop and Web ask for account consent, then return only
`{authorized:true,fileArgumentHandle,count}`. Pass the handle to `process.spawn`;
the Host fixes the private argument to `--cookies` and binds it to that executable
and guest. Desktop and Web use the installed Panel's declared `process` permission
and authorized project binding as execution consent, without another executable
confirmation. Account, directory, background-task and AI confirmations remain
separate. Paired Web uses the Desktop custody adapter and key rather than creating
another vault.

The process service rechecks Host-owned input validation after execution approval,
while running, and before recording a successful exit. Changed account contents or
revoked access invalidate the grant and stop a running program. Closing the guest
revokes its temporary grants and cleans their leases. A successful short process
may reuse the same grant within that guest, but a new account revision requires
fresh authorization. This does not occupy the background task queue. A legacy
Desktop call without `revision` retains its original authorization behavior;
clients must not infer version checks from method availability alone.

`packages/desktop/scripts/e2e-download-background.mjs <download-panel> --cookies --paired`
additionally drives the built mobile workbench in a 390px Chromium browser through
the real Desktop pairing URL. It recovers Desktop task IDs, uses a saved fixture
account for metadata and a new native download, closes/reopens the browser, then
saves the result through the authenticated file listing and compares its bytes.
Build Desktop main and mobile assets first. The fixture uses a local HTTPS media
server and isolated credentials; this is not physical-phone or real-provider acceptance.

## Discovery and transport

Desktop and Web contexts advertise `availableMethods`, `capabilities` and
`limitations`. Method availability reflects the host and current permissions;
model readiness is reported by the Panel tool. Clients should inspect these
fields instead of assuming all methods from an API version.

`capabilities.bridge` contains call/payload/result/rate budgets;
`capabilities.process`, `resources`, and `tasks` advertise their respective stdin,
event/receipt, transfer, and background-task limits. Clients use the returned
values rather than hardcoding Desktop or Web defaults. Optional
`callResult` returns `{ok:true,value}` or `{ok:false,error:{code,message,retryAfterMs?}}`
without losing structured errors across Electron isolation. `retryAfterMs` is an optional retry hint, not a successful result. Existing `call`
continues to throw for compatibility. Admission queues and task/event decoding
belong in the shared Panel SDK.

Web supports native entry grants, process receipts/stdin, resources, native
background tool tasks and selected connection handoff. Paired Web shares the
Desktop task coordinator. Generic `resources.open` provides browser preview;
the legacy Desktop media picker, preview and document bridge are not advertised on Web. The full Video Studio
workflow currently requires Desktop; unsupported features must be explained
before starting work.

Web also advertises `resources.preview({assetId})` for inline media. It returns
`{asset, url}` without opening a workbench preview. The URL belongs to the current
opaque Panel asset grant and keeps the public project-proxy prefix. Use it with
an image/audio/video element and `crossOrigin = "anonymous"` before setting `src`
when pixels or Web Audio are needed; general `fetch` remains blocked by the frame
CSP. It streams with Range/HEAD support rather than materializing a large Blob.

The URL is a bearer capability for that Panel's project scope. Do not persist or
share it; obtain another after reopening the Panel. Closing or expiring the grant,
revoking its login, or changing Panel authorization stops access, including active
readers. Only raster image, audio, video and font MIME types are served; HTML, SVG,
scripts and arbitrary documents cannot enter the reviewed asset script origin.
Responses prevent MIME sniffing and active-document execution. This method needs
the existing `resources` permission and is optional; Desktop retains its current
media URL contract. Run `bun scripts/smoke-panel-inline-resources.mjs` after the
server build to verify actual opaque-origin image drawing, WAV seeking, proxy
prefix routing, blocked fetch access and session revocation in Chromium.

Web advertises `resources.recordAudio({maxDurationSeconds?, maxBytes?})` with the
existing `resources` permission. It opens the trusted workbench's recording chooser;
it never gives microphone access to the Panel iframe. The user must click Start,
grant browser/device permission, stop/review the recording, then explicitly save
to the current project. Defaults are 300 seconds and 16 MiB, with hard limits of
600 seconds and 25 MiB. Device capture needs HTTPS (or a trusted localhost origin)
and MediaRecorder support. This uses the browser device, not the server's microphone.

The result is `{asset}` from the normal project resource upload, or
`{cancelled:true}`. The caller must discover this method rather than infer it from
an API version. Desktop retains its existing capture APIs. The chooser holds the
original grant/project throughout capture and saving; closing the Panel or revoking
its grant stops the tracks. Recordings remain in this page until saved or discarded;
the user can download a local backup. A failed upload retains the recording and
explicit Save retries query the same upload before resuming. A lost final receipt
uses idempotent finish, not another recording/upload. Partial uploads retain the
resource service's existing expiry policy. The chooser times out after 25 minutes;
the bridge advertises a 30-minute method timeout.

Transcription, voice engines, model choice and domain policies stay in Panel packages.
`bun scripts/smoke-panel-audio-capture.mjs` exercises the production workbench and
real resource service with Chromium's synthetic microphone and real WebM encoding,
lost write/finalize replies, exact downloaded bytes and authorization revocation.
This does not constitute physical-device or transcription-model acceptance.

Web also offers the optional `resources.recordVideo.capabilities` and
`resources.recordVideo` trusted chooser for camera/screen capture. It uses the
same resources permission, original project/grant and explicit start/preview/save
boundary. Camera and screen are discovered separately; successful receipts include
the actual captured audio flags. See [browser capture](panel-browser-capture.md)
for the full contract, limits, platform support and recovery evidence.

Web Panel frames permit browser downloads of generated files, such as a JSON
backup, using Blob URLs and download anchors. Both the iframe and asset response
CSP permit `allow-downloads`; the frame retains an opaque origin and cannot access
the workbench document, browser storage, or fetch the network. Exporting existing
server resources still uses the authorized Host resource interfaces. Panels must
use Host storage for durable drafts when browser storage is unavailable.

Both Web sandbox layers also permit `allow-forms` so local forms can validate,
fire `submit` events and close `<dialog>` elements with `method="dialog"`.
The enforcing HTTP CSP retains `form-action 'none'`: native GET/POST submissions,
including `form.submit()` calls, cannot navigate or send form data to a server.
This does not grant same-origin access, popups or top-level navigation. A submit
handler still needs `preventDefault()` when it performs a local application action.

The workbench page itself carries `frame-src 'self' blob: data:` from every Host
that serves it, because a framed page's own CSP does not cover where its frame
goes next. A Web Panel can reload, use hash routes and offer Blob/data exports,
but links, redirects, scripts and forms cannot take its frame to another address.
The workbench says so and offers Reload. Open web pages with `external.open`.

## Validation and release status

The API 14 implementation is complete in the published 0.9.11 release. Local
resource, process/task, isolation, and Desktop bridge checks pass. Package-release
smoke checks cover 10 tarballs, 47 typed entry points and 45 runtime entry points.
The Video Studio 0.5.0 package has also run a real reviewed-entry chain through
import, inspection, preprocessing, three-second audio extraction and verified
capture, including persisted results and cross-project denial. Those runtime
checks missed its complete manifest's installation constraints; use Panel 0.5.1,
which also passes the published 0.9.11 installer's discovery and package preflight.
The correction, compatible releases and remote CI are recorded in the
[release acceptance matrix](todo/panel-plugin-runtime-implementation.md).

### Desktop / paired Web task ownership

Desktop composes `createSharedPanelToolHost` into its paired Web facade. The
Electron bridge is the sole owner of `panel-tool-jobs`; Web handlers never open
that store themselves and cannot shut down the coordinator. The Host binds the
reviewed installed package and canonical project to a frozen native revision;
HTTP callers cannot choose that scope or substitute their Web catalog revision.
Both interfaces use the same IDs, request-key deduplication and resources.

`capabilities.tasks` reports `ownership`, `executionRevision`,
`sharedAcrossDevices`, `continuesAfterDisconnect` and `continuesAfterLogout`.
For Desktop and its paired Web interface ownership is `project`: after admission,
closing the page, logout, device revocation, remote-server stop or HTTP-handler
eviction detaches the viewer without cancelling the project task. Logout aborts
pending input preparation; a request whose reply was lost may already have been
admitted, so reconnect and inspect task snapshots first. Any explicit resubmission
must retain the same request key and input to deduplicate. Explicit task
cancellation, project/app authorization revocation and Desktop shutdown keep their
respective cancellation/interruption semantics. Standalone Hub and Docker project
runtimes now also report project ownership: admitted native jobs survive login
revocation and publish summaries to all authorized pages of the same project and
Panel revision. Logout still aborts pending approvals/input preparation and removes
the revoked viewer's file/process grants. Stopping the Hub or project runtime
interrupts its coordinator; a new login does not automatically replay unfinished
jobs. Older Hosts may retain session ownership, so probe the advertised capabilities.

Shared events contain summaries only, check both native and viewer authorization,
and detach with the Panel grant. Reconnect via `tasks.list/get`, then follow
`tasks.changed` and its task `sequence`. A transport cache eviction must not own
the process lifetime. Binding changes invalidate only the affected project's Web
handlers; package replacement/removal still invalidates all affected projects.

Video Studio's read-only status and voice probes do not create permanent Panel
intent or recipe records. The cloud candidate checks the status task's successful
FFmpeg receipt and a real editor render's request and output receipt through
`tasks.get`; after project restart the same task IDs, inputs and results must
remain available. Recorded, imported and rendered resources are separately
checked against their exact bytes and scoped playback grants.

Existing per-workspace `panel-web-tool-jobs` stores are not deleted or moved. On
first access their unfinished records become interrupted and their records appear
with `readOnly: true` and `historySource: "desktop-web-legacy"`. They cannot be
retried/cancelled through the new coordinator; start a reviewed new request.
No browser-side queue migration or project-specific package pinning is implied.

Run `bun run --cwd packages/desktop test:e2e:shared-panel-tasks` after building
Server and Desktop. It launches real Electron with a temporary canonical profile,
a synthetic reviewed Node entry and an isolated paired device, checks native
progress, bidirectional task identity/cancellation, duplicate submission, logout,
remote shutdown and result recovery, then closes its processes and deletes the
fixture. It does not replace physical-phone or Panel business-flow acceptance.

### Shared directory bookmarks (Desktop main projects)

Desktop and its paired Web facade now use `desktopPanelDirectoryBookmarks` with
the existing private Desktop bookmark file. Reselecting the same directory keeps
its scope-bound ID. Legacy Web IDs import only after matching app/project and
unchanged directory identity; existing aliases remain valid and the old file is
preserved. Replacement directories and symbolic links require a new selection.

A Desktop-supplied `PanelDirectoryAuthorizer` independently checks current
installation, process permission, binding and trust of both project and actual
workspace before the Web facade restores a chosen Desktop directory. Trust
revocation invalidates the existing process grant. Standalone Hub uses a parent-owned directory picker for existing directories
inside the server project, including nested subdirectories. The picker sends
opaque directory tokens; the Host rechecks identity and containment before
granting access. Downloads is an initial selection when available, not the only
allowed subdirectory. No client-supplied path grants access. Background directory delivery is described below.

The current shared flow covers main project roots. Legacy Desktop bookmarks use
actual cwd, whereas Web uses bindingCwd; worktree/main-project scope migration is
still pending. Do not rewrite those identities or widen old grants implicitly.

### Background tasks using saved directory grants

When `capabilities.tasks.directoryBookmarks` is true, a tool envelope may include
`{ "argumentName": "--output-dir", "directory": "bookmark", "bookmark": "<saved-id>" }`
in `directoryArguments`. Obtain the opaque bookmark from `filesystem.pickDirectory`
or the supported `filesystem.getKnownDirectory({name:"project"})` /
`filesystem.getKnownDirectory({name:"downloads"})`; never provide
an absolute path in the envelope. The Host resolves the saved grant in the exact
app/project scope during preparation, launch, running authorization checks and
result acceptance. Unsupported Hosts reject this argument. Directory replacement,
trust loss and wrong-project access invalidate it. The reviewed native entry gets
a sealed argv directory, while the task input persists only its bookmark.

This grants directory access to a reviewed program; it does not implement a
business-specific file transaction. The Download entry verifies artifact hashes,
publishes each output without replacing existing files, reuses byte-identical
outputs on explicit retry, and reports relative published names. A failed later
file may leave earlier verified outputs in place. A task can also be interrupted
after writing a file but before recording success, so its retry must reconcile
existing files. The Host still captures task-directory artifacts as resources.

### Durable queue scheduling

Hosts advertising `capabilities.tasks.queueControl` expose `tasks.queue.get({})`
and `tasks.queue.set({expectedRevision, paused, maxConcurrent})`. The queue belongs
to the current app/project/execution revision. Clients cannot supply another scope.
`get` returns `{revision, paused, maxConcurrent}`; `set` returns
`{saved, queue}`. A stale revision returns `saved:false` with the current state;
the client must reload and show the conflict, never silently overwrite it. After
an uncertain response, query the state rather than retrying the mutation blindly.
Paired Web and Desktop resolve to the same owning coordinator.

Paused queues retain admitted jobs but do not start another executor. Already
running work continues; explicit per-task cancellation remains separate. Changing
concurrency likewise affects future starts and never kills running work. Scope
concurrency cannot exceed the advertised Host limit (currently two across the
coordinator). A paused scope does not hold up another authorized scope.

Up to 128 unfinished/preparing jobs may be admitted per scope, covering the
Download Panel's 100-item queue; each start and explicit retry enforces the same
limit. The queue catalog is bounded to 512 scopes and 4 MiB and saved atomically.
Queue state persists on Host restart. Unfinished jobs still become interrupted
and require explicit retry, even when the saved queue is unpaused. A corrupt
queue catalog fails initialization instead of silently losing a user's pause.
Clients read queue state on reconnect and before edits; queue configuration does
not currently emit its own event, so refresh it while presenting live controls.
Web queue mutations use the owner confirmation gate, which shows the requested
values, and recheck authorization.

This is shared Host infrastructure. Download UI submission, reconciliation of
saved drafts with task IDs, Cookie grants, and its per-item pause behavior still
need to be connected before declaring the download workflow page-independent.

### Recovering an uncertain task submission

`tasks.find({requestKey})` returns the accepted job for the current app/project/
execution revision, or null. It never starts work and cannot find another scope's
request. Like `tasks.get`, it can include bounded inputs/results. A null result
can also mean input preparation has not committed yet; it is not permission to
blindly resubmit. Persist the correlation key before calling start, query after
an uncertain reply and on reconnect, and require explicit recovery when no
accepted record is found. Duplicate explicit submissions still use the existing
request-key/digest gate. Native task records remain the execution authority when
saving a separate Panel UI document fails.

Cloud directory bookmarks live in `panel-directories/bookmarks.json` beneath the
Host data directory. Its directory mutex stays inside the same writable volume,
so a Docker runtime does not need to create `/data.lock` on its read-only root.
Existing `panel-web-directory-bookmarks.json` IDs migrate on successful restore,
after the same app/project and directory identity checks. Desktop keeps its
existing shared store and mutex layout.

### Retained package identity (project binding integration pending)

Core installation now returns `packageDigest` and retains reviewed payloads below
`~/.code-shell/panel-apps/.versions/<appId>/<packageDigest>`. The digest uses a
versioned hash of file paths, byte lengths and contents, excluding the Host's
`.cs-panel-app-meta.json` provenance/timestamps. Manifest permissions, native
entry declarations and hashes, UI assets and declared Skills are included.
The existing `<appId>` catalog directory remains compatible with current Hosts.

`retainInstalledPanelApp(id, expectedPackageDigest)` materializes an existing
legacy catalog package after checking its current content. `resolvePanelAppPackage`
resolves one retained address, revalidates the full bounded package and provenance
shape, and rejects missing, modified or linked payloads. It never falls back to
the latest catalog version. These filesystem APIs do not authorize a project or
a guest to run the package; Host project binding and permission checks still apply.

Updates preserve valid old payloads before replacing the catalog path. Same
payload reinstalls reuse the retained directory without replacing its metadata;
different bytes with the same manifest version have different package addresses.
Snapshot copies are staged before the existing final Host commit guard; a rejected
guard leaves no published new installation. Removal of the current catalog does
not delete retained snapshots. There is deliberately no automatic history pruning
until project/task reference tracking is connected; backups must retain the full
Panel Apps directory.

Hub management and runtime select these project packages together. Desktop now
selects package variants per binding project, and its paired Web composition uses
the same selection with the native coordinator. Unpinned bindings follow the
installed catalog; binding migration does not capture a legacy package baseline.

Core project package selection now reads the project-only `panelAppPins` record:

```json
{
  "panelAppBindings": ["example-panel"],
  "panelAppPins": {
    "example-panel": {
      "version": "1.0.0",
      "packageDigest": "<64 lowercase hex characters>",
      "pinnedAt": "2026-11-12T08:00:00.000Z"
    }
  }
}
```

This is the Host integration contract, not a finished settings UI. A pin contains
no path and grants no binding or permission. The generic remote configuration
writer cannot change `panelAppPins`; trusted Host binding/update code must perform
its own review, active-task checks and conditional project mutation. User-layer
pins are not inherited. A pin is effective only when its `pinnedAt` is strictly
later than the installed catalog's `lastUpdated`. An install or update supersedes
earlier pins, including ties and pins without a timestamp; the old settings record
may remain, but selection follows the installed package. Projects without a pin
also follow that package. While the catalog is mid-swap and its timestamp is
unavailable, a timed pin continues selecting its retained bytes.

For an effective pin, `listProjectPanelApps(bindingProjectPath)` selects a retained
package independently of the mutable catalog directory while retaining global registry membership as a
discovery requirement. Removing a global registration still removes availability.
Missing or mismatched bytes for an effective pin fail, never select latest.
`projectPanelAppPackagePins`
uses a strict, bounded raw project-layer read so corrupt JSON, invalid pins and
linked settings cannot be mistaken for an absent pin. The new optional strict
mode on `SettingsManager.getRawForScope` preserves the existing default reader.

Core Skill discovery uses the same payload hash format and limits as package
retention, validates the retained manifest/provenance, and reads declared Skills
from the selected version. Main-project pins apply to worktrees. Pin changes are
part of the Skill cache key; normal explicit Skill cache invalidation still
applies to disk-content changes. Invalid pins never substitute catalog Skills,
even in the administrative include-disabled view. Other Skill sources keep their
existing behavior.

Hub `createPanelHttp` enables project package selection for both management and
runtime. Binding authority stays separate from package selection; unbinding
removes this project's pin. Update reviews check both the
selected project revision and the separate mutable catalog state, before and
inside the install commit guard. After installing bytes, a project-state check
under the settings lock prevents a concurrent device's binding change from being
overwritten. Installing a new catalog package supersedes earlier effective pins
for all projects sharing that catalog, even if their stored pin records remain.

The selected package supplies the HTML, native entries and background tool
resolution. Runtime checks the package digest against its management snapshot;
a concurrent version change cannot pair old permissions with new program bytes.
Catalog changes invalidate the affected revisions and open page grants. A later
reviewed restore selects retained bytes for one project until the next catalog
install or update. Independent cloud containers have separate catalogs, so an
install in one runtime does not update the other runtime's projects. The candidate
smoke verifies catalog following, old-grant rejection, reviewed rollback and
selection, storage preservation, the other runtime's isolation and restart recovery.
Missing or corrupt
retained bytes refuse access rather than falling back to the latest catalog.

`projectPackages` is a Host composition option, not a guest request parameter.
Current paired Desktop enables it explicitly. Existing unpinned bindings are not
given an implicit baseline pin: they use the installed package. Native
binding/update writes share the conditional project writer. Existing global uninstall
semantics remain: removing the registry entry revokes all projects even though
retained package files are preserved.

Project package history is available through authenticated `POST /:id/versions`
with `expectedRevision`; snapshots advertise `canRestorePackages` when enabled.
`POST /:id/restore-preview` accepts that revision and a retained `packageDigest`.
The resulting owner-bound expiring review describes the current and target
versions, permissions, added permissions and compatibility. `POST /restore`
accepts only its review token. Desktop uses the same service through native IPC.
The Host validates retained bytes again and conditionally changes only this
project's pin under the execution barrier. It neither installs a new global
catalog version nor overwrites project data. Unsupported or damaged packages
cannot be selected. History from the restored original package retains its
identity and must still satisfy ordinary retry rules.

Desktop's project binding rows and Web management expose this review flow.
Restoring program bytes is not a document rollback: data migrations, backups,
repair of projects whose selected package/configuration is already unavailable,
and full deployment rollback remain separate unfinished work.

Desktop descriptors may contain `projectPaths`, `packageDigest` and `packagePinned`.
Several descriptors can share a stable `panel-app:<id>` while having different
asset host IDs and revisions. The renderer groups them under one persisted dock
key and resolves the page, title, icon and Agent tools against the requesting
project. Ambiguous variants fail closed. Worktree aliases still resolve to the
Host's main binding project.

Protocol resources are replaced per project, so refreshing one window cannot
remove another project's retained version. Preparation and partition attachment
require the selected project scope. Every prepared asset read and bridge call
checks current pin selection; changing A's pin revokes its old guest even if B
still holds the same package. Invalid project settings refuse that project's
resources without substituting the catalog version.

The native inspection cache includes selected path and pin identity in addition
to package/registry filesystem identities. It rechecks selection after asynchronous
inspection and cache validation, including same-path version mismatches. Native
tasks, paired Web task binding, directory authorization and Cookie task access
share this project-aware inspection. Paired management changes notify the native
registry; updates invalidate other projects only if they follow the mutable
catalog (or their pin cannot be read safely). Global removal still revokes every
project and native guest.

`node packages/desktop/scripts/e2e-shared-panel-tasks.mjs --project-pins` runs the
actual production Electron guest and paired HTTP facade with project v1 retained
while the global catalog contains distinct v2 HTML/program bytes. It verifies the
v1 program result, shared tasks/queue/accounts, consent, logout and device
revocation behavior, and native refresh notification after a phone binding
change. This uses fixture programs/accounts, not a physical phone or provider.

## Desktop background services (candidate contract 1)

Desktop implements `services.get`, `setDesired`, `configure`, `attach`, `detach`,
`read`, and `control`, advertised explicitly by `availableMethods` and
`capabilities.services.version === 1`. Web/Hub and Windows do not advertise this
capability. The strict `backgroundServices` manifest declaration references a
reviewed `nativeEntries` entry and requires `background.services`, `process`, and
`context.workspace`. Installation review displays the additional permission.
Services execute the package currently selected in the canonical project;
configuration, subscriptions, work directories and snapshots are isolated by
app, project and service name. No global HOME package search is performed.
Mutations and `attach` require the guest's reviewed revision to equal the selected
installed revision. A stale guest may still `get`/`read` snapshots of its authorized
app/project/service; it cannot configure or attach to the replacement revision.
`detach` can release only an attachment owned by the requesting guest.

`desired: "always"` survives closing all guests while Desktop is running.
`on-demand` follows attached guests and the declared idle grace; `off` commits a
stop tombstone. Guest close only detaches, and service custody never consumes a
webview process quota or the two durable tool-job slots. Background services have
a separate four-process/two-per-app/one-per-project-and-app budget. Package
mutation validates the selected revision, then drains service gate holders before
replacement, unbinding or removal. After the gate settles the selected revision
is re-authorized, including rollback after a failed mutation. Shutdown retains
desired state, revokes publication before termination, drains services in parallel,
and preserves paused/revoked/failed states without executors.

Each service has one bounded authoritative `panel.background-service/1` record
containing controls, generations, configuration and channel snapshots. Commit
order is temporary-file write, file fsync, rename, directory fsync, then receipt
and event. This promises Host-process crash consistency, not sudden power-loss
persistence: Darwin `fsync` is not `F_FULLFSYNC`. Generation is committed before
spawning; stop and channel updates use the same record. Read/write format sets
are explicit. An uncertain write immediately stops owned executors without waiting
for another commit and quarantines further writes. The retained exclusive owner
validates every durable record before recovery; attempted control intent is
recommitted before resuming. No replacement runs while previous exit is unknown.
`get` and `read` never create records. Up to 128 full records and 4096 retained scope
records are allowed: cold, off scopes compact obsolete snapshots to a new null
sequence while retaining incarnation, generations, configuration and receipts.
An explicit capacity error at the retained bound never deletes tombstones or
reuses counters. Uninstall clears sensitive payloads while advancing counters.

A process-lifetime directory lock elects one coordinator across Host processes on
one machine. Desktop's private service root is local to that machine; sharing or
copying it between machines is unsupported. The immutable owner token, its staging
directory and the installed lock's parent directory are fsynced before availability.
Empty, damaged or unverifiable tokens remain in place with a diagnostic, and
initialization retries after 5 seconds with exponential backoff capped at 60 seconds.
It never drops supervision of an already started worker to retry initialization.
The token is reclaimed only after verified local death or a different verified OS
process identity, never by age or heartbeat. Linux uses boot ID and start
ticks; Darwin uses boot-session UUID plus libproc unique process ID/exec version,
read with the system JXA C-function bridge. Unlike `ps lstart`, the kernel ID
distinguishes PID reuse in the same second. A matching boot tolerates a hostname
change. A different boot proves the old group dead only when the persisted hashed
machine identity also matches, before probing a possibly reused PGID. Foreign
machine identities and unavailable inspection remain unknown and are never killed.
Legacy records without a machine identity can be enriched only within the same
verified boot. If first encountered after reboot, they report
`SERVICE_COORDINATOR_LEGACY_LOCALITY_UNCONFIRMED` (or a service's unconfirmed-locality
diagnostic) and require verification that the original Host and process group have
stopped. Do not delete tokens based only on their age, hostname or current PID.
The boot UUID is cached for this Host process lifetime, with one-second backoff
on unavailable boot inspection. The machine identity is also cached; unsuccessful
machine probes retry at most once per 60 seconds so unavailable ioreg access
cannot add a synchronous probe to each service tick. Every process identity
comparison still reads a
fresh kernel unique ID; no PID ownership or liveness conclusion is cached. Normal
service ticks use group liveness and do not invoke JXA. A new coordinator plus one
launch performs three identity reads (Host, guardian, native member); subsequent
launches perform two. Stop may need fresh member identity if its guardian already
exited. These bounded synchronous OS probes can still delay the Host event loop;
platform latency must be measured separately from Panel startup performance.

Each launch uses a Host-owned supervisor group. FD 3 carries a Host-only custody
handshake with a total 8192-byte budget and exactly two ordered messages. Invalid
or excess input clears and destroys the channel before further identity probes;
successful member receipt also closes it. The guardian closes FD 3 after reporting
the member, and the member is spawned with that descriptor explicitly ignored.
Normal package stdout cannot forge it. The supervisor cannot spawn a
native member before its identity is durable. A held bootstrap then waits until
Host has also recorded the native member's OS identity before loading reviewed
package code. Losing the supervisor triggers termination only when the retained
native identity proves group ownership; unknown membership stays stop-unconfirmed.

The runtime requires a supported security-patched Node (22.23.4+, 24.22.1+, or
26.12.1+ within those major lines; [October 2026 security release](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases)).
Desktop explicitly resolves its application-owned, hash-verified Node at each
service launch. A user-installed or PATH Node never overrides that selection;
missing/invalid managed runtimes fail closed. Read-only discovery and snapshots
do not hash the runtime binary. Version/permission probes are asynchronous,
bounded and cache failures. Consecutive
startup/exit failures, including guardian loss with a still-live group, are counted
once per generation, back off and stop after five attempts; a healthy interval
resets the counter. A temporary package lookup failure retains desired state;
only explicit authorization revocation changes it to off. Inactive records do not
consume a retry budget through package lookups. Desktop attempts resource, task,
media, Cookie and service recovery independently and retains their original errors.
Service discovery reflects actual coordinator availability, including retry recovery.

Node permissions allow the package/work directory and network while restricting
child processes, worker threads, native addons and WASI. The [Node security policy](https://github.com/nodejs/node/blob/main/SECURITY.md)
does not define this as a malicious-code sandbox. Reviewed package trust is still
required; signals such as `process.kill` are not blocked by permission flags.
The supervisor remains attached to Host stdin and is never unref'd. Restart never
assumes EOF succeeded: any persisted live or uninspectable group stays
`stop-unconfirmed`, with its original PID in diagnostics and no replacement.
Restart does not use a retained member PID to kill or adopt a surviving group:
PGID membership may have changed across Host death. Recovery therefore remains
conservative and can require the old group to exit externally before service
updates resume. Only confirmed group disappearance permits a new generation.
Publication uses the
actual Host process reference and generation, never worker-supplied identity.

The worker protocol is bounded NDJSON (`hello`, `config`, `poke`, `drain` to the
worker; `ready`, `publish`, `progress`, `drained` from it). Output has a declared
channel size plus 4 KiB line limit, 64 lines/second and 2 MiB/second limits,
a 64 KiB stderr ring, bounded stdin backpressure and one coalesced pending payload
per channel. Snapshots commit no faster than once per second. `configure` uses a
revision CAS, a 64 KiB payload limit and canonical payload digest in its request receipt; identical
configuration from multiple guests is a no-op. Unknown mutation receipts must be
queried through `services.get().controls` before retrying with the same key.
Unbind and uninstall return structured refusal receipts, including service and PID
blockers, so the UI can display a `stop-unconfirmed` reason without losing it over IPC.

Local verification uses isolated fixtures and reviewed native workers. It does
not imply that a real installed Desktop, live provider, Windows process custody,
or cross-machine/shared-filesystem coordination has been validated. Historical
Panel clients without these methods must use only a verified selected package
entry and explicitly report their window-dependent compatibility mode.
