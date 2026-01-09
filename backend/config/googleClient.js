import { google } from "googleapis";
import dotenv from "dotenv";
import AppUser from "../models/AppUser.js";
dotenv.config();

const ensureCallbackPath = (base) => {
  const trimmed = base.replace(/\/$/, "");
  return trimmed.endsWith("/auth/callback")
    ? trimmed
    : `${trimmed}/auth/callback`;
};

const safeHostFromUrl = (value) => {
  try {
    return new URL(value).host;
  } catch (err) {
    return null;
  }
};

const isLocalHost = (host) => {
  if (!host) return false;
  const lower = host.toLowerCase();
  return (
    lower.includes("localhost") ||
    lower.startsWith("127.") ||
    lower.startsWith("0.0.0.0")
  );
};

const buildRequestUri = (req) => {
  if (!req) return null;
  const forwardedProto = req.headers["x-forwarded-proto"];
  const forwardedHost = req.headers["x-forwarded-host"];
  const proto =
    (forwardedProto && forwardedProto.split(",")[0].trim()) ||
    req.protocol ||
    "http";
  const host =
    (forwardedHost && forwardedHost.split(",")[0].trim()) ||
    req.get("host") ||
    null;
  if (!host) return null;
  return `${proto}://${host}/auth/callback`;
};

const buildRedirectUri = (req) => {
  const requestUri = buildRequestUri(req);

  const explicitBase = process.env.BACKEND_BASE_URL;
  if (explicitBase) {
    const candidate = ensureCallbackPath(explicitBase);
    const envHost = safeHostFromUrl(candidate);
    const requestHost = safeHostFromUrl(requestUri || "");
    if (
      envHost &&
      requestHost &&
      isLocalHost(envHost) &&
      !isLocalHost(requestHost)
    ) {
      return requestUri;
    }
    return candidate;
  }

  const envRedirect = process.env.REDIRECT_URI;
  if (envRedirect) {
    const envHost = safeHostFromUrl(envRedirect);
    const requestHost = safeHostFromUrl(requestUri || "");
    if (
      envHost &&
      requestHost &&
      isLocalHost(envHost) &&
      !isLocalHost(requestHost)
    ) {
      return requestUri;
    }
    return envRedirect;
  }

  if (requestUri) return requestUri;

  return "http://localhost:5000/auth/callback";
};

export const getRedirectUri = (req) => buildRedirectUri(req);

export const createOAuthClient = (req) =>
  new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    buildRedirectUri(req)
  );

// Create an authenticated OAuth2 client for a stored user account.
// This will attempt to refresh the access token using the stored
// refresh token and persist the refreshed access token/expiry back
// to the AppUser document.
export async function getAuthenticatedClientForUser(targetAccountId, req) {
  if (!req?.user?.id) {
    const e = new Error("Not authenticated");
    e.status = 401;
    throw e;
  }

  const userDoc = await AppUser.findById(req.user.id);
  if (!userDoc) {
    const e = new Error("User not found");
    e.status = 404;
    throw e;
  }

  const acc = (userDoc.connectedAccounts || []).find(
    (a) =>
      String(a.googleId) === String(targetAccountId) ||
      String(a.email) === String(targetAccountId)
  );
  if (!acc) {
    const e = new Error("No connected account found for this user");
    e.status = 400;
    throw e;
  }

  const client = createOAuthClient(req);

  // seed credentials from stored account
  const creds = {};
  if (acc.accessToken) creds.access_token = acc.accessToken;
  if (acc.refreshToken) creds.refresh_token = acc.refreshToken;
  if (acc.expiryDate) creds.expiry_date = new Date(acc.expiryDate).getTime();
  client.setCredentials(creds);

  const needsRefresh =
    !client.credentials ||
    !client.credentials.access_token ||
    (client.credentials.expiry_date &&
      Date.now() > client.credentials.expiry_date - 60000);

  if (needsRefresh) {
    if (!acc.refreshToken) {
      const e = new Error("Authentication error: no refresh token available");
      e.status = 401;
      throw e;
    }
    try {
      // trigger refresh
      await client.getAccessToken();
      const newAccess = client.credentials.access_token;
      const newExpiry = client.credentials.expiry_date;
      if (newAccess) acc.accessToken = newAccess;
      if (newExpiry) acc.expiryDate = new Date(newExpiry);
      try {
        await userDoc.save();
      } catch (saveErr) {
        // non-fatal: warn but continue
        console.warn(
          "Failed to persist refreshed token:",
          saveErr?.message || saveErr
        );
      }
    } catch (refreshErr) {
      const e = new Error(
        "Failed to refresh access token: " +
          (refreshErr?.message || String(refreshErr))
      );
      e.status = 401;
      throw e;
    }
  }

  return { client, userDoc, acc };
}
