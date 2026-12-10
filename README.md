# WhatsappHD by Nethuna

**1080p Lossless Status Optimizer** — A unified Node.js (Express) full-stack web app that optimizes videos to crisp 1080p 30fps MP4 using FFmpeg and delivers them straight to the user's WhatsApp inbox as a lossless document via the Meta WhatsApp Cloud API.

Engineered to run reliably on both local machines and 512MB RAM cloud hosts (Render.com, Railway.app) with zero build steps.

---

## Features

- **Unified Express Server:** Serves both the REST/Webhook API and the dark-mode frontend (`public/index.html`).
- **3-Step Interactive Wizard:** Generate activation code → Verify via WhatsApp → Upload video → Receive `WhatsappHD_1080p.mp4` in WhatsApp inbox.
- **Low-RAM 1080p FFmpeg Pipeline:** Uses `ffmpeg-static` with `-vf scale=1080:-2`, H.264 High 4.2, `yuv420p`, `veryfast` preset, 2 threads, safe silent-video audio mapping (`-map 0:a?`), and `+faststart`.
- **Automatic Cleanup:** Both raw uploads and processed files are deleted immediately in `try / finally` after WhatsApp delivery or on error.

---

## Quick Start (Local)

1. **Install dependencies** (requires Node.js 18+):
   ```bash
   npm install
   ```

2. **Configure environment variables** in `.env`:
   ```env
   PORT=3000
   WHATSAPP_TOKEN=your_meta_permanent_or_temp_access_token
   PHONE_NUMBER_ID=your_whatsapp_phone_number_id
   BOT_PHONE_NUMBER=94771234567
   WEBHOOK_VERIFY_TOKEN=nethuna_verify_2026
   ```
   - `BOT_PHONE_NUMBER` must be digits only with country code (no `+` or spaces).

3. **Start the server:**
   ```bash
   npm start
   ```
   Open `http://localhost:3000` in your browser.

---

## Meta Developer Portal Setup

1. Go to [Meta for Developers](https://developers.facebook.com/) and create (or open) an app with the **WhatsApp** product added.
2. In **WhatsApp → API Setup**:
   - Copy the **Phone Number ID** → set as `PHONE_NUMBER_ID`.
   - Copy your **Access Token** (use a System User permanent token for production) → set as `WHATSAPP_TOKEN`.
   - Note your WhatsApp Business phone number (digits with country code) → set as `BOT_PHONE_NUMBER`.
3. In **WhatsApp → Configuration → Webhook**:
   - **Callback URL:** `https://<your-domain>/webhook`
   - **Verify Token:** `nethuna_verify_2026` (must match `WEBHOOK_VERIFY_TOKEN` in `.env`)
   - Click **Verify and Save**, then subscribe to the **`messages`** webhook field.

---

## Deploy to Render.com (512MB RAM Free/Starter Tier)

1. Push this repository to GitHub/GitLab.
2. In Render, click **New → Web Service** and connect your repository.
3. Configure the service:
   - **Runtime:** `Node`
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Health Check Path:** `/health`
4. Add Environment Variables under **Environment**:
   - `WHATSAPP_TOKEN`
   - `PHONE_NUMBER_ID`
   - `BOT_PHONE_NUMBER`
   - `WEBHOOK_VERIFY_TOKEN` (e.g., `nethuna_verify_2026`)
   *(Render sets `PORT` automatically.)*
5. Deploy! Once live, paste `https://<your-render-app>.onrender.com/webhook` into the Meta Developer Portal webhook settings.

> **Railway.app:** Connect the repo, add the same 4 environment variables, and Railway automatically runs `npm install` and `npm start`.
