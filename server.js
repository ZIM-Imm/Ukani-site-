// Ukani Mobile Detailing: public site + admin backend (content, bookings, customers, jobs)
const express = require("express");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const path = require("path");
const { DEFAULT_CONTENT } = require("./content-defaults");
const alerts = require("./alerts");

const PROD = process.env.NODE_ENV === "production";
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
const COOKIE = "ukani_admin";
const SESSION_HOURS = 24 * 7;

// ---------- database ----------
let pool;
if (process.env.UKANI_MEMORY_DB) {
  const { newDb } = require("pg-mem");
  const { Pool } = newDb().adapters.createPg();
  pool = new Pool();
} else {
  const { Pool } = require("pg");
  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    // Render's internal address needs no SSL; external addresses (*.render.com and others) do.
    ssl: process.env.DATABASE_SSL === "false" ? false
      : /@[^/]*\./.test(process.env.DATABASE_URL || "") ? { rejectUnauthorized: false } : false,
  });
}
const q = (text, params) => pool.query(text, params).then((r) => r.rows);

async function initDb() {
  await q(`CREATE TABLE IF NOT EXISTS admins (id SERIAL PRIMARY KEY, email TEXT UNIQUE NOT NULL, pass_hash TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT now())`);
  await q(`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value JSONB NOT NULL, updated_at TIMESTAMPTZ DEFAULT now())`);
  await q(`CREATE TABLE IF NOT EXISTS customers (id SERIAL PRIMARY KEY, name TEXT NOT NULL, phone TEXT, email TEXT, area TEXT, vehicle TEXT, notes TEXT, created_at TIMESTAMPTZ DEFAULT now())`);
  await q(`CREATE TABLE IF NOT EXISTS bookings (id SERIAL PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL, service TEXT, size TEXT, area TEXT, preferred_date TEXT, notes TEXT, status TEXT NOT NULL DEFAULT 'new', created_at TIMESTAMPTZ DEFAULT now())`);
  await q(`CREATE TABLE IF NOT EXISTS jobs (id SERIAL PRIMARY KEY, customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL, booking_id INTEGER, service TEXT, vehicle TEXT, job_date TEXT, price NUMERIC DEFAULT 0, status TEXT NOT NULL DEFAULT 'scheduled', paid BOOLEAN NOT NULL DEFAULT false, notes TEXT, created_at TIMESTAMPTZ DEFAULT now())`);

  await q(`CREATE TABLE IF NOT EXISTS docs (id SERIAL PRIMARY KEY, kind TEXT NOT NULL, number TEXT NOT NULL, token TEXT UNIQUE NOT NULL, customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL, job_id INTEGER REFERENCES jobs(id) ON DELETE SET NULL, quote_id INTEGER, issue_date TEXT, due_date TEXT, items JSONB NOT NULL, discount NUMERIC DEFAULT 0, total NUMERIC DEFAULT 0, notes TEXT, status TEXT NOT NULL DEFAULT 'draft', created_at TIMESTAMPTZ DEFAULT now())`);

  // alert_status: sent, failed or off. Empty on bookings made before alerts existed.
  await q(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS alert_status TEXT`);
  await q(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS alert_error TEXT`);
  // One row per visitor per day (Lusaka time). vid is a random code the browser drops after that day.
  await q(`CREATE TABLE IF NOT EXISTS visits (day TEXT NOT NULL, vid TEXT NOT NULL, source TEXT NOT NULL, views INTEGER NOT NULL DEFAULT 0, wa INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, vid))`);

  const c = await q(`SELECT key FROM settings WHERE key='content'`);
  if (!c.length) await q(`INSERT INTO settings (key, value) VALUES ('content', $1)`, [JSON.stringify(DEFAULT_CONTENT)]);

  // Admin from environment variables (Render dashboard): created if that email has no account yet.
  // Existing accounts are never changed here, so a password changed in Admin > Account stays changed.
  const envEmail = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  if (envEmail && process.env.ADMIN_PASSWORD) {
    const found = await q(`SELECT id FROM admins WHERE email=$1`, [envEmail]);
    if (!found.length) {
      await q(`INSERT INTO admins (email, pass_hash) VALUES ($1, $2)`, [envEmail, await bcrypt.hash(process.env.ADMIN_PASSWORD, 10)]);
      console.log("Admin account created for", envEmail);
    }
  }
}

// ---------- helpers ----------
const sign = (data) => crypto.createHmac("sha256", SECRET).update(data).digest("base64url");
function makeToken(adminId) {
  const body = Buffer.from(JSON.stringify({ id: adminId, exp: Date.now() + SESSION_HOURS * 3600e3 })).toString("base64url");
  return body + "." + sign(body);
}
function readToken(tok) {
  if (!tok || !tok.includes(".")) return null;
  const [body, sig] = tok.split(".");
  const good = sign(body);
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  try { const d = JSON.parse(Buffer.from(body, "base64url").toString()); return d.exp > Date.now() ? d : null; } catch { return null; }
}
function cookies(req) {
  return Object.fromEntries((req.headers.cookie || "").split(";").map((c) => c.trim().split("=")).filter((p) => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join("="))]));
}
function setSession(res, token, maxAgeSec) {
  res.setHeader("Set-Cookie", `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${PROD ? "; Secure" : ""}`);
}
const str = (v, max = 200) => (v == null ? null : String(v).trim().slice(0, max) || null);
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// simple in-memory rate limit for public and login endpoints
const hits = new Map();
function limit(key, max, windowMs) {
  const now = Date.now();
  const h = (hits.get(key) || []).filter((t) => now - t < windowMs);
  h.push(now); hits.set(key, h);
  return h.length > max;
}
setInterval(() => { for (const [k, h] of hits) if (Date.now() - h[h.length - 1] > 3600e3) hits.delete(k); }, 600e3).unref();

// Zambia is UTC+2 all year
const lusakaDay = (t = Date.now()) => new Date(Number(t) + 2 * 3600e3).toISOString().slice(0, 10);
const siteUrl = (req) => process.env.RENDER_EXTERNAL_URL || `${req.protocol}://${req.get("host")}`;

// Where alerts go: the address saved in Admin > Account (blank = off), else the site's contact email
async function alertTo() {
  const rows = await q(`SELECT key, value FROM settings WHERE key IN ('alerts', 'content')`);
  const get = (k) => rows.find((r) => r.key === k)?.value;
  return get("alerts")?.to ?? get("content")?.contact?.email ?? "";
}
async function alertBooking(b, url) {
  let status = "off", error = null;
  try {
    const to = await alertTo();
    if (to && alerts.configured()) { await alerts.send(to, alerts.bookingEmail(b, url), "booking-" + b.id + "-" + new Date(b.created_at).getTime()); status = "sent"; }
  } catch (e) { status = "failed"; error = e.message; console.error(`Booking ${b.id} alert failed:`, e.message); }
  await q(`UPDATE bookings SET alert_status=$1, alert_error=$2 WHERE id=$3`, [status, str(error, 300), b.id]);
}

// ---------- app ----------
const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "200kb" }));
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  next();
});

const auth = wrap(async (req, res, next) => {
  const d = readToken(cookies(req)[COOKIE]);
  if (!d) return res.status(401).json({ error: "Please sign in" });
  const a = await q(`SELECT id, email FROM admins WHERE id=$1`, [d.id]);
  if (!a.length) return res.status(401).json({ error: "Please sign in" });
  req.admin = a[0];
  next();
});

// public
app.get("/api/content", wrap(async (req, res) => {
  const r = await q(`SELECT value FROM settings WHERE key='content'`);
  res.setHeader("Cache-Control", "no-store");
  res.json(r[0] ? r[0].value : DEFAULT_CONTENT);
}));

app.post("/api/bookings", wrap(async (req, res) => {
  if (limit("b:" + req.ip, 5, 10 * 60e3)) return res.status(429).json({ error: "Too many requests. Please try again later or WhatsApp us." });
  const b = req.body || {};
  if (b.website) return res.json({ ok: true }); // honeypot for bots
  const name = str(b.name, 80), phone = str(b.phone, 30);
  if (!name || !phone || !/^[+\d][\d\s-]{6,}$/.test(phone)) return res.status(400).json({ error: "Please add your name and a valid phone number." });
  const r = await q(
    `INSERT INTO bookings (name, phone, service, size, area, preferred_date, notes) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [name, phone, str(b.service, 80), str(b.size, 40), str(b.area, 80), str(b.date, 20), str(b.notes, 500)]
  );
  res.json({ ok: true, id: r[0].id });
  // Sent after the reply, so a slow or broken email service never delays or loses a booking
  alertBooking(r[0], siteUrl(req)).catch((e) => console.error("Alert status not saved:", e.message));
}));

// visitor counter
const BOTS = /bot|crawl|spider|slurp|headless|lighthouse|preview|facebookexternalhit|monitor/i;
function visitSource(utm, ref, host) {
  const from = String(utm || "").toLowerCase().replace(/[^a-z0-9 _-]/g, "").slice(0, 30);
  let h = "";
  try { h = new URL(String(ref)).hostname.replace(/^www\./, ""); } catch {}
  if (h === host) h = "";
  const v = from || h;
  if (!v) return "Direct or unknown";
  for (const [re, name] of [[/google/, "Google"], [/instagram/, "Instagram"], [/facebook|^fb|\.fb\./, "Facebook"], [/whatsapp|wa\.me/, "WhatsApp"], [/tiktok/, "TikTok"], [/bing/, "Bing"]]) if (re.test(v)) return name;
  return v.slice(0, 60);
}
app.post("/api/visit", wrap(async (req, res) => {
  res.status(204).end();
  const b = req.body || {}, vid = String(b.id || "");
  if (!/^[a-z0-9-]{8,40}$/i.test(vid) || BOTS.test(req.get("user-agent") || "bot")) return;
  if (readToken(cookies(req)[COOKIE])) return; // signed-in admins are not visitors
  if (limit("v:" + req.ip, 300, 3600e3)) return; // high, because phone networks share one address
  const wa = b.event === "whatsapp" ? 1 : 0;
  await q(`INSERT INTO visits (day, vid, source, views, wa) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (day, vid) DO UPDATE SET views=visits.views+EXCLUDED.views, wa=visits.wa+EXCLUDED.wa`,
    [lusakaDay(), vid, visitSource(b.utm, b.ref, req.hostname.replace(/^www\./, "")), 1 - wa, wa]).catch((e) => console.error("Visit not saved:", e.message));
}));

// auth
app.post("/api/login", wrap(async (req, res) => {
  if (limit("l:" + req.ip, 8, 15 * 60e3)) return res.status(429).json({ error: "Too many attempts. Wait 15 minutes and try again." });
  const email = str(req.body?.email, 120)?.toLowerCase(), pw = String(req.body?.password || "");
  const a = email ? await q(`SELECT id, pass_hash FROM admins WHERE email=$1`, [email]) : [];
  const ok = a.length && (await bcrypt.compare(pw, a[0].pass_hash));
  if (!ok) return res.status(401).json({ error: "Email or password is incorrect." });
  setSession(res, makeToken(a[0].id), SESSION_HOURS * 3600);
  res.json({ ok: true });
}));
app.post("/api/logout", (req, res) => { setSession(res, "", 0); res.json({ ok: true }); });
app.get("/api/me", auth, (req, res) => res.json({ email: req.admin.email }));
app.post("/api/admin/password", auth, wrap(async (req, res) => {
  const { current, next: nw } = req.body || {};
  if (!nw || String(nw).length < 10) return res.status(400).json({ error: "New password must be at least 10 characters." });
  const a = await q(`SELECT pass_hash FROM admins WHERE id=$1`, [req.admin.id]);
  if (!(await bcrypt.compare(String(current || ""), a[0].pass_hash))) return res.status(400).json({ error: "Current password is incorrect." });
  await q(`UPDATE admins SET pass_hash=$1 WHERE id=$2`, [await bcrypt.hash(String(nw), 10), req.admin.id]);
  res.json({ ok: true });
}));

// admin accounts
const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e || "");
app.get("/api/admin/admins", auth, wrap(async (req, res) => {
  const a = await q(`SELECT id, email, created_at FROM admins ORDER BY id`);
  res.json(a.map((x) => ({ ...x, me: x.id === req.admin.id })));
}));
app.post("/api/admin/admins", auth, wrap(async (req, res) => {
  const email = str(req.body?.email, 120)?.toLowerCase(), pw = String(req.body?.password || "");
  if (!validEmail(email)) return res.status(400).json({ error: "Enter a valid email address." });
  if (pw.length < 10) return res.status(400).json({ error: "Password must be at least 10 characters." });
  if ((await q(`SELECT id FROM admins WHERE email=$1`, [email])).length) return res.status(400).json({ error: "That email already has an admin login." });
  await q(`INSERT INTO admins (email, pass_hash) VALUES ($1, $2)`, [email, await bcrypt.hash(pw, 10)]);
  res.json({ ok: true });
}));
app.delete("/api/admin/admins/:id", auth, wrap(async (req, res) => {
  const id = num(req.params.id);
  if (id === req.admin.id) return res.status(400).json({ error: "You can't remove your own login while signed in. Ask another admin to remove it." });
  const all = await q(`SELECT id FROM admins`);
  if (all.length <= 1) return res.status(400).json({ error: "Keep at least one admin." });
  await q(`DELETE FROM admins WHERE id=$1`, [id]);
  res.json({ ok: true });
}));
app.put("/api/admin/me/email", auth, wrap(async (req, res) => {
  const email = str(req.body?.email, 120)?.toLowerCase();
  if (!validEmail(email)) return res.status(400).json({ error: "Enter a valid email address." });
  const [a] = await q(`SELECT pass_hash FROM admins WHERE id=$1`, [req.admin.id]);
  if (!(await bcrypt.compare(String(req.body?.password || ""), a.pass_hash))) return res.status(400).json({ error: "Password is incorrect." });
  if ((await q(`SELECT id FROM admins WHERE email=$1 AND id<>$2`, [email, req.admin.id])).length) return res.status(400).json({ error: "That email already has an admin login." });
  await q(`UPDATE admins SET email=$1 WHERE id=$2`, [email, req.admin.id]);
  res.json({ ok: true });
}));

// content
app.put("/api/admin/content", auth, wrap(async (req, res) => {
  const c = req.body;
  if (!c || !Array.isArray(c.services) || !Array.isArray(c.faqs)) return res.status(400).json({ error: "Content is missing services or FAQs." });
  await q(`UPDATE settings SET value=$1, updated_at=now() WHERE key='content'`, [JSON.stringify(c)]);
  res.json({ ok: true });
}));

// dashboard
app.get("/api/admin/stats", auth, wrap(async (req, res) => {
  const month = new Date().toISOString().slice(0, 7);
  const [nb] = await q(`SELECT count(*)::int AS n FROM bookings WHERE status='new'`);
  const jobs = await q(`SELECT job_date, price, paid, status FROM jobs`);
  const inMonth = jobs.filter((j) => (j.job_date || "").startsWith(month));
  const inv = await q(`SELECT total FROM docs WHERE kind='invoice' AND status='sent'`);
  res.json({
    outstandingInvoices: inv.reduce((s, d) => s + num(d.total), 0),
    newBookings: nb.n,
    jobsThisMonth: inMonth.length,
    paidThisMonth: inMonth.filter((j) => j.paid).reduce((s, j) => s + num(j.price), 0),
    unpaid: jobs.filter((j) => !j.paid && j.status === "done").reduce((s, j) => s + num(j.price), 0),
  });
}));

// visitor numbers
app.get("/api/admin/visits", auth, wrap(async (req, res) => {
  const n = [7, 30, 90].includes(num(req.query.days)) ? num(req.query.days) : 30;
  const [{ since }] = await q(`SELECT min(day) AS since FROM visits`);
  if (!since) return res.json({ since: null, days: [], sources: [] });
  const asked = lusakaDay(Date.now() - (n - 1) * 864e5), start = since > asked ? since : asked;
  const byDay = await q(`SELECT day, count(*)::int AS visitors, sum(views)::int AS views, sum(CASE WHEN wa > 0 THEN 1 ELSE 0 END)::int AS whatsapp FROM visits WHERE day >= $1 GROUP BY day`, [start]);
  const sources = await q(`SELECT source, count(*)::int AS visitors FROM visits WHERE day >= $1 GROUP BY source ORDER BY visitors DESC, source LIMIT 12`, [start]);
  const booked = {};
  for (const b of await q(`SELECT created_at FROM bookings WHERE created_at >= $1`, [new Date(start + "T00:00:00+02:00")])) { const d = lusakaDay(new Date(b.created_at)); booked[d] = (booked[d] || 0) + 1; }
  const days = [];
  for (let t = Date.parse(start + "T00:00:00Z"), end = Date.parse(lusakaDay() + "T00:00:00Z"); t <= end; t += 864e5) {
    const day = new Date(t).toISOString().slice(0, 10), v = byDay.find((x) => x.day === day);
    days.push({ day, visitors: v?.visitors || 0, views: v?.views || 0, whatsapp: v?.whatsapp || 0, bookings: booked[day] || 0 });
  }
  res.json({ since, days, sources });
}));

// booking alerts
app.get("/api/admin/alerts", auth, wrap(async (req, res) => res.json({ to: await alertTo(), ready: alerts.configured() })));
app.put("/api/admin/alerts", auth, wrap(async (req, res) => {
  const to = str(req.body?.to, 120)?.toLowerCase() || "";
  if (to && !validEmail(to)) return res.status(400).json({ error: "Enter a valid email address, or leave it blank to turn alerts off." });
  await q(`INSERT INTO settings (key, value) VALUES ('alerts', $1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [JSON.stringify({ to })]);
  res.json({ ok: true });
}));
app.post("/api/admin/alerts/test", auth, wrap(async (req, res) => {
  if (limit("t:" + req.admin.id, 5, 10 * 60e3)) return res.status(429).json({ error: "Too many tests. Wait 10 minutes." });
  const to = await alertTo();
  if (!to) return res.status(400).json({ error: "Save an email address first." });
  const mail = alerts.bookingEmail({ name: "Test customer", phone: "+260 97 000 0000", service: "Full detail", area: "Kabulonga", notes: "This is a test. No booking was made." }, siteUrl(req));
  try { await alerts.send(to, { ...mail, subject: "Test: " + mail.subject }, "test-" + crypto.randomUUID(), [0]); }
  catch (e) { return res.status(502).json({ error: "Not sent. " + e.message }); }
  res.json({ ok: true, to });
}));

// bookings
app.get("/api/admin/bookings", auth, wrap(async (req, res) => res.json(await q(`SELECT * FROM bookings ORDER BY created_at DESC LIMIT 500`))));
app.patch("/api/admin/bookings/:id", auth, wrap(async (req, res) => {
  const status = str(req.body?.status, 20);
  if (!["new", "contacted", "booked", "cancelled"].includes(status)) return res.status(400).json({ error: "Unknown status" });
  await q(`UPDATE bookings SET status=$1 WHERE id=$2`, [status, num(req.params.id)]);
  res.json({ ok: true });
}));
app.delete("/api/admin/bookings/:id", auth, wrap(async (req, res) => { await q(`DELETE FROM bookings WHERE id=$1`, [num(req.params.id)]); res.json({ ok: true }); }));
app.post("/api/admin/bookings/:id/convert", auth, wrap(async (req, res) => {
  const [b] = await q(`SELECT * FROM bookings WHERE id=$1`, [num(req.params.id)]);
  if (!b) return res.status(404).json({ error: "Booking not found" });
  let [c] = await q(`SELECT id FROM customers WHERE phone=$1`, [b.phone]);
  if (!c) [c] = await q(`INSERT INTO customers (name, phone, area, vehicle) VALUES ($1,$2,$3,$4) RETURNING id`, [b.name, b.phone, b.area, b.size]);
  const [j] = await q(`INSERT INTO jobs (customer_id, booking_id, service, vehicle, job_date, price, notes) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [c.id, b.id, b.service, b.size, str(req.body?.job_date, 20) || b.preferred_date, num(req.body?.price), b.notes]);
  await q(`UPDATE bookings SET status='booked' WHERE id=$1`, [b.id]);
  res.json({ ok: true, customerId: c.id, jobId: j.id });
}));

// customers
const custFields = (b) => [str(b.name, 80), str(b.phone, 30), str(b.email, 120), str(b.area, 80), str(b.vehicle, 120), str(b.notes, 1000)];
app.get("/api/admin/customers", auth, wrap(async (req, res) => {
  const cs = await q(`SELECT * FROM customers ORDER BY name`);
  const js = await q(`SELECT customer_id, price, job_date FROM jobs`);
  res.json(cs.map((c) => {
    const mine = js.filter((j) => j.customer_id === c.id);
    return { ...c, jobs: mine.length, spent: mine.reduce((s, j) => s + num(j.price), 0), last: mine.map((j) => j.job_date || "").sort().pop() || null };
  }));
}));
app.post("/api/admin/customers", auth, wrap(async (req, res) => {
  const f = custFields(req.body || {}); if (!f[0]) return res.status(400).json({ error: "Name is required" });
  const [c] = await q(`INSERT INTO customers (name, phone, email, area, vehicle, notes) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, f);
  res.json({ ok: true, id: c.id });
}));
app.put("/api/admin/customers/:id", auth, wrap(async (req, res) => {
  const f = custFields(req.body || {}); if (!f[0]) return res.status(400).json({ error: "Name is required" });
  await q(`UPDATE customers SET name=$1, phone=$2, email=$3, area=$4, vehicle=$5, notes=$6 WHERE id=$7`, [...f, num(req.params.id)]);
  res.json({ ok: true });
}));
app.delete("/api/admin/customers/:id", auth, wrap(async (req, res) => { await q(`DELETE FROM customers WHERE id=$1`, [num(req.params.id)]); res.json({ ok: true }); }));

// jobs
const JOB_STATUS = ["scheduled", "in_progress", "done", "cancelled"];
const jobFields = (b) => [b.customer_id ? num(b.customer_id) : null, str(b.service, 80), str(b.vehicle, 120), str(b.job_date, 20), num(b.price), JOB_STATUS.includes(b.status) ? b.status : "scheduled", !!b.paid, str(b.notes, 1000)];
app.get("/api/admin/jobs", auth, wrap(async (req, res) => {
  const js = await q(`SELECT * FROM jobs ORDER BY job_date DESC, id DESC LIMIT 1000`);
  const cs = await q(`SELECT id, name, phone FROM customers`);
  res.json(js.map((j) => { const c = cs.find((x) => x.id === j.customer_id); return { ...j, price: num(j.price), customer_name: c?.name || null, customer_phone: c?.phone || null }; }));
}));
app.post("/api/admin/jobs", auth, wrap(async (req, res) => {
  const [j] = await q(`INSERT INTO jobs (customer_id, service, vehicle, job_date, price, status, paid, notes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`, jobFields(req.body || {}));
  res.json({ ok: true, id: j.id });
}));
app.put("/api/admin/jobs/:id", auth, wrap(async (req, res) => {
  await q(`UPDATE jobs SET customer_id=$1, service=$2, vehicle=$3, job_date=$4, price=$5, status=$6, paid=$7, notes=$8 WHERE id=$9`, [...jobFields(req.body || {}), num(req.params.id)]);
  res.json({ ok: true });
}));
app.delete("/api/admin/jobs/:id", auth, wrap(async (req, res) => { await q(`DELETE FROM jobs WHERE id=$1`, [num(req.params.id)]); res.json({ ok: true }); }));

// quotes and invoices
const DOC_STATUS = { quote: ["draft", "sent", "accepted", "declined"], invoice: ["draft", "sent", "paid", "void"] };
function cleanItems(items) {
  return (Array.isArray(items) ? items : []).slice(0, 40)
    .map((i) => ({ desc: str(i.desc, 160), qty: Math.max(0, num(i.qty)), price: Math.max(0, num(i.price)) }))
    .filter((i) => i.desc);
}
const docTotal = (items, discount) => Math.max(0, items.reduce((s, i) => s + i.qty * i.price, 0) - Math.max(0, num(discount)));
async function nextNumber(kind) {
  const prefix = kind === "quote" ? "Q-" : "INV-";
  const rows = await q(`SELECT number FROM docs WHERE kind=$1`, [kind]);
  const max = rows.reduce((m, r) => Math.max(m, parseInt(String(r.number).replace(/\D/g, ""), 10) || 0), 0);
  return prefix + String(max + 1).padStart(4, "0");
}
function docFields(b, kind) {
  const items = cleanItems(b.items);
  const status = (DOC_STATUS[kind] || []).includes(b.status) ? b.status : "draft";
  return { items, status, customer_id: b.customer_id ? num(b.customer_id) : null, job_id: b.job_id ? num(b.job_id) : null,
    issue_date: str(b.issue_date, 20), due_date: str(b.due_date, 20), discount: Math.max(0, num(b.discount)), notes: str(b.notes, 1500),
    total: docTotal(items, b.discount) };
}
async function markJobPaid(doc) { if (doc.kind === "invoice" && doc.status === "paid" && doc.job_id) await q(`UPDATE jobs SET paid=true WHERE id=$1`, [doc.job_id]); }

app.get("/api/admin/docs", auth, wrap(async (req, res) => {
  const ds = await q(`SELECT * FROM docs ORDER BY id DESC LIMIT 1000`);
  const cs = await q(`SELECT id, name, phone FROM customers`);
  res.json(ds.map((d) => { const c = cs.find((x) => x.id === d.customer_id); return { ...d, total: num(d.total), discount: num(d.discount), customer_name: c?.name || null, customer_phone: c?.phone || null }; }));
}));
app.post("/api/admin/docs", auth, wrap(async (req, res) => {
  const kind = req.body?.kind === "invoice" ? "invoice" : "quote";
  const f = docFields(req.body || {}, kind);
  if (!f.items.length) return res.status(400).json({ error: "Add at least one line item." });
  const [d] = await q(`INSERT INTO docs (kind, number, token, customer_id, job_id, issue_date, due_date, items, discount, total, notes, status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
    [kind, await nextNumber(kind), crypto.randomBytes(12).toString("base64url"), f.customer_id, f.job_id, f.issue_date, f.due_date, JSON.stringify(f.items), f.discount, f.total, f.notes, f.status]);
  await markJobPaid(d);
  res.json({ ok: true, id: d.id, number: d.number, token: d.token });
}));
app.put("/api/admin/docs/:id", auth, wrap(async (req, res) => {
  const [old] = await q(`SELECT * FROM docs WHERE id=$1`, [num(req.params.id)]);
  if (!old) return res.status(404).json({ error: "Not found" });
  const f = docFields(req.body || {}, old.kind);
  if (!f.items.length) return res.status(400).json({ error: "Add at least one line item." });
  await q(`UPDATE docs SET customer_id=$1, job_id=$2, issue_date=$3, due_date=$4, items=$5, discount=$6, total=$7, notes=$8, status=$9 WHERE id=$10`,
    [f.customer_id, f.job_id, f.issue_date, f.due_date, JSON.stringify(f.items), f.discount, f.total, f.notes, f.status, old.id]);
  await markJobPaid({ ...old, ...f });
  res.json({ ok: true });
}));
app.patch("/api/admin/docs/:id", auth, wrap(async (req, res) => {
  const [d] = await q(`SELECT * FROM docs WHERE id=$1`, [num(req.params.id)]);
  if (!d) return res.status(404).json({ error: "Not found" });
  const status = str(req.body?.status, 20);
  if (!DOC_STATUS[d.kind].includes(status)) return res.status(400).json({ error: "Unknown status" });
  await q(`UPDATE docs SET status=$1 WHERE id=$2`, [status, d.id]);
  await markJobPaid({ ...d, status });
  res.json({ ok: true });
}));
app.post("/api/admin/docs/:id/invoice", auth, wrap(async (req, res) => {
  const [d] = await q(`SELECT * FROM docs WHERE id=$1 AND kind='quote'`, [num(req.params.id)]);
  if (!d) return res.status(404).json({ error: "Quote not found" });
  const t = new Date(), iso = (x) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`;
  const due = new Date(t.getFullYear(), t.getMonth(), t.getDate() + 7);
  const [n] = await q(`INSERT INTO docs (kind, number, token, customer_id, job_id, quote_id, issue_date, due_date, items, discount, total, notes, status) VALUES ('invoice',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'draft') RETURNING id, number`,
    [await nextNumber("invoice"), crypto.randomBytes(12).toString("base64url"), d.customer_id, d.job_id, d.id, iso(t), iso(due), JSON.stringify(d.items), d.discount, d.total, d.notes]);
  await q(`UPDATE docs SET status='accepted' WHERE id=$1`, [d.id]);
  res.json({ ok: true, id: n.id, number: n.number });
}));
app.delete("/api/admin/docs/:id", auth, wrap(async (req, res) => { await q(`DELETE FROM docs WHERE id=$1`, [num(req.params.id)]); res.json({ ok: true }); }));

// public view of one quote or invoice, by its unguessable link
app.get("/api/docs/:token", wrap(async (req, res) => {
  const [d] = await q(`SELECT * FROM docs WHERE token=$1`, [String(req.params.token).slice(0, 40)]);
  if (!d || d.status === "draft") return res.status(404).json({ error: "This document is not available." });
  const [c] = d.customer_id ? await q(`SELECT name, phone, email, area FROM customers WHERE id=$1`, [d.customer_id]) : [null];
  const [s] = await q(`SELECT value FROM settings WHERE key='content'`);
  const content = s ? s.value : DEFAULT_CONTENT;
  res.setHeader("Cache-Control", "no-store");
  res.json({ kind: d.kind, number: d.number, issue_date: d.issue_date, due_date: d.due_date, items: d.items, discount: num(d.discount), total: num(d.total),
    notes: d.notes, status: d.status, customer: c, business: content.contact || {}, payment: content.payment || "" });
}));

// pages
app.get("/healthz", (req, res) => res.send("ok"));
app.get("/d/:token", (req, res) => res.sendFile(path.join(__dirname, "public", "doc.html")));
app.get("/admin", (req, res) => res.sendFile(path.join(__dirname, "public", "admin.html")));
app.use(express.static(path.join(__dirname, "public"), { maxAge: PROD ? "1h" : 0 }));
app.use((err, req, res, next) => { console.error(err); res.status(500).json({ error: "Something went wrong. Please try again." }); });

const PORT = process.env.PORT || 3000;
initDb().then(() => app.listen(PORT, () => console.log("Ukani site running on port " + PORT)))
  .catch((e) => { console.error("Database setup failed", e); process.exit(1); });

module.exports = app;
