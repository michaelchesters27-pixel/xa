# XAUUSD Expansion Continuation Scanner

This is a **new independent scanner project**. It is not an update to any existing scanner.

Use this with a **new Supabase project**, a **new Netlify project**, and a **new GitHub repository**.

## Strategy

**Asset:** XAUUSD / XAU/USD  
**Style:** expansion continuation, not reversal.

The scanner looks for:

1. **H1 bias**
   - H1 close above EMA50 = bullish bias.
   - H1 close below EMA50 = bearish bias.
   - Flat/compressed H1 price around EMA50 blocks trade ideas.

2. **M15 expansion**
   - Looks for a strong M15 displacement candle in the H1 bias direction.
   - The candle must break recent M15 structure.
   - The candle must have enough body size and ATR expansion.

3. **Controlled pullback**
   - After expansion, price must pull back into a continuation zone around the M15 midpoint/EMA area.
   - This is designed to stop the scanner chasing gold after the move is already too late.

4. **M5 continuation confirmation**
   - After the pullback, M5 must confirm continuation.
   - When confirmed, the scanner publishes a BUY STOP or SELL STOP order idea.

5. **Outcome monitoring**
   - If entry triggers before expiry, the idea becomes LIVE.
   - If TP is hit before SL, it logs WIN.
   - If SL is hit before TP, it logs LOSS.
   - If entry never triggers in time, it expires.

## Default schedule

Active trade-idea windows, UK time:

- London: **08:00–11:00**
- New York: **13:30–16:00**
- Active scan cadence: **every 5 minutes**
- Monitor mode: **17:00–22:00**, every **60 minutes**
- Weekends: off by default

The Netlify scheduled function wakes every 5 minutes Monday to Friday. The scanner itself decides whether it should run active logic, monitor-only logic, or stay idle based on the runtime settings.

## Default risk/reward and limits

- Set RR default: **1.5:1**
- Max London trade ideas: **1**
- Max New York trade ideas: **1**
- Cooldown after a new idea: **30 minutes**

You can edit these from the dashboard Runtime Settings panel.

## Runtime settings included

- London start/end
- New York start/end
- Active scan interval
- Monitor mode on/off
- Monitor start/end
- Monitor interval
- Set RR
- Max London trade ideas
- Max New York trade ideas
- H1 EMA length
- Expansion lookback candles
- Idea cooldown minutes
- Min expansion body %
- Min expansion ATR fraction
- Pullback zone ATR tolerance
- Recent swing lookback
- M5 confirmation lookback
- M15 trend filter on/off
- M15 trend EMA
- ATR/fixed buffers
- Entry/stop buffer controls
- Waiting-entry expiry
- Live-trade expiry

## Supabase setup

Use a **fresh Supabase project** for this scanner.

1. Open Supabase.
2. Create a new project.
3. Go to **SQL Editor**.
4. Open `supabase/sql/schema.sql` from this package.
5. Run the full SQL once.

This creates:

- `scanner_settings`
- `scanner_state`
- `trade_ideas`
- `scanner_runs`

Because this scanner uses a new Supabase project, you do **not** need any upgrade SQL from the old scanner.

## Netlify environment variables

Add these in the new Netlify project:

```txt
APP_TIMEZONE=Europe/London
TWELVEDATA_API_KEY=your_twelvedata_key
SUPABASE_URL=your_new_supabase_project_url
SUPABASE_SERVICE_ROLE_KEY=your_new_supabase_service_role_key
```

Use the **service role key** for `SUPABASE_SERVICE_ROLE_KEY`, not the anon key.

## Test links after deploy

Replace `YOUR-SITE.netlify.app` with the new Netlify site URL:

```txt
https://YOUR-SITE.netlify.app/.netlify/functions/state
https://YOUR-SITE.netlify.app/.netlify/functions/settings
https://YOUR-SITE.netlify.app/.netlify/functions/manual-scan?force=1
```

The dashboard button **Run Scan Now** uses the same manual scan function.

## Background scanning

The background scans run through Netlify Scheduled Functions:

- `scan-active` wakes every 5 minutes Monday to Friday.
- `scan-monitor` wakes every 5 minutes Monday to Friday.

The scanner will still work when your laptop is closed, provided the Netlify project is deployed and the environment variables are correct.

## Important

This package intentionally keeps the same dashboard style as the uploaded scanner but changes the strategy and project identity. Keep it in a separate GitHub repo, separate Netlify site, and separate Supabase project.
