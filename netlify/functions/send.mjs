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

// ---- keyless providers: always available, nothing to configure -------------
const keyless = {
  formsubmit: {
    async send({ to, subject, text, fromName, ref }) {
      const r = await fetch(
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
        throw new Error(`${r.status} ${(msg || raw).replace(/\s+/g, " ").slice(0, 160)}`);

      if (/activat|confirm|verif/i.test(msg)) return { pending: true };
    }
  },

  mailthis: {
    async send({ to, subject, text, fromName }) {
      const body = new URLSearchParams({
        _subject: subject,
        name: fromName,
        message: text
      });
      const r = await fetch(`https://mailthis.to/${to}`, { method: "POST", body });
      const raw = await r.text();
      const flat = raw.replace(/\s+/g, " ");

      if (/already been verified/i.test(flat)) return;
      if (/verification link|activat|confirm your/i.test(flat))
        return { pending: true };
      if (!r.ok || !/success/i.test(flat))
        throw new Error(`${r.status} ${flat.slice(0, 160)}`);
    }
  }
};

// ---- keyed providers: optional, used first when configured ----------------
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
        })
      });
      if (!r.ok) throw new Error(r.status + " " + (await r.text()).slice(0, 160));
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
          personalizations: [
            { to: [{ email: to }], custom_args: { id: crypto.randomUUID() } }
          ],
          from: { email: process.env.SENDGRID_FROM, name: fromName },
          subject,
          content: [{ type: "text/html", value: html }]
        })
      });
      if (!r.ok) throw new Error(r.status + " " + (await r.text()).slice(0, 160));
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
      if (!r.ok) throw new Error(r.status + " " + (await r.text()).slice(0, 160));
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
        })
      });
      if (!r.ok) throw new Error(r.status + " " + (await r.text()).slice(0, 160));
    }
  }
};

const usableKeyed = () =>
  Object.entries(keyed).filter(([, p]) => p.env.every((k) => process.env[k]));

export default async (req) => {
  if (req.method === "GET") {
    return ok({
      keyless: Object.keys(keyless),
      keyed: usableKeyed().map(([n]) => n),
      unconfigured: Object.keys(keyed).filter(
        (n) => !usableKeyed().some(([k]) => k === n)
      )
    });
  }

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
  const ref = Math.random().toString(36).slice(2, 10).toUpperCase();

  const chain = [
    ...shuffle(usableKeyed()),
    ...shuffle(Object.entries(keyless))
  ];

  const errors = [];
  for (const [name, p] of chain) {
    try {
      const out = await p.send({ to, subject, text, html: toHtml(text), fromName, ref });
      return ok({ ok: true, provider: name, pending: !!(out && out.pending) });
    } catch (e) {
      errors.push(`${name}: ${e.message}`);
    }
  }

  return ok({ ok: false, errors }, 502);
};
