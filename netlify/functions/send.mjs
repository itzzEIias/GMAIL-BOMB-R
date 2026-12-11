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

// hard timeout so nothing can hang the whole invocation
const grab = (url, opts = {}, ms = 5500) =>
  fetch(url, { ...opts, signal: AbortSignal.timeout(ms) });

const strip = (s) => s.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();

// ---- keyless: nothing to configure ---------------------------------------
const keyless = {
  trashmail: {
    async send({ to, subject, html }) {
      const fd = new FormData();
      fd.append("form-from", "mail" + tag());
      fd.append("form-domain", "trash-mail.com---0");
      fd.append("form-password", "");
      fd.append("form-to", to);
      fd.append("form-subject", subject);
      fd.append("form-editor-html", html);
      fd.append("recaptcha_response_field", "abc");

      const r = await grab("https://www.trash-mail.com/email-abschicken/", {
        method: "POST",
        body: fd,
        headers: { "user-agent": "Mozilla/5.0 (compatible; MailBlaster/1.0)" }
      });
      const raw = await r.text();

      const good = raw.match(/id="success-message"[^>]*>([\s\S]{0,400}?)<\/p>/i);
      const bad = raw.match(/id="error-message"[^>]*>([\s\S]{0,400}?)<\/p>/i);

      if (good && strip(good[1])) return;
      throw new Error(
        strip(bad?.[1] || "") || `no confirmation (${r.status})`
      );
    }
  },

  formsubmit: {
    async send({ to, subject, text, fromName, ref }) {
      const r = await grab(
        `https://formsubmit.co/ajax/${encodeURIComponent(to)}`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json"
          },
          body: JSON.stringify({
            _subject: subject,
            _template: "box",
            _captcha: "false",
            name: fromName,
            message: text,
            ref
          })
        }
      );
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
      const r = await grab(`https://mailthis.to/${to}`, {
        method: "POST",
        body: new URLSearchParams({
          _subject: subject,
          name: fromName,
          message: text
        })
      });
      const flat = (await r.text()).replace(/\s+/g, " ");
      if (/already been verified/i.test(flat)) return;
      if (/verification link|activat|confirm your/i.test(flat))
        return { pending: true };
      if (!r.ok || !/success/i.test(flat))
        throw new Error(`${r.status} ${flat.slice(0, 140)}`);
    }
  }
};

// ---- keyed: optional, tried first when configured -------------------------
const keyed = {
  brevo: {
    env: ["BREVO_KEY", "BREVO_FROM"],
    async send({ to, subject, html, fromName }) {
      const r = await grab("https://api.brevo.com/v3/smtp/email", {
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
        })
      });
      if (!r.ok) throw new Error(r.status + " " + (await r.text()).slice(0, 140));
    }
  },

  sendgrid: {
    env: ["SENDGRID_KEY", "SENDGRID_FROM"],
    async send({ to, subject, html, fromName }) {
      const r = await grab("https://api.sendgrid.com/v3/mail/send", {
        method: "POST",
        headers: {
          authorization: `Bearer ${process.env.SENDGRID_KEY}`,
          "content-type": "application/json"
        },
        body: JSON.stringify({
          personalizations: [
            { to: [{ email: to }], custom_args: { id: crypto.randomUUID() } }
          ],
          from: { email: process.env.SENDGRID_FROM, name: fromName },
          subject,
          content: [{ type: "text/html", value: html }]
        })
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
      const r = await grab("https://api.mailjet.com/v3.1/send", {
        method: "POST",
        headers: {
          authorization: `Basic ${auth}`,
          "content-type": "application/json"
        },
        body: JSON.stringify({
          Messages: [
            {
              From: { Email: process.env.MAILJET_FROM, Name: fromName },
              To: [{ Email: to }],
              Subject: subject,
              HTMLPart: html
            }
          ]
        })
      });
      if (!r.ok) throw new Error(r.status + " " + (await r.text()).slice(0, 140));
    }
  },

  resend: {
    env: ["RESEND_KEY", "RESEND_FROM"],
    async send({ to, subject, html, fromName }) {
      const r = await grab("https://api.resend.com/emails", {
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
        })
      });
      if (!r.ok) throw new Error(r.status + " " + (await r.text()).slice(0, 140));
    }
  }
};

const usableKeyed = () =>
  Object.entries(keyed).filter(([, p]) => p.env.every((k) => process.env[k]));

export default async (req) => {
  if (req.method === "GET")
    return ok({
      keyless: Object.keys(keyless),
      keyed: usableKeyed().map(([n]) => n)
    });

  if (req.method !== "POST") return ok({ error: "POST only" }, 405);

  let b;
  try {
    b = await req.json();
  } catch {
    return ok({ error: "bad json" }, 400);
  }

  const to = String(b.to || "").trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to))
    return ok({ error: "invalid recipient" }, 400);

  const subject = (String(b.subject || "").trim() || "Test").slice(0, 200);
  const text = String(b.body || "").slice(0, 20000);
  const fromName = (String(b.fromName || "").trim() || "Mailer").slice(0, 60);
  const ref = tag().toUpperCase();
  const html = toHtml(text);

  let chain;
  if (b.provider && keyless[b.provider]) {
    chain = [[b.provider, keyless[b.provider]]];
  } else if (b.provider && keyed[b.provider]) {
    chain = [[b.provider, keyed[b.provider]]];
  } else {
    chain = [...shuffle(usableKeyed()), ...shuffle(Object.entries(keyless))];
  }
  chain = chain.slice(0, 3);

  const errors = [];
  for (const [name, p] of chain) {
    try {
      const out = await p.send({ to, subject, text, html, fromName, ref });
      return ok({ ok: true, provider: name, pending: !!(out && out.pending) });
    } catch (e) {
      errors.push(`${name}: ${e.message}`);
    }
  }

  return ok({ ok: false, errors }, 502);
};
