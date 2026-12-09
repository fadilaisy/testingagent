# ROAMR security notes

What protects the API and the web app, what the December 2026 audit found, and
how database row-level security (RLS) would be added if the data moves to
Supabase or another shared Postgres.

## How requests are protected

| Concern | Where | What it does |
| --- | --- | --- |
| Secrets | `server/src/config.js`, `.env.example` | Server keys (Midtrans, Google client secret, Resend, `DATABASE_URL`) are read only on the server from environment variables. `.env.example` holds names, never values (`server/test/env.test.js` fails if a value appears). The web app reads no environment variables, so no key can end up in the browser bundle. `.env` and `.env.*` are git- and docker-ignored. |
| Rate limits | `server/src/security.js` | Every `/api` request counts toward a per-user budget (per IP when signed out), state-changing requests toward a smaller one, and sensitive routes have their own tiers. Answers are `429` with `Retry-After` and `RateLimit-*` headers. Limits live in memory, which fits the single app process we run. |
| Authorization | each router in `server/src/api/` | Every route that reads or changes private data runs `requireUser` and then checks ownership or role against the database (host, joined participant, community admin, community owner, site admin). See the table below. |
| SQL injection | all queries | Values are always bound with `?` placeholders. The only SQL built from strings uses fixed table names from a lookup table or numeric constants, never request data. |
| XSS | web app, `server/src/security.js` | React escapes all text; there is no `dangerouslySetInnerHTML`, and Leaflet popups are built with `textContent`. Stored links (profile photo, event cover) must be `http(s)` (`v.url`). A strict Content Security Policy blocks inline and foreign scripts, and the CDN scripts in `web/index.html` carry Subresource Integrity hashes. API responses are JSON with `nosniff` and a `default-src 'none'` CSP. Chat over server-sent events is JSON-encoded, so a message can't inject SSE fields. |
| CSRF | `server/src/app.js`, `auth.js` | Session cookie is `HttpOnly`, `SameSite=Lax`, `Secure` in production. API writes must be JSON or multipart, which a cross-site HTML form can't send. |
| Payments | `server/src/payments.js`, `eventPayments.js` | Midtrans notifications are accepted only with a valid SHA-512 signature (compared in constant time) and a matching amount; the status is applied to the order the signature covers. |
| Headers | `server/src/security.js`, `web/vercel.json` | CSP, HSTS (production), `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy`, `Permissions-Policy`, `Cross-Origin-Opener-Policy`, `Cache-Control: no-store` on the API. |

### Rate limit tiers

| Tier | Applies to | Default |
| --- | --- | --- |
| `api` | every `/api` request except `/api/health` | 300 per minute per user or IP |
| `write` | every POST, PATCH, DELETE | 60 per minute per user or IP |
| `auth` | login, sign-up, Google sign-in | 30 per 10 minutes per IP |
| `login` | login, per email address (password guessing from many IPs) | 10 per 15 minutes |
| `reset` | forgot password, reset password | 5 per 15 minutes per IP |
| `resetEmail` | forgot password, per email address | 3 per hour |
| `payment` | paid registration, payment refresh, "I've paid", organizer confirm or reject | 10 per minute per user |
| `webhook` | Midtrans notification | 120 per minute per IP |
| `upload` | GPX upload and preview | 30 per hour per user |
| `external` | route weather and nearby places (call Open-Meteo, Overpass) | 30 per minute per user or IP |
| streams | `/api/stream` live chat | 5 open tabs per user |

Change a tier in code with `createApp({ config: { rateLimits: { login: { max: 20 } } } })`.
Behind a proxy, `TRUST_PROXY` must be right (1 behind Caddy), or every visitor
shares the proxy's IP.

### Who may do what

| Data | Read | Change |
| --- | --- | --- |
| Own account, notifications, sessions | the user | the user |
| Public profile | anyone; private profiles show only name and photo. History lists only public activities (or ones the viewer joined) | the user |
| Route | anyone if public or unlisted; hidden routes only the creator and admins | creator or admin deletes |
| Activity | public: anyone. Private: host and joined members see meeting point, description and people; anyone else with the link sees only enough to ask to join | host cancels or completes, answers join requests |
| Activity chat, check-in, SOS | joined members | joined members |
| Community, events | public communities: anyone. Private: members | community admins (events, members, announcements); owner (admin roles) |
| Payments | the payer sees their own; community admins see the event's | payer marks a transfer sent; community admins confirm or reject manual transfers; only Midtrans confirms gateway payments |
| Moderation, organizer approval | site admins | site admins |
| Premium | n/a | free premium only when `SIMULATED_PREMIUM` is on (default off in production) or for admins |

## Audit, December 2026

Findings and what this change did about them. Severity is for the current
deployment (one app server, Postgres, public GitHub repo).

### High

1. **No rate limit outside sign-in.** Only login, sign-up, forgot and reset
   had a limit (30 per 10 minutes per IP). Payment, webhook, chat, report,
   upload and the endpoints that call outside services had none. *Fixed:* tiers
   above.
2. **Anyone could give themselves premium in production.** `POST /api/me/premium`
   granted 30 free days to any signed-in user, unlocking paid features
   (communities, announcements, unlimited events, nearby notifications).
   *Fixed:* off in production unless `SIMULATED_PREMIUM=1`; admins can still
   grant it to themselves for testing.
3. **Private activities readable by link.** `GET /api/activities/:id` returned
   the meeting point, description and participant list of a private activity
   to anyone, signed in or not (IDOR). *Fixed:* outsiders and people still
   waiting for approval get a restricted view.
4. **Known-vulnerable dependencies.** `react-router` 7.18.4 (two high
   advisories) and `fast-xml-parser` 5.11 (CPU exhaustion; the server parses
   uploaded GPX with it). *Fixed:* upgraded to 7.18.7 and 5.12.1.

### Medium

5. **No Content Security Policy, HSTS or framing protection.** *Fixed:* headers
   above, on the Express server and in `web/vercel.json`.
6. **CDN scripts without integrity.** Leaflet and MapLibre load from unpkg;
   a tampered file would run with full access to the app. *Fixed:* SRI hashes
   (computed from the npm packages) and `crossorigin`.
7. **Login reveals which emails have accounts through timing.** A wrong email
   answered faster than a wrong password. *Fixed:* scrypt always runs once.
8. **Profile history listed private activities** a user checked in to.
   *Fixed.*
9. **Stored links could be any scheme** (`javascript:` in a photo or event
   cover URL). Not exploitable today because the app only puts them in
   `<img src>`, but one future `<a href>` would make it XSS. *Fixed:* `v.url`.
10. **Reset links in the server log.** Without `RESEND_API_KEY` the reset link
    is written to the log so an admin can pass it on. Anyone who can read the
    logs can take over that account within the hour. *Not changed* (it is the
    documented alpha workflow). Set up Resend before opening sign-ups.

### Low

11. **Rate limiter memory never shrank.** *Fixed:* expired windows are swept.
12. **Unlimited live-chat streams per user.** *Fixed:* 5 per user.
13. **API responses could be cached.** *Fixed:* `Cache-Control: no-store`.
14. **Sign-up says when an email is taken** (409). Kept for usability; the
    `auth` limit slows enumeration.
15. **Leaked keys: none found.** Scanned every branch's full history, the
    current tree, `.env.example`, Docker and deploy files and the built web
    bundle for Midtrans, Google, Resend, AWS, GitHub and private-key patterns.
    Only placeholders (`SB-Mid-server-xxxxxxxx`, `GOCSPX-xxxxxxxx`) and test
    passwords. Unrelated: branch `php-pagination-upload` has a local XAMPP
    login (`admin`/`admin`) in `koneksi.php`; harmless if that is only a
    local database, but the repo is public.

## Row-level security (RLS)

**Today RLS is not on, and turning it on alone would not protect anything.**
ROAMR does not use Supabase. The data is in Postgres (PGlite in development),
and only the API server talks to it, as one database role that owns the
tables. Postgres skips RLS for a table's owner, and the browser never gets
database credentials. So the protection RLS gives in Supabase, "a user can only
reach their own rows", is done here by the API: every route checks the session
and then ownership or role before it reads or writes (table above), and
`server/test/security.test.js` and `api.test.js` test those checks.

RLS becomes necessary if the browser (or any client) ever talks to the
database directly, for example through Supabase's auto-generated API. Then:

1. **Separate roles.** Tables owned by a migration role; the app connects as a
   role without `BYPASSRLS` and not the owner. Turn on RLS and force it:
   `ALTER TABLE x ENABLE ROW LEVEL SECURITY; ALTER TABLE x FORCE ROW LEVEL SECURITY;`
2. **Who is asking.** In Supabase, `auth.uid()` comes from the user's JWT, so
   `users.id` would become the Supabase auth UUID (or a `users.auth_id`
   column). Without Supabase, the API sets it per transaction:
   `SELECT set_config('app.user_id', $1, true)` and policies read
   `current_setting('app.user_id', true)::int`.
3. **Policies**, following the "who may do what" table, for example:

```sql
-- Notifications: only your own.
CREATE POLICY own_notifications ON notifications
  FOR ALL USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());

-- Activities: public ones, your own, or ones you take part in.
CREATE POLICY read_activities ON activity_plans FOR SELECT USING (
  visibility = 'public' OR creator_id = auth.uid()
  OR EXISTS (SELECT 1 FROM activity_participants p
             WHERE p.activity_id = id AND p.user_id = auth.uid() AND p.status = 'joined'));
CREATE POLICY host_changes_activity ON activity_plans
  FOR UPDATE USING (creator_id = auth.uid());

-- Chat: joined members read and write.
CREATE POLICY members_chat ON chat_messages FOR ALL USING (
  EXISTS (SELECT 1 FROM activity_participants p
          WHERE p.activity_id = chat_messages.activity_id
            AND p.user_id = auth.uid() AND p.status = 'joined'))
  WITH CHECK (user_id = auth.uid());

-- Payments: your own; community admins of the event see theirs.
CREATE POLICY read_payments ON event_payments FOR SELECT USING (
  user_id = auth.uid() OR EXISTS (
    SELECT 1 FROM events e JOIN community_members m ON m.community_id = e.community_id
    WHERE e.id = event_payments.event_id AND m.user_id = auth.uid()
      AND m.role = 'admin' AND m.status = 'member'));
-- No INSERT/UPDATE policy for clients: only the server (service role)
-- creates payments and applies Midtrans results.
```

4. **Never from the browser:** `sessions`, `password_resets`, `oauth_states`,
   `subscriptions` and payment status changes. Leave them without client
   policies (RLS on, no policy = no access) and use the service role key only
   on the server. The service role key, like `MIDTRANS_SERVER_KEY`, must
   never be in a `VITE_*` variable.
5. **Test it** by connecting as the app role with two different user ids and
   checking each can't see the other's rows, the same way
   `security.test.js` does through the API.
