const { DateTime } = require('luxon');
const { createSupabaseAdmin } = require('./supabase');
const { DEFAULT_SETTINGS, mergeSettings } = require('./default-settings');
const { ema, atr, round, clamp } = require('./math');

const SYMBOL = 'XAU/USD';
const PAIR = 'XAUUSD';
const SCANNER_CODE = 'xauusd-expansion-continuation-background';
const APP_TZ = process.env.APP_TIMEZONE || 'Europe/London';

function jsonHeaders() {
  return {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  };
}

function parseTimeToMinutes(text) {
  const [h, m] = String(text || '00:00').split(':').map((v) => Number(v || 0));
  return h * 60 + m;
}

function nowLocal() {
  return DateTime.now().setZone(APP_TZ);
}

function weekdayAllowed(settings, local) {
  if (settings.weekendScanning) return true;
  return local.weekday >= 1 && local.weekday <= 5;
}

function insideWindow(local, startText, endText) {
  const minutes = local.hour * 60 + local.minute;
  const start = parseTimeToMinutes(startText);
  const end = parseTimeToMinutes(endText);
  return minutes >= start && minutes < end;
}

function getScheduleState(settings, local) {
  const london = weekdayAllowed(settings, local) && insideWindow(local, settings.londonSession.start, settings.londonSession.end);
  const newYork = weekdayAllowed(settings, local) && insideWindow(local, settings.newYorkSession.start, settings.newYorkSession.end);
  const activeWindow = london || newYork;
  const monitorWindow = weekdayAllowed(settings, local) && settings.monitorEnabled && insideWindow(local, settings.monitorStart, settings.monitorEnd);
  return {
    london,
    newYork,
    activeWindow,
    monitorWindow,
    sessionName: london ? 'LONDON' : newYork ? 'NEW_YORK' : monitorWindow ? 'MONITOR' : 'OFF',
    mode: activeWindow ? 'ACTIVE' : monitorWindow ? 'MONITOR' : 'IDLE',
  };
}

function minutesOfDay(local) {
  return local.hour * 60 + local.minute;
}

function isAlignedFromWindowStart(local, startText, intervalMin) {
  const safe = Math.max(1, Number(intervalMin || 1));
  const diff = minutesOfDay(local) - parseTimeToMinutes(startText);
  return diff >= 0 && diff % safe === 0;
}

function isWithinDueSlot(local, startText, intervalMin) {
  const safe = Math.max(5, Number(intervalMin || 5));
  const diff = minutesOfDay(local) - parseTimeToMinutes(startText);
  if (diff < 0) return false;
  if (safe <= 5) return true;
  return diff % safe < 5;
}

function isActiveDue(settings, local) {
  const schedule = getScheduleState(settings, local);
  return (
    (schedule.london && isWithinDueSlot(local, settings.londonSession.start, settings.activeScanIntervalMin)) ||
    (schedule.newYork && isWithinDueSlot(local, settings.newYorkSession.start, settings.activeScanIntervalMin))
  );
}

function isMonitorDue(settings, local) {
  const schedule = getScheduleState(settings, local);
  return schedule.monitorWindow && isWithinDueSlot(local, settings.monitorStart, settings.monitorScanIntervalMin);
}

function isPlannedActiveDue(settings, local) {
  const schedule = getScheduleState(settings, local);
  return (
    (schedule.london && isAlignedFromWindowStart(local, settings.londonSession.start, settings.activeScanIntervalMin)) ||
    (schedule.newYork && isAlignedFromWindowStart(local, settings.newYorkSession.start, settings.activeScanIntervalMin))
  );
}

function isPlannedMonitorDue(settings, local) {
  const schedule = getScheduleState(settings, local);
  return schedule.monitorWindow && isAlignedFromWindowStart(local, settings.monitorStart, settings.monitorScanIntervalMin);
}

function isDueTrigger(trigger, settings, local, force = false) {
  if (force) return true;
  if (trigger === 'MANUAL') return true;
  if (trigger === 'ACTIVE') return isActiveDue(settings, local);
  if (trigger === 'MONITOR') return isMonitorDue(settings, local);
  return isActiveDue(settings, local) || isMonitorDue(settings, local);
}

function computeNextScanText(settings, local) {
  for (let i = 1; i <= 7 * 24 * 60; i += 1) {
    const candidate = local.plus({ minutes: i }).startOf('minute');
    if (!weekdayAllowed(settings, candidate)) continue;
    if (isPlannedActiveDue(settings, candidate) || isPlannedMonitorDue(settings, candidate)) {
      return candidate.toFormat('HH:mm');
    }
  }
  return '--';
}

function getTwelveDataKey() {
  const raw = process.env.TWELVEDATA_API_KEY || process.env.TWELVE_DATA_API_KEY || '';
  return String(raw).trim().replace(/^['"']|['"']$/g, '');
}

async function fetchSeries(interval, outputsize = 180) {
  const key = getTwelveDataKey();
  if (!key) throw new Error('Missing TWELVEDATA_API_KEY');
  const url = new URL('https://api.twelvedata.com/time_series');
  url.searchParams.set('symbol', SYMBOL);
  url.searchParams.set('interval', interval);
  url.searchParams.set('outputsize', String(outputsize));
  url.searchParams.set('timezone', 'UTC');
  url.searchParams.set('apikey', key);

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`Twelve Data HTTP ${res.status}`);
  const json = await res.json();
  if (json.status === 'error') throw new Error(json.message || 'Twelve Data error');

  const values = Array.isArray(json.values) ? json.values.slice().reverse() : [];
  return values.map((row) => ({
    datetime: row.datetime,
    open: Number(row.open),
    high: Number(row.high),
    low: Number(row.low),
    close: Number(row.close),
    volume: Number(row.volume || 0),
  }));
}

function toLocal(candle) {
  return DateTime.fromSQL(candle.datetime, { zone: 'utc' }).setZone(APP_TZ);
}

function lastClosed(candles, local) {
  const cutoff = local.startOf('minute').toMillis();
  return candles.filter((c) => toLocal(c).toMillis() < cutoff);
}

function buildDailyLevels(m15, local) {
  const byDate = new Map();
  for (const candle of m15) {
    const d = toLocal(candle).toISODate();
    if (!byDate.has(d)) byDate.set(d, []);
    byDate.get(d).push(candle);
  }
  const dates = Array.from(byDate.keys()).sort();
  const today = local.toISODate();
  const prevDate = dates.filter((d) => d < today).at(-1);

  const prevDay = prevDate ? byDate.get(prevDate) : [];
  const todayRows = byDate.get(today) || [];

  const prevDayHigh = prevDay.length ? Math.max(...prevDay.map((c) => c.high)) : null;
  const prevDayLow = prevDay.length ? Math.min(...prevDay.map((c) => c.low)) : null;

  const asiaRows = todayRows.filter((c) => {
    const t = toLocal(c);
    const minutes = t.hour * 60 + t.minute;
    return minutes >= 0 && minutes < parseTimeToMinutes('08:00');
  });

  const londonRows = todayRows.filter((c) => {
    const t = toLocal(c);
    const minutes = t.hour * 60 + t.minute;
    return minutes >= parseTimeToMinutes('08:00') && minutes < parseTimeToMinutes('13:30');
  });

  const newYorkRows = todayRows.filter((c) => {
    const t = toLocal(c);
    const minutes = t.hour * 60 + t.minute;
    return minutes >= parseTimeToMinutes('13:30');
  });

  return {
    prevDayHigh: prevDayHigh == null ? null : round(prevDayHigh),
    prevDayLow: prevDayLow == null ? null : round(prevDayLow),
    asiaHigh: asiaRows.length ? round(Math.max(...asiaRows.map((c) => c.high))) : null,
    asiaLow: asiaRows.length ? round(Math.min(...asiaRows.map((c) => c.low))) : null,
    londonHigh: londonRows.length ? round(Math.max(...londonRows.map((c) => c.high))) : null,
    londonLow: londonRows.length ? round(Math.min(...londonRows.map((c) => c.low))) : null,
    newYorkHigh: newYorkRows.length ? round(Math.max(...newYorkRows.map((c) => c.high))) : null,
    newYorkLow: newYorkRows.length ? round(Math.min(...newYorkRows.map((c) => c.low))) : null,
  };
}

function buildRoundLevels(price) {
  if (!Number.isFinite(price)) return [];
  const step = 10;
  const nearest = Math.round(price / step) * step;
  return [nearest - step, nearest, nearest + step].map((v, idx) => ({
    name: idx === 0 ? 'Round -10' : idx === 1 ? 'Nearest Round' : 'Round +10',
    price: round(v),
    type: 'ROUND',
  }));
}

function buildSwingLevels(m15, settings) {
  const lookback = Math.max(8, Number(settings.recentSwingLookback || 24));
  const rows = m15.slice(-lookback);
  if (!rows.length) return [];
  return [
    { name: 'Recent M15 Swing High', price: round(Math.max(...rows.map((c) => c.high))), type: 'SWING' },
    { name: 'Recent M15 Swing Low', price: round(Math.min(...rows.map((c) => c.low))), type: 'SWING' },
  ];
}

function buildReferenceLevels(m15, latestPrice, settings, local) {
  const daily = buildDailyLevels(m15, local);
  const base = [
    { name: 'Previous Day High', price: daily.prevDayHigh, type: 'PDH' },
    { name: 'Previous Day Low', price: daily.prevDayLow, type: 'PDL' },
    { name: 'Asia High', price: daily.asiaHigh, type: 'ASIA' },
    { name: 'Asia Low', price: daily.asiaLow, type: 'ASIA' },
    { name: 'London High', price: daily.londonHigh, type: 'SESSION' },
    { name: 'London Low', price: daily.londonLow, type: 'SESSION' },
    { name: 'New York High', price: daily.newYorkHigh, type: 'SESSION' },
    { name: 'New York Low', price: daily.newYorkLow, type: 'SESSION' },
    ...buildSwingLevels(m15, settings),
    ...buildRoundLevels(latestPrice),
  ];

  const deduped = [];
  const seen = new Set();
  for (const level of base) {
    if (level.price == null) continue;
    const key = `${level.type}:${round(level.price, 1)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(level);
  }
  return { levels: deduped, daily };
}

function candleBodyPct(candle) {
  const range = candle.high - candle.low;
  if (!range) return 0;
  return Math.abs(candle.close - candle.open) / range;
}

function buildBias(h1, settings) {
  const closes = h1.map((c) => c.close);
  const ema50Arr = ema(closes, settings.h1EmaLength || 50);
  const atrArr = atr(h1, 14);
  const latest = h1.at(-1);
  const prev = h1.at(-2);
  const ema50 = ema50Arr.at(-1);
  const prevEma50 = ema50Arr.at(-2);
  const h1Atr = atrArr.at(-1);

  if (!latest || !prev || ema50 == null || prevEma50 == null || h1Atr == null) {
    return { bias: 'NEUTRAL', flat: true, ema50: round(ema50), slope: null, atr: round(h1Atr), reason: 'Not enough H1 data' };
  }

  const slope = ema50 - prevEma50;
  const distance = latest.close - ema50;
  const absDistance = Math.abs(distance);
  const flatThreshold = h1Atr * Number(settings.h1FlatAtrFraction || 0.04);
  const compressionThreshold = h1Atr * 0.04;
  const flat = Math.abs(slope) < flatThreshold && absDistance < compressionThreshold;

  let bias = 'NEUTRAL';
  if (!flat && latest.close > ema50) bias = 'BULLISH';
  if (!flat && latest.close < ema50) bias = 'BEARISH';

  const slopeText = slope > 0 ? 'rising' : slope < 0 ? 'falling' : 'flat';
  return {
    bias,
    flat,
    ema50: round(ema50),
    slope: round(slope, 3),
    atr: round(h1Atr),
    priceVsEma: round(distance),
    reason: flat
      ? 'H1 price is compressed around EMA50, so bias is neutral'
      : `${bias} by H1 close versus EMA50; EMA50 is ${slopeText}`,
  };
}

function buildM15Trend(m15, settings, bias) {
  if (!settings.m15TrendEnabled) {
    return { passed: true, direction: 'DISABLED', reason: 'M15 trend filter is disabled' };
  }

  const length = Math.max(5, Number(settings.m15TrendEmaLength || 20));
  const closes = m15.map((c) => c.close);
  const emaArr = ema(closes, length);
  const latest = m15.at(-1);
  const prevEma = emaArr.at(-2);
  const trendEma = emaArr.at(-1);

  if (!latest || trendEma == null || prevEma == null || bias === 'NEUTRAL') {
    return { passed: false, direction: 'NEUTRAL', ema: round(trendEma), reason: 'Not enough M15 trend data' };
  }

  const slope = trendEma - prevEma;
  const bullish = latest.close > trendEma && slope >= 0;
  const bearish = latest.close < trendEma && slope <= 0;
  const passed = (bias === 'BULLISH' && bullish) || (bias === 'BEARISH' && bearish);
  const direction = bullish ? 'BULLISH' : bearish ? 'BEARISH' : 'NEUTRAL';

  return {
    passed,
    direction,
    ema: round(trendEma),
    slope: round(slope, 3),
    reason: passed
      ? `M15 EMA${length} trend agrees with ${bias} H1 bias`
      : `M15 EMA${length} trend does not agree with ${bias} H1 bias yet`,
  };
}

function resolveTradeBuffers(settings, m5) {
  const m5Atr = atr(m5, 14).at(-1);
  const minEntryBuffer = Math.max(0, Number(settings.m5EntryBuffer || 0));
  const minStopBuffer = Math.max(0, Number(settings.stopBuffer || 0));

  if (settings.useAtrBuffers && Number.isFinite(m5Atr)) {
    const entryByAtr = m5Atr * Number(settings.entryAtrFraction || 0.08);
    const stopByAtr = m5Atr * Number(settings.stopAtrFraction || 0.15);
    return {
      mode: 'ATR',
      m5Atr: round(m5Atr),
      entryBuffer: round(Math.max(minEntryBuffer, entryByAtr), 3),
      stopBuffer: round(Math.max(minStopBuffer, stopByAtr), 3),
      minEntryBuffer: round(minEntryBuffer, 3),
      minStopBuffer: round(minStopBuffer, 3),
      entryAtrFraction: Number(settings.entryAtrFraction || 0.08),
      stopAtrFraction: Number(settings.stopAtrFraction || 0.15),
    };
  }

  return {
    mode: 'FIXED',
    m5Atr: Number.isFinite(m5Atr) ? round(m5Atr) : null,
    entryBuffer: round(minEntryBuffer, 3),
    stopBuffer: round(minStopBuffer, 3),
    minEntryBuffer: round(minEntryBuffer, 3),
    minStopBuffer: round(minStopBuffer, 3),
    entryAtrFraction: Number(settings.entryAtrFraction || 0.08),
    stopAtrFraction: Number(settings.stopAtrFraction || 0.15),
  };
}

function findNearestBreakoutLevel(direction, candle, referenceLevels) {
  const relevant = (referenceLevels || []).filter((level) => Number.isFinite(Number(level.price))).filter((level) => {
    const name = String(level.name || '').toLowerCase();
    if (direction === 'BUY') return name.includes('high') || level.type === 'PDH' || (level.type === 'ROUND' && Number(level.price) <= candle.close);
    return name.includes('low') || level.type === 'PDL' || (level.type === 'ROUND' && Number(level.price) >= candle.close);
  });

  if (!relevant.length) return null;
  relevant.sort((a, b) => Math.abs(Number(a.price) - candle.close) - Math.abs(Number(b.price) - candle.close));
  return relevant[0];
}

function findExpansionSetup(m15, referenceLevels, biasObj, trendObj, settings) {
  const bias = biasObj.bias;
  const m15Atr = atr(m15, 14).at(-1);
  const ema20Arr = ema(m15.map((c) => c.close), settings.m15TrendEmaLength || 20);
  const lookback = Math.max(3, Number(settings.expansionLookbackCandles || 8));

  if (!m15.length || m15Atr == null || bias === 'NEUTRAL') {
    return { found: false, near: false, reason: bias === 'NEUTRAL' ? 'H1 bias is not tradable' : 'Not enough M15 data', atr: round(m15Atr) };
  }

  if (trendObj && !trendObj.passed) {
    return { found: false, near: false, reason: trendObj.reason || 'M15 trend filter is not aligned', atr: round(m15Atr) };
  }

  const minBody = Number(settings.minExpansionBodyPct || 0.55);
  const minRange = m15Atr * Number(settings.minExpansionAtrFraction || 0.65);
  const minBreak = m15Atr * Number(settings.minBreakoutAtrFraction || 0.1);
  const firstCandidateIndex = Math.max(1, m15.length - lookback);
  const candidates = [];
  let nearestBreakout = null;

  for (let i = firstCandidateIndex; i < m15.length; i += 1) {
    const candle = m15[i];
    const prior = m15.slice(Math.max(0, i - Math.max(8, Number(settings.recentSwingLookback || 24))), i);
    if (prior.length < 6) continue;

    const priorHigh = Math.max(...prior.map((c) => c.high));
    const priorLow = Math.min(...prior.map((c) => c.low));
    const range = candle.high - candle.low;
    const body = candleBodyPct(candle);
    const refLevel = findNearestBreakoutLevel(bias === 'BULLISH' ? 'BUY' : 'SELL', candle, referenceLevels);

    if (bias === 'BULLISH') {
      const breakoutDistance = candle.close - priorHigh;
      const nearDistance = priorHigh - candle.close;
      if (!nearestBreakout || Math.abs(nearDistance) < nearestBreakout.distance) {
        nearestBreakout = { direction: 'BUY', levelName: 'Recent M15 Breakout High', levelPrice: round(priorHigh), distance: round(Math.abs(nearDistance), 3) };
      }
      const valid = candle.close > candle.open && body >= minBody && range >= minRange && breakoutDistance >= minBreak;
      if (valid) {
        candidates.push({
          direction: 'BUY',
          index: i,
          expansionCandle: candle,
          expansionExtreme: candle.high,
          expansionBase: Math.min(candle.open, candle.low),
          breakoutLevel: round(priorHigh),
          referenceLevel: refLevel,
          ema20: round(ema20Arr[i]),
          bodyPct: Number(body.toFixed(2)),
          rangeAtr: Number((range / m15Atr).toFixed(2)),
          breakoutAtr: Number((breakoutDistance / m15Atr).toFixed(2)),
          score: body + (range / m15Atr) + (breakoutDistance / m15Atr) + (i / m15.length) * 0.1,
        });
      }
    }

    if (bias === 'BEARISH') {
      const breakoutDistance = priorLow - candle.close;
      const nearDistance = candle.close - priorLow;
      if (!nearestBreakout || Math.abs(nearDistance) < nearestBreakout.distance) {
        nearestBreakout = { direction: 'SELL', levelName: 'Recent M15 Breakout Low', levelPrice: round(priorLow), distance: round(Math.abs(nearDistance), 3) };
      }
      const valid = candle.close < candle.open && body >= minBody && range >= minRange && breakoutDistance >= minBreak;
      if (valid) {
        candidates.push({
          direction: 'SELL',
          index: i,
          expansionCandle: candle,
          expansionExtreme: candle.low,
          expansionBase: Math.max(candle.open, candle.high),
          breakoutLevel: round(priorLow),
          referenceLevel: refLevel,
          ema20: round(ema20Arr[i]),
          bodyPct: Number(body.toFixed(2)),
          rangeAtr: Number((range / m15Atr).toFixed(2)),
          breakoutAtr: Number((breakoutDistance / m15Atr).toFixed(2)),
          score: body + (range / m15Atr) + (breakoutDistance / m15Atr) + (i / m15.length) * 0.1,
        });
      }
    }
  }

  if (!candidates.length) {
    const near = nearestBreakout && nearestBreakout.distance <= m15Atr * 0.35;
    return {
      found: false,
      near: !!near,
      nearest: nearestBreakout,
      reason: near
        ? `Price is close to a breakout level at ${nearestBreakout.levelPrice}, but no strong M15 expansion candle has closed yet`
        : 'No valid M15 expansion candle through recent structure yet',
      atr: round(m15Atr),
    };
  }

  candidates.sort((a, b) => b.score - a.score);
  const expansion = candidates[0];
  const rowsAfter = m15.slice(expansion.index + 1);
  const tolerance = m15Atr * Number(settings.pullbackZoneAtrTolerance || 0.3);
  const minRetrace = m15Atr * Number(settings.pullbackMinRetraceAtrFraction || 0.2);
  const maxRetrace = m15Atr * Number(settings.pullbackMaxRetraceAtrFraction || 1.45);

  if (!rowsAfter.length) {
    return {
      ...expansion,
      found: true,
      pullbackFound: false,
      near: true,
      atr: round(m15Atr),
      reason: 'M15 expansion is present; waiting for a controlled pullback after the expansion candle',
    };
  }

  if (expansion.direction === 'BUY') {
    const lowestAfter = Math.min(...rowsAfter.map((c) => c.low));
    const pullbackCandle = rowsAfter.find((c) => c.low === lowestAfter) || rowsAfter.at(-1);
    const retrace = expansion.expansionExtreme - lowestAfter;
    const emaNow = ema20Arr.at(-1);
    const mid = (expansion.expansionCandle.high + expansion.expansionCandle.low) / 2;
    const zoneTop = round(Math.max(mid, Number(emaNow || mid)) + tolerance);
    const zoneBottom = round(Math.min(mid, Number(emaNow || mid)) - tolerance);
    const touchedZone = lowestAfter <= zoneTop;
    const notTooDeep = retrace <= maxRetrace && lowestAfter > expansion.expansionBase - tolerance;
    const enoughPullback = retrace >= minRetrace;
    const pullbackFound = touchedZone && notTooDeep && enoughPullback;

    return {
      ...expansion,
      found: true,
      near: true,
      atr: round(m15Atr),
      pullbackFound,
      pullbackCandle,
      pullbackExtreme: round(lowestAfter),
      pullbackZone: { bottom: zoneBottom, top: zoneTop },
      pullbackRetraceAtr: Number((retrace / m15Atr).toFixed(2)),
      reason: pullbackFound
        ? `Expansion is in place and price has pulled back into the ${zoneBottom}-${zoneTop} continuation zone`
        : touchedZone
          ? 'Expansion is in place but the pullback is either too shallow or too deep'
          : `Expansion is in place; waiting for pullback into the ${zoneBottom}-${zoneTop} continuation zone`,
    };
  }

  const highestAfter = Math.max(...rowsAfter.map((c) => c.high));
  const pullbackCandle = rowsAfter.find((c) => c.high === highestAfter) || rowsAfter.at(-1);
  const retrace = highestAfter - expansion.expansionExtreme;
  const emaNow = ema20Arr.at(-1);
  const mid = (expansion.expansionCandle.high + expansion.expansionCandle.low) / 2;
  const zoneTop = round(Math.max(mid, Number(emaNow || mid)) + tolerance);
  const zoneBottom = round(Math.min(mid, Number(emaNow || mid)) - tolerance);
  const touchedZone = highestAfter >= zoneBottom;
  const notTooDeep = retrace <= maxRetrace && highestAfter < expansion.expansionBase + tolerance;
  const enoughPullback = retrace >= minRetrace;
  const pullbackFound = touchedZone && notTooDeep && enoughPullback;

  return {
    ...expansion,
    found: true,
    near: true,
    atr: round(m15Atr),
    pullbackFound,
    pullbackCandle,
    pullbackExtreme: round(highestAfter),
    pullbackZone: { bottom: zoneBottom, top: zoneTop },
    pullbackRetraceAtr: Number((retrace / m15Atr).toFixed(2)),
    reason: pullbackFound
      ? `Expansion is in place and price has pulled back into the ${zoneBottom}-${zoneTop} continuation zone`
      : touchedZone
        ? 'Expansion is in place but the pullback is either too shallow or too deep'
        : `Expansion is in place; waiting for pullback into the ${zoneBottom}-${zoneTop} continuation zone`,
  };
}

function findM5Continuation(m5, expansionSetup, settings, local) {
  if (!expansionSetup?.found) return { confirmed: false, reason: 'No expansion selected' };
  if (!expansionSetup?.pullbackFound) return { confirmed: false, reason: expansionSetup?.reason || 'Waiting for a controlled pullback after expansion' };

  const pullbackTime = toLocal(expansionSetup.pullbackCandle);
  const pullbackMillis = pullbackTime.toMillis();
  const cutoff = local.startOf('minute').toMillis();
  const rows = m5.filter((c) => {
    const millis = toLocal(c).toMillis();
    return millis > pullbackMillis && millis < cutoff;
  });
  const recent = rows.slice(-Math.max(2, Number(settings.m5ConfirmationLookback || 6)));
  if (!recent.length) return { confirmed: false, reason: 'Pullback is valid; waiting for M5 continuation confirmation' };

  for (let i = 1; i < recent.length; i += 1) {
    const previous = recent[i - 1];
    const candle = recent[i];
    if (expansionSetup.direction === 'BUY') {
      const bullish = candle.close > candle.open;
      const brokeMicroHigh = candle.close > previous.high || candle.high > Math.max(...recent.slice(0, i).map((c) => c.high));
      if (bullish && brokeMicroHigh) {
        return { confirmed: true, candle, reason: 'M5 bullish continuation candle printed after the pullback' };
      }
    }

    if (expansionSetup.direction === 'SELL') {
      const bearish = candle.close < candle.open;
      const brokeMicroLow = candle.close < previous.low || candle.low < Math.min(...recent.slice(0, i).map((c) => c.low));
      if (bearish && brokeMicroLow) {
        return { confirmed: true, candle, reason: 'M5 bearish continuation candle printed after the pullback' };
      }
    }
  }

  return { confirmed: false, reason: 'Pullback is valid, but M5 has not confirmed continuation yet' };
}

function buildTrade(expansionSetup, confirmation, settings, m5) {
  if (!expansionSetup?.found || !expansionSetup?.pullbackFound || !confirmation?.confirmed) return null;

  const buffers = resolveTradeBuffers(settings, m5);
  const entryBuffer = Number(buffers.entryBuffer || 0);
  const stopBuffer = Number(buffers.stopBuffer || 0);

  if (expansionSetup.direction === 'BUY') {
    const entry = round(confirmation.candle.high + entryBuffer);
    const stop = round(Number(expansionSetup.pullbackExtreme) - stopBuffer);
    const risk = entry - stop;
    if (risk <= 0) return null;
    return {
      direction: 'BUY',
      entry,
      stop,
      target: round(entry + risk * Number(settings.setRR || 1.5)),
      rr: Number(Number(settings.setRR || 1.5).toFixed(1)),
      actionable: true,
      lifecycle: 'BUY_STOP_ORDER',
      risk: round(risk),
      buffers,
    };
  }

  const entry = round(confirmation.candle.low - entryBuffer);
  const stop = round(Number(expansionSetup.pullbackExtreme) + stopBuffer);
  const risk = stop - entry;
  if (risk <= 0) return null;
  return {
    direction: 'SELL',
    entry,
    stop,
    target: round(entry - risk * Number(settings.setRR || 1.5)),
    rr: Number(Number(settings.setRR || 1.5).toFixed(1)),
    actionable: true,
    lifecycle: 'SELL_STOP_ORDER',
    risk: round(risk),
    buffers,
  };
}

function buildChecklist(schedule, biasObj, trendObj, expansionSetup, confirmation, trade, withinCap, cooldownClear, levelsReady = true) {
  return [
    { key: 'window', label: 'Inside active London / New York window', passed: schedule.activeWindow },
    { key: 'bias', label: 'H1 directional bias is tradable', passed: biasObj.bias !== 'NEUTRAL' && !biasObj.flat },
    { key: 'levels', label: 'Reference levels are mapped', passed: !!levelsReady },
    { key: 'expansion_near', label: 'Price is near or breaking structure', passed: !!(expansionSetup?.near || expansionSetup?.found) },
    { key: 'expansion', label: 'M15 expansion candle broke structure', passed: !!expansionSetup?.found },
    { key: 'pullback', label: 'Controlled pullback into continuation zone', passed: !!expansionSetup?.pullbackFound },
    { key: 'm15_trend', label: 'M15 trend filter passes if enabled', passed: !!trendObj?.passed },
    { key: 'm5', label: 'M5 continuation confirmation is present', passed: !!confirmation?.confirmed },
    { key: 'trade', label: 'Stop-order structure is valid', passed: !!trade },
    { key: 'cap', label: 'Session idea cap and cooldown have room', passed: withinCap && cooldownClear },
  ];
}

function computeProgress(checklist) {
  if (!Array.isArray(checklist) || !checklist.length) return 0;
  const passed = checklist.filter((item) => item.passed).length;
  return clamp(Math.round((passed / checklist.length) * 100), 0, 100);
}

function buildSummaryAndState(schedule, biasObj, trendObj, expansionSetup, confirmation, trade, withinCap, cooldownClear, checklist) {
  const passed = Array.isArray(checklist) ? checklist.filter((item) => item.passed).length : 0;

  if (!schedule.activeWindow) {
    return { state: 'NO_TRADE', summary: 'Outside the active London / New York trade-idea windows.' };
  }

  if (biasObj.bias === 'NEUTRAL' || biasObj.flat) {
    return { state: 'NO_TRADE', summary: biasObj.reason || 'H1 EMA50 bias is neutral.' };
  }

  if (trendObj && !trendObj.passed) {
    return { state: 'NO_TRADE', summary: trendObj.reason || 'M15 trend filter blocked this scan.' };
  }

  if (!expansionSetup?.found) {
    return {
      state: expansionSetup?.near || passed >= 4 ? 'WE_ARE_CLOSE' : 'NO_TRADE',
      summary: expansionSetup?.reason || 'No valid M15 expansion yet.',
    };
  }

  if (!expansionSetup?.pullbackFound) {
    return { state: 'WE_ARE_CLOSE', summary: expansionSetup.reason || 'M15 expansion is there; waiting for controlled pullback.' };
  }

  if (!confirmation?.confirmed) {
    return { state: 'WE_ARE_CLOSE', summary: confirmation?.reason || 'Pullback is valid; waiting for M5 continuation confirmation.' };
  }

  if (!trade) {
    return { state: 'TRADE_PASSED', summary: 'Confirmation exists, but the stop-order structure is no longer clean enough.' };
  }

  if (!withinCap) {
    return { state: 'TRADE_PASSED', summary: 'A valid setup exists, but the session idea limit has already been reached.' };
  }

  if (!cooldownClear) {
    return { state: 'TRADE_PASSED', summary: 'A valid setup exists, but the cooldown after the previous idea is still active.' };
  }

  return {
    state: trade.direction === 'BUY' ? 'BUY_IDEA' : 'SELL_IDEA',
    summary: `${trade.direction} stop order after M15 expansion, controlled pullback, and M5 continuation confirmation.`,
  };
}

function todayRange(local) {
  return { start: local.startOf('day').toUTC().toISO(), end: local.endOf('day').toUTC().toISO() };
}

async function countSessionIdeas(supabase, session, local) {
  const { start, end } = todayRange(local);
  const { count, error } = await supabase
    .from('trade_ideas')
    .select('id', { count: 'exact', head: true })
    .eq('scanner_code', SCANNER_CODE)
    .eq('session', session)
    .in('state', ['BUY_IDEA', 'SELL_IDEA'])
    .gte('scan_time', start)
    .lte('scan_time', end);

  if (error) throw error;
  return count || 0;
}

async function cooldownIsClear(supabase, local, settings) {
  const cooldown = Number(settings.ideaCooldownMinutes || 0);
  if (cooldown <= 0) return true;
  const since = local.minus({ minutes: cooldown }).toUTC().toISO();
  const { count, error } = await supabase
    .from('trade_ideas')
    .select('id', { count: 'exact', head: true })
    .eq('scanner_code', SCANNER_CODE)
    .in('state', ['BUY_IDEA', 'SELL_IDEA'])
    .gte('scan_time', since);
  if (error) throw error;
  return (count || 0) === 0;
}

function fingerprintFor(local, session, expansionSetup, trade) {
  const expansionTime = toLocal(expansionSetup.expansionCandle).toFormat('yyyyLLdd-HHmm');
  return [
    SCANNER_CODE,
    local.toFormat('yyyyLLdd'),
    session,
    expansionSetup.direction,
    round(expansionSetup.breakoutLevel, 1),
    expansionTime,
    round(expansionSetup.pullbackExtreme, 2),
    round(trade.entry, 2),
  ].join('|');
}

function isRealTradeIdea(row) {
  return row && (row.state === 'BUY_IDEA' || row.state === 'SELL_IDEA');
}

function isTriggeredTradeRow(row) {
  return isRealTradeIdea(row) && ['TRIGGERED', 'WIN', 'LOSS'].includes(row.status);
}

function isOpenTradeIdea(row) {
  return isRealTradeIdea(row) && ['PENDING', 'TRIGGERED'].includes(row.status);
}

function lifecycleLabelForTrade(trade) {
  if (!trade) return null;
  const direction = trade.direction || null;
  const status = trade.status || null;
  if (status === 'PENDING') return direction === 'BUY' ? 'BUY STOP ORDER' : direction === 'SELL' ? 'SELL STOP ORDER' : 'WAITING FOR ENTRY';
  if (status === 'TRIGGERED') return direction === 'BUY' ? 'LIVE BUY' : direction === 'SELL' ? 'LIVE SELL' : 'LIVE TRADE';
  return status || trade.lifecycle || null;
}

function statsFromIdeas(rows) {
  const realIdeas = (rows || []).filter(isRealTradeIdea);
  const triggeredTradeRows = realIdeas.filter(isTriggeredTradeRow);
  const totalIdeas = triggeredTradeRows.length;
  const wins = realIdeas.filter((r) => r.status === 'WIN').length;
  const losses = realIdeas.filter((r) => r.status === 'LOSS').length;
  const pending = realIdeas.filter((r) => r.status === 'PENDING').length;
  const triggered = realIdeas.filter((r) => r.status === 'TRIGGERED').length;
  const active = pending + triggered;
  const expired = realIdeas.filter((r) => r.status === 'EXPIRED').length;
  const close = 0;
  const passed = 0;
  const finished = wins + losses;
  const winRate = finished ? Math.round((wins / finished) * 100) : 0;
  return { totalIdeas, wins, losses, pending, triggered, active, expired, close, passed, winRate };
}

async function loadIdeasAndStats(supabase) {
  const { data: rows, error } = await supabase
    .from('trade_ideas')
    .select('*')
    .eq('scanner_code', SCANNER_CODE)
    .in('state', ['BUY_IDEA', 'SELL_IDEA'])
    .order('scan_time', { ascending: false })
    .limit(50);

  if (error) throw error;

  const allRows = rows || [];
  const activeIdea = allRows.find(isOpenTradeIdea) || null;
  const triggeredTradesOnly = allRows.filter(isTriggeredTradeRow).slice(0, 25);

  return {
    activeIdea: activeIdea ? {
      time: activeIdea.scan_time,
      state: activeIdea.state,
      direction: activeIdea.direction,
      session: activeIdea.session,
      entry: activeIdea.entry,
      stop: activeIdea.stop,
      target: activeIdea.target,
      rr: activeIdea.rr,
      status: activeIdea.status,
      lifecycle: lifecycleLabelForTrade(activeIdea),
    } : null,
    ideas: triggeredTradesOnly.map((row) => ({
      time: row.scan_time,
      state: row.state,
      direction: row.direction,
      session: row.session,
      entry: row.entry,
      stop: row.stop,
      target: row.target,
      rr: row.rr,
      status: row.status,
    })),
    stats: statsFromIdeas(allRows),
  };
}

function buildDashboardPayload(stateRow, settingsProfile, nextScanText, ideas, stats, activeIdea = null) {
  const payload = stateRow?.raw_payload || {};
  const checklist = Array.isArray(stateRow?.checklist) ? stateRow.checklist : payload.checklist || [];
  const keyLevels = stateRow?.key_levels || payload.keyLevels || {};
  const latestState = stateRow?.state || 'NO_TRADE';
  const latestStateIsTradeIdea = latestState === 'BUY_IDEA' || latestState === 'SELL_IDEA';
  const latestTrade = latestStateIsTradeIdea ? {
    direction: stateRow?.direction || payload.trade?.direction || null,
    entry: stateRow?.entry ?? payload.trade?.entry ?? null,
    stop: stateRow?.stop ?? payload.trade?.stop ?? null,
    target: stateRow?.target ?? payload.trade?.target ?? null,
    rr: stateRow?.rr ?? payload.trade?.rr ?? payload.setRR ?? null,
    status: 'PENDING',
    lifecycle: payload.trade?.lifecycleLabel || payload.trade?.lifecycle || null,
  } : null;
  const displayTrade = activeIdea || latestTrade;

  return {
    ok: true,
    scanner: {
      pair: PAIR,
      state: latestState,
      summary: stateRow?.summary || 'No scan state yet.',
      progressPercent: stateRow?.progress_percent || 0,
      lastScanAt: stateRow?.last_scan_time || null,
      nextScanText: nextScanText || '--',
      settingsProfile,
      price: payload.currentPrice ?? keyLevels.currentPrice ?? null,
      bias: stateRow?.bias || payload.bias || '--',
      session: stateRow?.session || payload.session || '--',
      pullbackContext: payload.pullbackContext || '--',
      confirmationContext: payload.confirmationContext || '--',
      checklist,
      trade: displayTrade ? {
        direction: displayTrade.direction || null,
        entry: displayTrade.entry ?? null,
        stop: displayTrade.stop ?? null,
        target: displayTrade.target ?? null,
        rr: displayTrade.rr ?? payload.setRR ?? null,
        status: displayTrade.status || null,
        actionable: displayTrade.status === 'PENDING' || latestStateIsTradeIdea,
        lifecycle: displayTrade.lifecycle || lifecycleLabelForTrade(displayTrade),
      } : {
        direction: null,
        entry: null,
        stop: null,
        target: null,
        rr: payload.setRR ?? null,
        status: null,
        actionable: false,
        lifecycle: null,
      },
      configuredRR: payload.setRR ?? null,
      levels: {
        currentPrice: keyLevels.currentPrice ?? null,
        h1Ema50: keyLevels.h1Ema50 ?? null,
        h1Atr: keyLevels.h1Atr ?? null,
        m15Atr: keyLevels.m15Atr ?? null,
        pullbackZone: keyLevels.pullbackZone ?? null,
        expansionExtreme: keyLevels.expansionExtreme ?? null,
        previousDayHigh: keyLevels.previousDayHigh ?? null,
        previousDayLow: keyLevels.previousDayLow ?? null,
        asiaHigh: keyLevels.asiaHigh ?? null,
        asiaLow: keyLevels.asiaLow ?? null,
        recentSwingHigh: keyLevels.recentSwingHigh ?? null,
        recentSwingLow: keyLevels.recentSwingLow ?? null,
        roundNumber: keyLevels.roundNumber ?? null,
        trigger: displayTrade?.entry ?? null,
      },
      reasoning: stateRow?.reasoning || payload.reasoning || '--',
      ideas,
      stats,
    },
  };
}

async function loadRuntimeSettings() {
  const supabase = createSupabaseAdmin();
  const { data, error } = await supabase
    .from('scanner_settings')
    .select('*')
    .eq('id', 1)
    .maybeSingle();

  if (error) throw error;
  const merged = mergeSettings(data?.settings || {});
  return { ok: true, settings: merged, isDefaultProfile: !data || !!data.is_default_profile };
}

async function saveRuntimeSettings(payload) {
  const supabase = createSupabaseAdmin();
  const settings = mergeSettings(payload || {});
  const { error } = await supabase.from('scanner_settings').upsert({
    id: 1,
    scanner_code: SCANNER_CODE,
    settings,
    is_default_profile: false,
    updated_at: new Date().toISOString(),
  });

  if (error) throw error;
  return { ok: true, settings, isDefaultProfile: false };
}

async function resetRuntimeSettings() {
  const supabase = createSupabaseAdmin();
  const settings = mergeSettings(DEFAULT_SETTINGS);
  const { error } = await supabase.from('scanner_settings').upsert({
    id: 1,
    scanner_code: SCANNER_CODE,
    settings,
    is_default_profile: true,
    updated_at: new Date().toISOString(),
  });

  if (error) throw error;
  return { ok: true, settings, isDefaultProfile: true };
}

async function loadDashboardState() {
  const supabase = createSupabaseAdmin();
  const [{ data: stateRow, error: stateError }, settingsResult] = await Promise.all([
    supabase.from('scanner_state').select('*').eq('id', 1).maybeSingle(),
    loadRuntimeSettings(),
  ]);
  if (stateError) throw stateError;
  const local = nowLocal();
  const { ideas, stats, activeIdea } = await loadIdeasAndStats(supabase);
  return buildDashboardPayload(stateRow, settingsResult.isDefaultProfile ? 'DEFAULT' : 'CUSTOM', computeNextScanText(settingsResult.settings, local), ideas, stats, activeIdea);
}

async function upsertTradeIdea(supabase, local, session, state, biasObj, trade, summary, checklist, expansionSetup, payload) {
  const fingerprint = fingerprintFor(local, session, expansionSetup, trade);
  const { data: existing, error: existingError } = await supabase
    .from('trade_ideas')
    .select('id')
    .eq('fingerprint', fingerprint)
    .maybeSingle();

  if (existingError) throw existingError;
  if (existing?.id) return false;

  const insertPayload = {
    scanner_code: SCANNER_CODE,
    pair: PAIR,
    state,
    direction: trade.direction,
    bias: biasObj.bias,
    session,
    entry: trade.entry,
    stop: trade.stop,
    target: trade.target,
    rr: trade.rr,
    progress_percent: payload.progressPercent,
    summary,
    checklist,
    status: 'PENDING',
    fingerprint,
    scan_time: local.toUTC().toISO(),
  };

  const { error } = await supabase.from('trade_ideas').insert(insertPayload);
  if (error) throw error;
  return true;
}

async function getOpenIdeas(supabase) {
  const { data: openIdeas, error } = await supabase
    .from('trade_ideas')
    .select('*')
    .eq('scanner_code', SCANNER_CODE)
    .in('status', ['PENDING', 'TRIGGERED'])
    .order('scan_time', { ascending: true });

  if (error) throw error;
  return openIdeas || [];
}

function ideaEntryTouched(idea, candle) {
  if (idea.direction === 'BUY') return candle.high >= Number(idea.entry);
  if (idea.direction === 'SELL') return candle.low <= Number(idea.entry);
  return false;
}

function ideaOutcomeTouched(idea, candle) {
  if (idea.direction === 'BUY') {
    const hitStop = candle.low <= Number(idea.stop);
    const hitTarget = candle.high >= Number(idea.target);
    if (hitStop && hitTarget) return { status: 'LOSS', price: Number(idea.stop), ambiguous: true };
    if (hitStop) return { status: 'LOSS', price: Number(idea.stop), ambiguous: false };
    if (hitTarget) return { status: 'WIN', price: Number(idea.target), ambiguous: false };
  }

  if (idea.direction === 'SELL') {
    const hitStop = candle.high >= Number(idea.stop);
    const hitTarget = candle.low <= Number(idea.target);
    if (hitStop && hitTarget) return { status: 'LOSS', price: Number(idea.stop), ambiguous: true };
    if (hitStop) return { status: 'LOSS', price: Number(idea.stop), ambiguous: false };
    if (hitTarget) return { status: 'WIN', price: Number(idea.target), ambiguous: false };
  }

  return null;
}

async function updateIdeaOutcomesIfNeeded(supabase, m5, local, settings, providedOpenIdeas = null) {
  const openIdeas = providedOpenIdeas || await getOpenIdeas(supabase);
  if (!openIdeas.length) return { checked: 0, updated: 0, pending: 0, triggered: 0, wins: 0, losses: 0, expired: 0 };

  let updated = 0;
  let pending = 0;
  let triggered = 0;
  let wins = 0;
  let losses = 0;
  let expired = 0;

  const cutoff = local.startOf('minute').toMillis();
  const closedM5 = m5.filter((c) => toLocal(c).toMillis() < cutoff);

  for (const idea of openIdeas) {
    const scanTime = DateTime.fromISO(idea.scan_time, { zone: 'utc' }).setZone(APP_TZ);
    const scanMillis = scanTime.toMillis();
    const rowsSinceIdea = closedM5.filter((c) => DateTime.fromSQL(c.datetime, { zone: 'utc' }).toMillis() >= scanMillis);
    const ageMinutes = Math.max(0, Math.floor(local.diff(scanTime, 'minutes').minutes));
    const triggeredUpdatedTime = DateTime.fromISO(idea.updated_at || idea.scan_time, { zone: 'utc' }).setZone(APP_TZ);
    const triggeredAgeMinutes = Math.max(0, Math.floor(local.diff(triggeredUpdatedTime, 'minutes').minutes));

    let nextStatus = null;
    let outcomePrice = null;
    let triggeredThisRun = idea.status === 'TRIGGERED';
    let triggerIndex = -1;

    if (idea.status === 'PENDING') {
      pending += 1;
      triggerIndex = rowsSinceIdea.findIndex((c) => ideaEntryTouched(idea, c));

      if (triggerIndex === -1) {
        if (ageMinutes >= Number(settings.pendingExpiryMinutes || 180)) nextStatus = 'EXPIRED';
      } else {
        triggeredThisRun = true;
        nextStatus = 'TRIGGERED';
        outcomePrice = Number(idea.entry);
      }
    } else if (idea.status === 'TRIGGERED') {
      triggered += 1;
      const updatedMillis = triggeredUpdatedTime.toMillis();
      triggerIndex = rowsSinceIdea.findIndex((c) => DateTime.fromSQL(c.datetime, { zone: 'utc' }).toMillis() > updatedMillis);
      if (triggerIndex < 0) triggerIndex = rowsSinceIdea.length;
    }

    if (triggeredThisRun) {
      const outcomeRows = idea.status === 'PENDING'
        ? rowsSinceIdea.slice(triggerIndex + 1)
        : rowsSinceIdea.slice(Math.max(0, triggerIndex));

      for (const candle of outcomeRows) {
        const outcome = ideaOutcomeTouched(idea, candle);
        if (outcome) {
          nextStatus = outcome.status;
          outcomePrice = outcome.price;
          break;
        }
      }

      if (idea.status === 'TRIGGERED' && (nextStatus === null || nextStatus === 'TRIGGERED') && triggeredAgeMinutes >= Number(settings.triggeredExpiryMinutes || 360)) {
        nextStatus = 'EXPIRED';
        outcomePrice = null;
      }
    }

    if (nextStatus) {
      const { error: updateError } = await supabase
        .from('trade_ideas')
        .update({ status: nextStatus, outcome_price: outcomePrice, updated_at: new Date().toISOString() })
        .eq('id', idea.id);

      if (updateError) throw updateError;
      updated += 1;
      if (nextStatus === 'TRIGGERED') triggered += 1;
      if (nextStatus === 'WIN') wins += 1;
      if (nextStatus === 'LOSS') losses += 1;
      if (nextStatus === 'EXPIRED') expired += 1;
    }
  }

  return { checked: openIdeas.length, updated, pending, triggered, wins, losses, expired };
}

async function runMonitorOnlyScan(supabase, settingsResult, local, trigger) {
  const settings = settingsResult.settings;
  const openIdeas = await getOpenIdeas(supabase);
  let currentPrice = null;
  let outcomeStats = { checked: openIdeas.length, updated: 0 };
  let usedMarketData = false;

  if (openIdeas.length) {
    const m5Series = await fetchSeries(settings.triggerTimeframe, 220);
    const m5 = lastClosed(m5Series, local);
    if (!m5.length) throw new Error('Provider returned insufficient M5 monitor candle data');
    currentPrice = round(m5.at(-1)?.close);
    outcomeStats = await updateIdeaOutcomesIfNeeded(supabase, m5, local, settings, openIdeas);
    usedMarketData = true;
  }

  const checklist = [
    { key: 'monitor_enabled', label: 'Monitor mode is ON', passed: !!settings.monitorEnabled },
    { key: 'monitor_window', label: 'Inside monitor window', passed: true },
    { key: 'open_ideas', label: openIdeas.length ? 'Stop orders/live trades found to monitor' : 'No open ideas waiting', passed: true },
    { key: 'new_ideas_blocked', label: 'New trade creation is blocked in monitor mode', passed: true },
  ];
  const progressPercent = computeProgress(checklist);
  const summary = openIdeas.length
    ? `Monitor checked ${outcomeStats.checked} open idea(s); ${outcomeStats.updated} status update(s). No new trade ideas created.`
    : 'Monitor mode checked Supabase only. No open ideas, so no Twelve Data call was used.';
  const reasoning = usedMarketData
    ? 'Monitor mode fetched M5 candles only to check existing stop orders/live trades for entry, TP, SL, or expiry. It did not run full setup logic and did not create new ideas.'
    : 'Monitor mode did not call Twelve Data because there were no open ideas to check.';

  const rawPayload = {
    trigger,
    runAt: local.toISO(),
    currentPrice,
    bias: 'MONITOR',
    session: 'MONITOR',
    setRR: Number(settings.setRR || 1.5),
    pullbackContext: 'Monitor mode only',
    confirmationContext: 'Checking existing ideas only',
    keyLevels: { currentPrice },
    trade: null,
    checklist,
    reasoning,
    progressPercent,
    monitor: { enabled: settings.monitorEnabled, start: settings.monitorStart, end: settings.monitorEnd, everyMinutes: settings.monitorScanIntervalMin, openIdeas: openIdeas.length, outcomesUpdated: outcomeStats.updated, usedMarketData },
  };

  const stateRow = {
    id: 1,
    scanner_code: SCANNER_CODE,
    pair: PAIR,
    state: 'MONITORING',
    direction: null,
    bias: 'MONITOR',
    session: 'MONITOR',
    entry: null,
    stop: null,
    target: null,
    rr: null,
    progress_percent: progressPercent,
    summary,
    key_levels: { currentPrice },
    checklist,
    reasoning,
    last_scan_time: local.toUTC().toISO(),
    raw_payload: rawPayload,
    updated_at: new Date().toISOString(),
  };

  const { error: stateError } = await supabase.from('scanner_state').upsert(stateRow);
  if (stateError) throw stateError;

  const { error: runError } = await supabase.from('scanner_runs').insert({ scanner_code: SCANNER_CODE, pair: PAIR, state: 'MONITORING', progress_percent: progressPercent, summary, scan_time: local.toUTC().toISO() });
  if (runError) throw runError;

  const { ideas, stats, activeIdea } = await loadIdeasAndStats(supabase);
  return { ok: true, dashboard: buildDashboardPayload(stateRow, settingsResult.isDefaultProfile ? 'DEFAULT' : 'CUSTOM', computeNextScanText(settings, local), ideas, stats, activeIdea).scanner };
}

async function runScan({ trigger = 'MANUAL', force = false } = {}) {
  const supabase = createSupabaseAdmin();
  const settingsResult = await loadRuntimeSettings();
  const settings = settingsResult.settings;
  const local = nowLocal();

  if (!isDueTrigger(trigger, settings, local, force)) return loadDashboardState();

  const schedule = getScheduleState(settings, local);
  if (trigger === 'MONITOR' && schedule.monitorWindow && !schedule.activeWindow) return runMonitorOnlyScan(supabase, settingsResult, local, trigger);

  const [h1Series, m15Series, m5Series] = await Promise.all([
    fetchSeries(settings.biasTimeframe, 180),
    fetchSeries(settings.contextTimeframe, 240),
    fetchSeries(settings.triggerTimeframe, 240),
  ]);

  const h1 = lastClosed(h1Series, local);
  const m15 = lastClosed(m15Series, local);
  const m5 = lastClosed(m5Series, local);

  if (!h1.length || !m15.length || !m5.length) throw new Error('Provider returned insufficient candle data');

  await updateIdeaOutcomesIfNeeded(supabase, m5, local, settings);

  const biasObj = buildBias(h1, settings);
  const currentPrice = round(m5.at(-1)?.close);
  const reference = buildReferenceLevels(m15.slice(0, -1), currentPrice, settings, local);
  const levelsReady = reference.levels.length > 0;
  const trendObj = buildM15Trend(m15, settings, biasObj.bias);
  const expansionSetup = findExpansionSetup(m15, reference.levels, biasObj, trendObj, settings);
  const confirmation = findM5Continuation(m5, expansionSetup, settings, local);
  const trade = buildTrade(expansionSetup, confirmation, settings, m5);

  const liveSession = schedule.london ? 'LONDON' : schedule.newYork ? 'NEW_YORK' : 'OFF';
  const currentCount = liveSession === 'OFF' ? 0 : await countSessionIdeas(supabase, liveSession, local);
  const sessionCap = liveSession === 'LONDON' ? settings.maxLondonTradeIdeas : liveSession === 'NEW_YORK' ? settings.maxNewYorkTradeIdeas : 0;
  const withinCap = liveSession === 'OFF' ? true : currentCount < sessionCap;
  const cooldownClear = await cooldownIsClear(supabase, local, settings);

  const checklist = buildChecklist(schedule, biasObj, trendObj, expansionSetup, confirmation, trade, withinCap, cooldownClear, levelsReady);
  const progressPercent = computeProgress(checklist);
  const summaryState = buildSummaryAndState(schedule, biasObj, trendObj, expansionSetup, confirmation, trade, withinCap, cooldownClear, checklist);
  const publishTrade = (summaryState.state === 'BUY_IDEA' || summaryState.state === 'SELL_IDEA') && trade && withinCap && cooldownClear && schedule.activeWindow;

  const pullbackContext = expansionSetup?.found
    ? expansionSetup.pullbackFound
      ? `${expansionSetup.direction} expansion through ${round(expansionSetup.breakoutLevel)} with pullback ${round(expansionSetup.pullbackExtreme)}`
      : `${expansionSetup.direction} expansion through ${round(expansionSetup.breakoutLevel)}; waiting for pullback`
    : expansionSetup?.near && expansionSetup?.nearest
      ? `${expansionSetup.nearest.direction} is close to ${expansionSetup.nearest.levelName} at ${round(expansionSetup.nearest.levelPrice)}`
      : 'No valid M15 expansion yet';

  const confirmationContext = confirmation?.confirmed ? confirmation.reason : confirmation?.reason || 'Waiting for confirmation';
  const pullbackZoneText = expansionSetup?.pullbackZone ? `${expansionSetup.pullbackZone.bottom}-${expansionSetup.pullbackZone.top}` : null;
  const reasoning = [
    `Bias: ${biasObj.reason}.`,
    expansionSetup?.found
      ? `Expansion: ${expansionSetup.direction} M15 breakout through ${round(expansionSetup.breakoutLevel)}, body ${expansionSetup.bodyPct}, range ${expansionSetup.rangeAtr} ATR.`
      : `Expansion: ${expansionSetup?.reason || 'No valid expansion.'}`,
    `Pullback: ${expansionSetup?.pullbackFound ? `controlled pullback into ${pullbackZoneText}` : expansionSetup?.reason || 'waiting'}.`,
    `M15 trend: ${trendObj.reason}.`,
    `Confirmation: ${confirmationContext}.`,
    publishTrade
      ? `Trade: ${trade.direction} stop order at ${trade.entry}, stop ${trade.stop}, target ${trade.target}, Set RR ${trade.rr}, buffers ${trade.buffers.mode} entry ${trade.buffers.entryBuffer} stop ${trade.buffers.stopBuffer}.`
      : summaryState.state === 'TRADE_PASSED'
        ? 'Trade: skipped setup. No entry, stop, or target is published because this is not a BUY_IDEA or SELL_IDEA.'
        : 'Trade: no valid trade structure yet.',
    liveSession !== 'OFF' ? `Session cap: ${currentCount}/${sessionCap} used in ${liveSession}. Cooldown clear: ${cooldownClear ? 'yes' : 'no'}.` : 'Session cap: outside active creation window.',
  ].join(' ');

  const keyLevels = {
    currentPrice,
    h1Ema50: biasObj.ema50,
    h1Atr: biasObj.atr,
    m15Atr: expansionSetup?.atr ?? null,
    m15TrendEma: trendObj?.ema ?? null,
    m5Atr: trade?.buffers?.m5Atr ?? null,
    pullbackZone: expansionSetup?.pullbackZone ? `${expansionSetup.pullbackZone.bottom}-${expansionSetup.pullbackZone.top}` : null,
    expansionExtreme: expansionSetup?.expansionExtreme == null ? null : round(expansionSetup.expansionExtreme),
    previousDayHigh: reference.daily.prevDayHigh,
    previousDayLow: reference.daily.prevDayLow,
    asiaHigh: reference.daily.asiaHigh,
    asiaLow: reference.daily.asiaLow,
    recentSwingHigh: reference.levels.find((l) => l.name === 'Recent M15 Swing High')?.price ?? null,
    recentSwingLow: reference.levels.find((l) => l.name === 'Recent M15 Swing Low')?.price ?? null,
    roundNumber: reference.levels.find((l) => l.name === 'Nearest Round')?.price ?? null,
    trigger: publishTrade ? trade?.entry ?? null : null,
  };

  const rawPayload = {
    trigger,
    runAt: local.toISO(),
    currentPrice,
    bias: biasObj.bias,
    session: liveSession,
    setRR: Number(settings.setRR || 1.5),
    pullbackContext,
    confirmationContext,
    keyLevels,
    trade: publishTrade ? { ...trade, lifecycleLabel: trade.direction === 'BUY' ? 'BUY STOP ORDER' : 'SELL STOP ORDER' } : null,
    trendObj,
    tradeLifecycle: trade?.lifecycle || null,
    buffers: trade?.buffers || null,
    checklist,
    reasoning,
    progressPercent,
    levelsReady,
    latestM15Time: m15.at(-1)?.datetime || null,
    expansion: expansionSetup?.found ? {
      direction: expansionSetup.direction,
      breakoutLevel: expansionSetup.breakoutLevel,
      pullbackFound: expansionSetup.pullbackFound,
      pullbackExtreme: expansionSetup.pullbackExtreme,
      pullbackZone: expansionSetup.pullbackZone,
      rangeAtr: expansionSetup.rangeAtr,
      bodyPct: expansionSetup.bodyPct,
    } : null,
  };

  const stateRow = {
    id: 1,
    scanner_code: SCANNER_CODE,
    pair: PAIR,
    state: summaryState.state,
    direction: publishTrade ? trade?.direction || null : null,
    bias: biasObj.bias,
    session: liveSession,
    entry: publishTrade ? trade?.entry ?? null : null,
    stop: publishTrade ? trade?.stop ?? null : null,
    target: publishTrade ? trade?.target ?? null : null,
    rr: publishTrade ? trade?.rr ?? null : null,
    progress_percent: progressPercent,
    summary: summaryState.summary,
    key_levels: keyLevels,
    checklist,
    reasoning,
    last_scan_time: local.toUTC().toISO(),
    raw_payload: rawPayload,
    updated_at: new Date().toISOString(),
  };

  const { error: stateError } = await supabase.from('scanner_state').upsert(stateRow);
  if (stateError) throw stateError;

  if (publishTrade) await upsertTradeIdea(supabase, local, liveSession, summaryState.state, biasObj, trade, summaryState.summary, checklist, expansionSetup, rawPayload);

  const { error: runError } = await supabase.from('scanner_runs').insert({ scanner_code: SCANNER_CODE, pair: PAIR, state: summaryState.state, progress_percent: progressPercent, summary: summaryState.summary, scan_time: local.toUTC().toISO() });
  if (runError) throw runError;

  const { ideas, stats, activeIdea } = await loadIdeasAndStats(supabase);
  return { ok: true, dashboard: buildDashboardPayload(stateRow, settingsResult.isDefaultProfile ? 'DEFAULT' : 'CUSTOM', computeNextScanText(settings, local), ideas, stats, activeIdea).scanner };
}

module.exports = {
  jsonHeaders,
  loadRuntimeSettings,
  saveRuntimeSettings,
  resetRuntimeSettings,
  loadDashboardState,
  runScan,
};
