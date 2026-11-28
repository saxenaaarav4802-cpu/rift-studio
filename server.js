require("dotenv").config();
const express = require("express");
const session = require("express-session");
const helmet = require("helmet");
const cron = require("node-cron");
const { google } = require("googleapis");
const Database = require("better-sqlite3");
const path = require("path");
const fs = require("fs");

const app = express();
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.join(__dirname, "data");
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new Database(path.join(DATA_DIR, "rift-studio.db"));
db.pragma("journal_mode = WAL");
db.exec(`
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS replied (comment_id TEXT PRIMARY KEY, author_id TEXT, video_id TEXT, replied_at INTEGER);
  CREATE TABLE IF NOT EXISTS logs (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, level TEXT, message TEXT);
`);
const getSetting = db.prepare("SELECT value FROM settings WHERE key=?");
const setSetting = db.prepare("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value");
const addLog = (level, message) => {
  db.prepare("INSERT INTO logs(at,level,message) VALUES(?,?,?)").run(Date.now(), level, String(message).slice(0, 500));
};

app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "1mb" }));
app.use(session({
  name: "rift.sid",
  secret: process.env.SESSION_SECRET || "development-only-change-this-secret",
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: "lax", secure: process.env.COOKIE_SECURE === "true", maxAge: 7 * 24 * 60 * 60 * 1000 }
}));
app.use(express.static(path.join(__dirname, "public")));

const oauthConfigured = () => !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && process.env.GOOGLE_REDIRECT_URI);
function oauthClient() {
  if (!oauthConfigured()) throw new Error("Google OAuth is not configured. Add credentials to your .env file.");
  return new google.auth.OAuth2(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET, process.env.GOOGLE_REDIRECT_URI);
}
function getAuth(req) {
  if (!req.session.tokens) return null;
  const client = oauthClient();
  client.setCredentials(req.session.tokens);
  client.on("tokens", tokens => {
    req.session.tokens = { ...req.session.tokens, ...tokens };
  });
  return client;
}
const requireAuth = (req, res, next) => {
  try {
    const auth = getAuth(req);
    if (!auth) return res.status(401).json({ error: "Connect your YouTube account first." });
    req.googleAuth = auth;
    next();
  } catch (e) { res.status(500).json({ error: e.message }); }
};

app.get("/api/status", (req, res) => {
  let connected = false;
  try { connected = !!(req.session.tokens && getAuth(req)); } catch {}
  res.json({ connected, oauthConfigured: oauthConfigured(), demoAvailable: true, timezone: process.env.APP_TIMEZONE || "Asia/Kolkata" });
});
app.get("/auth/google", (req, res) => {
  try {
    const client = oauthClient();
    const url = client.generateAuthUrl({
      access_type: "offline", prompt: "consent select_account",
      scope: ["https://www.googleapis.com/auth/youtube.readonly", "https://www.googleapis.com/auth/yt-analytics.readonly", "https://www.googleapis.com/auth/youtube.force-ssl"]
    });
    res.redirect(url);
  } catch (e) { res.redirect("/?oauthError=" + encodeURIComponent(e.message)); }
});
app.get("/auth/google/callback", async (req, res) => {
  try {
    if (req.query.error) throw new Error(String(req.query.error));
    const client = oauthClient();
    const { tokens } = await client.getToken(String(req.query.code || ""));
    req.session.tokens = tokens;
    addLog("success", "YouTube account connected through Google OAuth.");
    res.redirect("/");
  } catch (e) { addLog("error", "OAuth failed: " + e.message); res.redirect("/?oauthError=" + encodeURIComponent(e.message)); }
});
app.post("/api/logout", (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get("/api/dashboard", requireAuth, async (req, res) => {
  try {
    const yt = google.youtube({ version: "v3", auth: req.googleAuth });
    const ch = await yt.channels.list({ part: ["snippet", "statistics", "contentDetails"], mine: true });
    const channel = ch.data.items?.[0];
    if (!channel) return res.status(404).json({ error: "No YouTube channel was found for this Google account." });
    const uploads = channel.contentDetails?.relatedPlaylists?.uploads;
    let videos = [];
    if (uploads) {
      const pl = await yt.playlistItems.list({ part: ["snippet", "contentDetails"], playlistId: uploads, maxResults: 50 });
      const ids = (pl.data.items || []).map(x => x.contentDetails?.videoId).filter(Boolean);
      if (ids.length) {
        const vd = await yt.videos.list({ part: ["snippet", "statistics", "contentDetails"], id: ids });
        videos = (vd.data.items || []).map(v => ({
          id: v.id, title: v.snippet?.title || "Untitled", thumbnail: v.snippet?.thumbnails?.medium?.url || "",
          publishedAt: v.snippet?.publishedAt, views: Number(v.statistics?.viewCount || 0),
          likes: Number(v.statistics?.likeCount || 0), comments: Number(v.statistics?.commentCount || 0),
          duration: v.contentDetails?.duration || ""
        }));
      }
    }
    let analytics = [];
    try {
      const ytAnalytics = google.youtubeAnalytics({ version: "v2", auth: req.googleAuth });
      const end = new Date(); end.setDate(end.getDate() - 2);
      const start = new Date(end); start.setDate(start.getDate() - 27);
      const fmt = d => d.toISOString().slice(0, 10);
      const report = await ytAnalytics.reports.query({
        ids: "channel==MINE", startDate: fmt(start), endDate: fmt(end),
        metrics: "views,likes,comments,estimatedMinutesWatched,averageViewDuration",
        dimensions: "video", sort: "-views", maxResults: 50
      });
      analytics = (report.data.rows || []).map(r => ({ id: r[0], views: r[1], likes: r[2], comments: r[3], watchMinutes: r[4], avgDuration: r[5] }));
    } catch (e) { addLog("warning", "Analytics report unavailable: " + e.message); }
    const stats = channel.statistics || {};
    res.json({
      channel: { title: channel.snippet?.title, handle: channel.snippet?.customUrl || "", avatar: channel.snippet?.thumbnails?.medium?.url || "", subscribers: Number(stats.subscriberCount || 0), views: Number(stats.viewCount || 0), videoCount: Number(stats.videoCount || 0) },
      videos, analytics, updatedAt: Date.now()
    });
    addLog("success", "Dashboard refreshed from YouTube.");
  } catch (e) {
    addLog("error", "Dashboard refresh failed: " + e.message);
    res.status(500).json({ error: e.message, quota: /quotaExceeded|quota/i.test(e.message) });
  }
});

app.get("/api/comments", requireAuth, async (req, res) => {
  try {
    const yt = google.youtube({ version: "v3", auth: req.googleAuth });
    const data = await yt.commentThreads.list({ part: ["snippet", "replies"], allThreadsRelatedToChannelId: "MINE", maxResults: 30, order: "time" });
    const items = (data.data.items || []).map(x => {
      const c = x.snippet?.topLevelComment;
      return { id: c?.id, author: c?.snippet?.authorDisplayName, authorId: c?.snippet?.authorChannelId?.value || "", text: c?.snippet?.textDisplay, videoId: x.snippet?.videoId, videoTitle: x.snippet?.videoTitle || "Your video", publishedAt: c?.snippet?.publishedAt };
    });
    res.json({ comments: items });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post("/api/comments/reply", requireAuth, async (req, res) => {
  try {
    const { commentId, text } = req.body || {};
    if (!commentId || !text || String(text).length > 1000) return res.status(400).json({ error: "A comment ID and reply (up to 1000 characters) are required." });
    if (db.prepare("SELECT 1 FROM replied WHERE comment_id=?").get(commentId)) return res.status(409).json({ error: "This comment was already replied to by Rift Studio." });
    const yt = google.youtube({ version: "v3", auth: req.googleAuth });
    await yt.comments.insert({ part: ["snippet"], requestBody: { snippet: { parentId: commentId, textOriginal: String(text) } } });
    db.prepare("INSERT INTO replied(comment_id,replied_at) VALUES(?,?)").run(commentId, Date.now());
    addLog("success", "A comment reply was posted.");
    res.json({ ok: true });
  } catch (e) { addLog("error", "Reply failed: " + e.message); res.status(500).json({ error: e.message }); }
});

app.get("/api/settings", (req, res) => {
  const defaults = { autoReply: false, dryRun: true, pollMinutes: Number(process.env.POLL_MINUTES || 30), rules: [
    { key: "build", match: "build", reply: "Thanks {author}! I'll share more builds soon." },
    { key: "fruit", match: "fruit", reply: "Thanks {author}! What's your favourite fruit?" },
    { key: "trade", match: "trade", reply: "Thanks {author}! Always check current values before trading." },
    { key: "code", match: "code", reply: "Thanks {author}! I'll check the code details." },
    { key: "level", match: "level", reply: "Thanks {author}! Keep grinding!" },
    { key: "default", match: "*", reply: "Thanks for watching, {author}!" }
  ]};
  const saved = getSetting.get("main");
  res.json(saved ? JSON.parse(saved.value) : defaults);
});
app.put("/api/settings", (req, res) => {
  const s = req.body || {};
  s.autoReply = false; // Automated publishing is deliberately never enabled through this starter.
  s.dryRun = true;
  setSetting.run("main", JSON.stringify(s));
  addLog("info", "Settings saved. Replies remain approval-only.");
  res.json({ ok: true, settings: s });
});
app.get("/api/logs", (req, res) => {
  res.json({ logs: db.prepare("SELECT * FROM logs ORDER BY id DESC LIMIT 60").all() });
});

// The scheduled worker is intentionally monitoring-only. It never posts replies automatically.
// Keep the backend process running on an always-on host for scheduled checks.
cron.schedule(`*/${Math.min(59, Math.max(5, Number(process.env.POLL_MINUTES || 30)))} * * * *`, () => {
  addLog("info", "Scheduled monitor heartbeat. Open dashboard to refresh live YouTube metrics.");
});

app.get("*", (req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
app.listen(PORT, () => {
  addLog("info", `Rift Studio server started on port ${PORT}.`);
  console.log(`Rift Studio running at ${process.env.BASE_URL || `http://localhost:${PORT}`}`);
});
