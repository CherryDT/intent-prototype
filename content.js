(() => {
  if (window.__INTENT_CONTENT_SCRIPT_LOADED__) {
    return;
  }
  window.__INTENT_CONTENT_SCRIPT_LOADED__ = true;

  const MSG = {
    CONTENT_READY: 'INTENT_CONTENT_READY',
    PAGE_CONTEXT: 'INTENT_PAGE_CONTEXT',
    HEARTBEAT: 'INTENT_HEARTBEAT',
    CHECK_INTERVENTION: 'INTENT_CHECK_INTERVENTION',
    ACTION_BACK_TO_FOCUS: 'INTENT_ACTION_BACK_TO_FOCUS',
    ACTION_MARK_RELEVANT: 'INTENT_ACTION_MARK_RELEVANT',
    ACTION_TAKE_BREAK: 'INTENT_ACTION_TAKE_BREAK',
    ACTION_DISMISS_OVERLAY: 'INTENT_ACTION_DISMISS_OVERLAY',
    REQUEST_CONTEXT: 'INTENT_REQUEST_CONTEXT',
    TRACKING_STATUS: 'INTENT_TRACKING_STATUS',
    DISTRACTION_SYNC: 'INTENT_DISTRACTION_SYNC',
    SHOW_INTERVENTION: 'INTENT_SHOW_INTERVENTION',
    HIDE_INTERVENTION: 'INTENT_HIDE_INTERVENTION',
    SHOW_TOAST: 'INTENT_SHOW_TOAST'
  };

  const SENSITIVE_HOSTS = [
    'mail.google.com',
    'outlook.live.com',
    'outlook.office.com',
    'outlook.office365.com',
    'mail.yahoo.com',
    'mail.proton.me',
    'protonmail.com',
    'fastmail.com',
    'web.whatsapp.com',
    'messages.google.com',
    'messenger.com',
    'web.telegram.org',
    'app.slack.com',
    'teams.microsoft.com',
    'paypal.com',
    'venmo.com',
    'wise.com',
    'revolut.com',
    'chase.com',
    'bankofamerica.com',
    'wellsfargo.com',
    'citi.com',
    'capitalone.com',
    'americanexpress.com',
    'schwab.com',
    'fidelity.com',
    'vanguard.com',
    'coinbase.com'
  ];

  const SENSITIVE_HOST_PATTERNS = [
    /(^|\.)bank(ing)?\./i,
    /onlinebanking/i,
    /myaccount\./i,
    /webmail\./i
  ];

  const SENSITIVE_PATH_HOSTS = [
    { host: 'icloud.com', pathPrefix: '/mail' },
    { host: 'discord.com', pathPrefix: '/channels' },
    { host: 'stripe.com', pathPrefix: '/dashboard' }
  ];

  const SKIP_TAGS = new Set([
    'SCRIPT',
    'STYLE',
    'NOSCRIPT',
    'SVG',
    'IFRAME',
    'CANVAS',
    'NAV',
    'HEADER',
    'FOOTER',
    'ASIDE',
    'FORM',
    'INPUT',
    'TEXTAREA',
    'SELECT',
    'OPTION',
    'BUTTON'
  ]);

  let isTrackingActive = false;
  let heartbeatTimer = null;
  let signaturePollTimer = null;
  let distractionTimeout = null;
  let mutationDebounceTimer = null;
  let lastSentSignature = '';
  let overlayTimer = null;
  let toastTimeout = null;

  function isSensitiveSite(urlObj) {
    const host = urlObj.hostname.toLowerCase().replace(/^www\./, '');
    const path = urlObj.pathname.toLowerCase();

    for (const sHost of SENSITIVE_HOSTS) {
      if (host === sHost || host.endsWith(`.${sHost}`)) {
        return true;
      }
    }
    for (const pattern of SENSITIVE_HOST_PATTERNS) {
      if (pattern.test(host)) {
        return true;
      }
    }
    for (const entry of SENSITIVE_PATH_HOSTS) {
      if ((host === entry.host || host.endsWith(`.${entry.host}`)) &&
          path.startsWith(entry.pathPrefix)) {
        return true;
      }
    }
    return false;
  }

  function isYouTubeHost(hostname) {
    const h = hostname.toLowerCase();
    return h === 'www.youtube.com' || h === 'youtube.com' || h === 'm.youtube.com';
  }

  function sanitizeUrl(urlObj) {
    if (isYouTubeHost(urlObj.hostname) && urlObj.pathname === '/watch') {
      const videoId = urlObj.searchParams.get('v');
      return videoId ? `${urlObj.origin}/watch?v=${videoId}` : `${urlObj.origin}${urlObj.pathname}`;
    }
    return `${urlObj.origin}${urlObj.pathname}`;
  }

  function cleanText(text, maxLen) {
    if (!text) {
      return '';
    }
    const collapsed = text.replace(/\s+/g, ' ').trim();
    if (collapsed.length <= maxLen) {
      return collapsed;
    }
    return `${collapsed.slice(0, maxLen - 1)}…`;
  }

  function isElementHidden(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) {
      return false;
    }
    if (el.id === 'intent-intervention-host' || el.id === 'intent-toast-host') {
      return true;
    }
    if (el.hidden || el.getAttribute('aria-hidden') === 'true') {
      return true;
    }
    const classStr = typeof el.className === 'string' ? el.className : '';
    if (/(^|\s)(ad-|ads-|advert|sponsored|cookie-banner|sidebar|promo|recommendation)/i.test(classStr)) {
      return true;
    }
    return false;
  }

  function extractVisibleText(root, maxChars) {
    if (!root) {
      return '';
    }
    const chunks = [];
    let totalLen = 0;

    const walker = document.createTreeWalker(
      root,
      NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
      {
        acceptNode(node) {
          if (node.nodeType === Node.ELEMENT_NODE) {
            if (SKIP_TAGS.has(node.tagName) || isElementHidden(node)) {
              return NodeFilter.FILTER_REJECT;
            }
            return NodeFilter.FILTER_SKIP;
          }
          if (node.nodeType === Node.TEXT_NODE) {
            const val = node.nodeValue;
            if (!val || !val.trim()) {
              return NodeFilter.FILTER_REJECT;
            }
            return NodeFilter.FILTER_ACCEPT;
          }
          return NodeFilter.FILTER_REJECT;
        }
      }
    );

    let current = walker.nextNode();
    while (current && totalLen < maxChars) {
      const text = current.nodeValue.replace(/\s+/g, ' ').trim();
      if (text.length > 1) {
        chunks.push(text);
        totalLen += text.length + 1;
      }
      current = walker.nextNode();
    }

    return cleanText(chunks.join(' '), maxChars);
  }

  function extractYouTubeContext(urlObj) {
    const rawDocTitle = (document.title || '')
      .replace(/^\(\d+\)\s*/, '')
      .replace(/\s*-\s*YouTube$/i, '')
      .trim();

    if (urlObj.pathname === '/watch') {
      const titleEl =
        document.querySelector('ytd-watch-metadata h1 yt-formatted-string') ||
        document.querySelector('h1.ytd-watch-metadata') ||
        document.querySelector('h1.title');
      const videoTitle = cleanText(titleEl?.textContent || rawDocTitle, 200);

      const channelEl =
        document.querySelector('#owner #channel-name a') ||
        document.querySelector('ytd-watch-metadata ytd-channel-name a') ||
        document.querySelector('#upload-info #channel-name a');
      const channelName = cleanText(channelEl?.textContent || '', 120);

      const descEl =
        document.querySelector('#description-inline-expander') ||
        document.querySelector('ytd-watch-metadata #description') ||
        document.querySelector('ytd-text-inline-expander');
      const metaDesc = document.querySelector('meta[name="description"]')?.getAttribute('content') || '';
      const description = cleanText(descEl?.textContent || metaDesc, 1800);

      return {
        isSensitive: false,
        url: sanitizeUrl(urlObj),
        sanitizedUrl: sanitizeUrl(urlObj),
        hostname: urlObj.hostname.replace(/^www\./, ''),
        path: urlObj.pathname,
        title: videoTitle || rawDocTitle || 'YouTube Video',
        metaDescription: cleanText(metaDesc, 350),
        mainHeading: videoTitle,
        channelName,
        excerpt: description
      };
    }

    if (urlObj.pathname.startsWith('/shorts/')) {
      const activeShort = document.querySelector('ytd-reel-video-renderer[is-active]') || document.body;
      const shortTitleEl = activeShort.querySelector('h2, yt-formatted-string.ytd-reel-player-header-renderer');
      const shortTitle = cleanText(shortTitleEl?.textContent || rawDocTitle, 200);
      return {
        isSensitive: false,
        url: sanitizeUrl(urlObj),
        sanitizedUrl: sanitizeUrl(urlObj),
        hostname: urlObj.hostname.replace(/^www\./, ''),
        path: urlObj.pathname,
        title: shortTitle || 'YouTube Short',
        metaDescription: 'YouTube Short video',
        mainHeading: shortTitle,
        channelName: '',
        excerpt: shortTitle
      };
    }

    // YouTube homepage, search results, or channel page
    const mainRoot = document.querySelector('ytd-page-manager') || document.body;
    const excerpt = extractVisibleText(mainRoot, 1400);
    return {
      isSensitive: false,
      url: sanitizeUrl(urlObj),
      sanitizedUrl: sanitizeUrl(urlObj),
      hostname: urlObj.hostname.replace(/^www\./, ''),
      path: urlObj.pathname,
      title: rawDocTitle || 'YouTube',
      metaDescription: cleanText(
        document.querySelector('meta[name="description"]')?.getAttribute('content') || '',
        350
      ),
      mainHeading: rawDocTitle || 'YouTube',
      channelName: '',
      excerpt
    };
  }

  function extractPageContext() {
    let urlObj;
    try {
      urlObj = new URL(window.location.href);
    } catch {
      return null;
    }

    const hostname = urlObj.hostname.replace(/^www\./, '');
    const sanitized = sanitizeUrl(urlObj);

    if (isSensitiveSite(urlObj)) {
      return {
        isSensitive: true,
        url: sanitized,
        sanitizedUrl: sanitized,
        hostname,
        path: '',
        title: hostname,
        metaDescription: '',
        mainHeading: '',
        channelName: '',
        excerpt: ''
      };
    }

    if (isYouTubeHost(urlObj.hostname)) {
      return extractYouTubeContext(urlObj);
    }

    const title = cleanText(document.title || hostname, 200);
    const metaDesc = cleanText(
      document.querySelector('meta[name="description"]')?.getAttribute('content') ||
        document.querySelector('meta[property="og:description"]')?.getAttribute('content') ||
        '',
      400
    );
    const h1El = document.querySelector('main h1, article h1, [role="main"] h1, h1');
    const mainHeading = cleanText(h1El?.textContent || '', 200);

    const contentRoot =
      document.querySelector('main') ||
      document.querySelector('article') ||
      document.querySelector('[role="main"]') ||
      document.body;

    const excerpt = extractVisibleText(contentRoot, 2000);

    return {
      isSensitive: false,
      url: sanitized,
      sanitizedUrl: sanitized,
      hostname,
      path: urlObj.pathname,
      title,
      metaDescription: metaDesc,
      mainHeading,
      channelName: '',
      excerpt
    };
  }

  function computeSignature(ctx) {
    if (!ctx) {
      return '';
    }
    return `${ctx.sanitizedUrl}|${ctx.title}|${ctx.mainHeading}|${(ctx.excerpt || '').slice(0, 260)}`;
  }

  function sendMessageSafe(payload, callback) {
    try {
      chrome.runtime.sendMessage(payload, (response) => {
        if (chrome.runtime.lastError) {
          return;
        }
        if (callback) {
          callback(response);
        }
      });
    } catch {
      // Extension context may have been invalidated on reload
      stopTrackingLoops();
    }
  }

  function checkAndSendContext(force = false) {
    if (!isTrackingActive && !force) {
      return;
    }
    if (document.visibilityState !== 'visible' && !force) {
      return;
    }
    const ctx = extractPageContext();
    if (!ctx) {
      return;
    }
    const sig = computeSignature(ctx);
    if (!force && sig === lastSentSignature) {
      return;
    }
    lastSentSignature = sig;
    sendMessageSafe({ type: MSG.PAGE_CONTEXT, context: ctx });
  }

  function scheduleContextCheck(delayMs = 900) {
    if (!isTrackingActive) {
      return;
    }
    clearTimeout(mutationDebounceTimer);
    mutationDebounceTimer = setTimeout(() => {
      checkAndSendContext(false);
    }, delayMs);
  }

  function startTrackingLoops() {
    if (!heartbeatTimer) {
      heartbeatTimer = setInterval(() => {
        if (!isTrackingActive || document.visibilityState !== 'visible') {
          return;
        }
        sendMessageSafe({ type: MSG.HEARTBEAT }, (res) => {
          if (res && res.active === false) {
            setTrackingActive(false);
          }
        });
      }, 1000);
    }

    if (!signaturePollTimer) {
      signaturePollTimer = setInterval(() => {
        if (!isTrackingActive || document.visibilityState !== 'visible') {
          return;
        }
        checkAndSendContext(false);
      }, 1400);
    }
  }

  function stopTrackingLoops() {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
    clearInterval(signaturePollTimer);
    signaturePollTimer = null;
    clearTimeout(distractionTimeout);
    distractionTimeout = null;
    clearTimeout(mutationDebounceTimer);
    mutationDebounceTimer = null;
  }

  function setTrackingActive(active) {
    isTrackingActive = Boolean(active);
    if (isTrackingActive) {
      startTrackingLoops();
    } else {
      stopTrackingLoops();
      lastSentSignature = '';
      removeIntervention();
    }
  }

  // ---------- Shadow DOM Intervention Overlay ----------

  function formatDurationWords(ms) {
    const totalSec = Math.max(1, Math.round(ms / 1000));
    if (totalSec < 60) {
      return `${totalSec} ${totalSec === 1 ? 'second' : 'seconds'}`;
    }
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    if (secs === 0) {
      return `${mins} ${mins === 1 ? 'minute' : 'minutes'}`;
    }
    return `${mins}m ${secs}s`;
  }

  function formatBreakLabel(sec) {
    if (sec >= 60) {
      const m = Math.round(sec / 60);
      return `Take a ${m}m break`;
    }
    return `Take a ${sec}s break`;
  }

  function removeIntervention() {
    clearInterval(overlayTimer);
    overlayTimer = null;
    const host = document.getElementById('intent-intervention-host');
    if (host) {
      host.remove();
    }
    document.removeEventListener('keydown', handleOverlayKeydown, true);
  }

  function handleOverlayKeydown(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      removeIntervention();
      sendMessageSafe({ type: MSG.ACTION_DISMISS_OVERLAY });
    }
  }

  function showIntervention(data) {
    removeIntervention();

    const host = document.createElement('div');
    host.id = 'intent-intervention-host';
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:block;';
    const shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      :host {
        all: initial;
        font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
        color-scheme: dark;
      }
      * {
        box-sizing: border-box;
      }
      .backdrop {
        position: fixed;
        inset: 0;
        background: rgba(7, 10, 16, 0.72);
        backdrop-filter: blur(10px);
        -webkit-backdrop-filter: blur(10px);
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 20px;
        animation: intentFadeIn 220ms ease-out forwards;
      }
      .card {
        width: 100%;
        max-width: 448px;
        background: linear-gradient(180deg, #141923 0%, #0f131b 100%);
        border: 1px solid rgba(255, 255, 255, 0.1);
        border-top: 1px solid rgba(251, 191, 36, 0.38);
        border-radius: 18px;
        padding: 26px;
        color: #f1f5f9;
        box-shadow: 0 28px 70px rgba(0, 0, 0, 0.58), 0 0 0 1px rgba(255, 255, 255, 0.03) inset;
        animation: intentCardIn 260ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
      }
      .top-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-bottom: 16px;
      }
      .brand {
        display: flex;
        align-items: center;
        gap: 8px;
        font-size: 13px;
        font-weight: 600;
        color: #cbd5e1;
        letter-spacing: -0.01em;
      }
      .pill {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 4px 10px;
        border-radius: 999px;
        background: rgba(245, 158, 11, 0.14);
        border: 1px solid rgba(245, 158, 11, 0.28);
        color: #fbbf24;
        font-size: 11px;
        font-weight: 600;
        letter-spacing: 0.02em;
      }
      .pill-dot {
        width: 6px;
        height: 6px;
        border-radius: 50%;
        background: #fbbf24;
      }
      h2 {
        margin: 0 0 8px 0;
        font-size: 21px;
        font-weight: 650;
        letter-spacing: -0.025em;
        color: #f8fafc;
        line-height: 1.25;
      }
      .lead {
        margin: 0 0 14px 0;
        font-size: 14px;
        line-height: 1.55;
        color: #cbd5e1;
      }
      .duration {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-size: 12px;
        font-weight: 500;
        color: #fbbf24;
        margin-bottom: 18px;
        font-variant-numeric: tabular-nums;
      }
      .details {
        background: rgba(255, 255, 255, 0.03);
        border: 1px solid rgba(255, 255, 255, 0.07);
        border-radius: 12px;
        padding: 13px 14px;
        margin-bottom: 20px;
        display: flex;
        flex-direction: column;
        gap: 10px;
      }
      .detail-label {
        font-size: 10.5px;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.06em;
        color: #94a3b8;
        margin-bottom: 3px;
      }
      .detail-value {
        font-size: 13px;
        line-height: 1.45;
        color: #e2e8f0;
      }
      .actions {
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .secondary-row {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 8px;
      }
      button {
        font-family: inherit;
        font-size: 13.5px;
        font-weight: 600;
        border-radius: 10px;
        padding: 10px 14px;
        cursor: pointer;
        border: 1px solid transparent;
        transition: background 150ms ease, border-color 150ms ease, transform 120ms ease;
      }
      button:focus-visible {
        outline: 2px solid #34d399;
        outline-offset: 2px;
      }
      button:active {
        transform: scale(0.985);
      }
      .btn-primary {
        background: #10b981;
        color: #052e1e;
      }
      .btn-primary:hover {
        background: #34d399;
      }
      .btn-secondary {
        background: rgba(255, 255, 255, 0.06);
        border-color: rgba(255, 255, 255, 0.1);
        color: #e2e8f0;
      }
      .btn-secondary:hover {
        background: rgba(255, 255, 255, 0.11);
      }
      .btn-ghost {
        background: transparent;
        border-color: rgba(255, 255, 255, 0.08);
        color: #94a3b8;
      }
      .btn-ghost:hover {
        background: rgba(255, 255, 255, 0.05);
        color: #e2e8f0;
      }
      @keyframes intentFadeIn {
        from { opacity: 0; }
        to { opacity: 1; }
      }
      @keyframes intentCardIn {
        from { opacity: 0; transform: translateY(10px) scale(0.97); }
        to { opacity: 1; transform: translateY(0) scale(1); }
      }
      @media (prefers-reduced-motion: reduce) {
        .backdrop, .card {
          animation: none;
        }
      }
    `;

    const backdrop = document.createElement('div');
    backdrop.className = 'backdrop';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-labelledby', 'intent-modal-title');

    const card = document.createElement('div');
    card.className = 'card';

    // Top row
    const topRow = document.createElement('div');
    topRow.className = 'top-row';

    const brand = document.createElement('div');
    brand.className = 'brand';
    const svgNS = 'http://www.w3.org/2000/svg';
    const logoSvg = document.createElementNS(svgNS, 'svg');
    logoSvg.setAttribute('width', '18');
    logoSvg.setAttribute('height', '18');
    logoSvg.setAttribute('viewBox', '0 0 24 24');
    logoSvg.setAttribute('fill', 'none');
    logoSvg.setAttribute('aria-hidden', 'true');
    const ring = document.createElementNS(svgNS, 'circle');
    ring.setAttribute('cx', '12');
    ring.setAttribute('cy', '12');
    ring.setAttribute('r', '9');
    ring.setAttribute('stroke', '#94a3b8');
    ring.setAttribute('stroke-width', '1.8');
    const needle = document.createElementNS(svgNS, 'polygon');
    needle.setAttribute('points', '16.5,7.5 13.6,13.6 7.5,16.5 10.4,10.4');
    needle.setAttribute('fill', '#34d399');
    logoSvg.appendChild(ring);
    logoSvg.appendChild(needle);
    const brandText = document.createElement('span');
    brandText.textContent = 'Intent';
    brand.appendChild(logoSvg);
    brand.appendChild(brandText);

    const pill = document.createElement('div');
    pill.className = 'pill';
    const pillDot = document.createElement('span');
    pillDot.className = 'pill-dot';
    const pillLabel = document.createElement('span');
    pillLabel.textContent = 'Gentle nudge';
    pill.appendChild(pillDot);
    pill.appendChild(pillLabel);

    topRow.appendChild(brand);
    topRow.appendChild(pill);

    // Title & lead
    const titleEl = document.createElement('h2');
    titleEl.id = 'intent-modal-title';
    titleEl.textContent = "You've drifted a little.";

    const leadEl = document.createElement('p');
    leadEl.className = 'lead';
    const summaryText = (data.activitySummary || 'browsing an unrelated page').replace(/\.$/, '');
    leadEl.textContent = `You wanted to ${data.goal}, but you're currently ${summaryText}.`;

    // Live off-track duration
    const durationEl = document.createElement('div');
    durationEl.className = 'duration';
    const openedAt = Date.now();
    const baseMs = Math.max(1000, Number(data.accumulatedMs) || 1000);
    const updateDurationText = () => {
      const elapsed = baseMs + (Date.now() - openedAt);
      durationEl.textContent = `You've been off track for ${formatDurationWords(elapsed)}.`;
    };
    updateDurationText();
    overlayTimer = setInterval(updateDurationText, 1000);

    // Details box
    const details = document.createElement('div');
    details.className = 'details';

    const goalBlock = document.createElement('div');
    const goalLabel = document.createElement('div');
    goalLabel.className = 'detail-label';
    goalLabel.textContent = 'Your intention';
    const goalValue = document.createElement('div');
    goalValue.className = 'detail-value';
    goalValue.textContent = data.goal || '';
    goalBlock.appendChild(goalLabel);
    goalBlock.appendChild(goalValue);

    const reasonBlock = document.createElement('div');
    const reasonLabel = document.createElement('div');
    reasonLabel.className = 'detail-label';
    reasonLabel.textContent = 'Why Intent noticed';
    const reasonValue = document.createElement('div');
    reasonValue.className = 'detail-value';
    reasonValue.textContent = data.reason || 'This activity diverges from your current goal.';
    reasonBlock.appendChild(reasonLabel);
    reasonBlock.appendChild(reasonValue);

    details.appendChild(goalBlock);
    details.appendChild(reasonBlock);

    // Actions
    const actions = document.createElement('div');
    actions.className = 'actions';

    const btnBack = document.createElement('button');
    btnBack.type = 'button';
    btnBack.className = 'btn-primary';
    btnBack.textContent = 'Back to focus';
    btnBack.addEventListener('click', () => {
      removeIntervention();
      sendMessageSafe({ type: MSG.ACTION_BACK_TO_FOCUS });
    });

    const secondaryRow = document.createElement('div');
    secondaryRow.className = 'secondary-row';

    const btnRelevant = document.createElement('button');
    btnRelevant.type = 'button';
    btnRelevant.className = 'btn-secondary';
    btnRelevant.textContent = 'This is relevant';
    btnRelevant.addEventListener('click', () => {
      removeIntervention();
      sendMessageSafe({ type: MSG.ACTION_MARK_RELEVANT });
    });

    const btnBreak = document.createElement('button');
    btnBreak.type = 'button';
    btnBreak.className = 'btn-ghost';
    btnBreak.textContent = formatBreakLabel(data.breakDurationSec || 300);
    btnBreak.addEventListener('click', () => {
      removeIntervention();
      sendMessageSafe({ type: MSG.ACTION_TAKE_BREAK });
    });

    secondaryRow.appendChild(btnRelevant);
    secondaryRow.appendChild(btnBreak);
    actions.appendChild(btnBack);
    actions.appendChild(secondaryRow);

    card.appendChild(topRow);
    card.appendChild(titleEl);
    card.appendChild(leadEl);
    card.appendChild(durationEl);
    card.appendChild(details);
    card.appendChild(actions);

    backdrop.appendChild(card);
    shadow.appendChild(style);
    shadow.appendChild(backdrop);

    document.documentElement.appendChild(host);
    document.addEventListener('keydown', handleOverlayKeydown, true);
    btnBack.focus();
  }

  function showToast(messageText) {
    clearTimeout(toastTimeout);
    const existing = document.getElementById('intent-toast-host');
    if (existing) {
      existing.remove();
    }

    const host = document.createElement('div');
    host.id = 'intent-toast-host';
    host.style.cssText = 'position:fixed;bottom:20px;right:20px;z-index:2147483647;display:block;';
    const shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      :host {
        all: initial;
        font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
      }
      .toast {
        background: #141923;
        color: #f1f5f9;
        border: 1px solid rgba(52, 211, 153, 0.35);
        border-radius: 12px;
        padding: 11px 16px;
        font-size: 13px;
        font-weight: 500;
        box-shadow: 0 12px 30px rgba(0, 0, 0, 0.45);
        max-width: 340px;
      }
    `;
    const box = document.createElement('div');
    box.className = 'toast';
    box.setAttribute('role', 'status');
    box.textContent = messageText;

    shadow.appendChild(style);
    shadow.appendChild(box);
    document.documentElement.appendChild(host);

    toastTimeout = setTimeout(() => {
      host.remove();
    }, 3600);
  }

  // ---------- Listeners ----------

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message.type !== 'string') {
      return false;
    }

    switch (message.type) {
      case MSG.REQUEST_CONTEXT: {
        const ctx = extractPageContext();
        lastSentSignature = computeSignature(ctx);
        sendResponse({ ok: true, context: ctx });
        return false;
      }

      case MSG.TRACKING_STATUS: {
        setTrackingActive(Boolean(message.active));
        sendResponse({ ok: true });
        return false;
      }

      case MSG.DISTRACTION_SYNC: {
        clearTimeout(distractionTimeout);
        distractionTimeout = null;
        if (message.active && typeof message.remainingMs === 'number') {
          const waitMs = Math.max(50, message.remainingMs + 40);
          distractionTimeout = setTimeout(() => {
            if (isTrackingActive && document.visibilityState === 'visible') {
              sendMessageSafe({ type: MSG.CHECK_INTERVENTION });
            }
          }, waitMs);
        }
        sendResponse({ ok: true });
        return false;
      }

      case MSG.SHOW_INTERVENTION: {
        showIntervention(message);
        sendResponse({ ok: true });
        return false;
      }

      case MSG.HIDE_INTERVENTION: {
        removeIntervention();
        sendResponse({ ok: true });
        return false;
      }

      case MSG.SHOW_TOAST: {
        if (typeof message.text === 'string' && message.text.trim()) {
          showToast(message.text);
        }
        sendResponse({ ok: true });
        return false;
      }

      default:
        return false;
    }
  });

  // SPA navigation & DOM mutation observers
  window.addEventListener('yt-navigate-finish', () => scheduleContextCheck(700));
  window.addEventListener('popstate', () => scheduleContextCheck(700));
  window.addEventListener('hashchange', () => scheduleContextCheck(700));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && isTrackingActive) {
      scheduleContextCheck(400);
    }
  });

  const titleTarget = document.querySelector('title');
  if (titleTarget) {
    const titleObserver = new MutationObserver(() => {
      scheduleContextCheck(800);
    });
    titleObserver.observe(titleTarget, { childList: true, characterData: true, subtree: true });
  }

  // Lightweight initial handshake to check if tracking is already active
  sendMessageSafe({ type: MSG.CONTENT_READY }, (res) => {
    if (res?.active) {
      setTrackingActive(true);
      checkAndSendContext(true);
    }
  });
})();
