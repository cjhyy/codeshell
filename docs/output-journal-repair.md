# Explicit output-journal backup and repair

This is an offline maintenance command for persistent Sessions. It does not start
an Engine, select a provider, read a default HOME, or clear coverage failures.
It is an unreleased implementation until its reviewed commit is included in a
published Core package.

Stop the Session's writers and historical clients before maintenance. Keep them
stopped after a failed attempt until retry or diagnosis is complete. The command takes the existing
`state.json.lock` lease, refuses a competing lease, and never waits while holding
it. Every argument is explicit; the root is the directory containing Session
subdirectories, rather than a Session directory or application HOME.

```sh
code-shell-output-journal inspect /absolute/path/to/sessions SESSION_ID
code-shell-output-journal backup /absolute/path/to/sessions SESSION_ID /absolute/path/to/new-bundle
code-shell-output-journal restore /absolute/path/to/sessions SESSION_ID /absolute/path/to/bundle
code-shell-output-journal migrate-identity /absolute/path/to/sessions SESSION_ID /absolute/path/to/new-evidence --accept-legacy-identity --resume-with-recorded-gap
```

The executable ships with `@cjhyy/code-shell-core`. A source checkout can use
`node packages/core/dist/cli/output-journal-repair.js` after building Core.
Successful commands print one JSON result. Invalid arguments, unsafe paths,
incomplete backups, missing authority, and failed writes produce a refusal on
stderr and a nonzero exit code. `inspect` prints an `ok` or `incomplete` diagnostic;
its exit code alone is not a coverage verdict.

## Restoring a complete data directory

Stop the writers and restore the whole snapshot, including the directory ledger,
Session state, output journal, watermark, segments and archive. Keep the original
snapshot until you can open and continue the restored Sessions. A copied directory
can have new disk identifiers even at the same path.

For a journal with a persistent binding, `inspect` reports
`physical_identity_changed` only after verifying the header, publication point,
retained chain and any archive against the saved authority. Inspection is read-only.
Restart the Host to reconcile the copy. For an existing registration the coverage
identity, creation time and project must still agree. A rebuilt ledger also needs
the original creation evidence. The Host records the previous binding and time in
`outputJournalReclaimed` and keeps both logical identities. This does not clear an
existing coverage gap. A mixed or damaged copy stays unavailable. Restore a
consistent snapshot before retrying. Older journals without persistent bindings
need the separate legacy procedure below.

## Re-admit a legacy identity after a device-number change

On macOS the device number returned by `stat` can change after a reboot or a
remount. Older Sessions stored that number in their output identity. A legacy
Session may therefore refuse to open with `Output watermark file was lost or
replaced` even when its inode, complete journal, and published-head checksum are
unchanged. New admissions use a persistent volume/file binding separately from
the immutable logical journal and coverage identities.

`migrate-identity` is an explicit, offline re-admission for **monolithic** legacy
version-2 head pins. It refuses segmented legacy Sessions, replaced head inodes,
damaged chains, unfinished event fragments, unpublished tails, missing authority,
unsafe paths, and any competing repair. The command never starts an Engine,
selects a provider, reads a default HOME, or sends a model request.

Stop the Host, worker, and historical clients first. Deploy the updated runtime
before reopening the Session: old workers cache failed Session and coverage
state, and cannot interpret the new durable binding. Use a new evidence directory
outside the Session store. The command captures the complete bounded Session
inventory, including `transcript.jsonl` and attachments, as private files and
flushes the source copies and a checksummed receipt before changing state.
Files are individually limited to 128 MiB, the inventory to 4096 files/directories,
and all source bytes to 512 MiB.

`--accept-legacy-identity` is required. The old format never recorded a stable
volume UUID; matching inodes and journal hashes support diagnosis but cannot
reconstruct that missing historical binding. This flag explicitly accepts the
recorded source evidence as the basis for a new physical admission. The original
logical cursor identity is reconstructed from the legacy device number and
verified against the published head. Coverage identity is verified separately.
The new binding captures the current stable volume/file identity. Existing
transcript, journal, header, and durable-head bytes are not rewritten.

An existing `outputRecoveryIncomplete` flag additionally requires
`--resume-with-recorded-gap`. This permits future writes while keeping the prior
failure in the immutable evidence receipt and `outputIdentityRecovery` state
record. It sets historical display coverage to `unpaired: true`, preserves
existing pending input IDs, and makes no claim that previously unrecorded output
has been recovered. An existing historical gap remains a gap. A healthy legacy
Session does not require this second flag and retains its coverage status.

State publication uses the existing `output-journal-repair-pending.json` barrier.
If interrupted or refused after publication, keep writers stopped and retry the
**same root, Session, evidence directory, and flags**. The receipt validates both
the complete original evidence and current source before a retry; changed or
replaced source is never accepted solely because a pending marker exists. Do not
delete the pending marker or edit the receipt. After state is durable, the real
output reader verifies the retained history and original cursor domain. A failed
reader re-establishes the barrier. Successful commands retain the source evidence
and a checksummed `result.json`; a repeat returns `already_migrated`.

The evidence directory can contain private conversation content. Preserve it
with the original Session. Verify that the new Host shows the original chat and
can append new output before discarding any separate operator backup.

## Create a complete bundle while the journal is healthy

`backup` accepts only a new destination outside the Session. It verifies the
actual reader from the current retention floor through the current published
head, then copies all bytes of `state.json`, the anchor, the durable-head file,
and, for segmented storage, the manifest and every retained segment. When the
manifest records a history archive, the bundle also includes exactly the
committed prefix of `history-archive.jsonl`. Uncommitted tail bytes stay out of
the bundle. Backup verifies the full checkpoint chain even before the first
segment is retired. If the retention floor has advanced, the archive must
include the checkpoint at that exact position.

The manifest records source file identities, sizes, SHA-256 values, the canonical
root and Session incarnation, the exact head, and the retention floor. Before
returning, the backup command independently verifies the copied chain and
rechecks the reader, the archive and the published head.

Files are private regular files; symlinks, hard links, unsafe inventory names and
unexpected bundle files are refused. Each file is bounded to 128 MiB and the
whole bundle and each manual source-evidence attempt to 512 MiB. The automatic
repair of an interrupted write is separate: it keeps only the unpublished piece
it cut off, for the last four repairs of a Session.
Segmented storage keeps its limit of 16 segments of up to 32 MiB each.
The archive counts toward both repair limits. If the committed archive exceeds
128 MiB, backup refuses to create an incomplete bundle. Bundle creation runs
synchronously and can scan and copy both the archive and the retained journal.
Keep the bundle in durable storage before damage occurs.

A bundle is a precise checkpoint, rather than an arbitrary history import. If
new output is published or rotation advances the manifest/floor, create a new
bundle. A bundle from another root, copied Session, replacement anchor, different
published head, or different manifest cannot restore this Session. An unchanged
head does not permit reversing an advanced retention floor.

## Restore only admitted authority

`restore` requires the original Session directory, anchor inode, state identity
pin, version-2 durable-head inode/checksum proof and, when present, manifest inode.
The bundle must prove the exact current published identity, sequence, logical
offset and hash. A lost/replaced/damaged head, missing anchor, replaced existing
segment, or an unproved current manifest/floor is refused without guessing a new
authority. Copying a bundle to a new root does not preserve the original cursor.

Before modifying output bytes, repair saves the entire damaged source in a new
`.output-manual-repair-UUID/source/` directory inside the Session. Its sealed
`receipt.json` records full-byte hashes and explicitly records missing segments
and a missing archive named by the verified manifest. Evidence includes the
entire damaged archive, even its uncommitted tail.
Repair flushes the copies and the receipt before publishing
`output-journal-repair-pending.json`. A durable source-verification checkpoint
prevents a rejected, subsequently changed source from gaining overwrite
permission merely because a pending marker exists.

The pending marker blocks current readers and writers. The anchor's first byte
is then set to an invalid JSON byte and flushed, so historical readers/writers
also refuse the intermediate state. Before this byte is flushed, a historical
v1 algorithm can still show the already damaged source as complete: it ignores
published-head proof and pending markers. In particular, a pre-existing truncated
v1 prefix may already pass that old algorithm before repair is invoked. Repair
preserves that source before fencing it; it does not claim to fix an old reader
before the durable evidence/barrier sequence. Current readers reject the damaged
published prefix and the pending marker throughout. Stop historical clients as
required above rather than relying on their unsupported pending-marker behavior.
Repair restores existing output and manifest files on the same inodes.
It leaves the durable head and `state.json` unchanged.
Repair can recreate a missing retained segment or history archive named by the
verified current manifest. It prepares the file from the complete bundle and
publishes it exclusively. A durable creation receipt pins its new inode before
the manifest's physical pin is updated. Logical
positions, hashes, cursors and the retention floor remain unchanged. An unknown
file appearing at that path is preserved and refused, including on retries.

Only after all restored bytes and physical pins have been flushed and verified
does repair restore the original header byte, flush it, publish `result.json`,
and remove/flush the pending marker. The actual consumer then verifies the
retained range. Repair also rechecks the live archive and the bundle before
reporting success. Old cursors continue to address retained pages. Expired
cursors remain expired. If repair recreated a segment or the archive, create
a fresh bundle to capture the new file identities.

## Diagnose and retry

A failed operation keeps complete source evidence and the pending barrier once
published. Rerun `inspect` and retry the **same explicit root, Session and bundle**.
Valid complete receipts permit retry after interrupted file flushes, partial
manifest writes, header writes, exclusive publication, and marker removal. A
partial receipt is never published as a valid marker. Do not delete, edit or
replace pending markers, source evidence, creation receipts, or authority files
to force recovery. Malformed/replaced receipts or changed authority intentionally
remain blocked for diagnosis.

The restore result includes the source-evidence directory and `coverage: "ok"` or
`"incomplete"`. Restore never clears `outputRecoveryIncomplete`, unpaired coverage,
or recorded input gaps. Restoring bytes alone cannot prove that an unrecorded
output was durably published. A sticky failure therefore remains incomplete even
when the proved bytes were restored successfully.

Evidence directories are retained; no automatic evidence garbage collection is
performed. Each attempt's source copy is bounded, but repeated failed attempts
can consume additional disk space. Keep receipts with their source files when
archiving evidence. The command is designed for a stopped writer and cooperative
state-lock users. Arbitrary filesystem writes outside that lock retain a TOCTOU
boundary after the last bounded identity/hash check.
