# CodeShell Mobile (React Native)

Native phone client for CodeShell's Desktop remote control. It reuses the
browser client's protocol and sync logic directly from `packages/web/src`
(`useRemoteApp`, `useRemoteSocket`, stream reducers) through the
`RemotePlatform` seam in `packages/web/src/lib/platform.ts`; only the UI and
the platform glue (`src/platform.ts`) live here.

LAN QR pairing and account relay both open the native computer workbench. Resume
the last conversation on that computer, open waiting approvals, or browse projects
and history. Tool rows expand on demand to show their original arguments and output.
Account relay uses the account directory and a short-lived grant for the selected
computer. System Passkey verification requires a native build with the associated
domain configured. Expo Go supports the LAN demo. A computer that enables the
account access passcode also offers that verification method in the app.

Version 1.0.1. LAN pairing, session list, history, new chat,
streamed replies, tool cards, approvals / AskUser options, stop, reconnect and
resume after restart. Add photos or original files through the composer’s plus button. A turn can contain up to four attachments totaling 20 MiB, with a 10 MiB limit per normalized image. Sending ordinary files requires a computer with file attachment support. Assistant replies
render Markdown with selectable text, code blocks, and tables.

**Session / Bot** switches the chat list on a paired computer. Choose a project
in Bot, open a contact, or select members and a lead for a group. Tap a portrait
in group info to chat privately. Open a task in the same sheet to answer the
member working on it. The computer applies the bot's configured model and tools.
Unsent drafts stay on the device. See the [cross-client walkthrough and tests](../../docs/todo/session-bot-clients.md).

**Sessions → External** lists Claude Code and Codex history by provider and
project. Opening a transcript requests a view. Continuing requires a separate
takeover confirmation. Sessions started by CodeShell stay in the main list.
The magnifying glass in either conversation searches loaded messages and
actions. Tap a match to expand it or load earlier history to search further.

**Tools** lets you choose a project by name or path. Open its sessions, start
a CodeShell, Codex or Claude Code chat, or manage plugins, skills, MCP servers
and project models. The first row opens panels, Panel CLI, a terminal and the
file browser. Search the current folder, sort by name, date or size and tap
a file to preview text or images. Markdown supports reading and source views.

Panel CLI offers to insert `code-shell panel console` once in a fresh
project terminal. Press Return yourself to run it. For a download, choose an
installed and bound CLI panel on the computer. Files exposed by the project
can be saved to the phone individually up to 20 MiB. To send a panel task to
a particular chat, open Panels from that chat's top-right menu.

Open **Settings → Mimi settings** to change the computer's character, or tap
the portrait in Mimi. Settings shortcuts open the computer's default model,
default permissions and usage. Phone settings include Chinese, English and the system
language. A one-use app connection link from the account website is also supported.

## Approval and reminder notifications

On an enrolled Host, use the switch on the phone's settings to receive generic background notices. The phone registers its native token after OS permission and pairing. Tapping a notice authenticates the active Host connection before refreshing. The switch is unavailable when the Host has no push gateway. The Host operator provisions the gateway origin and its private credential file. [Gateway setup](https://github.com/cjhyy/codeshell-services/blob/main/docs/mobile-push.md)

For native Android distribution, set `CODESHELL_ANDROID_GOOGLE_SERVICES_FILE` to the Firebase client JSON for `com.cjhyy.codeshell.mobile`. The APNs entitlement defaults to production for TestFlight and distribution. Set `CODESHELL_APNS_ENVIRONMENT=sandbox` for development signing with an APNs-enabled provisioning profile.

## TestFlight distribution

The iOS app declares only exempt encryption in `app.json`. Review this declaration
when changing encryption or adding native dependencies. CI checks the Boolean in
the archived app before uploading. For hands-off internal testing, enable automatic
distribution for the intended internal group in App Store Connect and add the
tester to that group. Uploading a build alone does not grant access.

## Layout

- `App.tsx` — boots, hydrates the stored Host, switches between connect and remote screens
- `src/platform.ts` — `RemotePlatform` for React Native: Host origin, pairing token,
  AppState/NetInfo lifecycle, SecureStore-backed device secret (per Host), fetch
- `src/ConnectScreen.tsx` — QR scan / paste pairing link
- `src/RemoteScreen.tsx`, `src/ChatItemView.tsx`, `src/ApprovalCard.tsx` — UI
- `metro.config.js` — resolves `@codeshell/web/*` to `packages/web/src`, maps `.js`
  imports to TS sources, and forces bare imports (React) to this app's `node_modules`
- `scripts/dev-host.ts` — development Host (see below)

This package is deliberately outside the Bun workspace: it has its own
`node_modules` (npm) because React Native pins its own React version.

## Run

```bash
cd apps/mobile
npm install

# A Host to talk to. Either Desktop (手机遥控 → LAN mode), or the dev Host,
# which runs the real RemoteHostManager with a scripted agent:
bun scripts/dev-host.ts          # prints a one-use pairing link (10 min)

npx expo start                   # scan the Expo QR with Expo Go on the phone
npx expo start --web             # or try it in a desktop browser
```

In the app, scan the pairing QR shown by Desktop, or paste the pairing link the
dev Host prints. For LAN HTTP pairing the phone and computer must be on the same network.
Public direct Hosts require HTTPS. Existing users should scan once after upgrading to
1.0.1 because older pairing keys did not uniquely identify the Host. The app only
requests camera access after the user chooses to scan. Pasting a pairing link and opening the
support and privacy guide from the connection screen both work with camera access denied.

The first version only uses native modules bundled in Expo Go, so no Xcode or
Android SDK is needed. A development build (`npx expo run:ios`) is the next step
once custom native modules are required.

## Checks

Build the workspace dependencies from the repository root before running the mobile checks.
The typecheck covers the shared web sources and reads Core protocol declarations.
The room queue tests use the built Session Client.

```bash
bun run --filter '@cjhyy/code-shell-link' build
bun run --filter '@cjhyy/code-shell-core' build
bun run --filter '@cjhyy/code-shell-session-client' build
npm --prefix apps/mobile run typecheck
npm --prefix apps/mobile test
cd apps/mobile
npx expo export --platform ios --output-dir /tmp/cs-mobile-ios   # bundles with Metro/Hermes
```

To exercise the offline demo, export the web platform and serve the exported directory on localhost. From the repository root, run `node apps/mobile/scripts/demo-smoke.mjs http://127.0.0.1:8000` with the matching port and the Desktop workspace's Playwright Chromium installed. The test goes offline after loading the bundle.

For a paired phone walkthrough, run the following from the repository root.
It starts a loopback dev Host with synthetic transcripts and an echo-only terminal,
runs the exported UI in Playwright Chromium and shuts the Host down on exit.
Use a screenshot directory as the optional last argument, or pass `--preview`
to explore the paired app in a visible browser. Close the window to stop the
demo. New CLI sessions exist only in the demo Host's memory. The sample
computer cannot run panel commands or take over a real CLI.

```bash
(cd apps/mobile && npx expo export --platform web --output-dir /tmp/cs-mobile-web)
node apps/mobile/scripts/phone-flow-smoke.mjs /tmp/cs-mobile-web /tmp/cs-phone-shots
PHONE_WIDTH=320 PHONE_DARK=1 node apps/mobile/scripts/phone-flow-smoke.mjs /tmp/cs-mobile-web /tmp/cs-phone-shots
# Exercise scroll restoration, search focus, project scope and the CLI picker with 35 sessions.
PHONE_LONG_LIST=1 node apps/mobile/scripts/phone-flow-smoke.mjs /tmp/cs-mobile-web
```

## Release checks

Use `npm ci`, run the typecheck, then `npx expo export --platform ios --platform android` for the release bundles. Inspect the generated native permissions with `npx expo config --type introspect`. For an installable build use the existing bundle identifiers in app.json and the publisher's signing account. On a phone, check local-network permission, QR scanning, QR image import after denying camera access, relaunch after pairing, switching an offline Host, and opening the account workbench in the system browser. Signing and store submission are separate from the bundle export.

The 1.0.1 candidate uses build 3 on both platforms. Generate the Android and iOS projects with `npx expo prebuild --no-install` in a clean checkout. The production Android manifest removes microphone, shared storage, system overlay and vibration permissions. iOS declares camera and local network usage. For store review, tap **体验本地演示** on the connection screen. Open **确认活动海报** to allow or reject a sample approval, or start a **新对话** to send a message and stop the simulated reply. **退出演示** clears the sample workspace. The demo works offline without an account, camera access, or a paired computer. To review a live connection, pair with a Desktop Host on the same Wi-Fi using its one-time QR code or pairing link. For account relay, sign in to the official computer list in the system browser, choose a registered computer with remote access enabled, and use a Passkey to generate an App connection link. Copy the one-use link and paste it into the App within one minute. The App renews the connection while the approved account session remains valid.
