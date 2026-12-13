/*
 * Loy native shell scaffold (Capacitor). NOT wired into any build yet: no
 * @capacitor/* dependency is installed and no ios/ or android/ project exists.
 * This file is the agreed shape for when Taz approves that step; the full route
 * comparison and gates are in docs/loy-app-packaging.md.
 *
 * Mode: remote origin. The shell loads the deployed Loy origin, so /api, auth
 * cookies and the Cloudflare Access gate keep working same-origin exactly as in
 * the browser, and web updates ship by deploying the server, with no store
 * rebuild. The bundled alternative (webDir = app/dist) would put the app on a
 * capacitor:// origin where relative /api calls have no server behind them; it
 * only becomes viable once the client takes a configurable API base and a
 * token-based auth flow. Do not switch modes by editing webDir alone.
 *
 * appId is permanent once registered with Apple/Google. Confirm it with Taz
 * before `cap add` or any store registration.
 */

// Plain object, no @capacitor/cli import: the dependency is not installed, and
// importing its types would break typecheck for a scaffold nobody runs yet.
const config = {
  appId: "com.netsoenergy.loy",
  appName: "Loy",
  // Placeholder only. `cap add` requires webDir to exist; while server.url is
  // set its contents are shown only if the origin cannot be reached at launch.
  webDir: "capacitor/www",
  server: {
    url: process.env.LOY_APP_ORIGIN || "https://duet.netsoenergy.com",
    cleartext: false,
    // Sign-in redirects leave the origin (Google, Cloudflare Access). Without
    // these hosts the shell hands them to the system browser and the session
    // cookie lands outside the app. Exact hosts to confirm at build time.
    allowNavigation: [
      "duet.netsoenergy.com",
      "*.cloudflareaccess.com",
      "accounts.google.com",
    ],
  },
  ios: {
    contentInset: "always",
    backgroundColor: "#0a0b0e",
  },
  android: {
    backgroundColor: "#0a0b0e",
    // The origin is HTTPS; mixed content stays blocked.
    allowMixedContent: false,
  },
};

export default config;
