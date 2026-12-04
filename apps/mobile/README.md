# CodeShell Mobile (React Native)

Native phone client for CodeShell cloud chat and Desktop remote control. It reuses the
browser client's protocol and sync logic directly from `packages/web/src`
(`useRemoteApp`, `useRemoteSocket`, stream reducers) through the
`RemotePlatform` seam in `packages/web/src/lib/platform.ts`; only the UI and
the platform glue (`src/platform.ts`) live here.

Users can sign in with an existing website or Desktop account, register when enabled, and use the account's cloud chat and model settings without a computer. The computer list opens from cloud chat. Desktop connections support LAN and HTTPS tunnel pairing, session list, history, new chat,
streamed replies, tool cards, approvals / AskUser options, stop, reconnect and
resume after restart. Not yet: attachments, Markdown rendering, multi-question
forms, push notifications, Panels. The in-app account relay supports an owner-enabled computer passcode for the current connection. iPhone users can also select native Passkey verification.

## Layout

- `App.tsx` — boots, hydrates the stored Host, opens the account screen and manages direct Host connections
- `src/platform.ts` — `RemotePlatform` for React Native: Host origin, pairing token,
  AppState/NetInfo lifecycle, SecureStore-backed device secret (per Host), fetch
- `src/AccountScreen.tsx`, `src/CloudChatScreen.tsx` — account login and registration, cloud chat, model settings and computer list
- `src/ConnectScreen.tsx`, `src/HostAccessScreen.tsx` — QR scan / paste pairing link, Host health check and HTTPS tunnel passcode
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

To connect directly, choose 直连电脑 and scan the pairing QR shown by Desktop, or paste the pairing link the
dev Host prints. For LAN HTTP pairing the phone and computer must be on the same network.
Public direct Hosts require HTTPS. Existing users should scan once after upgrading to
1.0.1 because older pairing keys did not uniquely identify the Host. The app only
requests camera access after the user chooses to scan. Pasting a pairing link and opening the
support and privacy guide from the connection screen both work with camera access denied.

The first version only uses native modules bundled in Expo Go, so no Xcode or
Android SDK is needed. A development build (`npx expo run:ios`) is the next step
once custom native modules are required.

## Checks

```bash
npm run typecheck                               # also typechecks the shared packages/web sources
npx expo export --platform ios --output-dir /tmp/cs-mobile-ios   # bundles with Metro/Hermes
```

`packages/core` must be built once (`bun run --filter '@cjhyy/code-shell-core' build`)
for the protocol types used by the typecheck.

## Release checks

Use `npm ci`, run the typecheck, then `npx expo export --platform ios --platform android` for the release bundles. Inspect the generated native permissions with `npx expo config --type introspect`. For an installable build use the existing bundle identifiers in app.json and the publisher's signing account. On a phone, check local-network permission, QR scanning, manual entry after denying camera, relaunch after pairing, switching an offline Host, and opening a registered computer inside the app. Signing and store submission are separate from the bundle export.

The 1.0.1 candidate uses iOS build 7 and Android version code 3. Generate the Android and iOS projects with `npx expo prebuild --no-install` in a clean checkout. The production Android manifest removes microphone, shared storage, system overlay and vibration permissions. iOS declares camera and local network usage. For review, pair with a Desktop Host on the same Wi-Fi using its one-time QR code or pairing link. To test account-based remote access, sign both devices into the same account, enable remote access on the computer, and set a computer passcode. Select that computer from the phone and enter its passcode.
