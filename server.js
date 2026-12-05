// Ukani Mobile Detailing: public site + admin backend (content, bookings, customers, jobs)
const express = require("express");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const path = require("path");
const { DEFAULT_CONTENT } = require("./content-defaults");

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

  const c = await q(`SELECT key FROM settings WHERE key='content'`);
  if (!c.length) await q(`INSERT INTO settings (key, value) VALUES ('content', $1)`, [JSON.stringify(DEFAULT_CONTENT)]);

  // First admin comes from environment variables, set in the Render dashboard.
  const admins = await q(`SELECT id FROM admins`);
  if (!admins.length && process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
    const hash = await bcrypt.hash(process.env.ADMIN_PASSWORD, 10);
    await q(`INSERT INTO admins (email, pass_hash) VALUES ($1, $2)`, [process.env.ADMIN_EMAIL.trim().toLowerCase(), hash]);
    console.log("Admin account created for", process.env.ADMIN_EMAIL);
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
    `INSERT INTO bookings (name, phone, service, size, area, preferred_date, notes) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [name, phone, str(b.service, 80), str(b.size, 40), str(b.area, 80), str(b.date, 20), str(b.notes, 500)]
  );
  res.json({ ok: true, id: r[0].id });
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
  res.json({
    newBookings: nb.n,
    jobsThisMonth: inMonth.length,
    paidThisMonth: inMonth.filter((j) => j.paid).reduce((s, j) => s + num(j.price), 0),
    unpaid: jobs.filter((j) => !j.paid && j.status === "done").reduce((s, j) => s + num(j.price), 0),
  });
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
    [c.id, b.id, b.service, b.size, b.preferred_date, num(req.body?.price), b.notes]);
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

// pages
app.get("/healthz", (req, res) => res.send("ok"));
app.get("/admin", (req, res) => res.sendFile(path.join(__dirname, "public", "admin.html")));
app.use(express.static(path.join(__dirname, "public"), { maxAge: PROD ? "1h" : 0 }));
app.use((err, req, res, next) => { console.error(err); res.status(500).json({ error: "Something went wrong. Please try again." }); });

const PORT = process.env.PORT || 3000;
initDb().then(() => app.listen(PORT, () => console.log("Ukani site running on port " + PORT)))
  .catch((e) => { console.error("Database setup failed", e); process.exit(1); });

module.exports = app;
