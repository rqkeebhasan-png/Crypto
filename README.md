# Signaldesk

A percentage-only crypto signal tracker. It does not connect to exchange accounts and does not store balances, position sizes, or quantities. The app uses a public React/Vite dashboard, Supabase Postgres/Realtime/Edge Functions, and public Binance market data with a Bybit fallback.

## What it does

- Scans the top 50 USDT spot pairs by 24-hour quote volume using closed 15-minute candles.
- Looks for an EMA fast/slow bullish crossover, RSI inside the configured range, and closed-candle volume above its previous-candle average.
- Creates at most five open signals and never keeps two open signals for the same symbol.
- Closes open signals at take-profit, stop-loss, or maximum hold time, and stores the percentage return.
- Streams signal, setting, and scan-log changes to dashboard visitors. Open-signal prices refresh from public market APIs every 15 seconds.
- Falls back from Binance's public `data-api.binance.vision` endpoints to Bybit's public spot API.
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

   Alternatively, run `supabase/migrations/20261201000000_initial_schema.sql` and then `supabase/migrations/20261201010000_public_read_only_access.sql` in the Supabase SQL Editor, in that order.

4. No Supabase Auth setup is needed. The dashboard is public and read-only: visitors can view all signals and scan logs, but cannot write to the database or change settings from the UI. The anon key is designed for browser use; never expose the service-role key.

   If you already applied the original schema migration, apply `supabase/migrations/20261201010000_public_read_only_access.sql` to grant anonymous reads and remove settings write access from browser roles.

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

## Free-tier notes

Supabase and Vercel free-tier limits, authentication/email delivery limits, and exchange public API limits can change. One scan per minute checks 50 pairs, uses no exchange API key, and will switch providers if Binance is unavailable. Realtime and cron execution are subject to the selected Supabase plan's quotas.
