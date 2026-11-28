
const COOKIE = "rift.sid";
const SESSION_DAYS = 7;

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      const path = url.pathname;
      const method = request.method;

      if (path === "/auth/google" && method === "GET") {
        return startOAuth(request, env);
      }

      if (path === "/auth/google/callback" && method === "GET") {
        return finishOAuth(request, env);
      }

      if (path === "/api/status") {
        const session = await getSession(request, env);
        return json({
          connected: !!session,
          oauthConfigured: !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_REDIRECT_URI),
          demoAvailable: true,
          timezone: "Asia/Kolkata"
        });
      }

      if (path === "/api/logout" && method === "POST") {
        const id = getCookie(request, COOKIE);
        if (id) await env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(id).run();
        return json({ ok: true }, 200, {
          "Set-Cookie": `${COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`
        });
      }

      if (path === "/api/dashboard") {
        const session = await requireSession(request, env);
        if (session.error) return session.error;

        const channelData = await youtube(
          env, session.tokens,
          "channels",
          { part: "snippet,statistics,contentDetails", mine: "true" }
        );

        const channel = channelData.items?.[0];
        if (!channel) return json({ error: "No YouTube channel found." }, 404);

        const playlistId = channel.contentDetails.relatedPlaylists.uploads;

        const uploads = await youtube(
          env, session.tokens,
          "playlistItems",
          { part: "snippet,contentDetails", playlistId, maxResults: "50" }
        );

        const ids = (uploads.items || [])
          .map(v => v.contentDetails.videoId)
          .filter(Boolean);

        let videos = [];
        if (ids.length) {
          const details = await youtube(
            env, session.tokens,
            "videos",
            { part: "snippet,statistics,contentDetails", id: ids.join(",") }
          );

          videos = (details.items || []).map(v => ({
            id: v.id,
            title: v.snippet.title,
            thumbnail: v.snippet.thumbnails?.medium?.url || "",
            publishedAt: v.snippet.publishedAt,
            views: Number(v.statistics.viewCount || 0),
            likes: Number(v.statistics.likeCount || 0),
            comments: Number(v.statistics.commentCount || 0),
            duration: v.contentDetails.duration || ""
          }));
        }

        const end = new Date(Date.now() - 2 * 86400000);
        const start = new Date(end.getTime() - 27 * 86400000);
        const date = d => d.toISOString().slice(0, 10);

        let analytics = [];
        try {
          const report = await youtubeAnalytics(
            env, session.tokens,
            {
              ids: "channel==MINE",
              startDate: date(start),
              endDate: date(end),
              metrics: "views,likes,comments,estimatedMinutesWatched,subscribersGained",
              dimensions: "day",
              sort: "day"
            }
          );
          analytics = (report.rows || []).map(r => ({
            date: r[0],
            views: r[1],
            likes: r[2],
            comments: r[3],
            watchTime: r[4],
            subscribers: r[5]
          }));
        } catch {}

        return json({
          channel: {
            title: channel.snippet.title,
            handle: channel.snippet.customUrl || "",
            avatar: channel.snippet.thumbnails?.default?.url || "",
            subscribers: Number(channel.statistics.subscriberCount || 0),
            views: Number(channel.statistics.viewCount || 0),
            videoCount: Number(channel.statistics.videoCount || 0)
          },
          videos,
          analytics,
          updatedAt: new Date().toISOString()
        });
      }

      if (path === "/api/comments") {
        const session = await requireSession(request, env);
        if (session.error) return session.error;

        const channelData = await youtube(
          env, session.tokens, "channels",
          { part: "id", mine: "true" }
        );
        const channelId = channelData.items?.[0]?.id;
        if (!channelId) return json({ comments: [] });

        const data = await youtube(
          env, session.tokens, "commentThreads",
          {
            part: "snippet",
            allThreadsRelatedToChannelId: channelId,
            maxResults: "50",
            order: "time"
          }
        );

        const comments = (data.items || []).map(item => {
          const c = item.snippet.topLevelComment;
          return {
            id: c.id,
            author: c.snippet.authorDisplayName,
            authorId: c.snippet.authorChannelId?.value || "",
            text: c.snippet.textDisplay,
            videoId: item.snippet.videoId || "",
            videoTitle: "",
            publishedAt: c.snippet.publishedAt
          };
        });

        return json({ comments });
      }

      if (path === "/api/comments/reply" && method === "POST") {
        const session = await requireSession(request, env);
        if (session.error) return session.error;

        const body = await request.json();
        const commentId = String(body.commentId || "");
        const text = String(body.text || "").trim();

        if (!commentId || !text || text.length > 1000) {
          return json({ error: "Enter a valid comment and reply." }, 400);
        }

        const existing = await env.DB.prepare(
          "SELECT comment_id FROM replied WHERE comment_id = ?"
        ).bind(commentId).first();

        if (existing) return json({ error: "This comment has already been replied to." }, 409);

        await youtube(env, session.tokens, "comments", {}, {
          method: "POST",
          body: JSON.stringify({
            snippet: {
              parentId: commentId,
              textOriginal: text
            }
          })
        });

        await env.DB.prepare(
          "INSERT INTO replied (comment_id, author_id, video_id, replied_at) VALUES (?, ?, ?, ?)"
        ).bind(commentId, "", "", Date.now()).run();

        await log(env, "success", "A comment reply was posted.");
        return json({ ok: true });
      }

      if (path === "/api/settings" && method === "GET") {
        const rows = await env.DB.prepare("SELECT key, value FROM settings").all();
        const settings = {
          autoReply: false,
          dryRun: true,
          pollMinutes: 15
        };

        for (const row of rows.results || []) {
          try { settings[row.key] = JSON.parse(row.value); } catch {}
        }
        settings.autoReply = false;
        settings.dryRun = true;
        return json(settings);
      }

      if (path === "/api/settings" && method === "PUT") {
        const body = await request.json();
        body.autoReply = false;
        body.dryRun = true;

        for (const [key, value] of Object.entries(body)) {
          await env.DB.prepare(
            "INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)"
          ).bind(key, JSON.stringify(value)).run();
        }
        return json({ ok: true, autoReply: false, dryRun: true });
      }

      if (path === "/api/logs") {
        const result = await env.DB.prepare(
          "SELECT id, at, level, message FROM logs ORDER BY id DESC LIMIT 60"
        ).all();
        return json({ logs: result.results || [] });
      }

      return env.ASSETS.fetch(request);
    } catch (error) {
      console.error(error);
      return json({ error: error.message || "Server error" }, 500);
    }
  }
};

async function startOAuth(request, env) {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_REDIRECT_URI) {
    return json({ error: "Google OAuth settings are missing." }, 500);
  }

  const state = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO oauth_states (state, expires_at) VALUES (?, ?)"
  ).bind(state, Date.now() + 10 * 60 * 1000).run();

  const auth = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  auth.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: env.GOOGLE_REDIRECT_URI,
    response_type: "code",
    scope: [
      "https://www.googleapis.com/auth/youtube.readonly",
      "https://www.googleapis.com/auth/yt-analytics.readonly",
      "https://www.googleapis.com/auth/youtube.force-ssl"
    ].join(" "),
    access_type: "offline",
    prompt: "consent",
    state
  }).toString();

  return Response.redirect(auth.toString(), 302);
}

async function finishOAuth(request, env) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");

  if (!code || !state) return json({ error: "Missing Google authorization details." }, 400);

  const saved = await env.DB.prepare(
    "SELECT state FROM oauth_states WHERE state = ? AND expires_at > ?"
  ).bind(state, Date.now()).first();

  if (!saved) return json({ error: "Invalid or expired sign-in request. Try again." }, 400);

  await env.DB.prepare("DELETE FROM oauth_states WHERE state = ?").bind(state).run();

  const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: env.GOOGLE_REDIRECT_URI,
      grant_type: "authorization_code"
    })
  });

  const tokens = await tokenResponse.json();
  if (!tokenResponse.ok) return json({ error: tokens.error_description || "Google sign-in failed." }, 400);

  const id = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO sessions (id, tokens, expires_at) VALUES (?, ?, ?)"
  ).bind(id, JSON.stringify(tokens), Date.now() + SESSION_DAYS * 86400000).run();

  return new Response(null, {
  status: 302,
  headers: {
    "Location": new URL("/", request.url).toString(),
    "Set-Cookie": cookie(id)
  }
});
  });
}

async function getSession(request, env) {
  const id = getCookie(request, COOKIE);
  if (!id) return null;

  const row = await env.DB.prepare(
    "SELECT tokens, expires_at FROM sessions WHERE id = ?"
  ).bind(id).first();

  if (!row || row.expires_at < Date.now()) {
    await env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(id).run();
    return null;
  }

  let tokens = JSON.parse(row.tokens);

  if (tokens.expiry_date && tokens.expiry_date < Date.now() + 60000) {
    const refreshed = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        refresh_token: tokens.refresh_token || "",
        grant_type: "refresh_token"
      })
    });

    const newTokens = await refreshed.json();
    if (!refreshed.ok) return null;

    tokens = { ...tokens, ...newTokens };
    await env.DB.prepare("UPDATE sessions SET tokens = ? WHERE id = ?")
      .bind(JSON.stringify(tokens), id).run();
  }

  return { id, tokens };
}

async function requireSession(request, env) {
  const session = await getSession(request, env);
  if (!session) return { error: json({ error: "Please connect your YouTube account." }, 401) };
  return session;
}

async function youtube(env, tokens, endpoint, params = {}, options = {}) {
  const url = new URL(`https://youtube.googleapis.com/youtube/v3/${endpoint}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);

  const response = await fetch(url, {
    method: options.method || "GET",
    headers: {
      Authorization: `Bearer ${tokens.access_token}`,
      "Content-Type": "application/json"
    },
    body: options.body
  });

  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || "YouTube API request failed.");
  return data;
}

async function youtubeAnalytics(env, tokens, params) {
  const url = new URL("https://youtubeanalytics.googleapis.com/v2/reports");
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);

  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${tokens.access_token}` }
  });

  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || "YouTube Analytics request failed.");
  return data;
}

async function log(env, level, message) {
  await env.DB.prepare(
    "INSERT INTO logs (at, level, message) VALUES (?, ?, ?)"
  ).bind(Date.now(), level, message).run();
}

function getCookie(request, name) {
  const cookies = request.headers.get("Cookie") || "";
  const item = cookies.split(";").map(v => v.trim()).find(v => v.startsWith(name + "="));
  return item ? item.slice(name.length + 1) : null;
}

function cookie(id) {
  return `${COOKIE}=${id}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}`;
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...headers
    }
  });
            }
