# MenuSlator 🍽️

> Point your phone at any restaurant menu — get the dish explained in English, with photos.

A **Progressive Web App** (PWA) that uses your iPhone camera to scan menu items in any language and displays a rich overlay with a dish description and 3–5 real food photos sourced from Unsplash.

---

## Features

- **Live camera scanner** — continuous frame capture, auto-detects new menu items
- **Any language** — Claude AI reads Latin, CJK, Arabic, Cyrillic, and more
- **Rich overlay** — dish name, cuisine type, dietary badges, description, and photos
- **Auto-dismiss** — overlay disappears when you point the camera at something new
- **Unknown item UX** — friendly message when the dish can't be identified
- **Offline shell** — service worker caches the app for offline use
- **Portrait-first** — optimised for one-hand phone use

---

## Getting Started

### 1. Deploy to HTTPS

The camera API requires a secure context. Options:

| Method | Command |
|---|---|
| [Vercel](https://vercel.com) | `vercel --prod` |
| [Netlify](https://netlify.com) | Drag the folder into the dashboard |
| [GitHub Pages](https://pages.github.com) | Push to `gh-pages` branch |
| Local dev | `npx serve .` then use ngrok for HTTPS |

### 2. Get API keys

| Key | Purpose | Free tier |
|---|---|---|
| [Anthropic](https://console.anthropic.com/settings/keys) | Dish identification (Claude Haiku) | Yes |
| [Unsplash](https://unsplash.com/developers) | Food photos | 50 req/hr |

### 3. Open the app → tap ⚙️ → enter your keys → Save

---

## How it works

```
Camera frame (every 3 s)
       │
       ▼
 Frame diff check  ──── < threshold ───▶  skip (same view)
       │
  > threshold
       │
       ▼
 Claude Haiku Vision API
  "What menu item is this?"
       │
    found ──▶ Unsplash image search ──▶ Show overlay
       │
   not found / unknown ──▶ Toast message
```

## Stack

- Vanilla JS (ES modules, no build step)
- Claude Haiku (`claude-haiku-4-5-20251001`) via Anthropic API
- Unsplash Photos API
- Service Worker + Web App Manifest (PWA)

## Regenerate icons

```bash
python3 generate-icons.py
```

## Push to GitHub

```bash
git init
git add .
git commit -m "Initial MenuSlator PWA"
git remote add origin https://github.com/YOUR_USERNAME/MenuSlator.git
git push -u origin main
```
