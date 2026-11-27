import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { exec } from "node:child_process";

const TOKEN_DIR = path.join(os.homedir(), ".vk-mail-mcp");
export const TOKEN_FILE = process.env.MAILRU_TOKEN_FILE || path.join(TOKEN_DIR, "tokens.json");

const OAUTH_AUTH_URL = "https://o2.mail.ru/login";
const OAUTH_TOKEN_URL = "https://o2.mail.ru/token";
const OAUTH_USERINFO_URL = "https://o2.mail.ru/userinfo";

export function loadStoredTokens() {
  try {
    if (!fs.existsSync(TOKEN_FILE)) return null;
    return JSON.parse(fs.readFileSync(TOKEN_FILE, "utf8"));
  } catch {
    return null;
  }
}

export function saveStoredTokens(data) {
  fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true, mode: 0o700 });
  fs.writeFileSync(TOKEN_FILE, JSON.stringify(data, null, 2), { mode: 0o600 });
}

export async function refreshAccessToken({ clientId, clientSecret, refreshToken }) {
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });
  const res = await fetch(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const json = await res.json();
  if (!res.ok || !json.access_token) {
    throw new Error(`Mail.ru token refresh failed: ${JSON.stringify(json)}`);
  }
  return {
    accessToken: json.access_token,
    refreshToken: json.refresh_token || refreshToken,
    expiresAt: Date.now() + Number(json.expires_in || 3600) * 1000 - 60_000,
  };
}

export async function fetchUserEmail(accessToken) {
  const url = `${OAUTH_USERINFO_URL}?access_token=${encodeURIComponent(accessToken)}`;
  const res = await fetch(url);
  const json = await res.json();
  if (!res.ok || !json.email) {
    throw new Error(`Mail.ru userinfo failed: ${JSON.stringify(json)}`);
  }
  return {
    email: json.email,
    name: json.name || [json.first_name, json.last_name].filter(Boolean).join(" ") || "",
  };
}

/**
 * Resolves credentials for IMAP/SMTP.
 * Priority:
 *   1. Explicit override (e.g. per-request HTTP headers from SteelRework)
 *   2. Direct env OAuth2 tokens (MAILRU_USER + MAILRU_ACCESS_TOKEN)
 *   3. Stored OAuth2 tokens (~/.vk-mail-mcp/tokens.json) with auto-refresh
 *   4. App Password (IMAP_USER/MAILRU_USER + IMAP_PASS/MAILRU_PASS)
 */
export async function resolveAuth(override = null) {
  if (override?.user && (override.accessToken || override.pass)) {
    return {
      mode: override.accessToken ? "xoauth2" : "password",
      user: override.user,
      accessToken: override.accessToken || null,
      pass: override.pass || null,
      fromName: override.fromName || process.env.MAIL_FROM_NAME || "",
    };
  }

  const clientId = process.env.MAILRU_CLIENT_ID || "";
  const clientSecret = process.env.MAILRU_CLIENT_SECRET || "";

  // Direct env OAuth2
  if (process.env.MAILRU_USER && process.env.MAILRU_ACCESS_TOKEN) {
    return {
      mode: "xoauth2",
      user: process.env.MAILRU_USER,
      accessToken: process.env.MAILRU_ACCESS_TOKEN,
      pass: null,
      fromName: process.env.MAIL_FROM_NAME || "",
    };
  }

  // Stored OAuth2 token file with auto-refresh
  const stored = loadStoredTokens();
  if (stored?.email && stored?.accessToken) {
    const expired = stored.expiresAt && Date.now() >= stored.expiresAt;
    if (expired && stored.refreshToken && (clientId || stored.clientId) && (clientSecret || stored.clientSecret)) {
      const refreshed = await refreshAccessToken({
        clientId: clientId || stored.clientId,
        clientSecret: clientSecret || stored.clientSecret,
        refreshToken: stored.refreshToken,
      });
      const updated = { ...stored, ...refreshed };
      saveStoredTokens(updated);
      return {
        mode: "xoauth2",
        user: updated.email,
        accessToken: updated.accessToken,
        pass: null,
        fromName: process.env.MAIL_FROM_NAME || updated.name || "",
      };
    }
    return {
      mode: "xoauth2",
      user: stored.email,
      accessToken: stored.accessToken,
      pass: null,
      fromName: process.env.MAIL_FROM_NAME || stored.name || "",
    };
  }

  // App Password fallback
  const user = process.env.IMAP_USER || process.env.MAILRU_USER || process.env.MAIL_USER;
  const pass = process.env.IMAP_PASS || process.env.MAILRU_PASS || process.env.MAIL_PASS;
  if (user && pass) {
    return {
      mode: "password",
      user,
      accessToken: null,
      pass,
      fromName: process.env.MAIL_FROM_NAME || "",
    };
  }

  throw new Error(
    "No Mail.ru / VK Mail credentials configured. Run `vk-mail-mcp login` for 1-click OAuth2, " +
      "or set IMAP_USER + IMAP_PASS (App Password from https://account.mail.ru/user/2-step-auth/passwords/)."
  );
}

function openBrowser(url) {
  const cmd =
    process.platform === "darwin"
      ? `open "${url}"`
      : process.platform === "win32"
        ? `start "" "${url}"`
        : `xdg-open "${url}"`;
  exec(cmd, () => {});
}

export async function runOAuthLogin() {
  const clientId = process.env.MAILRU_CLIENT_ID;
  const clientSecret = process.env.MAILRU_CLIENT_SECRET;
  const redirectUri = process.env.MAILRU_REDIRECT_URI || "http://localhost:3847/oauth/callback";

  if (!clientId || !clientSecret) {
    console.error("Error: Set MAILRU_CLIENT_ID and MAILRU_CLIENT_SECRET first (from https://o2.mail.ru/app/).");
    process.exit(1);
  }

  const parsedRedirect = new URL(redirectUri);
  const port = Number(parsedRedirect.port || 3847);
  const state = crypto.randomBytes(16).toString("hex");

  const authUrl = new URL(OAUTH_AUTH_URL);
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", "userinfo mail.imap");
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("state", state);

  await new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url, `http://localhost:${port}`);
        if (reqUrl.pathname !== parsedRedirect.pathname) {
          res.writeHead(404);
          res.end("Not found");
          return;
        }
        const code = reqUrl.searchParams.get("code");
        const gotState = reqUrl.searchParams.get("state");
        const err = reqUrl.searchParams.get("error");
        if (err || !code) {
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
          res.end(`<h2>Auth error: ${err || "missing code"}</h2>`);
          server.close();
          reject(new Error(err || "Missing OAuth code"));
          return;
        }
        if (gotState !== state) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("State mismatch");
          server.close();
          reject(new Error("OAuth state mismatch"));
          return;
        }

        const tokenRes = await fetch(OAUTH_TOKEN_URL, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            client_id: clientId,
            client_secret: clientSecret,
            grant_type: "authorization_code",
            code,
            redirect_uri: redirectUri,
          }),
        });
        const tokenJson = await tokenRes.json();
        if (!tokenRes.ok || !tokenJson.access_token) {
          throw new Error(`Token exchange failed: ${JSON.stringify(tokenJson)}`);
        }

        const profile = await fetchUserEmail(tokenJson.access_token);
        saveStoredTokens({
          email: profile.email,
          name: profile.name,
          clientId,
          clientSecret,
          accessToken: tokenJson.access_token,
          refreshToken: tokenJson.refresh_token || null,
          expiresAt: Date.now() + Number(tokenJson.expires_in || 3600) * 1000 - 60_000,
          savedAt: new Date().toISOString(),
        });

        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          `<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;background:#f7f7f4;color:#26251e;display:grid;place-items:center;height:100vh;margin:0">` +
            `<div style="background:#fff;border:1px solid rgba(38,37,30,.14);border-radius:12px;padding:32px 40px;text-align:center">` +
            `<h2 style="margin:0 0 8px">Почта подключена ✓</h2>` +
            `<p style="margin:0;color:rgba(38,37,30,.65)">${profile.email} готов к работе с vk-mail-mcp. Эту вкладку можно закрыть.</p>` +
            `</div></body>`
        );
        console.log(`✓ Connected ${profile.email} via OAuth2 (XOAUTH2). Saved to ${TOKEN_FILE}`);
        server.close();
        resolve();
      } catch (e) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(`Error: ${e.message}`);
        server.close();
        reject(e);
      }
    });

    server.listen(port, "127.0.0.1", () => {
      console.log(`Opening Mail.ru OAuth2 login in your browser...\nIf it didn't open, visit:\n${authUrl.toString()}\n`);
      openBrowser(authUrl.toString());
    });
  });
}
