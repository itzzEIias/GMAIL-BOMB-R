import https from "node:https";
import dns from "node:dns";

dns.setDefaultResultOrder("ipv4first");

const ok = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" }
  });

const esc = (s) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const toHtml = (t) =>
  `<div style="font:14px/1.6 -apple-system,Segoe UI,Roboto,sans-serif;white-space:pre-wrap">${esc(t)}</div>`;

const shuffle = (a) => a.sort(() => Math.random() - 0.5);
const tag = () => Math.random().toString(36).slice(2, 8);
const strip = (s) => s.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();

// unwrap undici's useless "fetch failed" into the real code
const why = (e) =>
  e?.cause ? `${e.message} (${e.cause.code || e.cause.message})` : String(e?.message || e);

// ---- raw HTTPS: forces IPv4, real timeouts, no undici in the way ----------
function request(url, { method = "GET", headers = {}, body, timeout = 6000, insecure = false } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request(
      {
        hostname: u.hostname,
        path: u.pathname + u.search,
        method,
        family: 4,
        servername: u.hostname,
        timeout,
        rejectUnauthorized: !insecure,
        headers: {
          ...headers,
          ...(body ? { "content-length": body.length } : {})
        }
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") })
        );
      }
    );
    req.on("timeout", () => req.destroy(Object.assign(new Error("socket timeout"), { code: "ETIMEOUT" })));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

const TLSISH = /CERT|TLS|SSL|VERIFY|EPROTO|handshake/i;

async function postForm(url, fields, { timeout = 6000 } = {}) {
  const boundary = "----mb" + tag();
  const parts = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n`, "utf8"),
      Buffer.from(String(v), "utf8"),
      Buffer.from("\r\n", "utf8")
    );
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));
  const body = Buffer.concat(parts);

  const headers = {
    "content-type": `multipart/form-data; boundary=${boundary}`,
    "user-agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36",
    accept: "text/html,application/xhtml+xml",
    "accept-language": "en-US,en;q=0.9",
    origin: "https://www.trash-mail.com",
    referer: "https://www.trash-mail.com/compose-mail/"
  };

  const send = (insecure) =>
    request(url, { method: "POST", headers, body, timeout, insecure });

  let res;
  try {
    res = await send(false);
  } catch (e) {
    if (!TLSISH.test(e.code || e.message)) throw e;
    res = await send(true);
  }

  // follow one redirect if they bounce us
  if (res.status >= 300 && res.status < 400 && res.headers.location) {
    const next = new URL(res.headers.location, url).toString();
    res = await request(next, { headers: { "user-agent": headers["user-agent"] }, timeout, insecure: true });
  }
  return res;
}

const keyless = {
  trashmail: {
    async send({ to, subject, html }) {
      const res = await postForm("https://www.trash-mail.com/email-abschicken/", {
        "form-from": "mail" + tag(),
        "form-domain": "trash-mail.com---0",
        "form-password": "",
        "form-to": to,
        "form-subject": subject,
        "form-editor-html": html,
        recaptcha_response_field: "abc"
      });

      const good = res.body.match(/id="success-message"[^>]*>([\s\S]{0,400}?)<\/p>/i);
      const bad = res.body.match(/id="error-message"[^>]*>([\s\S]{0,400}?)<\/p>/i);

      if (good && strip(good[1])) return;
      throw new Error(
        strip(bad?.[1] || "") || `no confirmation (http ${res.status})`
      );
    }
  },

  formsubmit: {
    async send({ to, subject, text, fromName, ref }) {
      const r = await fetch(`https://formsubmit.co/ajax/${encodeURIComponent(to)}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          _subject: subject,
          _template: "box",
          _captcha: "false",
          name: fromName,
          message: text,
          ref
        }),
        signal: AbortSignal.timeout(5500)
      });
      const raw = await r.text();
      let d = {};
      try {
        d = JSON.parse(raw);
      } catch {}
      const msg = String(d.message || "");
      if (!r.ok || String(d.success) !== "true")
        throw new Error(`${r.status} ${(msg || raw).slice(0, 140)}`);
      if (/activat|confirm|verif/i.test(msg)) return { pending: true };
    }
  },

  mailthis: {
    async send({ to, subject, text, fromName }) {
      const r = await fetch(`https://mailthis.to/${to}`, {
        method: "POST",
        body: new URLSearchParams({ _subject: subject, name: fromName, message: text }),
        signal: AbortSignal.timeout(5500)
      });
      const flat = (await r.text()).replace(/\s+/g, " ");
      if (/already been verified/i.test(flat)) return;
      if (/verification link|activat|confirm your/i.test(flat)) return { pending: true };
      if (!r.ok || !/success/i.test(flat)) throw new Error(`${r.status} ${flat.slice(0, 140)}`);
    }
  }
};

const keyed = {
  brevo: {
    env: ["BREVO_KEY", "BREVO_FROM"],
    async send({ to, subject, html, fromName }) {
      const r = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: {
          "api-key": process.env.BREVO_KEY,
          "content-type": "application/json",
          accept: "application/json"
        },
        body: JSON.stringify({
          sender: { name: fromName, email: process.env.BREVO_FROM },
          to: [{ email: to }],
          subject,
          htmlContent: html
        }),
        signal: AbortSignal.timeout(5500)
      });
      if (!r.ok) throw new Error(r.status + " " + (await r.text()).slice(0, 140));
    }
  },

  sendgrid: {
    env: ["SENDGRID_KEY", "SENDGRID_FROM"],
    async send({ to, subject, html, fromName }) {
      const r = await fetch("https://api.sendgrid.com/v3/mail/send", {
        method: "POST",
        headers: {
          authorization: `Bearer ${process.env.SENDGRID_KEY}`,
          "content-type": "application/json"
        },
        body: JSON.stringify({
          personalizations: [{ to: [{ email: to }], custom_args: { id: crypto.randomUUID() } }],
          from: { email: process.env.SENDGRID_FROM, name: fromName },
          subject,
          content: [{ type: "text/html", value: html }]
        }),
        signal: AbortSignal.timeout(5500)
      });
      if (!r.ok) throw new Error(r.status + " " + (await r.text()).slice(0, 140));
    }
  },

  mailjet: {
    env: ["MAILJET_KEY", "MAILJET_SECRET", "MAILJET_FROM"],
    async send({ to, subject, html, fromName }) {
      const auth = Buffer.from(
        `${process.env.MAILJET_KEY}:${process.env.MAILJET_SECRET}`
      ).toString("base64");
      const r = await fetch("https://api.mailjet.com/v3.1/send", {
        method: "POST",
        headers: { authorization: `Basic ${auth}`, "content-type": "application/json" },
        body: JSON.stringify({
          Messages: [
            {
              From: { Email: process.env.MAILJET_FROM, Name: fromName },
              To: [{ Email: to }],
              Subject: subject,
              HTMLPart: html
            }
          ]
        }),
        signal: AbortSignal.timeout(5500)
      });
      if (!r.ok) throw new Error(r.status + " " + (await r.text()).slice(0, 140));
    }
  },

  resend: {
    env: ["RESEND_KEY", "RESEND_FROM"],
    async send({ to, subject, html, fromName }) {
      const r = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          authorization: `Bearer ${process.env.RESEND_KEY}`,
          "content-type": "application/json"
        },
        body: JSON.stringify({
          from: `${fromName} <${process.env.RESEND_FROM}>`,
          to: [to],
          subject,
          html
        }),
        signal: AbortSignal.timeout(5500)
      });
      if (!r.ok) throw new Error(r.status + " " + (await r.text()).slice(0, 140));
    }
  }
};

const usableKeyed = () =>
  Object.entries(keyed).filter(([, p]) => p.env.every((k) => process.env[k]));

export default async (req) => {
  if (req.method === "GET")
    return ok({ keyless: Object.keys(keyless), keyed: usableKeyed().map(([n]) => n) });
  if (req.method !== "POST") return ok({ error: "POST only" }, 405);

  let b;
  try {
    b = await req.json();
  } catch {
    return ok({ error: "bad json" }, 400);
  }

  const to = String(b.to || "").trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return ok({ error: "invalid recipient" }, 400);

  const subject = (String(b.subject || "").trim() || "Test").slice(0, 200);
  const text = String(b.body || "").slice(0, 20000);
  const fromName = (String(b.fromName || "").trim() || "Mailer").slice(0, 60);
  const ref = tag().toUpperCase();
  const html = toHtml(text);

  let chain;
  if (b.provider && keyless[b.provider]) chain = [[b.provider, keyless[b.provider]]];
  else if (b.provider && keyed[b.provider]) chain = [[b.provider, keyed[b.provider]]];
  else chain = [...shuffle(usableKeyed()), ...Object.entries(keyless)];

  chain = chain.slice(0, 3);

  const errors = [];
  for (const [name, p] of chain) {
    try {
      const out = await p.send({ to, subject, text, html, fromName, ref });
      return ok({ ok: true, provider: name, pending: !!(out && out.pending) });
    } catch (e) {
      errors.push(`${name}: ${why(e)}`);
    }
  }

  return ok({ ok: false, errors }, 502);
};
