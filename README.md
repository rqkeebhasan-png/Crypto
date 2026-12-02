# Signaldesk

A percentage-only crypto signal tracker. It does not connect to exchange accounts and does not store balances, position sizes, or quantities. The app uses a public React/Vite dashboard, Supabase Postgres/Realtime/Edge Functions, and public Binance market data with a Bybit fallback.

## What it does

- Scans the top 50 USDT spot pairs by 24-hour quote volume using closed 15-minute candles.
- Looks for an EMA fast/slow bullish crossover, RSI inside the configured range, and closed-candle volume above its previous-candle average.
- Creates at most five open signals and never keeps two open signals for the same symbol.
- Closes open signals at take-profit, stop-loss, or maximum hold time, and stores the percentage return.
- Streams signal, setting, and scan-log changes to dashboard visitors. Open-signal prices refresh from public market APIs every 15 seconds.
- Falls back from Binance's public `data-api.binance.vision` endpoints to Bybit's public spot API.
- Runs a separate Binance USDT-perpetual top-gainer second-leg scanner. It publishes setup stages to a read-only watchlist and does not create entries, stops, targets, position sizes, or quantities.
- Allows anonymous read-only access to dashboard data. Settings are read-only in the app; scanner writes use the Edge Function's service-role key.

Default strategy settings are a 3% take-profit, 1.5% stop-loss, 240-minute maximum hold, EMA 9/21, RSI 14 with a 50–65 range, and 1.5x the previous 20-candle average volume. Percentages are entered as percentage points (for example, `3` means 3%).

## 1. Create a Supabase project

1. Create a free Supabase project and copy its project URL and anon/publishable key.
2. In **Project Settings → API → JWT Settings / API Keys**, keep the service-role key private. Never put it in the Vite app or Vercel environment.
3. Apply the database migration from this repository:

   ```powershell
   npx.cmd supabase login
   npx.cmd supabase link --project-ref YOUR_PROJECT_REF
   npx.cmd supabase db push
   ```

   Alternatively, run `supabase/migrations/20261201000000_initial_schema.sql`, `supabase/migrations/20261201010000_public_read_only_access.sql`, and `supabase/migrations/20261202000000_top_gainer_second_leg.sql` in the Supabase SQL Editor, in that order.

   Manually running SQL does not record migration history. After applying each migration manually, register only the versions that were actually applied with `npx.cmd supabase migration repair --status applied 20261201000000 20261201010000 20261202000000 --remote`; otherwise a later `db push` may try to recreate existing tables.

4. No Supabase Auth setup is needed. The dashboard is public and read-only: visitors can view all signals and scan logs, but cannot write to the database or change settings from the UI. The anon key is designed for browser use; never expose the service-role key.

   If you already applied the original schema and public-access migrations, apply `supabase/migrations/20261202000000_top_gainer_second_leg.sql` before deploying the updated scanner.

## 2. Deploy and schedule the scanner

Install the Supabase CLI if needed, then deploy the Edge Function:

`SUPABASE_URL` is provided to Edge Functions by Supabase. Set the private service-role key and generate a random scanner secret. On PowerShell:

```powershell
$bytes = New-Object byte[] 32
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$scannerSecret = [Convert]::ToBase64String($bytes)
npx.cmd supabase functions deploy market-scanner --no-verify-jwt
npx.cmd supabase secrets set "SCANNER_SECRET=$scannerSecret"
npx.cmd supabase secrets set "SUPABASE_SERVICE_ROLE_KEY=YOUR_SERVICE_ROLE_KEY"
Write-Output $scannerSecret
```

On macOS/Linux, use `scanner_secret="$(openssl rand -base64 32)"`, then deploy with `npx supabase functions deploy market-scanner --no-verify-jwt` and set `SCANNER_SECRET="$scanner_secret"` and `SUPABASE_SERVICE_ROLE_KEY="YOUR_SERVICE_ROLE_KEY"` with `npx supabase secrets set`. Use that same generated secret in the Vault setup below. Never expose this secret or the service-role key in the Vite app, source control, or Vercel variables.

Enable the `pg_cron`, `pg_net`, and `vault` extensions from **Database → Extensions** if they are not enabled. In the SQL Editor, store the project URL and the exact same scanner secret as Vault secrets:

```sql
select vault.create_secret('https://YOUR_PROJECT_REF.supabase.co', 'signaldesk_project_url');
select vault.create_secret('YOUR_SCANNER_SECRET', 'signaldesk_scanner_secret');
```

Schedule the scan once per minute. Replace `YOUR_PROJECT_REF` with the project reference; the function URL is not secret:

```sql
select cron.schedule(
  'signaldesk-market-scan',
  '* * * * *',
  $job$
    select net.http_post(
      url := (select decrypted_secret from vault.decrypted_secrets where name = 'signaldesk_project_url')
        || '/functions/v1/market-scanner',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-scanner-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'signaldesk_scanner_secret')
      ),
      body := '{}'::jsonb
    );
  $job$
);
```

To run every five minutes instead, use `*/5 * * * *`. Check **Database → Cron Jobs** and the `scan_logs` table to confirm successful runs. The Edge Function also accepts a manual `POST` with the `x-scanner-secret` header.

## 3. Run the dashboard locally

```powershell
npm.cmd install
Copy-Item .env.example .env.local
```

Set the project URL and anon key in `.env.local` or `.env` in the project root (Vite loads both):

```dotenv
VITE_SUPABASE_URL=https://YOUR_PROJECT_REF.supabase.co
VITE_SUPABASE_ANON_KEY=YOUR_SUPABASE_ANON_KEY
```

Restart the dev server after changing the env file, then start the app:

```powershell
npm.cmd run dev
```

The dashboard opens without a sign-in screen. **Strategy settings** displays the active parameters in read-only mode. To edit them, run an update from the Supabase SQL Editor, for example:

```sql
update public.settings
set tp_pct = 3.5, sl_pct = 1.5
where id = 1;
```

The database checks configured value ranges, and the dashboard receives the update through Realtime.

## 4. Deploy the dashboard to GitHub Pages

The dashboard is a static Vite site. The scanner continues to run on Supabase independently of the website host.

1. Create a GitHub repository for this project. For free GitHub Pages hosting, make the repository public. Do not commit `.env` or any service-role/scanner secrets; `.env` is gitignored.
2. In the repository, open **Settings → Secrets and variables → Actions** and add these repository secrets:
   - `VITE_SUPABASE_URL`: your Supabase project URL.
   - `VITE_SUPABASE_ANON_KEY`: your Supabase anon/publishable key. This key is intended for browser use; anonymous database access is read-only.
3. Push the project to the repository's `main` branch. The included `.github/workflows/deploy-pages.yml` builds the Vite app and deploys it to GitHub Pages on each push.
4. In **Settings → Pages**, choose **GitHub Actions** as the build and deployment source if it is not selected automatically.
5. Once the Actions workflow finishes, open the Pages URL shown in the workflow's deployment environment.

The workflow builds for a project-site URL (`https://OWNER.github.io/REPOSITORY/`). For a user/organization site repository named `OWNER.github.io`, change the workflow's `VITE_BASE_PATH` to `/`.

## Scanner behavior and operations

- The scanner reads the last **closed** candle so an in-progress 15-minute bar cannot trigger a premature crossover.
- Volume is compared with the configured number of candles immediately before the signal candle.
- Entry uses the latest public ticker price; TP/SL thresholds are derived from that entry price. When a threshold is reached, the exit is recorded at the current ticker price. A timed-out signal also exits at the current ticker price.
- If an open symbol is outside the current top 50, its current price is requested directly before evaluating its exit.
- API requests use bounded retries and respect short `Retry-After` delays for rate limits. If Binance data cannot be retrieved, the complete scan switches to Bybit; failures and deferred price checks are visible in `scan_logs`.
- Signal creation is serialized in Postgres and enforces the five-open limit and one-open-per-symbol constraint, including when scans overlap.
- Win rate is wins divided by all closed signals (including timeouts and losses). Average and total returns include every closed signal's `result_pct`.
- The dashboard displays up to 200 most recent signals; the headline performance metrics are aggregated in Postgres over all closed signals.

## Top gainer second-leg watchlist

The second-leg detector runs alongside the original spot EMA scanner. It uses Binance USDⓈ-M USDT perpetuals only (the spot EMA scanner's Bybit fallback does not apply to this strategy) and writes to the separate `gainer_watchlist` table. An active setup is a watchlist observation, not a trade or recommendation.

The initial `20261202000000_top_gainer_second_leg.sql` migration adds strategy settings, scan counts, and a public-read-only Realtime watchlist. Apply all migrations with `npx.cmd supabase db push`; if running SQL manually, apply the initial schema, public-read-only migration, and then the second-leg migration in timestamp order. Do not deploy the updated Edge Function until the migration has been applied.

Default filters and lifecycle:

- 24-hour gain of at least 20%, at least $20 million USDT quote volume, and an active Binance `TRADING` contract with no monitoring tag.
- At most 25 active contracts, retained for up to four days. A candidate needs a 1-hour swing impulse of at least 20%, average impulse candle body/range of at least 0.6, and average impulse volume at least 3x the preceding 20-candle average.
- The impulse requires a pullback swing and a heuristic order-block or fair-value-gap overlap with the 0.5–0.7 retracement band. Retracement from 0.7 to 0.786 is marked weak; beyond 0.786 or below the swing low is invalidated.
- A rough daily swing-high supply estimate enforces the 1.5x room-to-run filter. Funding at or above 0.05% per 8 hours and 24-hour open-interest growth at or above 20% are excluded. Missing OI history prevents a new setup from being evaluated.
- The default confirmation timeframe is 15 minutes. A sweep requires a wick below the latest eligible minor swing low and a close back above it, followed by an impulsive close above the last detected lower high. Settings allow choosing 1h confirmation or a close-reclaim sweep.
- The dashboard labels states such as waiting for retracement, waiting for sweep/MSS, and confirmed. Confirmation does not produce an entry or any exit/position parameters.

Swing points, order blocks, FVGs, and higher-timeframe supply are simplified candle-based heuristics. They do not identify exchange order flow or reliably replace chart review; interpret every setup manually. Binance's announced futures delisting schedule requires an API key, so the no-key scanner can exclude contracts after they stop appearing as tradable but cannot guarantee exclusion of future scheduled delistings in advance. The futures scanner records its scan and confirmation counts and isolates futures scan failures from the existing spot signal scanner.

## Free-tier notes

Supabase and Vercel free-tier limits, authentication/email delivery limits, and exchange public API limits can change. One scan per minute checks 50 pairs, uses no exchange API key, and will switch providers if Binance is unavailable. Realtime and cron execution are subject to the selected Supabase plan's quotas.
