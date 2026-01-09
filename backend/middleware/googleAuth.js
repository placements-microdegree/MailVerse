import { getAuthenticatedClientForUser } from "../config/googleClient.js";

// Middleware: attach Google authenticated client for the requested account
// Reads `userId` from `req.query.userId` or `req.body.userId`.
export async function attachGoogleAuth(req, res, next) {
  const target = req.query.userId || req.body?.userId;
  if (!target) return res.status(400).json({ error: "userId is required" });
  try {
    const result = await getAuthenticatedClientForUser(target, req);
    // attach to request for route handlers to use
    req.googleAuth = {
      client: result.client,
      userDoc: result.userDoc,
      account: result.acc,
    };
    return next();
  } catch (e) {
    const status = e?.status || 401;
    return res
      .status(status)
      .json({ error: e?.message || "Authentication error" });
  }
}

export default attachGoogleAuth;
