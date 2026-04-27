const DEFAULT_SETTINGS = {
  pair: 'XAUUSD',
  symbol: 'XAU/USD',
  biasTimeframe: '1h',
  contextTimeframe: '15min',
  triggerTimeframe: '5min',
  londonSession: { start: '08:00', end: '11:00' },
  newYorkSession: { start: '13:30', end: '16:00' },
  activeScanIntervalMin: 5,
  weekendScanning: false,
  monitorEnabled: true,
  monitorStart: '17:00',
  monitorEnd: '22:00',
  monitorScanIntervalMin: 60,

  h1EmaLength: 50,
  h1FlatAtrFraction: 0.04,
  m15TrendEnabled: false,
  m15TrendEmaLength: 20,

  expansionLookbackCandles: 8,
  recentSwingLookback: 24,
  m5ConfirmationLookback: 6,
  minExpansionBodyPct: 0.55,
  minExpansionAtrFraction: 0.65,
  minBreakoutAtrFraction: 0.1,
  pullbackMinRetraceAtrFraction: 0.2,
  pullbackMaxRetraceAtrFraction: 1.45,
  pullbackZoneAtrTolerance: 0.3,
  ideaCooldownMinutes: 30,

  useAtrBuffers: true,
  m5EntryBuffer: 0.2,
  stopBuffer: 0.35,
  entryAtrFraction: 0.08,
  stopAtrFraction: 0.15,

  pendingExpiryMinutes: 180,
  triggeredExpiryMinutes: 360,
  setRR: 1.5,
  maxLondonTradeIdeas: 1,
  maxNewYorkTradeIdeas: 1,
};

function clampRR(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_SETTINGS.setRR;
  return Math.max(1.1, Math.min(5, Number(n.toFixed(1))));
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function clampNumber(value, fallback, min, max, digits = 3) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Number(Math.max(min, Math.min(max, n)).toFixed(digits));
}

function clampFiveMinuteInterval(value, fallback, min, max) {
  const n = clampInt(value, fallback, min, max);
  return Math.max(min, Math.min(max, Math.round(n / 5) * 5));
}

function asBool(value, fallback = false) {
  if (value === true || value === 'true' || value === 'on' || value === 1 || value === '1') return true;
  if (value === false || value === 'false' || value === 'off' || value === 0 || value === '0') return false;
  return fallback;
}

function mergeSettings(stored = {}) {
  const merged = {
    ...DEFAULT_SETTINGS,
    ...stored,
    londonSession: stored?.londonSession?.start && stored?.londonSession?.end ? stored.londonSession : DEFAULT_SETTINGS.londonSession,
    newYorkSession: stored?.newYorkSession?.start && stored?.newYorkSession?.end ? stored.newYorkSession : DEFAULT_SETTINGS.newYorkSession,
  };

  merged.monitorEnabled = asBool(merged.monitorEnabled, DEFAULT_SETTINGS.monitorEnabled);
  merged.weekendScanning = asBool(merged.weekendScanning, DEFAULT_SETTINGS.weekendScanning);
  merged.m15TrendEnabled = asBool(merged.m15TrendEnabled, DEFAULT_SETTINGS.m15TrendEnabled);
  merged.useAtrBuffers = asBool(merged.useAtrBuffers, DEFAULT_SETTINGS.useAtrBuffers);

  merged.activeScanIntervalMin = clampFiveMinuteInterval(merged.activeScanIntervalMin, 5, 5, 60);
  merged.monitorScanIntervalMin = clampFiveMinuteInterval(merged.monitorScanIntervalMin, 60, 5, 240);
  merged.h1EmaLength = clampInt(merged.h1EmaLength, 50, 10, 200);
  merged.m15TrendEmaLength = clampInt(merged.m15TrendEmaLength, 20, 5, 80);
  merged.expansionLookbackCandles = clampInt(merged.expansionLookbackCandles, 8, 3, 20);
  merged.recentSwingLookback = clampInt(merged.recentSwingLookback, 24, 8, 100);
  merged.m5ConfirmationLookback = clampInt(merged.m5ConfirmationLookback, 6, 2, 20);
  merged.pendingExpiryMinutes = clampFiveMinuteInterval(merged.pendingExpiryMinutes, 180, 15, 720);
  merged.triggeredExpiryMinutes = clampFiveMinuteInterval(merged.triggeredExpiryMinutes, 360, 30, 1440);
  merged.ideaCooldownMinutes = clampFiveMinuteInterval(merged.ideaCooldownMinutes, 30, 0, 240);
  merged.setRR = clampRR(merged.setRR);
  merged.maxLondonTradeIdeas = clampInt(merged.maxLondonTradeIdeas, 1, 0, 10);
  merged.maxNewYorkTradeIdeas = clampInt(merged.maxNewYorkTradeIdeas, 1, 0, 10);

  merged.h1FlatAtrFraction = clampNumber(merged.h1FlatAtrFraction, DEFAULT_SETTINGS.h1FlatAtrFraction, 0, 1);
  merged.minExpansionBodyPct = clampNumber(merged.minExpansionBodyPct, DEFAULT_SETTINGS.minExpansionBodyPct, 0.1, 0.95, 2);
  merged.minExpansionAtrFraction = clampNumber(merged.minExpansionAtrFraction, DEFAULT_SETTINGS.minExpansionAtrFraction, 0.1, 3, 2);
  merged.minBreakoutAtrFraction = clampNumber(merged.minBreakoutAtrFraction, DEFAULT_SETTINGS.minBreakoutAtrFraction, 0, 2, 2);
  merged.pullbackMinRetraceAtrFraction = clampNumber(merged.pullbackMinRetraceAtrFraction, DEFAULT_SETTINGS.pullbackMinRetraceAtrFraction, 0, 3, 2);
  merged.pullbackMaxRetraceAtrFraction = clampNumber(merged.pullbackMaxRetraceAtrFraction, DEFAULT_SETTINGS.pullbackMaxRetraceAtrFraction, 0.2, 5, 2);
  merged.pullbackZoneAtrTolerance = clampNumber(merged.pullbackZoneAtrTolerance, DEFAULT_SETTINGS.pullbackZoneAtrTolerance, 0, 3, 2);
  merged.m5EntryBuffer = clampNumber(merged.m5EntryBuffer, DEFAULT_SETTINGS.m5EntryBuffer, 0, 10, 2);
  merged.stopBuffer = clampNumber(merged.stopBuffer, DEFAULT_SETTINGS.stopBuffer, 0, 20, 2);
  merged.entryAtrFraction = clampNumber(merged.entryAtrFraction, DEFAULT_SETTINGS.entryAtrFraction, 0, 1, 3);
  merged.stopAtrFraction = clampNumber(merged.stopAtrFraction, DEFAULT_SETTINGS.stopAtrFraction, 0, 2, 3);

  return merged;
}

module.exports = {
  DEFAULT_SETTINGS,
  mergeSettings,
};
