/**
 * MenuSlator — camera-based menu scanner PWA
 * Claude Haiku vision for dish identification + Unsplash for photos
 *
 * Interaction model:
 *  • TAP the camera view → immediate scan (primary, restaurant-friendly)
 *  • Auto-scan every 5 s in background if frame changed enough
 *  • Overlay stays until user taps X, taps backdrop, or taps camera again
 */

// ── Config ──────────────────────────────────────────
const AUTO_SCAN_INTERVAL   = 5000;  // ms between automatic background scans
const DISMISS_THRESHOLD    = 0.28;  // 28% frame change → auto-dismiss overlay
const AUTO_SCAN_THRESHOLD  = 0.10;  // 10% frame change → trigger auto-scan
const SAMPLE_SIZE          = 24;    // grid samples per axis for frame diff

// ── State ────────────────────────────────────────────
let stream         = null;
let autoScanTimer  = null;
let lastFrameSnap  = null;   // canvas context of last scanned frame
let isQuerying     = false;
let overlayOpen    = false;

// ── DOM ───────────────────────────────────────────────
const $ = id => document.getElementById(id);
let els = {};

function cacheEls() {
  els = {
    cameraFeed:        $('camera-feed'),
    scanCanvas:        $('scan-canvas'),
    scanLine:          document.querySelector('.scan-line'),
    hintText:          $('hint-text'),
    scanPulse:         $('scan-pulse'),
    dishOverlay:       $('dish-overlay'),
    overlayBackdrop:   $('overlay-backdrop'),
    overlaySheet:      $('overlay-sheet'),
    closeOverlay:      $('close-overlay'),
    detectedText:      $('detected-text-display'),
    dishName:          $('dish-name'),
    dishMeta:          $('dish-meta'),
    imageGallery:      $('image-gallery'),
    dishDescription:   $('dish-description'),
    dishExtras:        $('dish-extras'),
    loadingIndicator:  $('loading-indicator'),
    toastArea:         $('toast-area'),
    permissionScreen:  $('permission-screen'),
    retryCameraBtn:    $('retry-camera-btn'),
    settingsBtn:       $('settings-btn'),
    settingsPanel:     $('settings-panel'),
    settingsBackdrop:  $('settings-backdrop'),
    closeSettingsBtn:  $('close-settings-btn'),
    anthropicKeyInput: $('anthropic-key-input'),
    unsplashKeyInput:  $('unsplash-key-input'),
    scanIntervalInput: $('scan-interval-input'),
    saveSettingsBtn:   $('save-settings-btn'),
    settingsStatus:    $('settings-status'),
    toggleAnthropicKey:$('toggle-anthropic-key'),
    cameraWrapper:     document.querySelector('.camera-wrapper'),
  };
}

// ── Storage ───────────────────────────────────────────
const store = {
  get: key => localStorage.getItem(key) ?? '',
  set: (key, val) => localStorage.setItem(key, val),
};

function getSettings() {
  return {
    anthropicKey: store.get('ms_anthropic_key'),
    unsplashKey:  store.get('ms_unsplash_key'),
  };
}

// ── Camera ────────────────────────────────────────────
async function startCamera() {
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });

    els.cameraFeed.srcObject = stream;

    // Wait for actual pixel data — play() resolving is not enough on iOS Safari
    await new Promise(resolve => {
      if (els.cameraFeed.readyState >= 3) { resolve(); return; }
      els.cameraFeed.addEventListener('canplay', resolve, { once: true });
      els.cameraFeed.play().catch(() => {});
    });

    if (els.cameraFeed.videoWidth === 0) {
      await new Promise(r => setTimeout(r, 500));
    }

    console.log('[MS] Camera ready', els.cameraFeed.videoWidth, 'x', els.cameraFeed.videoHeight);
    els.permissionScreen.classList.add('hidden');
    startAutoScan();
    setHint('Tap camera to scan a dish');

  } catch (err) {
    console.error('[MS] Camera error:', err);
    els.permissionScreen.classList.remove('hidden');
  }
}

// ── Frame capture ─────────────────────────────────────
function captureFrame() {
  const video = els.cameraFeed;
  if (!video || video.readyState < 2 || video.videoWidth === 0) return null;

  const canvas = els.scanCanvas;
  canvas.width  = 640;
  canvas.height = 480;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(video, 0, 0, 640, 480);
  return { canvas, ctx };
}

// ── Frame diff ────────────────────────────────────────
function frameDiff(ctxA, ctxB) {
  const w = 640, h = 480, step = Math.floor(w / SAMPLE_SIZE);
  let diff = 0, n = 0;
  for (let x = 0; x < w; x += step) {
    for (let y = 0; y < h; y += step) {
      const a = ctxA.getImageData(x, y, 1, 1).data;
      const b = ctxB.getImageData(x, y, 1, 1).data;
      diff += (Math.abs(a[0]-b[0]) + Math.abs(a[1]-b[1]) + Math.abs(a[2]-b[2])) / 765;
      n++;
    }
  }
  return n ? diff / n : 0;
}

function snapshotFrame(ctx) {
  const off = document.createElement('canvas');
  off.width = 640; off.height = 480;
  const offCtx = off.getContext('2d', { willReadFrequently: true });
  offCtx.drawImage(ctx.canvas, 0, 0);
  return offCtx;
}

// ── Auto-scan loop (background) ───────────────────────
function startAutoScan() {
  stopAutoScan();
  autoScanTimer = setInterval(onAutoScanTick, AUTO_SCAN_INTERVAL);
  els.scanLine.classList.add('active');
}

function stopAutoScan() {
  clearInterval(autoScanTimer);
  autoScanTimer = null;
}

async function onAutoScanTick() {
  if (isQuerying || overlayOpen) return;

  const frame = captureFrame();
  if (!frame) return;

  // Only auto-scan if frame has changed meaningfully
  if (lastFrameSnap) {
    const diff = frameDiff(frame.ctx, lastFrameSnap);
    console.log('[MS] Auto-scan diff:', diff.toFixed(3));
    if (diff < AUTO_SCAN_THRESHOLD) return; // frame too similar — skip silently
  }

  await scan(frame, false /* auto, not manual */);
}

// ── Manual tap-to-scan ────────────────────────────────
async function onCameraTap(e) {
  // Ignore taps on the hint bar or scan line itself
  if (e.target.closest('.camera-hint') || e.target.closest('.scan-line')) return;

  if (overlayOpen) {
    // Tap on camera while overlay is open → close and ready for next scan
    closeOverlay();
    return;
  }

  if (isQuerying) return;

  const frame = captureFrame();
  if (!frame) return;

  // Visual tap feedback — flash the scan line
  els.scanLine.style.opacity = '1';
  setTimeout(() => { els.scanLine.style.opacity = ''; }, 300);

  await scan(frame, true /* manual */);
}

// ── Core scan ─────────────────────────────────────────
async function scan(frame, isManual) {
  const { anthropicKey, unsplashKey } = getSettings();

  if (!anthropicKey) {
    showToast('🔑', 'API key missing', 'Open ⚙️ Settings and add your Anthropic API key.', 6000);
    stopAutoScan();
    return;
  }

  isQuerying = true;
  showLoading(true);
  setHint('Identifying…');

  // Save this frame as reference for future diff checks
  lastFrameSnap = snapshotFrame(frame.ctx);

  try {
    const base64 = frame.canvas.toDataURL('image/jpeg', 0.80).split(',')[1];
    const dishData = await callClaudeVision(base64, anthropicKey);

    console.log('[MS] Claude response:', JSON.stringify(dishData));

    if (!dishData) {
      if (isManual) showToast('⚠️', 'Unexpected response', 'Couldn\'t read the API response. Try again.', 3500);
      return;
    }

    if (!dishData.found) {
      if (isManual) {
        // Only tell the user when they deliberately tapped
        if (dishData.unknown) {
          showToast('🍽️', 'Dish not recognised', `Couldn't identify "${dishData.original_text || 'this item'}". Try a closer or clearer view.`, 4000);
        } else {
          showToast('🔍', 'No dish found', 'No menu text detected. Point the bracket at a dish name and tap.', 3500);
        }
      }
      // Reset snap so the same frame can be auto-scanned again later
      lastFrameSnap = null;
      return;
    }

    // Fetch photos (never blocks showing the overlay)
    const images = await fetchImages(dishData.search_query || dishData.dish_name, unsplashKey);
    showOverlay(dishData, images);

  } catch (err) {
    console.error('[MS] Scan error:', err);
    lastFrameSnap = null;

    if (err.status === 401) {
      showToast('🔑', 'Invalid API key', 'Check your Anthropic key in ⚙️ Settings.', 6000);
      stopAutoScan();
    } else if (err.status === 429) {
      showToast('⏳', 'Too many requests', 'Rate limit hit — wait a moment and try again.', 4000);
    } else if (err.status >= 500) {
      showToast('🌐', 'API unavailable', `Server error (${err.status}). Try again shortly.`, 3500);
    } else if (err.name === 'TypeError' || err.message?.includes('fetch')) {
      showToast('📡', 'No internet', 'Check your connection and try again.', 4000);
    } else if (isManual) {
      showToast('⚠️', 'Something went wrong', err.message || 'Unknown error.', 3500);
    }
  } finally {
    isQuerying = false;
    showLoading(false);
    setHint(overlayOpen ? 'Tap camera to scan next dish' : 'Tap camera to scan a dish');
  }
}

// ── Claude Vision API ─────────────────────────────────
async function callClaudeVision(base64, apiKey) {
  const prompt = `You are a food expert reading a restaurant menu photo taken with a phone camera.

Your job: identify ONE food or drink item visible in the scan bracket area of the image.

If you can see any food/drink item name — even partial text, rotated, or imperfectly lit — respond with ONLY this JSON (no markdown, no prose):
{
  "found": true,
  "original_text": "the text visible on the menu",
  "dish_name": "English name of the dish or drink",
  "cuisine": "cuisine origin (e.g. Italian, Thai, Mexican)",
  "description": "2–3 sentences: what it tastes like, main ingredients, how it is cooked",
  "dietary": [],
  "ingredients": "key ingredients comma-separated",
  "search_query": "short phrase to image-search this dish (e.g. 'beef tacos Mexican')"
}

Dietary array — include only when clearly applicable: Vegetarian, Vegan, Gluten-Free, Spicy, Contains Nuts, Dairy-Free, Contains Seafood, Halal, Kosher

Only respond with {"found": false} when the image is completely black, blank, or contains zero food-related content.
If there is ANY food text visible — even blurry or partial — make your best guess and return found: true.`;

  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key':         apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
      'content-type':      'application/json',
    },
    body: JSON.stringify({
      model:      'claude-haiku-4-5-20251001',
      max_tokens: 700,
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: base64 } },
          { type: 'text',  text: prompt },
        ],
      }],
    }),
  });

  if (!resp.ok) {
    let errMsg = `Claude API ${resp.status}`;
    try {
      const body = await resp.json();
      errMsg = body?.error?.message || JSON.stringify(body);
    } catch { /* ignore */ }
    console.error('[MS] Claude HTTP error:', resp.status, errMsg);
    const err = new Error(errMsg);
    err.status = resp.status;
    throw err;
  }

  const data = await resp.json();
  const raw  = (data.content?.[0]?.text ?? '').trim();
  console.log('[MS] Raw Claude text:', raw);

  // Three-stage JSON extraction
  try { return JSON.parse(raw); } catch {}
  try { return JSON.parse(raw.replace(/^```json?\s*/i, '').replace(/\s*```$/i, '').trim()); } catch {}
  try { const m = raw.match(/\{[\s\S]*\}/); if (m) return JSON.parse(m[0]); } catch {}

  console.warn('[MS] Could not parse Claude response:', raw);
  return null;
}

// ── Unsplash ──────────────────────────────────────────
async function fetchImages(query, unsplashKey) {
  if (!unsplashKey) return [];
  try {
    const url = `https://api.unsplash.com/search/photos?query=${encodeURIComponent(query)}&per_page=4&orientation=squarish&content_filter=high`;
    const resp = await fetch(url, { headers: { Authorization: `Client-ID ${unsplashKey}` } });
    if (!resp.ok) return [];
    const data = await resp.json();
    return (data.results ?? []).map(p => ({
      url:   p.urls?.regular ?? p.urls?.small,
      thumb: p.urls?.small,
      alt:   p.alt_description || query,
    }));
  } catch { return []; }
}

// ── Overlay UI ────────────────────────────────────────
function showOverlay(dish, images) {
  try {
    overlayOpen = true;

    els.detectedText.textContent = dish.original_text || dish.dish_name;
    els.dishName.textContent     = dish.dish_name || '—';

    // Badges
    els.dishMeta.innerHTML = '';
    if (dish.cuisine) els.dishMeta.appendChild(makeBadge(dish.cuisine, 'badge-cuisine'));
    (Array.isArray(dish.dietary) ? dish.dietary : []).slice(0, 4).forEach(label => {
      const cls = /spicy/i.test(label) ? 'badge-spicy' : /nut/i.test(label) ? 'badge-allergen' : 'badge-diet';
      els.dishMeta.appendChild(makeBadge(label, cls));
    });

    // Photos
    els.imageGallery.innerHTML = '';
    if (images.length > 0) {
      images.forEach((img, i) => {
        const wrap = document.createElement('div');
        wrap.className = 'gallery-img-wrap';
        const el = document.createElement('img');
        el.className = 'gallery-img';
        el.src       = i === 0 ? img.url : img.thumb;
        el.alt       = img.alt;
        el.loading   = 'lazy';
        wrap.appendChild(el);
        els.imageGallery.appendChild(wrap);
      });
    } else {
      const ph = document.createElement('div');
      ph.className   = 'gallery-img-placeholder';
      ph.textContent = '🍽️';
      els.imageGallery.appendChild(ph);
    }

    els.dishDescription.textContent = dish.description || '';

    els.dishExtras.innerHTML = '';
    if (dish.ingredients) els.dishExtras.appendChild(makeExtraRow('Ingredients', dish.ingredients));

    els.dishOverlay.classList.remove('hidden');
    setHint('Tap camera to scan next dish');

    requestAnimationFrame(() => {
      els.overlaySheet.querySelector('.overlay-scroll')?.scrollTo(0, 0);
    });

  } catch (err) {
    console.error('[MS] showOverlay error:', err);
    overlayOpen = false;
    showToast('⚠️', 'Display error', 'Found the dish but couldn\'t show it. Please try again.', 4000);
  }
}

function closeOverlay() {
  if (!overlayOpen) return;
  overlayOpen = false;
  lastFrameSnap = null;  // ← critical: allow scanning the same dish again
  els.dishOverlay.classList.add('hidden');
  setHint('Tap camera to scan a dish');
}

function makeBadge(label, cls) {
  const s = document.createElement('span');
  s.className   = `badge ${cls}`;
  s.textContent = label;
  return s;
}

function makeExtraRow(label, value) {
  const d = document.createElement('div');
  d.className = 'extra-row';
  d.innerHTML = `<span class="extra-label">${label}</span><span class="extra-value">${value}</span>`;
  return d;
}

// ── Toast ─────────────────────────────────────────────
function showToast(icon, title, body, duration = 3500) {
  const t = document.createElement('div');
  t.className   = 'toast';
  t.innerHTML   = `<span class="toast-icon">${icon}</span><div class="toast-body"><strong>${title}</strong><p>${body}</p></div>`;
  els.toastArea.appendChild(t);
  setTimeout(() => {
    t.classList.add('toast-exit');
    t.addEventListener('animationend', () => t.remove(), { once: true });
  }, duration);
}

// ── Loading ───────────────────────────────────────────
function showLoading(on) {
  els.loadingIndicator.classList.toggle('hidden', !on);
  els.scanPulse.classList.toggle('hidden', !on);
}

function setHint(text) {
  els.hintText.textContent = text;
}

// ── Settings ──────────────────────────────────────────
function openSettings() {
  const s = getSettings();
  els.anthropicKeyInput.value = s.anthropicKey;
  els.unsplashKeyInput.value  = s.unsplashKey;
  els.settingsStatus.textContent = '';
  els.settingsPanel.classList.remove('hidden');
}

function closeSettings() {
  els.settingsPanel.classList.add('hidden');
}

function saveSettings() {
  store.set('ms_anthropic_key', els.anthropicKeyInput.value.trim());
  store.set('ms_unsplash_key',  els.unsplashKeyInput.value.trim());
  els.settingsStatus.textContent = '✓ Saved';
  setTimeout(() => { els.settingsStatus.textContent = ''; closeSettings(); }, 800);
}

// ── Events ────────────────────────────────────────────
function bindEvents() {
  // Tap-to-scan on the entire camera view
  els.cameraWrapper.addEventListener('click', onCameraTap);

  // Overlay close
  els.closeOverlay.addEventListener('click', e => { e.stopPropagation(); closeOverlay(); });
  els.overlayBackdrop.addEventListener('click', closeOverlay);

  // Settings
  els.settingsBtn.addEventListener('click', openSettings);
  els.closeSettingsBtn.addEventListener('click', closeSettings);
  els.settingsBackdrop.addEventListener('click', closeSettings);
  els.saveSettingsBtn.addEventListener('click', saveSettings);

  // Camera retry
  els.retryCameraBtn.addEventListener('click', startCamera);

  // Toggle key visibility
  els.toggleAnthropicKey?.addEventListener('click', () => {
    els.anthropicKeyInput.type = els.anthropicKeyInput.type === 'password' ? 'text' : 'password';
  });

  // Keyboard
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') overlayOpen ? closeOverlay() : closeSettings();
  });

  // Pause/resume on tab visibility
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopAutoScan();
    else if (stream) startAutoScan();
  });

  // Orientation change
  window.addEventListener('orientationchange', () => { lastFrameSnap = null; });
}

// ── Service Worker ────────────────────────────────────
function registerSW() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(console.warn);
}

// ── Boot ──────────────────────────────────────────────
async function init() {
  cacheEls();
  bindEvents();
  registerSW();

  if (!getSettings().anthropicKey) setTimeout(openSettings, 600);

  await startCamera();
}

init();
