# site

The public front door: landing page, sign-in, and the install (PWA) files.
Visitors who are not signed in see `public/landing.html`. "Try the live demo"
(`/demo`) signs them into the demo account server-side, rate-limited per address. Once signed in,
every request passes through to the app, with a sign-out chip added.

```sh
node site/add-user.mjs demo            # prints a SITE_USERS entry
SITE_PORT=5101 \
SITE_UPSTREAM=http://127.0.0.1:4000 \  # or SITE_STATIC_DIR=/path/to/build
SITE_USERS='demo:<salt>:<hash>' \
SITE_SECRET="$(openssl rand -hex 32)" \
node site/server.mjs
```

| Variable | Meaning |
| --- | --- |
| `SITE_PORT`, `SITE_HOST` | Where the front door listens (default `0.0.0.0:5100`) |
| `SITE_UPSTREAM` | The running app to pass signed-in requests to |
| `SITE_STATIC_DIR` | Or: a folder of static files to serve instead |
| `SITE_USERS` | Comma-separated `name:salt:hash` entries from `add-user.mjs` |
| `SITE_SECRET` | Key that signs the session cookie |
| `SITE_SESSION_HOURS` | How long a sign-in lasts (default 12) |
| `SITE_DEMO_USER` | Account that `/demo` signs visitors into with one click (default `demo`; must be in `SITE_USERS`) |
| `SITE_DEMO_HINT` | Optional line shown under the sign-in form (leave unset: never put a password here) |

No dependencies; needs Node 20 or later.
