# SameBook live relay (Chat & Meetings)

A small Cloudflare Worker that keeps everyone's live connection open and passes on "new message", "typing" and "online" news. The SameBook backend saves everything first; this Worker never touches the database. If it's down, chats still work and refresh every 90 seconds.

It lives inside the backend repo (`customer-backend.service/realtime-worker`) so it's saved in Git, but it's a separate project: it has its own `package.json`, the backend build skips it (`tsconfig.json`, `tsconfig.build.json`) and Vercel doesn't upload it (`.vercelignore`).

It runs on Cloudflare's **free** Workers plan: 100,000 requests a day, reset at 5:30 AM India time.

## Put it online (one time, about 10 minutes)

Do these on your computer, in a terminal opened in this folder (`customer-backend.service/realtime-worker`). Run `npm install` once first.

1. **Sign in to Cloudflare** (a browser window opens; click *Allow*):

   ```
   npx wrangler login
   ```

2. **Publish the Worker:**

   ```
   npx wrangler deploy
   ```

   At the end it prints your Worker's address, like
   `https://samebook-realtime.<your-name>.workers.dev`. Copy it.

3. **Make a secret password** that the backend and the Worker share. This prints a long random password; copy it and keep it private:

   ```
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```

4. **Give the password to the Worker** (it asks for the value; paste the password):

   ```
   npx wrangler secret put REALTIME_SECRET
   ```

5. **Give both to the backend on Vercel.** Open the backend project → *Settings* → *Environment Variables* and add:

   | Name | Value |
   |---|---|
   | `REALTIME_URL` | the Worker address from step 2 |
   | `REALTIME_SECRET` | the password from step 3 |

   Then redeploy the backend.

6. **For your own computer:** add the same two lines to the backend's `.env.local` (one folder up) and restart the backend.

Check it works: open `https://<your Worker address>/health`. It should show `{"ok":true}`. In SameBook → Chat, the header shows a green **Live** badge.

## Test on your computer

```
echo REALTIME_SECRET=any-long-test-password-1234567890 > .dev.vars
npx wrangler dev --port 8787
```

Then run the backend with `REALTIME_URL=http://127.0.0.1:8787` and the same `REALTIME_SECRET`.

## Changing it later

Edit `src/index.ts`, then run `npx wrangler deploy` again. Type check: `npx tsc --noEmit`.

## Update of 9 Dec 2026: meetings (deploy once)

This update adds two things for scheduled meetings:

- **Guests:** people outside the company who join a meeting from its link get a limited connection. They see nobody's online status, nobody sees theirs, and they can only set up their call.
- **Reminders:** each company's Durable Object keeps one alarm. When it rings, the Worker calls the backend (`POST /public/meetings/due`, signed with `REALTIME_SECRET`). The backend sends the reminders that are due and says when to ring next.

Nothing to set up in Cloudflare: the secret is the same, and no new settings are needed.

```
cd customer-backend.service/realtime-worker
npm install
npx wrangler deploy
```

On Vercel (backend), set `PUBLIC_API_URL` to the backend's own public address (`https://samebook-customer-backend-dev.vercel.app`) so the Worker knows where to call. Without it, the backend uses Vercel's `VERCEL_PROJECT_PRODUCTION_URL`.

## Update of 10 Dec 2026: phone notifications (deploy once)

- **Who is away:** `POST /publish` now also answers `away`, the people with no SameBook tab on screen. The backend sends them a phone notification (Web Push) instead.
- **On screen or not:** the page sends `{"t":"screen","v":false}` the moment it's hidden (phone locked, another app in front) and `true` when it's back. Online/away status still waits 2 minutes, as before.

Nothing to set up in Cloudflare. Deploy as before:

```
cd customer-backend.service/realtime-worker
npx wrangler deploy
```

Until this is deployed, everything works but no phone notifications go out. The backend also needs `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` on Vercel.
