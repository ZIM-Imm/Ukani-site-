// Emails the business when a booking request arrives.
// Uses Resend over HTTPS because Render's free web services block the SMTP ports (25, 465, 587).
const API = process.env.RESEND_API_URL || "https://api.resend.com/emails";
// onboarding@resend.dev works without a domain, but only delivers to the Resend account's own email.
const FROM = process.env.ALERT_FROM || "Ukani Bookings <onboarding@resend.dev>";
const RETRY_MS = [0, 2000, 10000];

const configured = () => !!process.env.RESEND_API_KEY;
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// WhatsApp links need the country code: 097... becomes 26097...
function waNumber(phone) {
  const d = String(phone || "").replace(/\D/g, "");
  if (d.startsWith("00")) return d.slice(2);
  return d.startsWith("0") ? "260" + d.slice(1) : d;
}

function bookingEmail(b, siteUrl) {
  const rows = [["Name", b.name], ["Phone", b.phone], ["Service", b.service], ["Vehicle", b.size], ["Area", b.area], ["Preferred day", b.preferred_date || "Any day"], ["Notes", b.notes]].filter((r) => r[1]);
  const wa = "https://wa.me/" + waNumber(b.phone), admin = siteUrl + "/admin#bookings";
  const oneLine = (s) => String(s).replace(/\s+/g, " ");
  return {
    subject: oneLine(`New booking: ${b.name}${b.service ? ", " + b.service : ""}`),
    text: rows.map(([k, v]) => `${k}: ${v}`).join("\n") + `\n\nReply on WhatsApp: ${wa}\nOpen in admin: ${admin}`,
    html: `<div style="font:16px/1.5 Arial,sans-serif;color:#1d1d1f;max-width:520px"><h2 style="margin:0 0 12px">New booking request</h2>
<table style="border-collapse:collapse">${rows.map(([k, v]) => `<tr><td style="padding:4px 16px 4px 0;color:#6e6e73;vertical-align:top">${k}</td><td style="padding:4px 0"><b>${esc(v)}</b></td></tr>`).join("")}</table>
<p style="margin:20px 0"><a href="${esc(wa)}" style="background:#1f6fd1;color:#fff;padding:12px 18px;border-radius:24px;text-decoration:none;font-weight:bold">Reply on WhatsApp</a></p>
<p><a href="${esc(admin)}" style="color:#1f6fd1">Open in admin</a></p></div>`,
  };
}

// Throws with a readable reason if the email was not accepted. The key stops a retry sending twice.
async function send(to, mail, idempotencyKey, delays = RETRY_MS) {
  if (!configured()) throw new Error("RESEND_API_KEY is not set in Render.");
  let last;
  for (const wait of delays) {
    if (wait) await new Promise((r) => setTimeout(r, wait));
    let res;
    try {
      res = await fetch(API, {
        method: "POST",
        headers: { Authorization: "Bearer " + process.env.RESEND_API_KEY, "Content-Type": "application/json", "User-Agent": "website-alerts/1.0", "Idempotency-Key": idempotencyKey },
        body: JSON.stringify({ from: FROM, to: [to], ...mail }),
        signal: AbortSignal.timeout(10000),
      });
    } catch { last = new Error("Could not reach the email service."); continue; }
    if (res.ok) return;
    const d = await res.json().catch(() => ({}));
    last = new Error(d.message || `Email service answered ${res.status}.`);
    if (res.status !== 429 && res.status < 500) break; // a wrong key or address will not fix itself
  }
  throw last;
}

module.exports = { configured, bookingEmail, send, waNumber };
