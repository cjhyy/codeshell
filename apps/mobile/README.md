# CodeShell Mobile (React Native)

Native phone client for CodeShell's Desktop remote control. It reuses the
browser client's protocol and sync logic directly from `packages/web/src`
(`useRemoteApp`, `useRemoteSocket`, stream reducers) through the
`RemotePlatform` seam in `packages/web/src/lib/platform.ts`; only the UI and
the platform glue (`src/platform.ts`) live here.

Status: first working version. LAN pairing, session list, history, new chat,
streamed replies, tool cards, approvals / AskUser options, stop, reconnect and
resume after restart. Not yet: attachments, Markdown rendering, multi-question
forms, account relay (public HTTPS), push notifications, Panels.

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
dev Host prints. The phone and computer must be on the same network.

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
