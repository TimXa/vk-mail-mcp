#!/usr/bin/env node
import http from "node:http";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { runOAuthLogin } from "./auth.mjs";
import { createMailMcpServer } from "./mail.mjs";

const args = process.argv.slice(2);

if (args.includes("login")) {
  await runOAuthLogin();
  process.exit(0);
}

if (args.includes("--http")) {
  const port = Number(process.env.MCP_HTTP_PORT || 3848);
  const bearerSecret = process.env.MCP_HTTP_TOKEN || "";

  const httpServer = http.createServer(async (req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, service: "vk-mail-mcp" }));
      return;
    }

    if (bearerSecret) {
      const authHeader = req.headers["authorization"] || "";
      if (authHeader !== `Bearer ${bearerSecret}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
    }

    if (req.url !== "/mcp") {
      res.writeHead(404);
      res.end("Not found");
      return;
    }

    // Per-user credentials from SteelRework backend headers (XOAUTH2 or App Password)
    const headerUser = req.headers["x-mailru-user"];
    const headerAccessToken = req.headers["x-mailru-access-token"];
    const headerPass = req.headers["x-mailru-pass"];
    const headerFromName = req.headers["x-mailru-from-name"];
    const authOverride =
      headerUser && (headerAccessToken || headerPass)
        ? {
            user: String(headerUser),
            accessToken: headerAccessToken ? String(headerAccessToken) : null,
            pass: headerPass ? String(headerPass) : null,
            fromName: headerFromName ? String(headerFromName) : "",
          }
        : null;

    const server = createMailMcpServer(authOverride);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  });

  httpServer.listen(port, "0.0.0.0", () => {
    console.log(`vk-mail-mcp Streamable HTTP listening on http://0.0.0.0:${port}/mcp`);
  });
} else {
  const server = createMailMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
