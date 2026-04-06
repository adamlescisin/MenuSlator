/**
 * MenuSlator — camera-based menu scanner PWA
 * Uses Claude Haiku vision for dish identification + Unsplash for photos
 */

// ── Config ──────────────────────────────────────────
const DEFAULT_SCAN_INTERVAL  = 3000;  // ms between scans
const NEW_CONTENT_THRESHOLD  = 0.08;  // 8%  frame change → attempt new scan
const DISMISS_THRESHOLD      = 0.30;  // 30% frame change → dismiss overlay (clear camera move)
const SAMPLE_SIZE            = 32;    // grid samples per axis for diff check
const IMAGES_TO_SHOW         = 4;     // max gallery images

// ── State ────────────────────────────────────────────
let stream        = null;
let scanTimer     = null;
let lastFrameData = null;
let lastDishKey   = '';   // prevent re-triggering same dish
let isQuerying    = false;
let overlayOpen   = false;

// ── DOM shortcuts ─────────────────────────────────────
const $ = id => document.getElementById(id);

const els = {
  cameraFeed:      $('camera-feed'),
  scanCanvas:      $('scan-canvas'),
  scanLine:        document.querySelector('.scan-line'),
  hintText:        $('hint-text'),
  scanPulse:       $('scan-pulse'),
  dishOverlay:     $('dish-overlay'),
  overlayBackdrop: $('overlay-backdrop'),
  overlaySheet:    $('overlay-sheet'),
  closeOverlay:    $('close-overlay'),
  detectedText:    $('detected-text-display'),
  dishName:        $('dish-name'),
  dishMeta:        $('dish-meta'),
  imageGallery:    $('image-gallery'),
  dishDescription: $('dish-description'),
  dishExtras:      $('dish-extras'),
  loadingIndicator:$('loading-indicator'),
  toastArea:       $('toast-area'),
  permissionScreen:$('permission-screen'),
  retryCameraBtn:  $('retry-camera-btn'),
  settingsBtn:     $('settings-btn'),
  settingsPanel:   $('settings-panel'),
  settingsBackdrop:$('settings-backdrop'),
  closeSettingsBtn:$('close-settings-btn'),
  anthropicKeyInput:$('anthropic-key-input'),
  unsplashKeyInput: $('unsplash-key-input'),
  scanIntervalInput:$('scan-interval-input'),
  saveSettingsBtn:  $('save-settings-btn'),
  settingsStatus:   $('settings-status'),
  toggleAnthropicKey:$('toggle-anthropic-key'),
};

// ── Storage helpers ───────────────────────────────────
const store = {
  get: key => localStorage.getItem(key) ?? '',
  set: (key, val) => localStorage.setItem(key, val),
};

function getSettings() {
  return {
    anthropicKey:  store.get('ms_anthropic_key'),
    unsplashKey:   store.get('ms_unsplash_key'),
    scanInterval:  parseInt(store.get('ms_scan_interval') || DEFAULT_SCAN_INTERVAL),
  };
}

// ── Camera ────────────────────────────────────────────
async function startCamera() {
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: 'environment' },
        width:  { ideal: 1280 },
        height: { ideal: 720 },
      },
      audio: false,
    });

    els.cameraFeed.srcObject = stream;

    // On iOS Safari, play() resolving does NOT guarantee frames are available.
    // Wait for the canplay event which fires when actual pixel data exists.
    await new Promise(resolve => {
      if (els.cameraFeed.readyState >= 3) {
        resolve();
      } else {
        els.cameraFeed.addEventListener('canplay', resolve, { once: true });
      }
      els.cameraFeed.play().catch(() => {}); // trigger load; error handled below
    });

    // Extra iOS guard: videoWidth can be 0 briefly even after canplay
    if (els.cameraFeed.videoWidth === 0) {
      await new Promise(resolve => setTimeout(resolve, 500));
    }

    console.log('[MS] Camera ready — videoWidth:', els.cameraFeed.videoWidth,
                'readyState:', els.cameraFeed.readyState);

    els.permissionScreen.classList.add('hidden');
    startScanning();
  } catch (err) {
    console.error('[MS] Camera error:', err);
    els.permissionScreen.classList.remove('hidden');
  }
}

function stopCamera() {
  if (stream) {
    stream.getTracks().forEach(t => t.stop());
    stream = null;
  }
  stopScanning();
}

// ── Frame capture & diff ─────────────────────────────
function captureFrame(width = 800, height = 600) {
  const video = els.cameraFeed;
  // Bail if the video isn't playing yet — avoids sending a black frame to Claude
  if (video.readyState < 2 || video.videoWidth === 0) {
    console.warn('[MS] captureFrame: video not ready', video.readyState, video.videoWidth);
    return null;
  }

  const canvas = els.scanCanvas;
  canvas.width  = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(video, 0, 0, width, height);
  return canvas;
}

/** Returns 0–1: how different two frames are (sampled pixel diff). */
function frameDiff(ctx1, ctx2, w, h) {
  const step = Math.floor(w / SAMPLE_SIZE);
  let diff = 0, count = 0;
  for (let x = 0; x < w; x += step) {
    for (let y = 0; y < h; y += step) {
      const p1 = ctx1.getImageData(x, y, 1, 1).data;
      const p2 = ctx2.getImageData(x, y, 1, 1).data;
      diff += (Math.abs(p1[0]-p2[0]) + Math.abs(p1[1]-p2[1]) + Math.abs(p1[2]-p2[2])) / 765;
      count++;
    }
  }
  return count ? diff / count : 0;
}

// ── Scanning loop ─────────────────────────────────────
function startScanning() {
  const { scanInterval } = getSettings();
  els.scanLine.classList.add('active');
  setHint('Point at a menu item');

  scanTimer = setInterval(onScanTick, scanInterval);
  onScanTick(); // immediate first scan
}

function stopScanning() {
  clearInterval(scanTimer);
  scanTimer = null;
  els.scanLine.classList.remove('active');
}

async function onScanTick() {
  if (!stream || isQuerying) return;

  const canvas = captureFrame();
  if (!canvas) return; // video not ready yet

  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  // Check if frame has changed enough to warrant re-scan
  if (lastFrameData) {
    const diff = frameDiff(ctx, lastFrameData.ctx, canvas.width, canvas.height);

    if (overlayOpen && diff > DISMISS_THRESHOLD) {
      // Camera clearly moved to something new — dismiss overlay
      closeOverlay();
      lastDishKey = '';
      lastFrameData = null;
      return;
    }

    if (overlayOpen) return; // overlay showing, frame stable — keep displaying

    if (diff < NEW_CONTENT_THRESHOLD) {
      // Frame too similar and no overlay — skip this tick
      return;
    }
  }

  // Snapshot current context for next diff
  const offscreen = document.createElement('canvas');
  offscreen.width  = canvas.width;
  offscreen.height = canvas.height;
  const offCtx = offscreen.getContext('2d');
  offCtx.drawImage(canvas, 0, 0);
  lastFrameData = { ctx: offCtx };

  // Get image as base64 and query Claude
  const base64 = canvas.toDataURL('image/jpeg', 0.90).split(',')[1];
  await identifyAndDisplay(base64);
}

// ── Claude Vision API ─────────────────────────────────
async function identifyAndDisplay(base64) {
  const { anthropicKey, unsplashKey } = getSettings();

  if (!anthropicKey) {
    showToast('🔑', 'API key missing', 'Open Settings and add your Anthropic API key.', 5000);
    stopScanning();
    return;
  }

  isQuerying = true;
  showLoading(true);
  setHint('Identifying…');

  try {
    const dishData = await callClaudeVision(base64, anthropicKey);
    console.log('[MS] Claude response:', JSON.stringify(dishData));

    if (!dishData) {
      // Claude returned something we couldn't parse — reset so next tick retries
      lastFrameData = null;
      showToast('⚠️', 'Unexpected response', 'Couldn\'t parse the dish data. Will retry.', 3000);
      return;
    }

    if (!dishData.found) {
      // Reset lastFrameData so the same frame can be retried after a moment
      lastFrameData = null;
      lastDishKey = '';
      if (dishData.unknown) {
        const text = dishData.original_text || 'this item';
        showToast('🍽️', 'Couldn\'t identify this dish', `"${text}" wasn't recognized. Try a clearer angle or closer view.`, 4000);
      } else {
        showToast('🔍', 'No menu item detected', 'Point the camera directly at a dish name on the menu.', 3000);
      }
      return;
    }

    // Avoid re-showing same dish back-to-back
    const dishKey = dishData.dish_name.toLowerCase();
    if (dishKey === lastDishKey) return;
    lastDishKey = dishKey;

    // Fetch images
    const images = await fetchImages(dishData.search_query || dishData.dish_name, unsplashKey);

    showOverlay(dishData, images);

  } catch (err) {
    console.error('Identify error:', err);
    // Reset so next tick can retry without needing camera movement
    lastFrameData = null;
    lastDishKey = '';

    if (err.status === 401) {
      showToast('🔑', 'Invalid API key', 'Check your Anthropic API key in Settings.', 5000);
      stopScanning();
    } else if (err.status === 429) {
      showToast('⏳', 'Rate limited', 'Too many requests — slowing down.', 3000);
    } else if (err.status >= 500) {
      showToast('🌐', 'API error', `Server returned ${err.status}. Will retry.`, 3000);
    } else if (err.name === 'TypeError') {
      showToast('📡', 'Network error', 'Check your internet connection.', 4000);
    } else {
      showToast('⚠️', 'Something went wrong', err.message || 'Unknown error. Will retry.', 3000);
    }
  } finally {
    isQuerying = false;
    showLoading(false);
    setHint(overlayOpen ? 'Move to scan a new item' : 'Point at a menu item');
  }
}

async function callClaudeVision(base64, apiKey) {
  const prompt = `You are a food expert analyzing a restaurant menu photo taken with a phone camera.

Find ANY food or drink item visible in the image — even if the text is partial, at an angle, or the image isn't perfectly sharp. Make your best identification from whatever is visible.

If you can identify or reasonably guess a food/drink item, respond with ONLY this JSON:
{
  "found": true,
  "original_text": "the text you can see (even partial)",
  "dish_name": "English name of the dish or drink",
  "cuisine": "cuisine type (e.g. Italian, Japanese, Mexican)",
  "description": "2-3 engaging sentences about taste, key ingredients, and how it is typically prepared",
  "dietary": [],
  "ingredients": "main ingredients, comma-separated",
  "search_query": "short image search phrase for this dish"
}

Dietary array — add only if clearly applicable: Vegetarian, Vegan, Gluten-Free, Spicy, Contains Nuts, Dairy-Free, Contains Seafood, Halal, Kosher

Only return {"found": false} when:
- The image is completely black or shows nothing recognisable
- There is clearly NO food-related text anywhere

For partially visible or ambiguous text, make your best guess and return found: true.
Respond with ONLY the JSON — no markdown, no explanation.`;

  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key':                              apiKey,
      'anthropic-version':                      '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
      'content-type':                           'application/json',
    },
    body: JSON.stringify({
      model:      'claude-haiku-4-5-20251001',
      max_tokens: 600,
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
    const err = new Error(`Claude API ${resp.status}`);
    err.status = resp.status;
    throw err;
  }

  const data = await resp.json();
  const raw  = data.content?.[0]?.text?.trim() ?? '';

  // Try direct parse first
  try { return JSON.parse(raw); } catch {}

  // Strip markdown code fences and retry
  try {
    const stripped = raw.replace(/^```json?\s*/i, '').replace(/\s*```$/i, '').trim();
    return JSON.parse(stripped);
  } catch {}

  // Extract first {...} block from any surrounding prose
  try {
    const match = raw.match(/\{[\s\S]*\}/);
    if (match) return JSON.parse(match[0]);
  } catch {}

  console.warn('Claude returned non-JSON:', raw);
  return null;
}

// ── Unsplash images ───────────────────────────────────
async function fetchImages(query, unsplashKey) {
  if (!unsplashKey) return [];

  try {
    const url = `https://api.unsplash.com/search/photos?query=${encodeURIComponent(query)}&per_page=${IMAGES_TO_SHOW}&orientation=squarish&content_filter=high`;
    const resp = await fetch(url, {
      headers: { Authorization: `Client-ID ${unsplashKey}` },
    });

    if (!resp.ok) return [];
    const data = await resp.json();
    return (data.results ?? []).map(p => ({
      url:   p.urls?.regular ?? p.urls?.small,
      thumb: p.urls?.small,
      alt:   p.alt_description || query,
      credit: p.user?.name,
    }));
  } catch {
    return [];
  }
}

// ── Overlay UI ────────────────────────────────────────
function showOverlay(dish, images) {
  overlayOpen = true;

  // Detected text chip
  els.detectedText.textContent = dish.original_text || dish.dish_name;

  // Dish name
  els.dishName.textContent = dish.dish_name;

  // Badges
  els.dishMeta.innerHTML = '';
  if (dish.cuisine) {
    els.dishMeta.appendChild(makeBadge(dish.cuisine, 'badge-cuisine'));
  }
  if (Array.isArray(dish.dietary)) {
    dish.dietary.slice(0, 4).forEach(label => {
      const cls = /spicy/i.test(label) ? 'badge-spicy'
                : /nut/i.test(label)   ? 'badge-allergen'
                : 'badge-diet';
      els.dishMeta.appendChild(makeBadge(label, cls));
    });
  }

  // Images
  els.imageGallery.innerHTML = '';
  if (images.length > 0) {
    images.forEach((img, i) => {
      const wrap = document.createElement('div');
      wrap.className = 'gallery-img-wrap';
      wrap.setAttribute('role', 'listitem');

      const el = document.createElement('img');
      el.className  = 'gallery-img';
      el.src        = i === 0 ? img.url : img.thumb;  // first image full-res
      el.alt        = img.alt;
      el.loading    = 'lazy';
      el.decoding   = 'async';

      wrap.appendChild(el);
      els.imageGallery.appendChild(wrap);
    });
  } else {
    // Emoji placeholder when no images available
    const placeholder = document.createElement('div');
    placeholder.className = 'gallery-img-placeholder';
    placeholder.textContent = '🍽️';
    els.imageGallery.appendChild(placeholder);
  }

  // Description
  els.dishDescription.textContent = dish.description || '';

  // Extras
  els.dishExtras.innerHTML = '';
  if (dish.ingredients) {
    els.dishExtras.appendChild(makeExtraRow('Ingredients', dish.ingredients));
  }

  // Show sheet
  els.dishOverlay.classList.remove('hidden');
  setHint('Move camera to scan a new item');

  // Reset scroll
  requestAnimationFrame(() => {
    els.overlaySheet.querySelector('.overlay-scroll')?.scrollTo(0, 0);
  });
}

function closeOverlay() {
  if (!overlayOpen) return;
  overlayOpen = false;
  els.dishOverlay.classList.add('hidden');
  lastDishKey = '';
  setHint('Point at a menu item');
}

function makeBadge(label, cls) {
  const span = document.createElement('span');
  span.className = `badge ${cls}`;
  span.textContent = label;
  return span;
}

function makeExtraRow(label, value) {
  const div = document.createElement('div');
  div.className = 'extra-row';
  div.innerHTML = `<span class="extra-label">${label}</span><span class="extra-value">${value}</span>`;
  return div;
}

// ── Toast ─────────────────────────────────────────────
function showToast(icon, title, body, duration = 3500) {
  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.innerHTML = `
    <span class="toast-icon">${icon}</span>
    <div class="toast-body">
      <strong>${title}</strong>
      <p>${body}</p>
    </div>`;

  els.toastArea.appendChild(toast);

  setTimeout(() => {
    toast.classList.add('toast-exit');
    toast.addEventListener('animationend', () => toast.remove(), { once: true });
  }, duration);
}

// ── Loading ───────────────────────────────────────────
function showLoading(show) {
  els.loadingIndicator.classList.toggle('hidden', !show);
  els.scanPulse.classList.toggle('hidden', !show);
}

function setHint(text) {
  els.hintText.textContent = text;
}

// ── Settings ──────────────────────────────────────────
function openSettings() {
  const s = getSettings();
  els.anthropicKeyInput.value  = s.anthropicKey;
  els.unsplashKeyInput.value   = s.unsplashKey;
  els.scanIntervalInput.value  = String(s.scanInterval);
  els.settingsStatus.textContent = '';
  els.settingsPanel.classList.remove('hidden');
}

function closeSettings() {
  els.settingsPanel.classList.add('hidden');
}

function saveSettings() {
  const ak = els.anthropicKeyInput.value.trim();
  const uk = els.unsplashKeyInput.value.trim();
  const si = els.scanIntervalInput.value;

  store.set('ms_anthropic_key',   ak);
  store.set('ms_unsplash_key',    uk);
  store.set('ms_scan_interval',   si);

  els.settingsStatus.textContent = '✓ Saved';
  setTimeout(() => {
    els.settingsStatus.textContent = '';
    closeSettings();
    // Restart scanning with new interval
    stopScanning();
    startScanning();
  }, 800);
}

// ── Event listeners ───────────────────────────────────
function bindEvents() {
  // Overlay close
  els.closeOverlay.addEventListener('click', closeOverlay);
  els.overlayBackdrop.addEventListener('click', closeOverlay);

  // Settings
  els.settingsBtn.addEventListener('click', openSettings);
  els.closeSettingsBtn.addEventListener('click', closeSettings);
  els.settingsBackdrop.addEventListener('click', closeSettings);
  els.saveSettingsBtn.addEventListener('click', saveSettings);

  // Camera retry
  els.retryCameraBtn.addEventListener('click', startCamera);

  // Toggle API key visibility
  els.toggleAnthropicKey?.addEventListener('click', () => {
    const input = els.anthropicKeyInput;
    input.type = input.type === 'password' ? 'text' : 'password';
  });

  // Keyboard: Esc to close overlay / settings
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      if (overlayOpen) closeOverlay();
      else closeSettings();
    }
  });

  // Page visibility: pause scanning when hidden
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopScanning();
    } else if (stream) {
      startScanning();
    }
  });

  // Handle orientation change
  window.addEventListener('orientationchange', () => {
    lastFrameData = null; // force fresh diff after rotation
  });
}

// ── Service Worker ────────────────────────────────────
function registerSW() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(console.warn);
  }
}

// ── Boot ──────────────────────────────────────────────
async function init() {
  bindEvents();
  registerSW();

  // Show settings on first launch if no API key
  const { anthropicKey } = getSettings();
  if (!anthropicKey) {
    setTimeout(openSettings, 600);
  }

  await startCamera();
}

init();
