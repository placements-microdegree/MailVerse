import express from "express";
import { google } from "googleapis";
import dotenv from "dotenv";
dotenv.config();
import { requireAuth } from "../middleware/auth.js";
import attachGoogleAuth from "../middleware/googleAuth.js";

const router = express.Router();

// Heuristic: classify if a message looks recruitment-related
function isRecruiterLike(from = "", subject = "", snippet = "") {
  const text = `${from} ${subject} ${snippet}`.toLowerCase();
  const keywords = [
    "recruiter",
    "talent acquisition",
    "hiring",
    "opportunity",
    "opening",
    "job",
    "career",
    "interview",
  ];
  const domains = [
    "@indeed.com",
    "@linkedin.com",
    "@naukri.com",
    "@monster.com",
    "@glassdoor.com",
    "@ziprecruiter.com",
  ];
  if (keywords.some((k) => text.includes(k))) return true;
  const fromLower = String(from).toLowerCase();
  if (domains.some((d) => fromLower.includes(d))) return true;
  return false;
}

const headerValue = (headers, name) =>
  (headers || []).find((h) => h.name === name)?.value || "";

const isUnread = (labelIds) =>
  Array.isArray(labelIds) ? labelIds.includes("UNREAD") : false;

// GET /gmail/emails?userId=<id>&pageToken=&pageSize=&all=true
router.get("/emails", requireAuth, attachGoogleAuth, async (req, res) => {
  try {
    const includeReplyCounts =
      String(req.query.includeReplyCounts || "false").toLowerCase() === "true";
    const fetchAll = String(req.query.all || "false").toLowerCase() === "true";
    const pageToken = req.query.pageToken || undefined;
    const pageSize =
      Number.parseInt(req.query.pageSize || "0", 10) || undefined;

    const { client } = req.googleAuth;
    const gmail = google.gmail({ version: "v1", auth: client });

    let messages = [];
    let nextPageToken = null;
    let resultSizeEstimate = null;

    // Exclude common unwanted mail: Naukri invites, Hirist promotions, promotions category and spam
    const excludeQ =
      "-(from:@naukri.com OR from:@hirist.com OR category:promotions OR label:spam OR subject:(naukri OR hirist OR promotion OR promo))";

    if (fetchAll) {
      // Full mailbox walk (slow) - keep behavior for compatibility
      let token = null;
      do {
        const listRes = await gmail.users.messages.list({
          userId: "me",
          maxResults: 500,
          pageToken: token,
          q: excludeQ,
        });
        if (listRes.data.messages) messages.push(...listRes.data.messages);
        token = listRes.data.nextPageToken;
      } while (token);
    } else {
      const listReq = { userId: "me", q: excludeQ };
      if (pageSize) listReq.maxResults = pageSize;
      if (pageToken) listReq.pageToken = pageToken;
      const listRes = await gmail.users.messages.list(listReq);
      messages = listRes.data.messages || [];
      nextPageToken = listRes.data.nextPageToken || null;
      resultSizeEstimate = listRes.data.resultSizeEstimate || null;
    }

    // Fetch message metadata in chunks to avoid huge Promise.all
    const chunkSize = Number.parseInt(process.env.GMAIL_CHUNK_SIZE || "20", 10);
    const pauseMs = Number.parseInt(process.env.GMAIL_PAUSE_MS || "500", 10);
    const maxRetries = Number.parseInt(
      process.env.GMAIL_MAX_RETRIES || "5",
      10
    );

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    async function fetchMessageWithRetries(msgId) {
      let attempt = 0;
      let delay = 500;
      while (attempt <= maxRetries) {
        try {
          const msgData = await gmail.users.messages.get({
            userId: "me",
            id: msgId,
            format: "metadata",
            metadataHeaders: ["From", "To", "Cc", "Subject", "Date"],
          });

          const headers = msgData.data.payload?.headers || [];
          const from = headerValue(headers, "From");
          const to = headerValue(headers, "To");
          const cc = headerValue(headers, "Cc");
          const subject = headerValue(headers, "Subject");
          const date = headerValue(headers, "Date");
          const snippet = msgData.data.snippet || "";
          const recruiter = isRecruiterLike(from, subject, snippet);

          let replyCountRecruiter;
          if (includeReplyCounts && msgData.data.threadId) {
            try {
              const thread = await gmail.users.threads.get({
                userId: "me",
                id: msgData.data.threadId,
              });
              const msgs = thread.data.messages || [];
              replyCountRecruiter = msgs.reduce((acc, m) => {
                const hs = m.payload?.headers || [];
                const f = headerValue(hs, "From");
                const s = headerValue(hs, "Subject");
                const sn = m.snippet || "";
                return acc + (isRecruiterLike(f, s, sn) ? 1 : 0);
              }, 0);
            } catch {
              replyCountRecruiter = 0;
            }
          }

          return {
            id: msgId,
            threadId: msgData.data.threadId,
            from,
            to,
            cc,
            subject,
            date,
            snippet,
            isRecruiter: recruiter,
            unread: isUnread(msgData.data.labelIds),
            replyCountRecruiter,
          };
        } catch (e) {
          attempt += 1;
          const status = e?.code || e?.response?.status;
          const msg = (e?.message || String(e)).toLowerCase();
          const isRateLimit =
            status === 429 ||
            msg.includes("quota") ||
            msg.includes("rate limit");
          if (attempt > maxRetries || !isRateLimit) {
            console.warn(`Failed to fetch message ${msgId}:`, e?.message || e);
            return null;
          }
          const jitter = Math.floor(Math.random() * 300);
          await sleep(delay + jitter);
          delay = Math.min(delay * 2, 30000);
        }
      }
      return null;
    }

    const emailList = [];
    for (let i = 0; i < messages.length; i += chunkSize) {
      const chunk = messages.slice(i, i + chunkSize);
      const results = await Promise.all(
        chunk.map((m) => fetchMessageWithRetries(m.id))
      );
      for (const r of results) if (r) emailList.push(r);
      if (i + chunkSize < messages.length) await sleep(pauseMs);
    }

    return res.json({
      total: resultSizeEstimate ?? messages.length,
      emails: emailList,
      nextPageToken,
    });
  } catch (err) {
    console.error("/gmail/emails error:", err?.message || err);
    const msg = err?.message || "Unknown error";
    if (
      msg.toLowerCase().includes("invalid") ||
      msg.toLowerCase().includes("expected oauth") ||
      err?.code === 401 ||
      err?.response?.status === 401
    ) {
      return res
        .status(401)
        .json({ error: "Authentication error", details: msg });
    }
    return res
      .status(500)
      .json({ error: "Failed to fetch emails", details: msg });
  }
});

// GET single message body: /gmail/message?id=...
router.get("/message", requireAuth, attachGoogleAuth, async (req, res) => {
  try {
    const id = req.query.id;
    if (!id) return res.status(400).json({ error: "message id required" });

    const { client } = req.googleAuth;
    const gmail = google.gmail({ version: "v1", auth: client });

    const msgData = await gmail.users.messages.get({
      userId: "me",
      id,
      format: "full",
    });
    const headers = msgData.data.payload?.headers || [];

    function extractBody(payload) {
      if (!payload) return "";
      if (payload?.body?.data) return payload.body.data;
      if (payload.parts && Array.isArray(payload.parts)) {
        for (const p of payload.parts) {
          if (p.mimeType === "text/html" && p.body?.data) return p.body.data;
        }
        for (const p of payload.parts) {
          if (p.mimeType === "text/plain" && p.body?.data) return p.body.data;
        }
        for (const p of payload.parts) {
          if (p.parts) {
            const nested = extractBody(p);
            if (nested) return nested;
          }
        }
      }
      return "";
    }

    const rawBody = extractBody(msgData.data.payload);
    let body = "";
    if (rawBody) {
      try {
        const b64 = rawBody.replaceAll("-", "+").replaceAll("_", "/");
        body = Buffer.from(b64, "base64").toString("utf8");
      } catch {
        body = rawBody;
      }
    }

    const result = {
      id,
      from: headerValue(headers, "From"),
      to: headerValue(headers, "To"),
      cc: headerValue(headers, "Cc"),
      subject: headerValue(headers, "Subject"),
      date: headerValue(headers, "Date"),
      snippet: msgData.data.snippet || "",
      body,
      unread: isUnread(msgData.data.labelIds),
    };

    return res.json(result);
  } catch (err) {
    console.error("/gmail/message error:", err?.message || err);
    const msg = err?.message || "Unknown error";
    if (
      msg.toLowerCase().includes("not found") ||
      err?.code === 404 ||
      err?.response?.status === 404
    ) {
      return res.status(404).json({ error: "Message not found", details: msg });
    }
    if (
      msg.toLowerCase().includes("invalid") ||
      msg.toLowerCase().includes("expected oauth") ||
      err?.code === 401 ||
      err?.response?.status === 401
    ) {
      return res
        .status(401)
        .json({ error: "Authentication error", details: msg });
    }
    return res
      .status(500)
      .json({ error: "Failed to fetch message", details: msg });
  }
});

// POST /gmail/mark-read?id=... (or body.id)
router.post("/mark-read", requireAuth, attachGoogleAuth, async (req, res) => {
  try {
    const id = req.query.id || req.body?.id;
    if (!id) return res.status(400).json({ error: "message id required" });

    const { client } = req.googleAuth;
    const gmail = google.gmail({ version: "v1", auth: client });
    await gmail.users.messages.modify({
      userId: "me",
      id,
      requestBody: { removeLabelIds: ["UNREAD"] },
    });
    return res.json({ success: true, id });
  } catch (err) {
    const msg =
      err?.message || err?.response?.data?.error?.message || "Unknown error";
    const msgLower = String(msg).toLowerCase();
    const status = err?.code || err?.response?.status;
    const reason = err?.response?.data?.error?.errors?.[0]?.reason;
    const isInsufficientScopes =
      status === 403 &&
      (msgLower.includes("insufficient") ||
        msgLower.includes("authentication scopes") ||
        reason === "insufficientPermissions");

    // This happens when the connected Google account was authorized with gmail.readonly.
    // Treat as an expected state and avoid spamming backend logs.
    if (isInsufficientScopes) {
      const hintEmail = req.googleAuth?.account?.email || "";
      const reauthUrl = `${
        process.env.BACKEND_BASE_URL || ""
      }/auth/google?force=true&login_hint=${encodeURIComponent(hintEmail)}`;
      return res.status(403).json({
        error: "insufficient_scopes",
        details: msg,
        reauthUrl,
      });
    }

    console.error("/gmail/mark-read error:", msg);
    if (
      msg.toLowerCase().includes("invalid") ||
      msg.toLowerCase().includes("expected oauth") ||
      err?.code === 401 ||
      err?.response?.status === 401
    ) {
      return res
        .status(401)
        .json({ error: "Authentication error", details: msg });
    }
    return res.status(500).json({ error: "Failed to mark read", details: msg });
  }
});

export default router;
