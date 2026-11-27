import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import nodemailer from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { z } from "zod";
import { resolveAuth } from "./auth.mjs";

const IMAP_HOST = process.env.IMAP_HOST || "imap.mail.ru";
const IMAP_PORT = Number(process.env.IMAP_PORT || 993);
const SMTP_HOST = process.env.SMTP_HOST || "smtp.mail.ru";
const SMTP_PORT = Number(process.env.SMTP_PORT || 465);

const READ_ONLY = process.env.MAILRU_READ_ONLY === "true";
const DRAFT_ONLY = process.env.MAILRU_DRAFT_ONLY === "true";

function createImapClient(auth) {
  return new ImapFlow({
    host: IMAP_HOST,
    port: IMAP_PORT,
    secure: true,
    auth:
      auth.mode === "xoauth2"
        ? { user: auth.user, accessToken: auth.accessToken }
        : { user: auth.user, pass: auth.pass },
    logger: false,
  });
}

function createSmtpTransport(auth) {
  return nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_PORT === 465,
    auth:
      auth.mode === "xoauth2"
        ? { type: "OAuth2", user: auth.user, accessToken: auth.accessToken }
        : { user: auth.user, pass: auth.pass },
  });
}

async function withImap(authOverride, fn) {
  const auth = await resolveAuth(authOverride);
  const client = createImapClient(auth);
  await client.connect();
  try {
    return await fn(client, auth);
  } finally {
    await client.logout().catch(() => {});
  }
}

async function findSpecialFolder(client, specialUse, fallbackNames = []) {
  const list = await client.list();
  const bySpecial = list.find((f) => f.specialUse === specialUse);
  if (bySpecial) return bySpecial.path;
  for (const name of fallbackNames) {
    const found = list.find(
      (f) => f.path.toLowerCase() === name.toLowerCase() || f.name.toLowerCase() === name.toLowerCase()
    );
    if (found) return found.path;
  }
  return null;
}

function formatAddress(addrList) {
  if (!addrList || !Array.isArray(addrList)) return "";
  return addrList
    .map((a) => (a.name ? `${a.name} <${a.address}>` : a.address))
    .filter(Boolean)
    .join(", ");
}

function normalizeAttachments(filePaths = []) {
  return (filePaths || []).map((p) => {
    const abs = path.resolve(p);
    if (!fs.existsSync(abs)) throw new Error(`Attachment file not found: ${abs}`);
    return { filename: path.basename(abs), path: abs };
  });
}

function buildRawMime(mailOptions) {
  return new Promise((resolve, reject) => {
    const composer = new MailComposer(mailOptions);
    composer.compile().build((err, message) => {
      if (err) reject(err);
      else resolve(message);
    });
  });
}

export function createMailMcpServer(authOverride = null) {
  const server = new McpServer({
    name: "vk-mail-mcp",
    version: "1.0.0",
  });

  // 1. list_folders
  server.tool(
    "list_folders",
    "List all VK Mail / Mail.ru folders with message counts and special-use roles (INBOX, Sent, Drafts, Spam, Trash).",
    {},
    async () => {
      const folders = await withImap(authOverride, async (client) => {
        const list = await client.list({ statusQuery: { messages: true, unseen: true } });
        return list.map((f) => ({
          path: f.path,
          name: f.name,
          specialUse: f.specialUse || null,
          messages: f.status?.messages ?? null,
          unseen: f.status?.unseen ?? null,
        }));
      });
      return { content: [{ type: "text", text: JSON.stringify(folders, null, 2) }] };
    }
  );

  // 2. search_emails
  server.tool(
    "search_emails",
    "Search or list recent emails in a folder. Returns UID, date, from, to, subject, seen/flagged.",
    {
      folder: z.string().default("INBOX").describe("Mailbox path, e.g. INBOX, Отправленные, Черновики"),
      query: z.string().optional().describe("Text to search in body"),
      from: z.string().optional().describe("Filter by sender"),
      to: z.string().optional().describe("Filter by recipient"),
      subject: z.string().optional().describe("Filter by subject"),
      unseenOnly: z.boolean().optional().describe("Only unread messages"),
      since: z.string().optional().describe("Messages since YYYY-MM-DD"),
      limit: z.number().int().min(1).max(100).default(20).describe("Max results (newest first)"),
    },
    async ({ folder, query, from, to, subject, unseenOnly, since, limit }) => {
      const results = await withImap(authOverride, async (client) => {
        const lock = await client.getMailboxLock(folder);
        try {
          const criteria = {};
          if (from) criteria.from = from;
          if (to) criteria.to = to;
          if (subject) criteria.subject = subject;
          if (query) criteria.body = query;
          if (unseenOnly) criteria.seen = false;
          if (since) criteria.since = new Date(since);

          const hasCriteria = Object.keys(criteria).length > 0;
          const msgs = [];
          if (!hasCriteria) {
            const total = client.mailbox.exists;
            if (!total) return [];
            const start = Math.max(1, total - limit + 1);
            for await (const msg of client.fetch(`${start}:${total}`, {
              uid: true,
              envelope: true,
              flags: true,
              internalDate: true,
            })) {
              msgs.push({
                uid: msg.uid,
                date: msg.envelope?.date?.toISOString() || msg.internalDate?.toISOString() || null,
                from: formatAddress(msg.envelope?.from),
                to: formatAddress(msg.envelope?.to),
                subject: msg.envelope?.subject || "(без темы)",
                messageId: msg.envelope?.messageId || null,
                seen: msg.flags?.has("\\Seen") ?? false,
                flagged: msg.flags?.has("\\Flagged") ?? false,
              });
            }
            return msgs.reverse();
          }

          const uids = await client.search(criteria, { uid: true });
          if (!uids || uids.length === 0) return [];
          const slice = uids.slice(-limit);
          for await (const msg of client.fetch(
            slice.join(","),
            { uid: true, envelope: true, flags: true, internalDate: true },
            { uid: true }
          )) {
            msgs.push({
              uid: msg.uid,
              date: msg.envelope?.date?.toISOString() || msg.internalDate?.toISOString() || null,
              from: formatAddress(msg.envelope?.from),
              to: formatAddress(msg.envelope?.to),
              subject: msg.envelope?.subject || "(без темы)",
              messageId: msg.envelope?.messageId || null,
              seen: msg.flags?.has("\\Seen") ?? false,
              flagged: msg.flags?.has("\\Flagged") ?? false,
            });
          }
          return msgs.reverse();
        } finally {
          lock.release();
        }
      });
      return { content: [{ type: "text", text: JSON.stringify(results, null, 2) }] };
    }
  );

  // 3. read_email
  server.tool(
    "read_email",
    "Read full email content, headers, and attachments list by UID.",
    {
      uid: z.number().int().describe("UID of the message"),
      folder: z.string().default("INBOX").describe("Mailbox path"),
      markAsRead: z.boolean().default(false).describe("Mark message as read (\\Seen)"),
      maxChars: z.number().int().min(500).max(100000).default(20000).describe("Max body characters"),
    },
    async ({ uid, folder, markAsRead, maxChars }) => {
      const email = await withImap(authOverride, async (client) => {
        const lock = await client.getMailboxLock(folder);
        try {
          const msg = await client.fetchOne(uid, { uid: true, source: true, flags: true, envelope: true }, { uid: true });
          if (!msg) throw new Error(`Message UID ${uid} not found in ${folder}`);
          if (markAsRead && !READ_ONLY && !msg.flags?.has("\\Seen")) {
            await client.messageFlagsAdd(uid, ["\\Seen"], { uid: true });
          }
          const parsed = await simpleParser(msg.source);
          let text = parsed.text || "";
          if (!text && parsed.html) {
            text = parsed.html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
          }
          const truncated = text.length > maxChars;
          if (truncated) text = text.slice(0, maxChars) + "\n...[truncated]";
          return {
            uid: msg.uid,
            folder,
            messageId: parsed.messageId || null,
            inReplyTo: parsed.inReplyTo || null,
            references: parsed.references || null,
            date: parsed.date?.toISOString() || null,
            from: parsed.from?.text || "",
            to: parsed.to?.text || "",
            cc: parsed.cc?.text || "",
            subject: parsed.subject || "(без темы)",
            seen: markAsRead && !READ_ONLY ? true : msg.flags?.has("\\Seen") ?? false,
            flagged: msg.flags?.has("\\Flagged") ?? false,
            attachments: (parsed.attachments || []).map((a, index) => ({
              index,
              filename: a.filename || `attachment-${index}`,
              contentType: a.contentType,
              size: a.size,
            })),
            body: text,
            truncated,
          };
        } finally {
          lock.release();
        }
      });
      return { content: [{ type: "text", text: JSON.stringify(email, null, 2) }] };
    }
  );

  // 4. download_attachment
  server.tool(
    "download_attachment",
    "Download an attachment from an email by UID and attachment index (or filename) to a local path.",
    {
      uid: z.number().int().describe("UID of the message"),
      folder: z.string().default("INBOX").describe("Mailbox path"),
      attachmentIndex: z.number().int().min(0).optional().describe("0-based attachment index from read_email"),
      filename: z.string().optional().describe("Attachment filename (alternative to attachmentIndex)"),
      saveToPath: z.string().describe("Absolute file path or directory to save the attachment"),
    },
    async ({ uid, folder, attachmentIndex, filename, saveToPath }) => {
      const saved = await withImap(authOverride, async (client) => {
        const lock = await client.getMailboxLock(folder);
        try {
          const msg = await client.fetchOne(uid, { uid: true, source: true }, { uid: true });
          if (!msg) throw new Error(`Message UID ${uid} not found in ${folder}`);
          const parsed = await simpleParser(msg.source);
          const atts = parsed.attachments || [];
          let att = null;
          if (attachmentIndex !== undefined) att = atts[attachmentIndex];
          else if (filename) att = atts.find((a) => a.filename === filename);
          else att = atts[0];
          if (!att) throw new Error("Attachment not found");

          let dest = path.resolve(saveToPath);
          if (fs.existsSync(dest) && fs.statSync(dest).isDirectory()) {
            dest = path.join(dest, att.filename || `attachment-${uid}`);
          }
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, att.content);
          return { savedPath: dest, filename: att.filename, size: att.content.length, contentType: att.contentType };
        } finally {
          lock.release();
        }
      });
      return { content: [{ type: "text", text: JSON.stringify(saved, null, 2) }] };
    }
  );

  // 5. send_email (with attachments!)
  server.tool(
    "send_email",
    "Send an email via VK Mail / Mail.ru SMTP with optional file attachments.",
    {
      to: z.string().describe("Recipient(s), comma-separated"),
      subject: z.string().describe("Email subject"),
      text: z.string().optional().describe("Plain text body"),
      html: z.string().optional().describe("HTML body"),
      cc: z.string().optional().describe("CC recipients"),
      bcc: z.string().optional().describe("BCC recipients"),
      attachments: z.array(z.string()).optional().describe("Array of local file paths to attach"),
    },
    async ({ to, subject, text, html, cc, bcc, attachments }) => {
      if (READ_ONLY || DRAFT_ONLY) {
        throw new Error("Sending disabled by MAILRU_READ_ONLY / MAILRU_DRAFT_ONLY mode. Use create_draft instead.");
      }
      const auth = await resolveAuth(authOverride);
      const transport = createSmtpTransport(auth);
      const from = auth.fromName ? `"${auth.fromName}" <${auth.user}>` : auth.user;
      const mailOptions = {
        from,
        to,
        cc,
        bcc,
        subject,
        text: text || undefined,
        html: html || undefined,
        attachments: normalizeAttachments(attachments),
      };
      const info = await transport.sendMail(mailOptions);
      let savedToSent = false;
      try {
        const raw = await buildRawMime({ ...mailOptions, messageId: info.messageId });
        await withImap(authOverride, async (client) => {
          const sentFolder = await findSpecialFolder(client, "\\Sent", ["Отправленные", "Sent"]);
          if (sentFolder) {
            await client.append(sentFolder, raw, ["\\Seen"]);
            savedToSent = true;
          }
        });
      } catch {
        // Non-fatal: email was already delivered via SMTP
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ ok: true, messageId: info.messageId, accepted: info.accepted, savedToSent, authMode: auth.mode }, null, 2),
          },
        ],
      };
    }
  );

  // 6. reply_email (proper threading + attachments!)
  server.tool(
    "reply_email",
    "Reply directly to an existing email by UID, preserving In-Reply-To / References threading headers.",
    {
      uid: z.number().int().describe("UID of the email to reply to"),
      folder: z.string().default("INBOX").describe("Folder containing the original email"),
      text: z.string().optional().describe("Plain text reply body"),
      html: z.string().optional().describe("HTML reply body"),
      cc: z.string().optional().describe("Optional CC"),
      attachments: z.array(z.string()).optional().describe("Array of local file paths to attach"),
    },
    async ({ uid, folder, text, html, cc, attachments }) => {
      if (READ_ONLY || DRAFT_ONLY) {
        throw new Error("Sending disabled by MAILRU_READ_ONLY / MAILRU_DRAFT_ONLY mode.");
      }
      const orig = await withImap(authOverride, async (client) => {
        const lock = await client.getMailboxLock(folder);
        try {
          const msg = await client.fetchOne(uid, { uid: true, source: true }, { uid: true });
          if (!msg) throw new Error(`Message UID ${uid} not found in ${folder}`);
          const parsed = await simpleParser(msg.source);
          return {
            replyTo: parsed.replyTo?.text || parsed.from?.text || "",
            subject: parsed.subject || "",
            messageId: parsed.messageId || null,
            references: Array.isArray(parsed.references)
              ? parsed.references
              : parsed.references
                ? [parsed.references]
                : [],
          };
        } finally {
          lock.release();
        }
      });

      const auth = await resolveAuth(authOverride);
      const transport = createSmtpTransport(auth);
      const from = auth.fromName ? `"${auth.fromName}" <${auth.user}>` : auth.user;
      const subj = /^re:/i.test(orig.subject) ? orig.subject : `Re: ${orig.subject}`;
      const refs = [...orig.references, orig.messageId].filter(Boolean);

      const mailOptions = {
        from,
        to: orig.replyTo,
        cc,
        subject: subj,
        text: text || undefined,
        html: html || undefined,
        inReplyTo: orig.messageId || undefined,
        references: refs.length ? refs.join(" ") : undefined,
        attachments: normalizeAttachments(attachments),
      };
      const info = await transport.sendMail(mailOptions);
      let savedToSent = false;
      try {
        const raw = await buildRawMime({ ...mailOptions, messageId: info.messageId });
        await withImap(authOverride, async (client) => {
          const sentFolder = await findSpecialFolder(client, "\\Sent", ["Отправленные", "Sent"]);
          if (sentFolder) {
            await client.append(sentFolder, raw, ["\\Seen"]);
            savedToSent = true;
          }
        });
      } catch {
        // Non-fatal
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ ok: true, to: orig.replyTo, subject: subj, messageId: info.messageId, savedToSent }, null, 2),
          },
        ],
      };
    }
  );

  // 7. create_draft
  server.tool(
    "create_draft",
    "Save a draft email in the Drafts folder (supports attachments).",
    {
      to: z.string().optional().describe("Recipient(s)"),
      subject: z.string().default("").describe("Subject"),
      text: z.string().optional().describe("Plain text body"),
      html: z.string().optional().describe("HTML body"),
      cc: z.string().optional().describe("CC"),
      attachments: z.array(z.string()).optional().describe("Local file paths to attach"),
    },
    async ({ to, subject, text, html, cc, attachments }) => {
      if (READ_ONLY) throw new Error("Draft creation disabled by MAILRU_READ_ONLY mode.");
      const res = await withImap(authOverride, async (client, auth) => {
        const draftsFolder = await findSpecialFolder(client, "\\Drafts", ["Черновики", "Drafts"]);
        if (!draftsFolder) throw new Error("Could not find Drafts folder");
        const from = auth.fromName ? `"${auth.fromName}" <${auth.user}>` : auth.user;
        const raw = await buildRawMime({
          from,
          to: to || undefined,
          cc: cc || undefined,
          subject,
          text: text || "",
          html: html || undefined,
          attachments: normalizeAttachments(attachments),
        });
        const appended = await client.append(draftsFolder, raw, ["\\Draft", "\\Seen"]);
        return { ok: true, folder: draftsFolder, uid: appended?.uid ?? null };
      });
      return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
    }
  );

  // 8. update_email_flags
  server.tool(
    "update_email_flags",
    "Mark emails as read/unread or flagged/unflagged.",
    {
      uids: z.array(z.number().int()).min(1).describe("Message UIDs"),
      folder: z.string().default("INBOX").describe("Mailbox path"),
      seen: z.boolean().optional().describe("true = mark read, false = mark unread"),
      flagged: z.boolean().optional().describe("true = star/flag, false = unflag"),
    },
    async ({ uids, folder, seen, flagged }) => {
      if (READ_ONLY) throw new Error("Flag updates disabled by MAILRU_READ_ONLY mode.");
      await withImap(authOverride, async (client) => {
        const lock = await client.getMailboxLock(folder);
        try {
          const seq = uids.join(",");
          if (seen === true) await client.messageFlagsAdd(seq, ["\\Seen"], { uid: true });
          if (seen === false) await client.messageFlagsRemove(seq, ["\\Seen"], { uid: true });
          if (flagged === true) await client.messageFlagsAdd(seq, ["\\Flagged"], { uid: true });
          if (flagged === false) await client.messageFlagsRemove(seq, ["\\Flagged"], { uid: true });
        } finally {
          lock.release();
        }
      });
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, uids, folder, seen, flagged }) }] };
    }
  );

  // 9. move_emails
  server.tool(
    "move_emails",
    "Move one or more emails to another folder (e.g. Корзина, Спам, Архив).",
    {
      uids: z.array(z.number().int()).min(1).describe("Message UIDs"),
      fromFolder: z.string().default("INBOX").describe("Source folder"),
      toFolder: z.string().describe("Destination folder path"),
    },
    async ({ uids, fromFolder, toFolder }) => {
      if (READ_ONLY) throw new Error("Move disabled by MAILRU_READ_ONLY mode.");
      await withImap(authOverride, async (client) => {
        const lock = await client.getMailboxLock(fromFolder);
        try {
          await client.messageMove(uids.join(","), toFolder, { uid: true });
        } finally {
          lock.release();
        }
      });
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, moved: uids.length, fromFolder, toFolder }) }] };
    }
  );

  return server;
}
