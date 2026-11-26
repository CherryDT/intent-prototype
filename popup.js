import { MESSAGES } from './shared/constants.js';

const RING_CIRCUMFERENCE = 2 * Math.PI * 40;

const state = {
  session: null,
  settings: null,
  lastSummary: null,
  inSettings: false,
  editingGoal: false,
  liveTickInterval: null
};

const els = {
  brandTagline: document.getElementById('brandTagline'),
  settingsToggleBtn: document.getElementById('settingsToggleBtn'),
  settingsIconGear: document.getElementById('settingsIconGear'),
  settingsIconBack: document.getElementById('settingsIconBack'),

  viewSetup: document.getElementById('viewSetup'),
  viewInactive: document.getElementById('viewInactive'),
  viewActive: document.getElementById('viewActive'),
  viewSummary: document.getElementById('viewSummary'),
  viewSettings: document.getElementById('viewSettings'),

  // Setup
  setupApiKey: document.getElementById('setupApiKey'),
  setupRevealBtn: document.getElementById('setupRevealBtn'),
  setupModel: document.getElementById('setupModel'),
  setupStatus: document.getElementById('setupStatus'),
  setupTestBtn: document.getElementById('setupTestBtn'),
  setupSaveBtn: document.getElementById('setupSaveBtn'),

  // Inactive
  goalInput: document.getElementById('goalInput'),
  inactiveError: document.getElementById('inactiveError'),
  startSessionBtn: document.getElementById('startSessionBtn'),
  thresholdBadge: document.getElementById('thresholdBadge'),
  quickDemoBtn: document.getElementById('quickDemoBtn'),

  // Active
  goalDisplayRow: document.getElementById('goalDisplayRow'),
  activeGoalText: document.getElementById('activeGoalText'),
  editGoalBtn: document.getElementById('editGoalBtn'),
  goalEditRow: document.getElementById('goalEditRow'),
  editGoalInput: document.getElementById('editGoalInput'),
  cancelGoalEditBtn: document.getElementById('cancelGoalEditBtn'),
  saveGoalEditBtn: document.getElementById('saveGoalEditBtn'),
  focusRingProgress: document.getElementById('focusRingProgress'),
  focusScoreValue: document.getElementById('focusScoreValue'),
  sessionTimer: document.getElementById('sessionTimer'),
  onTaskTime: document.getElementById('onTaskTime'),
  offTaskTime: document.getElementById('offTaskTime'),
  activityCard: document.getElementById('activityCard'),
  statusLabel: document.getElementById('statusLabel'),
  activityHost: document.getElementById('activityHost'),
  activityTitle: document.getElementById('activityTitle'),
  activityReason: document.getElementById('activityReason'),
  countdownWrap: document.getElementById('countdownWrap'),
  countdownText: document.getElementById('countdownText'),
  countdownElapsed: document.getElementById('countdownElapsed'),
  countdownFill: document.getElementById('countdownFill'),
  activeTimeline: document.getElementById('activeTimeline'),
  recentList: document.getElementById('recentList'),
  pauseResumeBtn: document.getElementById('pauseResumeBtn'),
  endSessionBtn: document.getElementById('endSessionBtn'),

  // Summary
  summaryGoal: document.getElementById('summaryGoal'),
  summaryScore: document.getElementById('summaryScore'),
  summaryTotal: document.getElementById('summaryTotal'),
  summaryOnTask: document.getElementById('summaryOnTask'),
  summaryOffTask: document.getElementById('summaryOffTask'),
  summaryUnclassified: document.getElementById('summaryUnclassified'),
  summaryInterventions: document.getElementById('summaryInterventions'),
  summaryTimeline: document.getElementById('summaryTimeline'),
  summaryDistractions: document.getElementById('summaryDistractions'),
  startAnotherBtn: document.getElementById('startAnotherBtn'),

  // Settings
  settingsApiKey: document.getElementById('settingsApiKey'),
  settingsRevealBtn: document.getElementById('settingsRevealBtn'),
  settingsModel: document.getElementById('settingsModel'),
  settingsTestBtn: document.getElementById('settingsTestBtn'),
  settingsTestStatus: document.getElementById('settingsTestStatus'),
  demoModeBtn: document.getElementById('demoModeBtn'),
  thresholdPresets: document.getElementById('thresholdPresets'),
  thresholdValue: document.getElementById('thresholdValue'),
  thresholdUnit: document.getElementById('thresholdUnit'),
  breakValue: document.getElementById('breakValue'),
  breakUnit: document.getElementById('breakUnit'),
  toggleInPage: document.getElementById('toggleInPage'),
  toggleNotifications: document.getElementById('toggleNotifications'),
  settingsBanner: document.getElementById('settingsBanner'),
  clearHistoryBtn: document.getElementById('clearHistoryBtn'),
  saveSettingsBtn: document.getElementById('saveSettingsBtn')
};

function sendBg(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(response || { ok: false, error: 'No response from background service worker.' });
    });
  });
}

function formatClock(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  if (hrs > 0) {
    return `${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
  }
  return `${pad(mins)}:${pad(secs)}`;
}

function formatCompactDuration(ms) {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) {
    return `${totalSec}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) {
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  }
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

function formatThresholdLabel(sec) {
  if (sec === 5) {
    return 'Demo mode · 5s nudge';
  }
  if (sec >= 60 && sec % 60 === 0) {
    const mins = sec / 60;
    return `Nudge after ${mins}m`;
  }
  return `Nudge after ${sec}s`;
}

function showBanner(el, text, kind = '') {
  el.textContent = text;
  el.className = `status-banner${kind ? ` ${kind}` : ''}`;
  el.classList.remove('hidden');
}

function hideBanner(el) {
  el.classList.add('hidden');
  el.textContent = '';
}

function renderTimeline(container, segments) {
  container.textContent = '';
  if (!Array.isArray(segments) || segments.length === 0) {
    return;
  }
  const total = segments.reduce((sum, seg) => sum + (seg.durationMs || 0), 0);
  if (total <= 0) {
    return;
  }

  let prevGoalRev = segments[0].goalRevision;
  for (const seg of segments) {
    if (!seg.durationMs || seg.durationMs <= 0) {
      continue;
    }
    const div = document.createElement('div');
    const cls = seg.status === 'relevant' || seg.status === 'distracting' ? seg.status : 'uncertain';
    div.className = `timeline-seg ${cls}`;
    if (prevGoalRev !== undefined && seg.goalRevision !== prevGoalRev) {
      div.classList.add('goal-split');
    }
    prevGoalRev = seg.goalRevision;
    div.style.flexGrow = String(Math.max(1, Math.round(seg.durationMs / 100)));
    div.title = `${cls} (${formatCompactDuration(seg.durationMs)})`;
    container.appendChild(div);
  }
}

function updateActiveView() {
  const s = state.session;
  const settings = state.settings;
  if (!s || !settings) {
    return;
  }

  const now = Date.now();
  const extraMs = s.status === 'active'
    ? Math.min(15000, Math.max(0, now - (s.lastTickAt || now)))
    : 0;

  const act = s.currentActivity;
  const onTaskMs = (s.totalsMs.relevant || 0) + (act?.status === 'relevant' ? extraMs : 0);
  const offTaskMs = (s.totalsMs.distracting || 0) + (act?.status === 'distracting' ? extraMs : 0);
  const uncertainMs = (s.totalsMs.uncertain || 0) + (act && act.status !== 'relevant' && act.status !== 'distracting' ? extraMs : 0);
  const totalActiveMs = onTaskMs + offTaskMs + uncertainMs;

  if (!state.editingGoal) {
    els.activeGoalText.textContent = s.goal;
  }

  els.sessionTimer.textContent = formatClock(totalActiveMs);
  els.onTaskTime.textContent = formatCompactDuration(onTaskMs);
  els.offTaskTime.textContent = formatCompactDuration(offTaskMs);

  // Circular focus score
  const classifiedMs = onTaskMs + offTaskMs;
  if (classifiedMs > 0) {
    const pct = Math.round((onTaskMs / classifiedMs) * 100);
    els.focusScoreValue.textContent = `${pct}%`;
    const offset = RING_CIRCUMFERENCE * (1 - pct / 100);
    els.focusRingProgress.style.strokeDashoffset = String(offset);
    els.focusRingProgress.style.stroke = pct >= 70 ? '#34d399' : pct >= 40 ? '#fbbf24' : '#f87171';
  } else {
    els.focusScoreValue.textContent = '--';
    els.focusRingProgress.style.strokeDashoffset = String(RING_CIRCUMFERENCE);
    els.focusRingProgress.style.stroke = '#64748b';
  }

  // Current activity card
  let visualStatus = act?.status || 'analyzing';
  let statusText = 'Analyzing';

  if (s.status === 'break') {
    visualStatus = 'paused';
    const remBreakMs = Math.max(0, (s.breakEndsAt || now) - now);
    statusText = `On break · ${formatClock(remBreakMs)}`;
  } else if (s.status === 'paused') {
    visualStatus = 'paused';
    statusText = s.pauseReason === 'window_blur'
      ? 'Paused (away)'
      : s.pauseReason === 'idle'
        ? 'Paused (idle)'
        : 'Paused';
  } else if (visualStatus === 'relevant') {
    statusText = 'On track';
  } else if (visualStatus === 'distracting') {
    statusText = 'Drifting';
  } else if (visualStatus === 'uncertain') {
    statusText = 'Uncertain';
  } else {
    statusText = 'Analyzing';
  }

  els.activityCard.className = `activity-card status-${visualStatus}`;
  els.statusLabel.textContent = statusText;
  els.activityHost.textContent = act?.hostname || '';
  els.activityTitle.textContent = act?.title || 'Checking current tab…';
  els.activityReason.textContent = act?.reason || 'Evaluating relevance to your goal.';

  // Distraction countdown
  if (s.status === 'active' && act?.status === 'distracting') {
    const thresholdMs = (settings.distractionThresholdSec || 60) * 1000;
    const accMs = (s.distractionEpisode?.accumulatedMs || 0) + extraMs;
    const remMs = Math.max(0, thresholdMs - accMs);
    const pct = Math.min(100, Math.round((accMs / thresholdMs) * 100));

    els.countdownWrap.classList.remove('hidden');
    if (s.distractionEpisode?.interventionShown || remMs <= 0) {
      els.countdownText.textContent = 'Gentle nudge triggered';
    } else {
      els.countdownText.textContent = `Nudge in ${Math.ceil(remMs / 1000)}s`;
    }
    els.countdownElapsed.textContent = `${formatCompactDuration(accMs)} off-task`;
    els.countdownFill.style.width = `${pct}%`;
  } else {
    els.countdownWrap.classList.add('hidden');
  }

  // Timeline
  renderTimeline(els.activeTimeline, s.timeline);

  // Recent activities
  els.recentList.textContent = '';
  const recent = (s.recentActivities || []).slice(0, 6);
  for (const item of recent) {
    const li = document.createElement('li');
    li.className = 'recent-item';

    const left = document.createElement('div');
    left.className = 'recent-left';

    const dot = document.createElement('span');
    const dotStatus = ['relevant', 'distracting', 'analyzing'].includes(item.status)
      ? item.status
      : 'uncertain';
    dot.className = `dot dot-${dotStatus}`;

    const title = document.createElement('span');
    title.className = 'recent-title';
    title.textContent = item.title || item.hostname || 'Untitled';
    title.title = item.hostname ? `${item.title} (${item.hostname})` : item.title;

    left.appendChild(dot);
    left.appendChild(title);

    const dur = document.createElement('span');
    dur.className = 'recent-duration';
    const liveDur = item.activityId === act?.activityId ? item.durationMs + extraMs : item.durationMs;
    dur.textContent = formatCompactDuration(liveDur);

    li.appendChild(left);
    li.appendChild(dur);
    els.recentList.appendChild(li);
  }

  // Pause/Resume button label
  if (s.status === 'active') {
    els.pauseResumeBtn.textContent = 'Pause';
  } else if (s.status === 'break') {
    els.pauseResumeBtn.textContent = 'Resume now';
  } else {
    els.pauseResumeBtn.textContent = 'Resume';
  }
}

function renderSummaryView() {
  const sum = state.lastSummary;
  if (!sum) {
    return;
  }

  const goalsText = Array.isArray(sum.goals) && sum.goals.length > 1
    ? `${sum.goal} (+${sum.goals.length - 1} earlier)`
    : sum.goal;
  els.summaryGoal.textContent = goalsText || 'Focus session';
  els.summaryScore.textContent = sum.focusPercent === null ? '--' : `${sum.focusPercent}%`;
  els.summaryTotal.textContent = formatCompactDuration(sum.totalTrackedMs);
  els.summaryOnTask.textContent = formatCompactDuration(sum.onTaskMs);
  els.summaryOffTask.textContent = formatCompactDuration(sum.offTaskMs);
  els.summaryUnclassified.textContent = formatCompactDuration(sum.unclassifiedMs);
  els.summaryInterventions.textContent = String(sum.interventionsTriggered || 0);

  renderTimeline(els.summaryTimeline, sum.timeline);

  els.summaryDistractions.textContent = '';
  const items = sum.topDistractions || [];
  if (items.length === 0) {
    const li = document.createElement('li');
    li.className = 'distraction-item';
    const span = document.createElement('span');
    span.className = 'muted';
    span.textContent = 'No significant distractions recorded.';
    li.appendChild(span);
    els.summaryDistractions.appendChild(li);
  } else {
    for (const item of items) {
      const li = document.createElement('li');
      li.className = 'distraction-item';
      const name = document.createElement('span');
      name.className = 'distraction-name';
      name.textContent = item.title || item.hostname;
      name.title = item.hostname ? `${item.title} (${item.hostname})` : item.title;
      const time = document.createElement('span');
      time.className = 'distraction-time';
      time.textContent = formatCompactDuration(item.durationMs);
      li.appendChild(name);
      li.appendChild(time);
      els.summaryDistractions.appendChild(li);
    }
  }
}

function populateSettingsForm() {
  const s = state.settings;
  if (!s) {
    return;
  }
  els.settingsApiKey.value = s.apiKey || '';
  els.settingsModel.value = s.model || 'gemini-2.5-flash';

  const threshSec = s.distractionThresholdSec || 60;
  if (threshSec >= 60 && threshSec % 60 === 0) {
    els.thresholdValue.value = String(threshSec / 60);
    els.thresholdUnit.value = 'min';
  } else {
    els.thresholdValue.value = String(threshSec);
    els.thresholdUnit.value = 'sec';
  }
  highlightPresetChip(threshSec);

  const breakSec = s.breakDurationSec || 300;
  if (breakSec >= 60 && breakSec % 60 === 0) {
    els.breakValue.value = String(breakSec / 60);
    els.breakUnit.value = 'min';
  } else {
    els.breakValue.value = String(breakSec);
    els.breakUnit.value = 'sec';
  }

  els.toggleInPage.checked = Boolean(s.inPageIntervention);
  els.toggleNotifications.checked = Boolean(s.notificationsEnabled);
  hideBanner(els.settingsBanner);
  els.settingsTestStatus.textContent = '';
  els.settingsTestStatus.className = 'inline-status';
}

function highlightPresetChip(sec) {
  const chips = els.thresholdPresets.querySelectorAll('.chip-sm');
  chips.forEach((chip) => {
    chip.classList.toggle('active', Number(chip.dataset.sec) === Number(sec));
  });
}

function render() {
  const views = [
    els.viewSetup,
    els.viewInactive,
    els.viewActive,
    els.viewSummary,
    els.viewSettings
  ];
  views.forEach((v) => v.classList.add('hidden'));

  const hasKey = Boolean(state.settings?.hasApiKey);

  if (state.inSettings) {
    els.viewSettings.classList.remove('hidden');
    els.settingsIconGear.classList.add('hidden');
    els.settingsIconBack.classList.remove('hidden');
    els.settingsToggleBtn.setAttribute('aria-label', 'Back');
    els.brandTagline.classList.add('hidden');
    return;
  }

  els.settingsIconGear.classList.remove('hidden');
  els.settingsIconBack.classList.add('hidden');
  els.settingsToggleBtn.setAttribute('aria-label', 'Open settings');

  if (!hasKey) {
    els.viewSetup.classList.remove('hidden');
    els.brandTagline.classList.remove('hidden');
    els.setupModel.value = state.settings?.model || 'gemini-2.5-flash';
    return;
  }

  if (state.session) {
    els.viewActive.classList.remove('hidden');
    els.brandTagline.classList.add('hidden');
    updateActiveView();
    return;
  }

  if (state.lastSummary) {
    els.viewSummary.classList.remove('hidden');
    els.brandTagline.classList.add('hidden');
    renderSummaryView();
    return;
  }

  els.viewInactive.classList.remove('hidden');
  els.brandTagline.classList.remove('hidden');
  const threshSec = state.settings?.distractionThresholdSec || 60;
  els.thresholdBadge.textContent = formatThresholdLabel(threshSec);
  els.quickDemoBtn.textContent = threshSec === 5 ? 'Demo mode active (5s)' : 'Enable 5s demo mode';
}

function startLiveTicker() {
  clearInterval(state.liveTickInterval);
  state.liveTickInterval = setInterval(() => {
    if (state.session && !state.inSettings) {
      updateActiveView();
    }
  }, 500);
}

async function refreshState() {
  const res = await sendBg({ type: MESSAGES.GET_STATE });
  if (res.ok) {
    state.session = res.session || null;
    state.settings = res.settings || null;
    state.lastSummary = res.lastSummary || null;
    render();
  }
}

// ---------- Event Listeners ----------

els.settingsToggleBtn.addEventListener('click', () => {
  if (!state.inSettings) {
    populateSettingsForm();
    state.inSettings = true;
  } else {
    state.inSettings = false;
  }
  render();
});

// Setup View
els.setupRevealBtn.addEventListener('click', () => {
  const isPwd = els.setupApiKey.type === 'password';
  els.setupApiKey.type = isPwd ? 'text' : 'password';
  els.setupRevealBtn.textContent = isPwd ? 'Hide' : 'Show';
});

els.setupTestBtn.addEventListener('click', async () => {
  const apiKey = els.setupApiKey.value.trim();
  const model = els.setupModel.value.trim() || 'gemini-2.5-flash';
  if (!apiKey) {
    showBanner(els.setupStatus, 'Enter your Gemini API key first.', 'error');
    return;
  }
  els.setupTestBtn.disabled = true;
  showBanner(els.setupStatus, `Testing connection to ${model}…`);
  const res = await sendBg({ type: MESSAGES.TEST_CONNECTION, apiKey, model });
  els.setupTestBtn.disabled = false;
  if (res.ok) {
    showBanner(els.setupStatus, `Connected to ${res.model} (${res.latencyMs}ms). Ready to focus!`, 'success');
  } else {
    showBanner(els.setupStatus, res.error || 'Connection failed.', 'error');
  }
});

els.setupSaveBtn.addEventListener('click', async () => {
  const apiKey = els.setupApiKey.value.trim();
  const model = els.setupModel.value.trim() || 'gemini-2.5-flash';
  if (!apiKey) {
    showBanner(els.setupStatus, 'Please enter a valid Gemini API key.', 'error');
    return;
  }
  els.setupSaveBtn.disabled = true;
  const res = await sendBg({
    type: MESSAGES.SAVE_SETTINGS,
    settings: { apiKey, model }
  });
  els.setupSaveBtn.disabled = false;
  if (res.ok) {
    state.settings = res.settings;
    hideBanner(els.setupStatus);
    render();
    els.goalInput.focus();
  } else {
    showBanner(els.setupStatus, res.error || 'Could not save settings.', 'error');
  }
});

// Inactive View
document.querySelectorAll('.chip[data-goal]').forEach((chip) => {
  chip.addEventListener('click', () => {
    els.goalInput.value = chip.dataset.goal || '';
    els.goalInput.focus();
    hideBanner(els.inactiveError);
  });
});

async function handleStartSession() {
  const goal = els.goalInput.value.trim();
  if (!goal) {
    showBanner(els.inactiveError, 'Tell Intent what you want to accomplish first.', 'error');
    els.goalInput.focus();
    return;
  }
  hideBanner(els.inactiveError);
  els.startSessionBtn.disabled = true;
  const res = await sendBg({ type: MESSAGES.START_SESSION, goal });
  els.startSessionBtn.disabled = false;
  if (res.ok) {
    state.session = res.session;
    state.lastSummary = null;
    els.goalInput.value = '';
    render();
  } else {
    showBanner(els.inactiveError, res.error || 'Could not start session.', 'error');
  }
}

els.startSessionBtn.addEventListener('click', handleStartSession);
els.goalInput.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
    e.preventDefault();
    handleStartSession();
  }
});

els.quickDemoBtn.addEventListener('click', async () => {
  const res = await sendBg({
    type: MESSAGES.SAVE_SETTINGS,
    settings: { distractionThresholdSec: 5 }
  });
  if (res.ok) {
    state.settings = res.settings;
    render();
  }
});

// Active View — Goal Editing
els.editGoalBtn.addEventListener('click', () => {
  state.editingGoal = true;
  els.editGoalInput.value = state.session?.goal || '';
  els.goalDisplayRow.classList.add('hidden');
  els.goalEditRow.classList.remove('hidden');
  els.editGoalInput.focus();
  els.editGoalInput.select();
});

function closeGoalEdit() {
  state.editingGoal = false;
  els.goalEditRow.classList.add('hidden');
  els.goalDisplayRow.classList.remove('hidden');
}

els.cancelGoalEditBtn.addEventListener('click', closeGoalEdit);

async function submitGoalEdit() {
  const nextGoal = els.editGoalInput.value.trim();
  if (!nextGoal) {
    return;
  }
  els.saveGoalEditBtn.disabled = true;
  const res = await sendBg({ type: MESSAGES.UPDATE_GOAL, goal: nextGoal });
  els.saveGoalEditBtn.disabled = false;
  if (res.ok) {
    state.session = res.session;
    closeGoalEdit();
    updateActiveView();
  }
}

els.saveGoalEditBtn.addEventListener('click', submitGoalEdit);
els.editGoalInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.preventDefault();
    closeGoalEdit();
  } else if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    submitGoalEdit();
  }
});

els.pauseResumeBtn.addEventListener('click', async () => {
  if (!state.session) {
    return;
  }
  const type = state.session.status === 'active'
    ? MESSAGES.PAUSE_SESSION
    : MESSAGES.RESUME_SESSION;
  const res = await sendBg({ type });
  if (res.ok) {
    state.session = res.session;
    updateActiveView();
  }
});

els.endSessionBtn.addEventListener('click', async () => {
  els.endSessionBtn.disabled = true;
  const res = await sendBg({ type: MESSAGES.END_SESSION });
  els.endSessionBtn.disabled = false;
  if (res.ok) {
    state.session = null;
    state.lastSummary = res.summary;
    closeGoalEdit();
    render();
  }
});

// Summary View
els.startAnotherBtn.addEventListener('click', async () => {
  await sendBg({ type: MESSAGES.DISMISS_SUMMARY });
  state.lastSummary = null;
  render();
  els.goalInput.focus();
});

// Settings View
els.settingsRevealBtn.addEventListener('click', () => {
  const isPwd = els.settingsApiKey.type === 'password';
  els.settingsApiKey.type = isPwd ? 'text' : 'password';
  els.settingsRevealBtn.textContent = isPwd ? 'Hide' : 'Show';
});

els.settingsTestBtn.addEventListener('click', async () => {
  const apiKey = els.settingsApiKey.value.trim();
  const model = els.settingsModel.value.trim() || 'gemini-2.5-flash';
  els.settingsTestBtn.disabled = true;
  els.settingsTestStatus.textContent = 'Testing…';
  els.settingsTestStatus.className = 'inline-status';
  const res = await sendBg({ type: MESSAGES.TEST_CONNECTION, apiKey, model });
  els.settingsTestBtn.disabled = false;
  if (res.ok) {
    els.settingsTestStatus.textContent = `Connected (${res.latencyMs}ms)`;
    els.settingsTestStatus.className = 'inline-status ok';
  } else {
    els.settingsTestStatus.textContent = res.error || 'Failed';
    els.settingsTestStatus.className = 'inline-status err';
  }
});

els.demoModeBtn.addEventListener('click', () => {
  els.thresholdValue.value = '5';
  els.thresholdUnit.value = 'sec';
  highlightPresetChip(5);
  showBanner(els.settingsBanner, 'Demo mode selected (5s threshold, genuine Gemini classification). Click Save settings.', 'success');
});

els.thresholdPresets.addEventListener('click', (e) => {
  const btn = e.target.closest('.chip-sm[data-sec]');
  if (!btn) {
    return;
  }
  const sec = Number(btn.dataset.sec);
  if (sec >= 60 && sec % 60 === 0) {
    els.thresholdValue.value = String(sec / 60);
    els.thresholdUnit.value = 'min';
  } else {
    els.thresholdValue.value = String(sec);
    els.thresholdUnit.value = 'sec';
  }
  highlightPresetChip(sec);
});

els.thresholdValue.addEventListener('input', () => {
  const val = Number(els.thresholdValue.value) || 0;
  const sec = els.thresholdUnit.value === 'min' ? val * 60 : val;
  highlightPresetChip(sec);
});

els.thresholdUnit.addEventListener('change', () => {
  const val = Number(els.thresholdValue.value) || 0;
  const sec = els.thresholdUnit.value === 'min' ? val * 60 : val;
  highlightPresetChip(sec);
});

els.saveSettingsBtn.addEventListener('click', async () => {
  const rawThresh = Math.max(1, Number(els.thresholdValue.value) || 60);
  const distractionThresholdSec = els.thresholdUnit.value === 'min'
    ? Math.round(rawThresh * 60)
    : Math.round(rawThresh);

  const rawBreak = Math.max(1, Number(els.breakValue.value) || 5);
  const breakDurationSec = els.breakUnit.value === 'min'
    ? Math.round(rawBreak * 60)
    : Math.round(rawBreak);

  const payload = {
    apiKey: els.settingsApiKey.value.trim(),
    model: els.settingsModel.value.trim() || 'gemini-2.5-flash',
    distractionThresholdSec,
    breakDurationSec,
    inPageIntervention: els.toggleInPage.checked,
    notificationsEnabled: els.toggleNotifications.checked
  };

  els.saveSettingsBtn.disabled = true;
  const res = await sendBg({ type: MESSAGES.SAVE_SETTINGS, settings: payload });
  els.saveSettingsBtn.disabled = false;
  if (res.ok) {
    state.settings = res.settings;
    showBanner(els.settingsBanner, 'Settings saved.', 'success');
    setTimeout(() => {
      if (state.inSettings) {
        state.inSettings = false;
        render();
      }
    }, 650);
  } else {
    showBanner(els.settingsBanner, res.error || 'Could not save settings.', 'error');
  }
});

els.clearHistoryBtn.addEventListener('click', async () => {
  const res = await sendBg({ type: MESSAGES.CLEAR_HISTORY });
  if (res.ok) {
    state.lastSummary = null;
    showBanner(els.settingsBanner, 'Session history cleared.', 'success');
  }
});

// Live updates from background service worker
chrome.runtime.onMessage.addListener((message) => {
  if (!message || message.type !== MESSAGES.STATE_UPDATED) {
    return;
  }
  state.session = message.session || null;
  if (message.settings) {
    state.settings = { ...(state.settings || {}), ...message.settings };
  }
  if (message.lastSummary !== undefined && message.lastSummary !== null) {
    state.lastSummary = message.lastSummary;
  }
  if (!state.inSettings) {
    render();
  }
});

// Init
refreshState();
startLiveTicker();
