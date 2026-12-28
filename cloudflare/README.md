# Twentyflare

The official [Twenty](https://github.com/twentyhq/twenty) image, unmodified, running on Cloudflare and only while someone is using it.

Everything specific to this setup lives in `cloudflare/`. No upstream file is edited.

## How it works

| Piece | Job |
| --- | --- |
| Worker (`src/index.ts`) | Front door. Sets the client IP headers and hands every request to one Durable Object. |
| Durable Object `Crm` | Owns the single container. Starts it on demand and stops it after 10 minutes without a real request. |
| Waking page (`src/waking-page.ts`) | What a browser sees during a cold start. Only its script wakes the container, so crawlers do not. |
| Open tabs (`src/background.ts`) | Twenty tabs send heartbeats and hold an event stream. The Durable Object answers these itself while the container sleeps, so a forgotten tab costs nothing. |
| Container | Twenty's server and worker, Postgres 18 and Redis in one place. |
| R2 bucket | All durable data: `pgbackrest/` (database), `state/` (job queue), `backups/` (daily `pg_dump`), and Twenty's uploaded files. |
| Cron Trigger | Once a day: wakes the container so overdue jobs run, and writes a backup. |

The container's disk is empty on every start. `container/entrypoint.sh` restores Postgres from R2 with pgBackRest, then starts Twenty.

**What a crash can lose.** A normal stop loses nothing. While running, Postgres sends its change log to R2 at least every 30 seconds, so a hard crash loses roughly the last 30 to 60 seconds, plus queued background jobs.

**What does not run while it sleeps.** Scheduled workflows and email or calendar sync. Overdue jobs run at the next wake.

## First deploy

Prerequisites: Workers Paid plan, `zaxx.dev` on the account, Docker running, `wrangler login`.

```sh
cd cloudflare
npm ci
export CLOUDFLARE_ACCOUNT_ID=<account id>    # the login can see several accounts

# 1. Bucket, and an R2 API token (Object Read & Write) scoped to this bucket only
npx wrangler r2 bucket create twentyflare-data
npx wrangler r2 bucket lifecycle add twentyflare-data dumps backups/ --expire-days 30

# 2. Secrets
npx wrangler secret put R2_ACCESS_KEY_ID
npx wrangler secret put R2_SECRET_ACCESS_KEY
npx wrangler secret put APP_SECRET         # openssl rand -base64 32
npx wrangler secret put ENCRYPTION_KEY     # openssl rand -base64 32
npx wrangler secret put OPS_TOKEN          # openssl rand -hex 32

# 3. Deploy
npx wrangler deploy --var R2_ENDPOINT:https://$CLOUDFLARE_ACCOUNT_ID.r2.cloudflarestorage.com
```

**Keep a copy of `ENCRYPTION_KEY` in a password manager.** Data encrypted with it cannot be read without it, even from a backup.

**Sign up immediately.** The first person to sign up creates the workspace and becomes server admin. After that, new people need an invitation. To avoid the race, set up Cloudflare Access (below) before the first deploy.

The first start creates the database and takes about 100 seconds. Later cold starts take 30 to 50: up to 15 to restore the database, the rest is Twenty's server starting. The first start after a deploy also downloads the image, about 30 more.

### Cloudflare Access

Access guards the hostname, so `workers_dev` and `preview_urls` must stay off in `wrangler.jsonc`. It has two applications. The first has six public path overrides, for MCP:

| Path | Who gets in |
| --- | --- |
| `20.zaxx.dev` | One email address, signing in with a passkey (the only login method allowed) |
| `/mcp`, `/oauth/register`, `/oauth/token`, `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp` | Anyone. Twenty checks the token itself. |
| `20.zaxx.dev/__ops` | A service token, for the commands under Operations. It expires after a year. |

To enroll or replace the passkey, open the site, choose **Sign in with a passkey**, then **Don't have a passkey? Set one up**. Access emails a code once. Other API clients and webhooks are blocked unless you open their path too.

### MCP

Twenty has its own MCP server with OAuth at `https://20.zaxx.dev/mcp`. To connect Claude Code:

```sh
claude mcp add --transport http --scope user twenty https://20.zaxx.dev/mcp
```

Then run `/mcp` and sign in. For Claude on the web or desktop, add the same address as a custom connector.

- `/oauth/authorize`, where a connection is approved, is not public. So nobody gets a token without the passkey and a Twenty login. A connected client has the same permissions as the user who approved it.
- `src/public-paths.ts` must list exactly the paths that Access leaves open. It answers calls without a token, and serves the discovery documents from a saved copy, so strangers do not wake the container. A call to `/oauth/register` or `/oauth/token`, or one with a made-up token, still can.
- The first call after a sleep waits for the cold start. If a client gives up, try again.

### Email (optional)

Any variable or secret named `EMAIL_*` is passed to Twenty. For Resend: `EMAIL_DRIVER=SMTP`, `EMAIL_SMTP_HOST=smtp.resend.com`, `EMAIL_SMTP_PORT=465`, `EMAIL_SMTP_USER=resend`, `EMAIL_FROM_ADDRESS`, `EMAIL_FROM_NAME`, and the secret `EMAIL_SMTP_PASSWORD`. Without it, invitations and password resets are only written to the log.

## Upgrades

Change the image tag in `Dockerfile`, run `./smoke/cycle.sh`, back up (below), deploy, then `/__ops/sleep` so the next request starts the new version. The entrypoint sees the version change, takes a restore point, and migrates.

- Do not go back to an older tag after a migration. Restore the database to before the upgrade instead.
- Never change `postgresql18` in the Dockerfile. A new Postgres major version cannot read the old data; that needs a dump and restore.
- "Upgrade history is out of order" in the log means the clock stepped back during a migration. If Twenty then reports missing tables, restore to before the upgrade and run it again.

## Operations

```sh
# ops.curl, readable only by you, holds three lines:
#   header = "Authorization: Bearer <OPS_TOKEN>"
#   header = "CF-Access-Client-Id: <service token id>"
#   header = "CF-Access-Client-Secret: <service token secret>"
curl -K ops.curl https://20.zaxx.dev/__ops/status            # running? open tabs? last start time?
curl -K ops.curl -X POST https://20.zaxx.dev/__ops/backup    # back up now
curl -K ops.curl -X POST https://20.zaxx.dev/__ops/sleep     # save to R2 and stop
```

After a deploy, wait until `status` shows the new version before starting the container; for up to 5 minutes a busy Durable Object keeps its old code and starts the old image.

## Restore

Two weekly full backups and everything between them are kept, so any moment in the last one to two weeks can be restored.

**The container refuses to start** if it cannot read the backup repository, or finds one with no usable backup. That is deliberate: the alternative is a new, empty CRM replacing the real one. Fix the credentials or the repository. Only if there was never any data in it, delete the `pgbackrest/` prefix and start again.

**From a daily dump:** download `backups/YYYY-MM-DD.dump` and run `pg_restore -d <database>` on any Postgres 18.

**To a point in time:** on a machine with Docker, start the image with `--entrypoint bash`, the same `R2_*` and `AWS_*` variables as the container, then:

```sh
. /twentyflare/env.sh && mkdir -p -m 700 $PGDATA && chown postgres $PGDATA
su-exec postgres pgbackrest restore --type=time --target="2027-01-15 09:00:00+00" --target-action=promote
```

Start Postgres on it, check the data, and dump it with `pg_dump`.

## Testing

```sh
./smoke/cycle.sh      # storage cycle against a local S3 server, about 2.5 minutes
npm run typecheck
```

`wrangler dev` cannot run the container on stock WSL2. Run the image yourself (see `start` in `smoke/cycle.sh`; add `-p 127.0.0.1:13100:3000`, `SERVER_URL` and `AUTH_COOKIE_ALLOWED_ORIGINS` set to `http://localhost:8799`), put `DEV_UPSTREAM=http://127.0.0.1:13100` in `.dev.vars`, and use `npm run dev`.
