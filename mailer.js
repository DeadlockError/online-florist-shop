const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const tls = require("node:tls");
const crypto = require("node:crypto");

const startupEnvKeys = new Set(
  Object.entries(process.env)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k]) => k)
);
let activeEnvPath = process.env.OFSS_ENV_FILE || path.join(__dirname, ".env");
let lastEnvMtimeMs = -1;
const loadedFromFileKeys = new Set();

function extractEmailAddress(headerOrEmail) {
  const match = String(headerOrEmail || "").match(/<([^>]+)>/);
  return (match ? match[1] : String(headerOrEmail || "")).trim();
}

function extractSenderName(header, fallback = "FloraCraft") {
  const str = String(header || "").trim();
  const match = str.match(/^"?([^"<]+?)"?\s*<[^>]+>$/);
  return (match ? match[1].trim() : "") || fallback;
}

/**
 * Loads key=value pairs from a local .env file into process.env
 * without overwriting environment variables already set at process startup.
 */
function loadEnvFile(envPath = activeEnvPath) {
  activeEnvPath = envPath;
  if (!fs.existsSync(envPath)) return;

  const stat = fs.statSync(envPath);
  const content = fs.readFileSync(envPath, "utf8");

  for (const oldKey of loadedFromFileKeys) {
    if (!startupEnvKeys.has(oldKey)) {
      delete process.env[oldKey];
    }
  }
  loadedFromFileKeys.clear();

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    if (!startupEnvKeys.has(key)) {
      process.env[key] = val;
      loadedFromFileKeys.add(key);
    }
  }

  lastEnvMtimeMs = stat.mtimeMs;
}

function syncEnvIfModified() {
  if (!activeEnvPath || !fs.existsSync(activeEnvPath)) return;
  const mtimeMs = fs.statSync(activeEnvPath).mtimeMs;
  if (mtimeMs !== lastEnvMtimeMs) {
    loadEnvFile(activeEnvPath);
  }
}

function getEmailConfig() {
  syncEnvIfModified();

  const mode = String(process.env.EMAIL_MODE || "auto").trim().toLowerCase();

  // Brevo HTTP API (v3)
  const brevoApiKey = String(process.env.BREVO_API_KEY || "").trim();
  const brevoApiUrl = String(process.env.BREVO_API_URL || "https://api.brevo.com/v3/smtp/email").trim();
  const rawSender = String(
    process.env.BREVO_SENDER_EMAIL || process.env.SMTP_FROM || process.env.SMTP_USER || ""
  ).trim();
  const brevoSenderEmail = extractEmailAddress(rawSender);
  const brevoSenderName = String(
    process.env.BREVO_SENDER_NAME || extractSenderName(rawSender, "FloraCraft")
  ).trim();

  // Optional SMTP fallback
  const host = String(process.env.SMTP_HOST || "").trim();
  const port = Number(process.env.SMTP_PORT || 587);
  const secureEnv = String(process.env.SMTP_SECURE || "").trim().toLowerCase();
  const secure =
    secureEnv === "true" || secureEnv === "1"
      ? true
      : secureEnv === "false" || secureEnv === "0"
      ? false
      : port === 465;
  const user = String(process.env.SMTP_USER || "").trim();
  const pass = String(process.env.SMTP_PASS || "").trim();
  const from = String(process.env.SMTP_FROM || (user ? `FloraCraft <${user}>` : "")).trim();
  const rejectUnauthorized = String(process.env.SMTP_TLS_REJECT_UNAUTHORIZED || "true").trim().toLowerCase() !== "false";
  const allowInsecure = String(process.env.SMTP_ALLOW_INSECURE || "false").trim().toLowerCase() === "true";

  return {
    mode,
    brevoApiKey,
    brevoApiUrl,
    brevoSenderEmail,
    brevoSenderName,
    host,
    port,
    secure,
    user,
    pass,
    from,
    rejectUnauthorized,
    allowInsecure,
  };
}

function isBrevoConfigured(cfg = getEmailConfig()) {
  return Boolean(cfg.brevoApiKey && cfg.brevoSenderEmail);
}

function isSmtpConfigured(cfg = getEmailConfig()) {
  if (!cfg.host || !Number.isFinite(cfg.port) || cfg.port <= 0) return false;
  if ((cfg.user && !cfg.pass) || (!cfg.user && cfg.pass)) return false;
  if (!cfg.from) return false;
  return true;
}

function isEmailConfigured(cfg = getEmailConfig()) {
  if (cfg.mode === "console") return true;
  if (cfg.mode === "brevo") return isBrevoConfigured(cfg);
  if (cfg.mode === "smtp") return isSmtpConfigured(cfg);
  return isBrevoConfigured(cfg) || isSmtpConfigured(cfg);
}

function escapeHtml(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function wrapBase64(str) {
  const b64 = Buffer.from(str, "utf8").toString("base64");
  return b64.replace(/.{1,76}/g, "$&\r\n").replace(/\r\n$/, "");
}

function buildMimeMessage({ from, to, subject, text, html }) {
  const boundary = `----=_OFSS_${crypto.randomBytes(12).toString("hex")}`;
  const fromAddr = extractEmailAddress(from);
  const domain = (fromAddr.split("@")[1] || "florashop.local").replace(/[^a-zA-Z0-9.-]/g, "");
  const encodedSubject = /[^\x20-\x7E]/.test(subject)
    ? `=?UTF-8?B?${Buffer.from(subject, "utf8").toString("base64")}?=`
    : subject;

  const headers = [
    `From: ${from}`,
    `To: <${to}>`,
    `Subject: ${encodedSubject}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    `MIME-Version: 1.0`,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];

  const bodyParts = [
    `--${boundary}`,
    `Content-Type: text/plain; charset=utf-8`,
    `Content-Transfer-Encoding: base64`,
    ``,
    wrapBase64(text),
    `--${boundary}`,
    `Content-Type: text/html; charset=utf-8`,
    `Content-Transfer-Encoding: base64`,
    ``,
    wrapBase64(html),
    `--${boundary}--`,
  ];

  return `${headers.join("\r\n")}\r\n\r\n${bodyParts.join("\r\n")}`;
}

async function sendBrevoMail({ to, toName, subject, text, html }, cfg = getEmailConfig()) {
  if (!cfg.brevoApiKey) {
    throw new Error("BREVO_API_KEY is not configured in .env.");
  }
  if (!cfg.brevoSenderEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cfg.brevoSenderEmail)) {
    throw new Error("BREVO_SENDER_EMAIL is missing or invalid in .env. Use a verified Brevo sender email.");
  }

  const endpoint = cfg.brevoApiUrl || "https://api.brevo.com/v3/smtp/email";
  const recipient = { email: to };
  if (toName && String(toName).trim()) {
    recipient.name = String(toName).trim();
  }

  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "api-key": cfg.brevoApiKey,
    },
    body: JSON.stringify({
      sender: {
        name: cfg.brevoSenderName || "FloraCraft",
        email: cfg.brevoSenderEmail,
      },
      to: [recipient],
      subject,
      htmlContent: html,
      textContent: text,
    }),
    signal: AbortSignal.timeout(15000),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = data?.message || data?.code || res.statusText || `HTTP ${res.status}`;
    throw new Error(`Brevo email error (${res.status}): ${detail}`);
  }
  return { delivered: true, transport: "brevo", messageId: data?.messageId || null };
}

class SmtpChannel {
  constructor(socket) {
    this.socket = socket;
    this.buffer = "";
    this.pendingLines = [];
    this.waiter = null;
    this.closedErr = null;
    this._bind(socket);
  }

  _bind(sock) {
    this.socket = sock;
    this.onData = (chunk) => {
      this.buffer += chunk.toString("utf8");
      while (true) {
        const idx = this.buffer.indexOf("\n");
        if (idx === -1) break;
        const line = this.buffer.slice(0, idx).replace(/\r$/, "");
        this.buffer = this.buffer.slice(idx + 1);
        this.pendingLines.push(line);
      }
      this._flushWaiter();
    };
    this.onError = (err) => {
      this.closedErr = err || new Error("SMTP connection error.");
      this._flushWaiter();
    };
    this.onClose = () => {
      if (!this.closedErr) {
        this.closedErr = new Error("SMTP connection closed unexpectedly.");
      }
      this._flushWaiter();
    };
    this.onTimeout = () => {
      this.closedErr = new Error("SMTP connection timed out.");
      sock.destroy(this.closedErr);
      this._flushWaiter();
    };

    sock.setTimeout(15000);
    sock.on("data", this.onData);
    sock.on("error", this.onError);
    sock.on("close", this.onClose);
    sock.on("timeout", this.onTimeout);
  }

  rebind(newSocket) {
    if (this.socket) {
      this.socket.off("data", this.onData);
      this.socket.off("error", this.onError);
      this.socket.off("close", this.onClose);
      this.socket.off("timeout", this.onTimeout);
    }
    this.buffer = "";
    this.pendingLines = [];
    this.closedErr = null;
    this._bind(newSocket);
  }

  _flushWaiter() {
    if (!this.waiter) return;
    if (this.closedErr) {
      const { reject } = this.waiter;
      this.waiter = null;
      reject(this.closedErr);
      return;
    }

    const endIdx = this.pendingLines.findIndex((l) => /^\d{3}(?: |$)/.test(l));
    if (endIdx !== -1) {
      const replyLines = this.pendingLines.splice(0, endIdx + 1);
      const code = Number(replyLines[replyLines.length - 1].slice(0, 3));
      const { resolve } = this.waiter;
      this.waiter = null;
      resolve({ code, lines: replyLines, text: replyLines.join("\n") });
    }
  }

  readReply() {
    return new Promise((resolve, reject) => {
      if (this.waiter) {
        return reject(new Error("Concurrent SMTP read not supported."));
      }
      this.waiter = { resolve, reject };
      this._flushWaiter();
    });
  }

  async command(cmd, expectedCodes) {
    if (cmd !== null) {
      this.socket.write(`${cmd}\r\n`);
    }
    const reply = await this.readReply();
    const allowed = Array.isArray(expectedCodes) ? expectedCodes : [expectedCodes];
    if (!allowed.includes(reply.code)) {
      throw new Error(`SMTP error (${reply.code}): ${reply.text}`);
    }
    return reply;
  }

  destroy() {
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy();
    }
  }
}

async function sendSmtpMail({ to, subject, text, html }, cfg = getEmailConfig()) {
  if (!cfg.host) {
    throw new Error("SMTP_HOST is not configured.");
  }

  const fromAddr = extractEmailAddress(cfg.from);
  const ehloHost = (fromAddr.split("@")[1] || "localhost").replace(/[^a-zA-Z0-9.-]/g, "") || "localhost";

  let isTls = cfg.secure;
  const initialSocket = await new Promise((resolve, reject) => {
    const onConnect = () => {
      sock.off("error", onInitErr);
      resolve(sock);
    };
    const onInitErr = (err) => reject(err);
    const sock = cfg.secure
      ? tls.connect({ host: cfg.host, port: cfg.port, servername: cfg.host, rejectUnauthorized: cfg.rejectUnauthorized }, onConnect)
      : net.connect({ host: cfg.host, port: cfg.port }, onConnect);
    sock.once("error", onInitErr);
  });

  const channel = new SmtpChannel(initialSocket);

  try {
    await channel.command(null, 220);
    let ehloReply = await channel.command(`EHLO ${ehloHost}`, 250);

    const hasStartTls = ehloReply.lines.some((l) => /\bSTARTTLS\b/i.test(l));
    if (!isTls && hasStartTls) {
      await channel.command("STARTTLS", 220);
      const upgraded = await new Promise((resolve, reject) => {
        const tlsSock = tls.connect(
          {
            socket: channel.socket,
            servername: cfg.host,
            rejectUnauthorized: cfg.rejectUnauthorized,
          },
          () => {
            tlsSock.off("error", onUpgradeErr);
            resolve(tlsSock);
          }
        );
        const onUpgradeErr = (err) => reject(err);
        tlsSock.once("error", onUpgradeErr);
      });
      isTls = true;
      channel.rebind(upgraded);
      ehloReply = await channel.command(`EHLO ${ehloHost}`, 250);
    }

    if (cfg.user && cfg.pass) {
      if (!isTls && !cfg.allowInsecure) {
        throw new Error("SMTP server does not support TLS/STARTTLS; refusing to send credentials insecurely.");
      }
      const authLine = ehloReply.lines.find((l) => /^\d{3}[ -]AUTH\b/i.test(l)) || "";
      if (/\bPLAIN\b/i.test(authLine)) {
        const token = Buffer.from(`\0${cfg.user}\0${cfg.pass}`, "utf8").toString("base64");
        await channel.command(`AUTH PLAIN ${token}`, 235);
      } else {
        await channel.command("AUTH LOGIN", 334);
        await channel.command(Buffer.from(cfg.user, "utf8").toString("base64"), 334);
        await channel.command(Buffer.from(cfg.pass, "utf8").toString("base64"), 235);
      }
    }

    await channel.command(`MAIL FROM:<${fromAddr}>`, 250);
    await channel.command(`RCPT TO:<${to}>`, [250, 251]);
    await channel.command("DATA", 354);

    const mime = buildMimeMessage({ from: cfg.from, to, subject, text, html });
    const dotStuffed = mime.replace(/^\./gm, "..");
    channel.socket.write(`${dotStuffed}\r\n.\r\n`);
    const dataReply = await channel.readReply();
    if (dataReply.code !== 250) {
      throw new Error(`SMTP DATA rejected (${dataReply.code}): ${dataReply.text}`);
    }

    try {
      await channel.command("QUIT", 221);
    } catch {
      // Ignore socket close right after QUIT
    }
  } finally {
    channel.destroy();
  }
}

function buildOtpEmailContent({ name, code, purpose }) {
  const displayName = name ? String(name).trim() : "Customer";
  let title = "Verify Your Email";
  let actionText = "complete your verification";
  let subject = "FloraCraft — Your Verification OTP";

  if (purpose === "register") {
    title = "Complete Your Registration";
    actionText = "verify your email address and activate your FloraCraft account";
    subject = "FloraCraft — Registration Verification OTP";
  } else if (purpose === "login") {
    title = "Two-Step Sign-In Verification";
    actionText = "complete your sign-in to FloraCraft";
    subject = "FloraCraft — Sign-In Verification OTP";
  } else if (purpose === "reset") {
    title = "Password Reset Verification";
    actionText = "reset your FloraCraft account password";
    subject = "FloraCraft — Password Reset OTP";
  }

  const text = [
    `Hello ${displayName},`,
    ``,
    `Your 6-digit One-Time Password (OTP) to ${actionText} is:`,
    ``,
    `    ${code}`,
    ``,
    `This OTP is valid for 10 minutes. Do not share this code with anyone.`,
    `If you did not request this OTP, please ignore this email.`,
    ``,
    `FloraCraft — Online Florist Shop`,
  ].join("\n");

  const html = `
    <div style="font-family: Arial, Helvetica, sans-serif; background:#faf7f2; padding:24px; color:#1c241f;">
      <div style="max-width:520px; margin:0 auto; background:#ffffff; border:1px solid #e3dcd0; border-radius:12px; padding:24px;">
        <h2 style="margin:0 0 8px; color:#1e4d3b;">FloraCraft — Online Florist Shop</h2>
        <p style="margin:0 0 16px; color:#5d6a62; font-size:14px;">${escapeHtml(title)}</p>
        <p style="margin:0 0 14px; font-size:15px;">Hello <strong>${escapeHtml(displayName)}</strong>,</p>
        <p style="margin:0 0 16px; font-size:14px;">Use the 6-digit One-Time Password (OTP) below to ${escapeHtml(actionText)}:</p>
        <div style="background:#e4efe8; color:#1e4d3b; font-size:28px; font-weight:700; letter-spacing:6px; text-align:center; padding:14px 18px; border-radius:10px; margin:16px 0;">
          ${escapeHtml(code)}
        </div>
        <p style="margin:0 0 8px; font-size:13px; color:#5d6a62;">This code expires in <strong>10 minutes</strong>. Never share your OTP with anyone.</p>
        <p style="margin:0; font-size:12px; color:#5d6a62;">If you did not initiate this request, you can safely ignore this email.</p>
      </div>
    </div>
  `;

  return { subject, text, html };
}

/**
 * Sends a 6-digit OTP to the user's email address via Brevo HTTP API
 * (primary) or configured SMTP fallback.
 */
async function sendOtpEmail({ to, name, code, purpose }) {
  const cfg = getEmailConfig();
  const content = buildOtpEmailContent({ name, code, purpose });

  if (cfg.mode === "console") {
    console.log(`[EMAIL_MODE=console] To: ${to} | Subject: ${content.subject} | OTP: ${code}`);
    return { delivered: true, transport: "console" };
  }

  if (cfg.mode === "brevo" || (cfg.mode !== "smtp" && cfg.brevoApiKey)) {
    return sendBrevoMail({ to, toName: name, ...content }, cfg);
  }

  if (isSmtpConfigured(cfg)) {
    await sendSmtpMail({ to, ...content }, cfg);
    return { delivered: true, transport: "smtp" };
  }

  throw new Error(
    "Email service is not configured. Add BREVO_API_KEY and BREVO_SENDER_EMAIL in .env to send OTP emails."
  );
}

module.exports = {
  loadEnvFile,
  getEmailConfig,
  isBrevoConfigured,
  isSmtpConfigured,
  isEmailConfigured,
  sendBrevoMail,
  sendSmtpMail,
  sendOtpEmail,
};
