const ok = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" }
  });

const esc = (s) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const toHtml = (t) =>
  `<div style="font:14px/1.6 -apple-system,Segoe UI,Roboto,sans-serif;white-space:pre-wrap">${esc(t)}</div>`;

const providers = {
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
      if (!r.ok) throw new Error(r.status + " " + (await r.text()).slice(0, 180));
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
            {
              to: [{ email: to }],
              custom_args: { id: crypto.randomUUID() }
            }
          ],
          from: { email: process.env.SENDGRID_FROM, name: fromName },
          subject,
          content: [{ type: "text/html", value: html }]
        })
      });
      if (!r.ok) throw new Error(r.status + " " + (await r.text()).slice(0, 180));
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
      if (!r.ok) throw new Error(r.status + " " + (await r.text()).slice(0, 180));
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
      if (!r.ok) throw new Error(r.status + " " + (await r.text()).slice(0, 180));
    }
  }
};

export default async (req) => {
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
  const body = String(b.body || "").slice(0, 20000);
  const fromName = (String(b.fromName || "").trim() || "Mailer").slice(0, 60);

  const live = Object.entries(providers)
    .filter(([, p]) => p.env.every((k) => process.env[k]))
    .sort(() => Math.random() - 0.5);

  if (!live.length)
    return ok(
      { ok: false, error: "No provider configured. Set the env vars in Netlify." },
      500
    );

  const errors = [];
  for (const [name, p] of live) {
    try {
      await p.send({ to, subject, html: toHtml(body), fromName });
      return ok({ ok: true, provider: name });
    } catch (e) {
      errors.push(`${name}: ${e.message}`);
    }
  }

  return ok({ ok: false, errors }, 502);
};
