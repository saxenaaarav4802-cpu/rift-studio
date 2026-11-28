# RIFT STUDIO

A mobile-first Roblox & Blox Fruits YouTube creator dashboard with demo mode, YouTube OAuth, channel/video analytics, manual comment replies, idea generation, Shorts checklist, upload reminders, and a small Express backend.

## Requirements
- Node.js 20+
- A Google Cloud project with YouTube Data API v3 and YouTube Analytics API enabled
- Google OAuth 2.0 Web application credentials for real YouTube access

## Run locally
1. Extract this project.
2. Open a terminal in the project folder.
3. Run `npm install`.
4. Copy `.env.example` to `.env`.
5. Set `SESSION_SECRET` to a long random value.
6. Add your Google OAuth Client ID and Client Secret to `.env`.
7. Set `GOOGLE_REDIRECT_URI=http://localhost:3000/auth/google/callback`.
8. In Google Cloud Console, add that exact URL under Authorized redirect URIs.
9. Run `npm start`.
10. Open `http://localhost:3000`.

Demo Mode works without Google credentials. The Connect YouTube button requires OAuth credentials.

## Google Cloud OAuth setup
1. Create/select a project in Google Cloud Console.
2. Enable **YouTube Data API v3** and **YouTube Analytics API**.
3. Configure the OAuth consent screen and add your own Google account as a test user if the app is in Testing.
4. Create an OAuth Client ID with application type **Web application**.
5. Add your local redirect URI and, after deployment, your HTTPS production callback URI.
6. Copy the client ID and secret into server environment variables. Never place the secret in frontend JavaScript or commit `.env`.

Scopes requested:
- `youtube.readonly`
- `yt-analytics.readonly`
- `youtube.force-ssl` (needed for replying to comments)

## Deploy
Deploy as a Node.js web service, not as a static GitHub Pages site. Configure all `.env` values in the host's secret/environment-variable settings. Set `BASE_URL` and `GOOGLE_REDIRECT_URI` to your exact HTTPS domain. Set `COOKIE_SECURE=true` behind HTTPS. Use persistent storage for `data/rift-studio.db`, and an always-on service if you need cron jobs to run continuously.

## Important limitations and safe defaults
- The dashboard's demo metrics are illustrative sample data, not real channel statistics.
- Real YouTube data loads only after OAuth succeeds.
- Comment replies are manual and require confirmation. Automatic comment posting is deliberately disabled in this starter; the settings UI cannot turn it on.
- YouTube Analytics may return no report rows for new channels or date ranges without sufficient data.
- The scheduled worker logs a heartbeat. It does not poll YouTube or post replies automatically.
- Browser upload reminders only work while the page remains open; use a phone calendar for dependable reminders when the browser is closed.
- YouTube API quotas and account permissions apply. Do not poll excessively.
- This project uses the default in-memory Express session store. For production, configure a persistent session store and review hosting/security requirements.
