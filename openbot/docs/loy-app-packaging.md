# Loy as an app: routes, what is built, and the remaining gates

Status 2026-12-13 (unit G, local only, nothing deployed, signed up for, or spent).
Head at start: `9812507`. The PWA layer below is built in the tree; the native
shells are evaluated and scaffolded, not built.

## Recommendation, ranked

1. **PWA install, now.** It is built (below) and costs nothing beyond the deploy
   that was already going to happen. Android/Chrome and desktop Chrome/Edge get a
   real install prompt; iOS gets Add to Home Screen with the Loy eye, standalone
   chrome, and the offline shell. One codebase, updates ship with the server.
2. **Capacitor shell loading the backend origin, when a store presence or native
   capability (push, share sheet, biometrics) is actually wanted.** Scaffold is
   `../capacitor.config.ts`. It keeps `/api`, auth cookies and the Cloudflare
   Access gate same-origin, so no client rework. The price is the Apple gate
   below, not engineering.
3. **Desktop: PWA install first; Tauri only for tray/global-hotkey class
   features.** Note the existing `../desktop/` Tauri app is the OpenBot
   installer/runner (productName OpenBot, `ai.copilotkit.openbot.desktop`), not a
   Loy client; rebranding it would mislabel what it does. A Loy desktop shell
   would be a new, separate thin wrapper. Electron is dominated by Tauri here
   (same webview idea, far larger runtime) and is not recommended.
4. **Existing Expo app (`../mobile/`) stays a separate product decision.** It is
   OpenBot's React Native client (bundle `ai.openbot.mobile`), not a wrapper of
   this web app; adopting it for Loy means maintaining a second client.

## Comparison

| Platform | Route | Cost | Gates | Effort from here |
| --- | --- | --- | --- | --- |
| Android | PWA install (Chrome) | $0 | HTTPS origin (have it); deploy | Done; verify on device after deploy |
| iOS | PWA Add to Home Screen (Safari) | $0 | HTTPS origin; no install prompt API on iOS, user does it manually; web push only for installed PWAs, iOS 16.4+ | Done; verify on device after deploy |
| Desktop Win/Mac/Linux | PWA install (Chrome/Edge) | $0 | HTTPS origin | Done |
| iOS | Capacitor remote-origin shell, TestFlight | Apple Developer $99/yr | Mac + Xcode to build/sign; each TestFlight build expires 90 days after upload, so a re-upload at least quarterly; App Store release additionally faces guideline 4.2 minimum-functionality review for a remote wrapper | Install @capacitor/*, `cap add ios`, icons/splash, sign-in redirect test, signing |
| iOS | Capacitor, free Apple Account sideload | $0 | Mac + Xcode; provisioning expires every 7 days, 3 devices / 10 App IDs caps; no TestFlight | Same build, weekly reinstall; only a spike |
| Android | Capacitor shell, direct APK/AAB sideload | $0 | Android Studio/JDK; user enables install-from-unknown | Install @capacitor/*, `cap add android`, signing keystore (create + back up) |
| Android | Capacitor shell, Google Play | $25 once | Play Console account; new personal accounts need a closed test (12 testers, 14 days) before production; identity verification | Sideload effort + store listing, data-safety form, review |
| Desktop | Tauri thin shell (new, separate from `../desktop/`) | $0 to build; Apple Developer $99/yr to notarize macOS builds; Windows signing cert is a separate paid item | Rust toolchain per-OS build machines; macOS notarization; auto-update hosting | New src-tauri project, origin loading, signing/notarization pipeline |
| Desktop | Electron | Same signing costs as Tauri | Same, plus ~100MB+ runtime per install | Not recommended |

Evidence for the paid gates (checked 2026-12-13): Apple Developer Program is
US$99/yr and TestFlight builds are testable for up to 90 days
(https://appinstitute.com/testflight-guide/); a free Apple Account caps at
3 devices / 10 App IDs with 7-day provisioning and no TestFlight
(https://newly.app/guides/test-on-your-own-phone); Google Play registration is a
one-time US$25 with the 12-tester/14-day closed test for new personal accounts
(https://appinstitute.com/google-play-developer-account/); Capacitor
`server.url` remote-origin mode keeps cookie auth working unchanged while
`webDir` bundled mode needs a static client with its own API story
(https://agentlefs.com/context/buildpad-ai/skills/add-mobile-app/SKILL.md);
installability needs name/short_name, 192px + 512px icons, start_url,
standalone-class display, HTTPS, and a service worker with a fetch handler
(https://github.com/samdutton/web.dev/blob/HEAD/src/site/content/en/lighthouse-pwa/installable-manifest/index.md).

## What is built (PWA layer)

- `app/public/manifest.webmanifest`: name/short_name Loy, `id`/`start_url`/
  `scope` `/`, standalone, theme/background `#0a0b0e`, icons 192 + 512 +
  maskable 512 + SVG. Icons are the flat Loy eye (the everyday mark) from
  `loy-brand/final/`; the maskable and apple-touch variants are generated onto
  the opaque `#0a0b0e` ground (safe-zone padding for maskable, no transparency
  for iOS).
- `app/public/sw.js`: offline shell. Allowlist caching only, see the file header:
  navigations network-first with shell/offline fallback, hashed `/assets/`
  cache-first, icons/manifest stale-while-revalidate. `/api/*` (including
  `/api/auth/*`), non-GET, cross-origin, credentialed, and sensitive-query
  requests are never intercepted, so API/auth responses cannot enter Cache
  Storage through this worker. Responses with `Set-Cookie` or
  `no-store`/`private` are refused cache entry. Precache is per-file and
  verifies the final URL, so an access-gate redirect to a sign-in page is
  neither cached as the shell nor allowed to fail the install.
- `app/public/offline.html`: standalone offline page, auto-reloads on reconnect.
- `app/index.html` head only: manifest/icon/meta links, `viewport-fit=cover`,
  install-prompt capture (`loy:install-available` event, `window.loyInstall()`),
  service-worker registration with update offer (`loy:update-available`,
  `window.loyApplyUpdate()`), hourly + on-visible update checks,
  `updateViaCache: "none"`. Registration only happens for the built app (hashed
  `/assets/` entry), never in Vite dev, and no feature flag was touched. No UI
  was added; the shell/dock owns any install or update button and calls those
  two functions. The shell must pad with `env(safe-area-inset-*)` now that
  `viewport-fit=cover` is set.
- `capacitor.config.ts` + `capacitor/www/index.html`: remote-origin scaffold,
  appId `com.netsoenergy.loy` (proposed, confirm before registration), appName
  Loy, `server.url` default `https://duet.netsoenergy.com` overridable with
  `LOY_APP_ORIGIN`, `allowNavigation` for the Access/Google sign-in hosts, dark
  background. No dependency installed, no native project generated.

Update strategy: navigations are network-first, so online users always get the
fresh shell; a new worker version waits until the user accepts the update offer
(or all tabs close), then activates, deletes old caches, and the page reloads
once. Bump `VERSION` in `sw.js` when its logic changes. One server-side follow-up
worth doing at deploy time (not done here, server is outside this unit): serve
`/sw.js` and `/manifest.webmanifest` with `Cache-Control: no-cache` so worker
updates are never delayed by an intermediary; `updateViaCache: "none"` already
covers the browser HTTP cache for the worker script itself.

## Remaining Taz gates, exact

1. Deploy approval for the PWA layer (it rides the normal app deploy; nothing
   here is live until then), then a real-device check: Android install prompt,
   iOS Add to Home Screen, offline relaunch.
2. Whether/when a native shell is wanted at all, and for what (push? store
   presence?). PWA covers install today.
3. If Capacitor iOS: Apple Developer enrolment ($99/yr, individual vs
   organization decides the seller name; organization needs a D-U-N-S number),
   confirm appId `com.netsoenergy.loy` before registration, Mac/Xcode signing
   session, and acceptance of the 90-day TestFlight re-upload cycle or an
   App Store submission with native features to clear guideline 4.2.
4. If Capacitor Android via Play: $25 Play Console account, account type
   (personal carries the 12-tester/14-day closed test), signing keystore custody.
5. If desktop Tauri: confirm the feature that justifies it (tray, hotkey,
   autostart), plus macOS notarization under the same Apple enrolment and a
   Windows signing decision.
