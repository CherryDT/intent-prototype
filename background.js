import {
  STORAGE_KEYS,
  DEFAULT_SETTINGS,
  ALARMS,
  MESSAGES,
  LIMITS
} from './shared/constants.js';
import { classifyActivity, testOpenAIConnection } from './shared/openai.js';

let stateQueue = Promise.resolve();
const inFlightRequests = new Set();

function withStateLock(fn) {
  const next = stateQueue.then(fn, fn);
  stateQueue = next.catch(() => {});
  return next;
}

function generateId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

async function getSettings() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
  const saved = data[STORAGE_KEYS.SETTINGS] || {};
  const settings = { ...DEFAULT_SETTINGS, ...saved };
  if (saved.provider !== 'openai') {
    settings.apiKey = DEFAULT_SETTINGS.apiKey;
    settings.model = DEFAULT_SETTINGS.model;
  }
  return settings;
}

async function saveSettings(partial) {
  const current = await getSettings();
  const next = {
    ...current,
    ...partial,
    provider: 'openai',
    apiKey: typeof partial.apiKey === 'string' ? partial.apiKey.trim() : current.apiKey,
    model: typeof partial.model === 'string' && partial.model.trim()
      ? partial.model.trim()
      : current.model,
    distractionThresholdSec: Math.max(
      1,
      Math.round(Number(partial.distractionThresholdSec ?? current.distractionThresholdSec) || 60)
    ),
    breakDurationSec: Math.max(
      10,
      Math.round(Number(partial.breakDurationSec ?? current.breakDurationSec) || 300)
    ),
    inPageIntervention: Boolean(partial.inPageIntervention ?? current.inPageIntervention),
    notificationsEnabled: Boolean(partial.notificationsEnabled ?? current.notificationsEnabled)
  };
  await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: next });
  return next;
}

async function getSession() {
  const data = await chrome.storage.session.get(STORAGE_KEYS.ACTIVE_SESSION);
  return data[STORAGE_KEYS.ACTIVE_SESSION] || null;
}

async function saveSession(session) {
  if (!session) {
    await chrome.storage.session.remove(STORAGE_KEYS.ACTIVE_SESSION);
  } else {
    await chrome.storage.session.set({ [STORAGE_KEYS.ACTIVE_SESSION]: session });
  }
}

async function getLastSummary() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.LAST_SUMMARY);
  return data[STORAGE_KEYS.LAST_SUMMARY] || null;
}

function isRestrictedUrl(url) {
  if (!url || typeof url !== 'string') {
    return true;
  }
  const lower = url.toLowerCase();
  if (!lower.startsWith('http://') && !lower.startsWith('https://')) {
    return true;
  }
  if (
    lower.startsWith('https://chrome.google.com/webstore') ||
    lower.startsWith('https://chromewebstore.google.com')
  ) {
    return true;
  }
  return false;
}

function parseHostname(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function sanitizeUrlForCache(url) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if ((host === 'www.youtube.com' || host === 'youtube.com' || host === 'm.youtube.com') &&
        parsed.pathname === '/watch') {
      const videoId = parsed.searchParams.get('v');
      return videoId ? `${parsed.origin}/watch?v=${videoId}` : `${parsed.origin}${parsed.pathname}`;
    }
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url || '';
  }
}

function buildFingerprint(context) {
  const urlKey = sanitizeUrlForCache(context.sanitizedUrl || context.url || '');
  const titleKey = (context.title || '').trim().toLowerCase().slice(0, 120);
  const headingKey = (context.mainHeading || '').trim().toLowerCase().slice(0, 80);
  return `${urlKey}|${titleKey}|${headingKey}`;
}

function appendTimeline(session, status, durationMs, now) {
  if (durationMs <= 0) {
    return;
  }
  const normalized = status === 'relevant' || status === 'distracting' ? status : 'uncertain';
  const last = session.timeline[session.timeline.length - 1];
  if (
    last &&
    last.status === normalized &&
    last.goalRevision === session.goalRevision
  ) {
    last.durationMs += durationMs;
    last.endAt = now;
  } else {
    session.timeline.push({
      status: normalized,
      startAt: now - durationMs,
      endAt: now,
      durationMs,
      goalRevision: session.goalRevision
    });
    if (session.timeline.length > LIMITS.MAX_TIMELINE_SEGMENTS) {
      session.timeline.shift();
    }
  }
}

function reattributeAnalyzingTime(session, newStatus, now) {
  const act = session.currentActivity;
  if (!act || !act.analyzingMs || act.analyzingMs <= 0) {
    return;
  }
  const shiftMs = act.analyzingMs;
  act.analyzingMs = 0;

  if (newStatus !== 'relevant' && newStatus !== 'distracting') {
    return;
  }

  session.totalsMs.uncertain = Math.max(0, session.totalsMs.uncertain - shiftMs);
  session.totalsMs[newStatus] += shiftMs;

  // Adjust tail of timeline if it matches uncertain for this goalRevision
  const last = session.timeline[session.timeline.length - 1];
  if (last && last.status === 'uncertain' && last.goalRevision === session.goalRevision) {
    if (last.durationMs <= shiftMs + 50) {
      last.status = newStatus;
    } else {
      last.durationMs -= shiftMs;
      last.endAt = Math.max(last.startAt, now - shiftMs);
      appendTimeline(session, newStatus, shiftMs, now);
    }
  } else {
    appendTimeline(session, newStatus, shiftMs, now);
  }

  if (newStatus === 'distracting') {
    session.distractionEpisode.active = true;
    session.distractionEpisode.accumulatedMs += shiftMs;
    recordDistractionTime(session, act, shiftMs);
  }
}

function recordDistractionTime(session, act, deltaMs) {
  if (!act || deltaMs <= 0) {
    return;
  }
  const key = `${act.hostname || 'unknown'}|${(act.title || 'Untitled').slice(0, 60)}`;
  if (!session.distractionItems[key]) {
    session.distractionItems[key] = {
      title: act.title || act.hostname || 'Untitled page',
      hostname: act.hostname || '',
      durationMs: 0
    };
  }
  session.distractionItems[key].durationMs += deltaMs;
}

function updateRecentActivity(session, act, deltaMs = 0) {
  if (!act) {
    return;
  }
  const existing = session.recentActivities.find((item) => item.activityId === act.activityId);
  if (existing) {
    existing.title = act.title || existing.title;
    existing.hostname = act.hostname || existing.hostname;
    existing.status = act.status;
    existing.reason = act.reason || existing.reason;
    existing.durationMs += deltaMs;
  } else {
    session.recentActivities.unshift({
      activityId: act.activityId,
      title: act.title || act.hostname || 'Untitled page',
      hostname: act.hostname || '',
      status: act.status,
      reason: act.reason || '',
      startedAt: act.startedAt,
      durationMs: deltaMs,
      goalRevision: session.goalRevision
    });
    if (session.recentActivities.length > LIMITS.MAX_RECENT_ACTIVITIES) {
      session.recentActivities.length = LIMITS.MAX_RECENT_ACTIVITIES;
    }
  }
}

function accountElapsedTime(session, now = Date.now()) {
  if (!session) {
    return;
  }
  const rawDelta = now - (session.lastTickAt || now);
  session.lastTickAt = now;

  if (rawDelta <= 0) {
    return;
  }

  if (session.status !== 'active') {
    session.totalsMs.paused += Math.min(rawDelta, LIMITS.MAX_TICK_DELTA_MS);
    return;
  }

  const delta = Math.min(rawDelta, LIMITS.MAX_TICK_DELTA_MS);
  const act = session.currentActivity;
  if (!act) {
    return;
  }

  if (act.status === 'relevant') {
    session.totalsMs.relevant += delta;
    appendTimeline(session, 'relevant', delta, now);
    updateRecentActivity(session, act, delta);
  } else if (act.status === 'distracting') {
    session.totalsMs.distracting += delta;
    appendTimeline(session, 'distracting', delta, now);
    session.distractionEpisode.active = true;
    session.distractionEpisode.accumulatedMs += delta;
    recordDistractionTime(session, act, delta);
    updateRecentActivity(session, act, delta);
  } else {
    session.totalsMs.uncertain += delta;
    appendTimeline(session, 'uncertain', delta, now);
    if (act.status === 'analyzing') {
      act.analyzingMs = (act.analyzingMs || 0) + delta;
    }
    updateRecentActivity(session, act, delta);
  }
}

async function updateBadge(session, settings) {
  try {
    if (!session) {
      await chrome.action.setBadgeText({ text: '' });
      return;
    }

    if (session.status === 'paused' || session.status === 'break') {
      await chrome.action.setBadgeText({ text: 'II' });
      await chrome.action.setBadgeBackgroundColor({ color: '#3b82f6' });
      return;
    }

    const status = session.currentActivity?.status || 'uncertain';
    if (status === 'relevant') {
      await chrome.action.setBadgeText({ text: 'ON' });
      await chrome.action.setBadgeBackgroundColor({ color: '#10b981' });
      return;
    }

    if (status === 'distracting') {
      const thresholdMs = (settings?.distractionThresholdSec || 60) * 1000;
      const remainingMs = Math.max(0, thresholdMs - (session.distractionEpisode?.accumulatedMs || 0));
      let label = 'OFF';
      if (!session.distractionEpisode?.interventionShown && remainingMs > 0) {
        const secs = Math.ceil(remainingMs / 1000);
        label = secs <= 99 ? `${secs}s` : `${Math.ceil(secs / 60)}m`;
      }
      await chrome.action.setBadgeText({ text: label });
      await chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' });
      return;
    }

    await chrome.action.setBadgeText({ text: '?' });
    await chrome.action.setBadgeBackgroundColor({ color: '#64748b' });
  } catch {
    // Ignore badge update errors during transient browser states
  }
}

async function safeSendToTab(tabId, message) {
  if (typeof tabId !== 'number' || tabId < 0) {
    return { ok: false };
  }
  try {
    const response = await chrome.tabs.sendMessage(tabId, message);
    return { ok: true, response };
  } catch {
    return { ok: false };
  }
}

async function ensureContentScript(tabId, url) {
  if (isRestrictedUrl(url)) {
    return false;
  }
  const ping = await safeSendToTab(tabId, { type: MESSAGES.TRACKING_STATUS, active: true });
  if (ping.ok) {
    return true;
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content.js']
    });
    return true;
  } catch {
    return false;
  }
}

async function hideInterventionOnTab(tabId) {
  if (typeof tabId === 'number' && tabId >= 0) {
    await safeSendToTab(tabId, { type: MESSAGES.HIDE_INTERVENTION });
  }
}

async function syncContentScriptTimer(session, settings) {
  const tabId = session?.currentActivity?.tabId;
  if (typeof tabId !== 'number' || session.currentActivity?.isRestricted) {
    return;
  }
  const isTrackingActive = session.status === 'active';
  await safeSendToTab(tabId, {
    type: MESSAGES.TRACKING_STATUS,
    active: isTrackingActive
  });

  if (
    isTrackingActive &&
    session.currentActivity.status === 'distracting' &&
    !session.distractionEpisode.interventionShown
  ) {
    const thresholdMs = settings.distractionThresholdSec * 1000;
    const remainingMs = Math.max(0, thresholdMs - session.distractionEpisode.accumulatedMs);
    await safeSendToTab(tabId, {
      type: MESSAGES.DISTRACTION_SYNC,
      active: true,
      remainingMs,
      accumulatedMs: session.distractionEpisode.accumulatedMs,
      thresholdMs
    });
  } else {
    await safeSendToTab(tabId, {
      type: MESSAGES.DISTRACTION_SYNC,
      active: false
    });
  }
}

async function maybeTriggerIntervention(session, settings) {
  if (!session || session.status !== 'active') {
    return;
  }
  if (session.currentActivity?.status !== 'distracting') {
    return;
  }
  if (session.distractionEpisode.interventionShown) {
    return;
  }

  const thresholdMs = settings.distractionThresholdSec * 1000;
  if (session.distractionEpisode.accumulatedMs < thresholdMs) {
    return;
  }

  session.distractionEpisode.interventionShown = true;
  session.interventionsTriggered += 1;

  const act = session.currentActivity;
  const payload = {
    type: MESSAGES.SHOW_INTERVENTION,
    goal: session.goal,
    activitySummary: act.activitySummary || act.title || 'browsing an unrelated page',
    reason: act.reason || 'This page appears unrelated to your stated goal.',
    suggestedAction: act.suggestedAction || '',
    accumulatedMs: session.distractionEpisode.accumulatedMs,
    breakDurationSec: settings.breakDurationSec,
    hasLastRelevant: Boolean(session.lastRelevant?.tabId || session.lastRelevant?.url)
  };

  let shownInPage = false;
  if (settings.inPageIntervention && !act.isRestricted && typeof act.tabId === 'number') {
    const sent = await safeSendToTab(act.tabId, payload);
    shownInPage = sent.ok;
  }

  if (settings.notificationsEnabled || !shownInPage) {
    try {
      const secs = Math.max(1, Math.round(session.distractionEpisode.accumulatedMs / 1000));
      chrome.notifications.create(`intent_drift_${Date.now()}`, {
        type: 'basic',
        iconUrl: 'icons/icon128.png',
        title: "You've drifted a little — Intent",
        message: `Goal: ${session.goal}. Off track for ${secs}s on ${act.hostname || 'this tab'}.`,
        priority: 1
      });
    } catch {
      // Ignore notification errors
    }
  }
}

function broadcastStateToPopup(session, settings, lastSummary = null) {
  const safeSettings = {
    hasApiKey: Boolean(settings.apiKey),
    model: settings.model,
    distractionThresholdSec: settings.distractionThresholdSec,
    breakDurationSec: settings.breakDurationSec,
    inPageIntervention: settings.inPageIntervention,
    notificationsEnabled: settings.notificationsEnabled
  };
  chrome.runtime.sendMessage({
    type: MESSAGES.STATE_UPDATED,
    session,
    settings: safeSettings,
    lastSummary
  }).catch(() => {
    // Popup is closed; expected
  });
}

async function getActiveFocusedTab() {
  try {
    const win = await chrome.windows.getLastFocused({ populate: true });
    if (!win || !win.focused || !Array.isArray(win.tabs)) {
      return null;
    }
    const activeTab = win.tabs.find((t) => t.active);
    return activeTab ? { tab: activeTab, windowId: win.id } : null;
  } catch {
    return null;
  }
}

async function beginEvaluatingTab(tab, windowId, contextOverride = null) {
  let requestToRun = null;

  await withStateLock(async () => {
    const session = await getSession();
    const settings = await getSettings();
    if (!session) {
      return;
    }

    const now = Date.now();
    accountElapsedTime(session, now);

    // Hide stale intervention on previous tab if switching tabs
    const prevTabId = session.currentActivity?.tabId;
    if (typeof prevTabId === 'number' && prevTabId !== tab.id) {
      await hideInterventionOnTab(prevTabId);
      await safeSendToTab(prevTabId, { type: MESSAGES.TRACKING_STATUS, active: false });
    }

    const url = contextOverride?.url || tab.url || '';
    const hostname = contextOverride?.hostname || parseHostname(url);
    const title = (contextOverride?.title || tab.title || hostname || 'New Tab').trim();

    // Restricted browser URLs
    if (isRestrictedUrl(url)) {
      session.currentActivity = {
        activityId: generateId('act'),
        tabId: tab.id,
        windowId,
        url,
        hostname: hostname || 'browser',
        title,
        fingerprint: `restricted|${url}`,
        startedAt: now,
        analyzingMs: 0,
        status: 'uncertain',
        relevanceScore: null,
        confidence: null,
        activitySummary: 'viewing a browser system page',
        reason: 'Browser system pages cannot be inspected and are left unclassified.',
        suggestedAction: '',
        error: null,
        isRestricted: true,
        isSensitive: false,
        overriddenRelevant: false
      };
      updateRecentActivity(session, session.currentActivity, 0);
      await saveSession(session);
      await updateBadge(session, settings);
      broadcastStateToPopup(session, settings);
      return;
    }

    // Sensitive site protection
    if (contextOverride?.isSensitive) {
      session.currentActivity = {
        activityId: generateId('act'),
        tabId: tab.id,
        windowId,
        url: sanitizeUrlForCache(url),
        hostname,
        title: hostname || 'Private page',
        fingerprint: `sensitive|${hostname}`,
        startedAt: now,
        analyzingMs: 0,
        status: 'uncertain',
        relevanceScore: null,
        confidence: null,
        activitySummary: `using ${hostname || 'a private service'}`,
        reason: 'Sensitive site detected (webmail, banking, or messaging). Content is not sent to OpenAI.',
        suggestedAction: '',
        error: null,
        isRestricted: false,
        isSensitive: true,
        overriddenRelevant: false
      };
      await hideInterventionOnTab(tab.id);
      updateRecentActivity(session, session.currentActivity, 0);
      await saveSession(session);
      await updateBadge(session, settings);
      await syncContentScriptTimer(session, settings);
      broadcastStateToPopup(session, settings);
      return;
    }

    const context = contextOverride || {
      url,
      sanitizedUrl: sanitizeUrlForCache(url),
      hostname,
      path: (() => {
        try {
          return new URL(url).pathname;
        } catch {
          return '';
        }
      })(),
      title,
      metaDescription: '',
      mainHeading: '',
      channelName: '',
      excerpt: ''
    };

    const fingerprint = buildFingerprint(context);
    const cacheKey = `${session.goalRevision}|${fingerprint}`;

    // Skip if already tracking this exact fingerprint in this goalRevision and already classified
    if (
      session.currentActivity &&
      session.currentActivity.tabId === tab.id &&
      session.currentActivity.fingerprint === fingerprint &&
      session.currentActivity.goalRevision === session.goalRevision &&
      session.currentActivity.status !== 'analyzing' &&
      !session.currentActivity.error
    ) {
      await syncContentScriptTimer(session, settings);
      await updateBadge(session, settings);
      broadcastStateToPopup(session, settings);
      return;
    }

    const activityId = generateId('act');

    // Check user override ("This is relevant")
    if (session.overrides[cacheKey]) {
      session.currentActivity = {
        activityId,
        goalRevision: session.goalRevision,
        tabId: tab.id,
        windowId,
        url: context.sanitizedUrl || sanitizeUrlForCache(url),
        hostname,
        title,
        fingerprint,
        startedAt: now,
        analyzingMs: 0,
        status: 'relevant',
        relevanceScore: 100,
        confidence: 1,
        activitySummary: title,
        reason: 'Marked as relevant by you for this goal.',
        suggestedAction: '',
        error: null,
        isRestricted: false,
        isSensitive: false,
        overriddenRelevant: true
      };
      session.distractionEpisode = { active: false, accumulatedMs: 0, interventionShown: false };
      session.lastRelevant = { tabId: tab.id, windowId, url, title };
      await hideInterventionOnTab(tab.id);
      updateRecentActivity(session, session.currentActivity, 0);
      await saveSession(session);
      await updateBadge(session, settings);
      await syncContentScriptTimer(session, settings);
      broadcastStateToPopup(session, settings);
      return;
    }

    // Check session classification cache
    const cached = session.classificationCache[cacheKey];
    if (cached) {
      session.currentActivity = {
        activityId,
        goalRevision: session.goalRevision,
        tabId: tab.id,
        windowId,
        url: context.sanitizedUrl || sanitizeUrlForCache(url),
        hostname,
        title,
        fingerprint,
        startedAt: now,
        analyzingMs: 0,
        status: cached.classification,
        relevanceScore: cached.relevanceScore,
        confidence: cached.confidence,
        activitySummary: cached.activitySummary,
        reason: cached.reason,
        suggestedAction: cached.suggestedAction,
        error: null,
        isRestricted: false,
        isSensitive: false,
        overriddenRelevant: false
      };

      if (cached.classification === 'relevant') {
        session.distractionEpisode = { active: false, accumulatedMs: 0, interventionShown: false };
        session.lastRelevant = { tabId: tab.id, windowId, url, title };
        await hideInterventionOnTab(tab.id);
      } else if (cached.classification === 'distracting') {
        session.distractionEpisode.active = true;
        await maybeTriggerIntervention(session, settings);
      } else {
        await hideInterventionOnTab(tab.id);
      }

      updateRecentActivity(session, session.currentActivity, 0);
      await saveSession(session);
      await updateBadge(session, settings);
      await syncContentScriptTimer(session, settings);
      broadcastStateToPopup(session, settings);
      return;
    }

    // Enter analyzing state immediately for responsive UI
    session.currentActivity = {
      activityId,
      goalRevision: session.goalRevision,
      tabId: tab.id,
      windowId,
      url: context.sanitizedUrl || sanitizeUrlForCache(url),
      hostname,
      title,
      fingerprint,
      startedAt: now,
      analyzingMs: 0,
      status: 'analyzing',
      relevanceScore: null,
      confidence: null,
      activitySummary: '',
      reason: 'Evaluating relevance to your goal…',
      suggestedAction: '',
      error: null,
      isRestricted: false,
      isSensitive: false,
      overriddenRelevant: false
    };
    session.lastApiError = null;
    updateRecentActivity(session, session.currentActivity, 0);
    await saveSession(session);
    await updateBadge(session, settings);
    await syncContentScriptTimer(session, settings);
    broadcastStateToPopup(session, settings);

    // Prevent duplicate overlapping requests for the exact same page/goal
    const flightKey = `${session.sessionId}|${cacheKey}`;
    if (inFlightRequests.has(flightKey)) {
      return;
    }
    inFlightRequests.add(flightKey);

    requestToRun = {
      flightKey,
      sessionId: session.sessionId,
      goalRevision: session.goalRevision,
      goal: session.goal,
      activityId,
      cacheKey,
      tabId: tab.id,
      windowId,
      url,
      title,
      context,
      apiKey: settings.apiKey,
      model: settings.model
    };
  });

  if (!requestToRun) {
    return;
  }

  // Perform OpenAI network call outside the state lock
  let classificationResult = null;
  let apiError = null;
  try {
    classificationResult = await classifyActivity({
      apiKey: requestToRun.apiKey,
      model: requestToRun.model,
      goal: requestToRun.goal,
      pageContext: requestToRun.context
    });
  } catch (err) {
    apiError = err?.message || 'Failed to classify page with OpenAI.';
  } finally {
    inFlightRequests.delete(requestToRun.flightKey);
  }

  // Apply result safely inside lock, discarding stale responses
  await withStateLock(async () => {
    const session = await getSession();
    const settings = await getSettings();
    if (
      !session ||
      session.sessionId !== requestToRun.sessionId ||
      session.goalRevision !== requestToRun.goalRevision ||
      session.currentActivity?.activityId !== requestToRun.activityId
    ) {
      return;
    }

    const now = Date.now();
    accountElapsedTime(session, now);

    if (apiError || !classificationResult) {
      session.currentActivity.status = 'uncertain';
      session.currentActivity.reason = apiError || 'Could not classify this page.';
      session.currentActivity.error = apiError;
      session.lastApiError = apiError;
      updateRecentActivity(session, session.currentActivity, 0);
      await saveSession(session);
      await updateBadge(session, settings);
      await syncContentScriptTimer(session, settings);
      broadcastStateToPopup(session, settings);
      return;
    }

    // Store in bounded session cache
    const cacheKeys = Object.keys(session.classificationCache);
    if (cacheKeys.length >= LIMITS.MAX_CACHE_ENTRIES) {
      delete session.classificationCache[cacheKeys[0]];
    }
    session.classificationCache[requestToRun.cacheKey] = {
      ...classificationResult,
      cachedAt: now
    };

    const nextStatus = classificationResult.classification;
    session.currentActivity.status = nextStatus;
    session.currentActivity.relevanceScore = classificationResult.relevanceScore;
    session.currentActivity.confidence = classificationResult.confidence;
    session.currentActivity.activitySummary = classificationResult.activitySummary;
    session.currentActivity.reason = classificationResult.reason;
    session.currentActivity.suggestedAction = classificationResult.suggestedAction;
    session.currentActivity.error = null;
    session.lastApiError = null;

    // Reattribute elapsed active analyzing time reliably
    reattributeAnalyzingTime(session, nextStatus, now);

    if (nextStatus === 'relevant') {
      session.distractionEpisode = { active: false, accumulatedMs: 0, interventionShown: false };
      session.lastRelevant = {
        tabId: requestToRun.tabId,
        windowId: requestToRun.windowId,
        url: requestToRun.url,
        title: requestToRun.title
      };
      await hideInterventionOnTab(requestToRun.tabId);
    } else if (nextStatus === 'distracting') {
      session.distractionEpisode.active = true;
      await maybeTriggerIntervention(session, settings);
    } else {
      await hideInterventionOnTab(requestToRun.tabId);
    }

    updateRecentActivity(session, session.currentActivity, 0);
    await saveSession(session);
    await updateBadge(session, settings);
    await syncContentScriptTimer(session, settings);
    broadcastStateToPopup(session, settings);
  });
}

async function requestContextAndEvaluate(tab, windowId) {
  if (!tab || typeof tab.id !== 'number') {
    return;
  }
  if (isRestrictedUrl(tab.url)) {
    await beginEvaluatingTab(tab, windowId, null);
    return;
  }

  const injected = await ensureContentScript(tab.id, tab.url);
  if (injected) {
    const res = await safeSendToTab(tab.id, { type: MESSAGES.REQUEST_CONTEXT });
    if (res.ok && res.response?.context) {
      await beginEvaluatingTab(tab, windowId, res.response.context);
      return;
    }
  }
  // Fallback to tab title/URL metadata if content script cannot respond yet
  await beginEvaluatingTab(tab, windowId, null);
}

function buildSessionSummary(session, endedAt) {
  const onTaskMs = Math.round(session.totalsMs.relevant || 0);
  const offTaskMs = Math.round(session.totalsMs.distracting || 0);
  const unclassifiedMs = Math.round(session.totalsMs.uncertain || 0);
  const totalTrackedMs = onTaskMs + offTaskMs + unclassifiedMs;
  const classifiedMs = onTaskMs + offTaskMs;
  const focusPercent = classifiedMs > 0 ? Math.round((onTaskMs / classifiedMs) * 100) : null;

  const topDistractions = Object.values(session.distractionItems || {})
    .filter((item) => item.durationMs >= 1000)
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, 5);

  return {
    sessionId: session.sessionId,
    goal: session.goal,
    goals: session.goals || [session.goal],
    startedAt: session.startedAt,
    endedAt,
    totalTrackedMs,
    onTaskMs,
    offTaskMs,
    unclassifiedMs,
    focusPercent,
    interventionsTriggered: session.interventionsTriggered || 0,
    timeline: session.timeline || [],
    topDistractions
  };
}

// ---------- Lifecycle & Alarms ----------

chrome.runtime.onInstalled.addListener(async () => {
  chrome.idle.setDetectionInterval(LIMITS.IDLE_DETECTION_SEC);
  const settings = await getSettings();
  await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: settings });
  const session = await getSession();
  await updateBadge(session, settings);
});

chrome.runtime.onStartup.addListener(async () => {
  chrome.idle.setDetectionInterval(LIMITS.IDLE_DETECTION_SEC);
  const session = await getSession();
  const settings = await getSettings();
  await updateBadge(session, settings);
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === ALARMS.BREAK_END) {
    let activeTabInfo = null;
    await withStateLock(async () => {
      const session = await getSession();
      const settings = await getSettings();
      if (!session || session.status !== 'break') {
        return;
      }
      const now = Date.now();
      accountElapsedTime(session, now);
      session.status = 'active';
      session.pauseReason = null;
      session.breakEndsAt = null;
      session.distractionEpisode = { active: false, accumulatedMs: 0, interventionShown: false };
      await saveSession(session);
      await updateBadge(session, settings);
      broadcastStateToPopup(session, settings);
      activeTabInfo = await getActiveFocusedTab();
    });
    if (activeTabInfo) {
      await requestContextAndEvaluate(activeTabInfo.tab, activeTabInfo.windowId);
    }
    return;
  }

  if (alarm.name === ALARMS.HOUSEKEEPING) {
    await withStateLock(async () => {
      const session = await getSession();
      const settings = await getSettings();
      if (!session) {
        await chrome.alarms.clear(ALARMS.HOUSEKEEPING);
        return;
      }
      const now = Date.now();
      if (session.status === 'break' && session.breakEndsAt && now >= session.breakEndsAt) {
        session.status = 'active';
        session.pauseReason = null;
        session.breakEndsAt = null;
      }
      accountElapsedTime(session, now);
      await maybeTriggerIntervention(session, settings);
      await saveSession(session);
      await updateBadge(session, settings);
      broadcastStateToPopup(session, settings);
    });
  }
});

// ---------- Tab, Window & Idle Listeners ----------

chrome.tabs.onActivated.addListener(async (activeInfo) => {
  const session = await getSession();
  if (!session || session.status !== 'active') {
    return;
  }
  try {
    const win = await chrome.windows.get(activeInfo.windowId);
    if (!win.focused) {
      return;
    }
    const tab = await chrome.tabs.get(activeInfo.tabId);
    await requestContextAndEvaluate(tab, activeInfo.windowId);
  } catch {
    // Tab may have closed before evaluation
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (!tab.active) {
    return;
  }
  if (!changeInfo.url && !changeInfo.title && changeInfo.status !== 'complete') {
    return;
  }
  const session = await getSession();
  if (!session || session.status !== 'active') {
    return;
  }
  try {
    const win = await chrome.windows.get(tab.windowId);
    if (!win.focused) {
      return;
    }
    if (changeInfo.status === 'complete' || changeInfo.url) {
      await requestContextAndEvaluate(tab, tab.windowId);
    }
  } catch {
    // Ignore transient tab errors
  }
});

chrome.windows.onFocusChanged.addListener(async (windowId) => {
  let shouldEvaluate = null;
  await withStateLock(async () => {
    const session = await getSession();
    const settings = await getSettings();
    if (!session) {
      return;
    }
    const now = Date.now();
    accountElapsedTime(session, now);

    if (windowId === chrome.windows.WINDOW_ID_NONE) {
      if (session.status === 'active') {
        session.status = 'paused';
        session.pauseReason = 'window_blur';
        await saveSession(session);
        await updateBadge(session, settings);
        await syncContentScriptTimer(session, settings);
        broadcastStateToPopup(session, settings);
      }
    } else if (session.status === 'paused' && session.pauseReason === 'window_blur') {
      session.status = 'active';
      session.pauseReason = null;
      await saveSession(session);
      await updateBadge(session, settings);
      broadcastStateToPopup(session, settings);
      shouldEvaluate = await getActiveFocusedTab();
    } else if (session.status === 'active') {
      shouldEvaluate = await getActiveFocusedTab();
    }
  });

  if (shouldEvaluate) {
    await requestContextAndEvaluate(shouldEvaluate.tab, shouldEvaluate.windowId);
  }
});

chrome.idle.onStateChanged.addListener(async (newState) => {
  let shouldEvaluate = null;
  await withStateLock(async () => {
    const session = await getSession();
    const settings = await getSettings();
    if (!session) {
      return;
    }
    const now = Date.now();
    accountElapsedTime(session, now);

    if (newState === 'idle' || newState === 'locked') {
      if (session.status === 'active') {
        session.status = 'paused';
        session.pauseReason = 'idle';
        await saveSession(session);
        await updateBadge(session, settings);
        await syncContentScriptTimer(session, settings);
        broadcastStateToPopup(session, settings);
      }
    } else if (newState === 'active' && session.status === 'paused' && session.pauseReason === 'idle') {
      const activeInfo = await getActiveFocusedTab();
      if (activeInfo) {
        session.status = 'active';
        session.pauseReason = null;
        await saveSession(session);
        await updateBadge(session, settings);
        broadcastStateToPopup(session, settings);
        shouldEvaluate = activeInfo;
      }
    }
  });

  if (shouldEvaluate) {
    await requestContextAndEvaluate(shouldEvaluate.tab, shouldEvaluate.windowId);
  }
});

// ---------- Message Router ----------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') {
    return false;
  }

  handleMessage(message, sender)
    .then((result) => sendResponse(result))
    .catch((err) => sendResponse({ ok: false, error: err?.message || 'Unexpected error.' }));

  return true;
});

async function handleMessage(message, sender) {
  const isFromExtensionPage = !sender.tab;
  const senderTabId = sender.tab?.id;

  // Popup-only administrative actions must originate from trusted extension pages
  const popupOnlyTypes = new Set([
    MESSAGES.GET_STATE,
    MESSAGES.SAVE_SETTINGS,
    MESSAGES.TEST_CONNECTION,
    MESSAGES.START_SESSION,
    MESSAGES.UPDATE_GOAL,
    MESSAGES.PAUSE_SESSION,
    MESSAGES.RESUME_SESSION,
    MESSAGES.END_SESSION,
    MESSAGES.CLEAR_HISTORY,
    MESSAGES.DISMISS_SUMMARY
  ]);

  if (popupOnlyTypes.has(message.type) && !isFromExtensionPage) {
    return { ok: false, error: 'Unauthorized context.' };
  }

  switch (message.type) {
    case MESSAGES.GET_STATE: {
      return await withStateLock(async () => {
        const session = await getSession();
        const settings = await getSettings();
        const lastSummary = await getLastSummary();
        if (session) {
          accountElapsedTime(session, Date.now());
          await maybeTriggerIntervention(session, settings);
          await saveSession(session);
          await updateBadge(session, settings);
        }
        return {
          ok: true,
          session,
          settings: {
            apiKey: settings.apiKey,
            hasApiKey: Boolean(settings.apiKey),
            model: settings.model,
            distractionThresholdSec: settings.distractionThresholdSec,
            breakDurationSec: settings.breakDurationSec,
            inPageIntervention: settings.inPageIntervention,
            notificationsEnabled: settings.notificationsEnabled
          },
          lastSummary
        };
      });
    }

    case MESSAGES.SAVE_SETTINGS: {
      return await withStateLock(async () => {
        const next = await saveSettings(message.settings || {});
        const session = await getSession();
        if (session) {
          accountElapsedTime(session, Date.now());
          await maybeTriggerIntervention(session, next);
          await saveSession(session);
          await updateBadge(session, next);
          await syncContentScriptTimer(session, next);
        }
        return {
          ok: true,
          settings: {
            apiKey: next.apiKey,
            hasApiKey: Boolean(next.apiKey),
            model: next.model,
            distractionThresholdSec: next.distractionThresholdSec,
            breakDurationSec: next.breakDurationSec,
            inPageIntervention: next.inPageIntervention,
            notificationsEnabled: next.notificationsEnabled
          }
        };
      });
    }

    case MESSAGES.TEST_CONNECTION: {
      const settings = await getSettings();
      const apiKey = typeof message.apiKey === 'string' ? message.apiKey.trim() : settings.apiKey;
      const model = typeof message.model === 'string' && message.model.trim()
        ? message.model.trim()
        : settings.model;
      try {
        const result = await testOpenAIConnection({ apiKey, model });
        return { ok: true, ...result };
      } catch (err) {
        return { ok: false, error: err?.message || 'Connection test failed.' };
      }
    }

    case MESSAGES.START_SESSION: {
      const goal = (message.goal || '').trim();
      if (!goal) {
        return { ok: false, error: 'Please enter a focus goal.' };
      }
      let activeTabInfo = null;
      const response = await withStateLock(async () => {
        const settings = await getSettings();
        if (!settings.apiKey) {
          return { ok: false, error: 'Add your OpenAI API key in Settings first.' };
        }
        const now = Date.now();
        const session = {
          sessionId: generateId('sess'),
          status: 'active',
          startedAt: now,
          goal,
          goals: [goal],
          goalRevision: 1,
          goalStartedAt: now,
          pauseReason: null,
          breakEndsAt: null,
          lastTickAt: now,
          totalsMs: {
            relevant: 0,
            distracting: 0,
            uncertain: 0,
            paused: 0
          },
          timeline: [],
          currentActivity: null,
          distractionEpisode: {
            active: false,
            accumulatedMs: 0,
            interventionShown: false
          },
          lastRelevant: null,
          classificationCache: {},
          overrides: {},
          recentActivities: [],
          distractionItems: {},
          interventionsTriggered: 0,
          lastApiError: null
        };
        await saveSession(session);
        await chrome.storage.local.remove(STORAGE_KEYS.LAST_SUMMARY);
        chrome.alarms.create(ALARMS.HOUSEKEEPING, { periodInMinutes: 1 });
        chrome.alarms.clear(ALARMS.BREAK_END);
        await updateBadge(session, settings);
        activeTabInfo = await getActiveFocusedTab();
        return { ok: true, session };
      });

      if (response.ok && activeTabInfo) {
        requestContextAndEvaluate(activeTabInfo.tab, activeTabInfo.windowId);
      }
      return response;
    }

    case MESSAGES.UPDATE_GOAL: {
      const newGoal = (message.goal || '').trim();
      if (!newGoal) {
        return { ok: false, error: 'Goal cannot be empty.' };
      }
      let activeTabInfo = null;
      const response = await withStateLock(async () => {
        const session = await getSession();
        const settings = await getSettings();
        if (!session) {
          return { ok: false, error: 'No active session.' };
        }
        const now = Date.now();
        accountElapsedTime(session, now);

        session.goal = newGoal;
        session.goalRevision += 1;
        session.goalStartedAt = now;
        if (!Array.isArray(session.goals)) {
          session.goals = [];
        }
        if (session.goals[session.goals.length - 1] !== newGoal) {
          session.goals.push(newGoal);
        }
        session.distractionEpisode = {
          active: false,
          accumulatedMs: 0,
          interventionShown: false
        };
        if (session.currentActivity?.tabId) {
          await hideInterventionOnTab(session.currentActivity.tabId);
        }
        session.currentActivity = null;
        await saveSession(session);
        await updateBadge(session, settings);
        broadcastStateToPopup(session, settings);
        activeTabInfo = await getActiveFocusedTab();
        return { ok: true, session };
      });

      if (response.ok && activeTabInfo) {
        requestContextAndEvaluate(activeTabInfo.tab, activeTabInfo.windowId);
      }
      return response;
    }

    case MESSAGES.PAUSE_SESSION: {
      return await withStateLock(async () => {
        const session = await getSession();
        const settings = await getSettings();
        if (!session) {
          return { ok: false, error: 'No active session.' };
        }
        accountElapsedTime(session, Date.now());
        session.status = 'paused';
        session.pauseReason = 'user';
        session.breakEndsAt = null;
        chrome.alarms.clear(ALARMS.BREAK_END);
        if (session.currentActivity?.tabId) {
          await hideInterventionOnTab(session.currentActivity.tabId);
        }
        await saveSession(session);
        await updateBadge(session, settings);
        await syncContentScriptTimer(session, settings);
        broadcastStateToPopup(session, settings);
        return { ok: true, session };
      });
    }

    case MESSAGES.RESUME_SESSION: {
      let activeTabInfo = null;
      const res = await withStateLock(async () => {
        const session = await getSession();
        const settings = await getSettings();
        if (!session) {
          return { ok: false, error: 'No active session.' };
        }
        accountElapsedTime(session, Date.now());
        session.status = 'active';
        session.pauseReason = null;
        session.breakEndsAt = null;
        chrome.alarms.clear(ALARMS.BREAK_END);
        await saveSession(session);
        await updateBadge(session, settings);
        broadcastStateToPopup(session, settings);
        activeTabInfo = await getActiveFocusedTab();
        return { ok: true, session };
      });
      if (res.ok && activeTabInfo) {
        requestContextAndEvaluate(activeTabInfo.tab, activeTabInfo.windowId);
      }
      return res;
    }

    case MESSAGES.END_SESSION: {
      return await withStateLock(async () => {
        const session = await getSession();
        const settings = await getSettings();
        if (!session) {
          return { ok: false, error: 'No active session.' };
        }
        const now = Date.now();
        accountElapsedTime(session, now);

        if (session.currentActivity?.tabId) {
          await hideInterventionOnTab(session.currentActivity.tabId);
          await safeSendToTab(session.currentActivity.tabId, {
            type: MESSAGES.TRACKING_STATUS,
            active: false
          });
        }

        const summary = buildSessionSummary(session, now);
        const histData = await chrome.storage.local.get(STORAGE_KEYS.SESSION_HISTORY);
        const history = Array.isArray(histData[STORAGE_KEYS.SESSION_HISTORY])
          ? histData[STORAGE_KEYS.SESSION_HISTORY]
          : [];
        history.unshift(summary);
        if (history.length > LIMITS.MAX_HISTORY_SESSIONS) {
          history.length = LIMITS.MAX_HISTORY_SESSIONS;
        }

        await chrome.storage.local.set({
          [STORAGE_KEYS.LAST_SUMMARY]: summary,
          [STORAGE_KEYS.SESSION_HISTORY]: history
        });

        await saveSession(null);
        chrome.alarms.clear(ALARMS.HOUSEKEEPING);
        chrome.alarms.clear(ALARMS.BREAK_END);
        await updateBadge(null, settings);
        broadcastStateToPopup(null, settings, summary);
        return { ok: true, summary };
      });
    }

    case MESSAGES.CLEAR_HISTORY: {
      await chrome.storage.local.remove([
        STORAGE_KEYS.LAST_SUMMARY,
        STORAGE_KEYS.SESSION_HISTORY
      ]);
      return { ok: true };
    }

    case MESSAGES.DISMISS_SUMMARY: {
      await chrome.storage.local.remove(STORAGE_KEYS.LAST_SUMMARY);
      return { ok: true };
    }

    // ---------- Content Script Messages ----------

    case MESSAGES.CONTENT_READY: {
      const session = await getSession();
      if (!session || session.status !== 'active') {
        return { ok: true, active: false };
      }
      const activeInfo = await getActiveFocusedTab();
      if (activeInfo && activeInfo.tab.id === senderTabId) {
        if (message.context) {
          beginEvaluatingTab(activeInfo.tab, activeInfo.windowId, message.context);
        }
        return { ok: true, active: true };
      }
      return { ok: true, active: false };
    }

    case MESSAGES.PAGE_CONTEXT: {
      if (typeof senderTabId !== 'number') {
        return { ok: false };
      }
      const session = await getSession();
      if (!session || session.status !== 'active') {
        return { ok: true, active: false };
      }
      const activeInfo = await getActiveFocusedTab();
      if (!activeInfo || activeInfo.tab.id !== senderTabId) {
        return { ok: true, active: false };
      }
      if (message.context) {
        await beginEvaluatingTab(activeInfo.tab, activeInfo.windowId, message.context);
      }
      return { ok: true, active: true };
    }

    case MESSAGES.HEARTBEAT:
    case MESSAGES.CHECK_INTERVENTION: {
      if (typeof senderTabId !== 'number') {
        return { ok: false };
      }
      return await withStateLock(async () => {
        const session = await getSession();
        const settings = await getSettings();
        if (!session || session.status !== 'active') {
          return { ok: true, active: false };
        }
        if (session.currentActivity?.tabId !== senderTabId) {
          return { ok: true, active: false };
        }
        const activeInfo = await getActiveFocusedTab();
        if (!activeInfo || activeInfo.tab.id !== senderTabId) {
          return { ok: true, active: false };
        }

        accountElapsedTime(session, Date.now());
        await maybeTriggerIntervention(session, settings);
        await saveSession(session);
        await updateBadge(session, settings);
        broadcastStateToPopup(session, settings);
        return { ok: true, active: true };
      });
    }

    case MESSAGES.ACTION_BACK_TO_FOCUS: {
      if (typeof senderTabId !== 'number') {
        return { ok: false };
      }
      return await withStateLock(async () => {
        const session = await getSession();
        if (!session) {
          return { ok: false };
        }
        await hideInterventionOnTab(senderTabId);
        const lastRel = session.lastRelevant;
        if (lastRel && typeof lastRel.tabId === 'number' && lastRel.tabId !== senderTabId) {
          try {
            const tab = await chrome.tabs.get(lastRel.tabId);
            if (tab) {
              await chrome.windows.update(tab.windowId, { focused: true });
              await chrome.tabs.update(tab.id, { active: true });
              return { ok: true, switched: true };
            }
          } catch {
            // Previous tab no longer exists; fall through to URL or toast
          }
        }
        if (lastRel?.url && lastRel.url !== session.currentActivity?.url) {
          try {
            await chrome.tabs.update(senderTabId, { url: lastRel.url });
            return { ok: true, navigated: true };
          } catch {
            // Fallback to encouraging toast
          }
        }
        await safeSendToTab(senderTabId, {
          type: MESSAGES.SHOW_TOAST,
          text: `You've got this — back to: ${session.goal}`
        });
        return { ok: true, dismissed: true };
      });
    }

    case MESSAGES.ACTION_MARK_RELEVANT: {
      if (typeof senderTabId !== 'number') {
        return { ok: false };
      }
      return await withStateLock(async () => {
        const session = await getSession();
        const settings = await getSettings();
        if (!session || !session.currentActivity || session.currentActivity.tabId !== senderTabId) {
          return { ok: false };
        }
        const now = Date.now();
        accountElapsedTime(session, now);

        const act = session.currentActivity;
        const cacheKey = `${session.goalRevision}|${act.fingerprint}`;
        session.overrides[cacheKey] = true;
        act.status = 'relevant';
        act.overriddenRelevant = true;
        act.reason = 'Marked as relevant by you for this goal.';
        session.distractionEpisode = { active: false, accumulatedMs: 0, interventionShown: false };
        session.lastRelevant = {
          tabId: act.tabId,
          windowId: act.windowId,
          url: act.url,
          title: act.title
        };
        updateRecentActivity(session, act, 0);
        await hideInterventionOnTab(senderTabId);
        await saveSession(session);
        await updateBadge(session, settings);
        await syncContentScriptTimer(session, settings);
        broadcastStateToPopup(session, settings);
        await safeSendToTab(senderTabId, {
          type: MESSAGES.SHOW_TOAST,
          text: 'Got it — marked as relevant for this session.'
        });
        return { ok: true };
      });
    }

    case MESSAGES.ACTION_TAKE_BREAK: {
      if (typeof senderTabId !== 'number') {
        return { ok: false };
      }
      return await withStateLock(async () => {
        const session = await getSession();
        const settings = await getSettings();
        if (!session) {
          return { ok: false };
        }
        const now = Date.now();
        accountElapsedTime(session, now);
        const breakSec = settings.breakDurationSec || 300;
        session.status = 'break';
        session.pauseReason = 'break';
        session.breakEndsAt = now + breakSec * 1000;
        session.distractionEpisode = { active: false, accumulatedMs: 0, interventionShown: false };

        chrome.alarms.create(ALARMS.BREAK_END, { when: session.breakEndsAt });
        await hideInterventionOnTab(senderTabId);
        await saveSession(session);
        await updateBadge(session, settings);
        await syncContentScriptTimer(session, settings);
        broadcastStateToPopup(session, settings);

        const mins = breakSec >= 60 ? `${Math.round(breakSec / 60)} min` : `${breakSec}s`;
        await safeSendToTab(senderTabId, {
          type: MESSAGES.SHOW_TOAST,
          text: `Break started (${mins}). Intent will resume automatically.`
        });
        return { ok: true };
      });
    }

    case MESSAGES.ACTION_DISMISS_OVERLAY: {
      if (typeof senderTabId === 'number') {
        await hideInterventionOnTab(senderTabId);
      }
      return { ok: true };
    }

    default:
      return { ok: false, error: 'Unknown message type.' };
  }
}
