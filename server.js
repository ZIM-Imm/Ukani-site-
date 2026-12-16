// Signature Properties: public website + admin back end (CRM, listings, photos, content, users)
const express = require("express");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const fs = require("fs");
const path = require("path");

const PROD = process.env.NODE_ENV === "production";
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
const COOKIE = "sp_admin";
const SESSION_HOURS = 24 * 7;

// ---------- database ----------
let pool;
if (process.env.SP_MEMORY_DB) {
  const { newDb } = require("pg-mem");
  const { Pool } = newDb().adapters.createPg();
  pool = new Pool();
} else {
  const { Pool } = require("pg");
  const url = process.env.DATABASE_URL || "";
  pool = new Pool({ connectionString: url, ssl: process.env.DATABASE_SSL === "false" ? false : /@[^/]*\./.test(url) ? { rejectUnauthorized: false } : false });
}
const q = (text, params) => pool.query(text, params).then((r) => r.rows);

const DEFAULT_CONTENT = {
  heroTitle: "Find your place in Lusaka.",
  heroText: "Family homes, rentals and land across Lusaka, with a team that handles the viewing, the paperwork and the move.",
  heroPhoto: null,
  contact: { phone: "+260 966 873 334", whatsapp: "260966873334", email: "", address: "33 Omelo Mumba Road, Lusaka", hours: "Monday to Friday, 08:00 to 17:00", instagram: "signaturepropertieszambia" },
  usdToZmw: 21.16,
  aboutText: "Signature Properties is a Lusaka real estate firm registered with the Zambia Institute of Estate Agents and a member of the British Chamber of Commerce. We work with owners, buyers, tenants and relocating families across the city.",
  services: [
    ["Sales and leasing", "Pricing, marketing and viewings for owners; a shortlist that fits for buyers and tenants, through to signing."],
    ["Property management", "Tenant vetting, rent collection, inspections and maintenance, with clear monthly reporting."],
    ["Consultancy", "Valuation guidance, investment advice and due diligence before you commit to land or a build."],
    ["Relocation services", "For families and companies moving to Zambia: homes near schools and offices, settled quickly."],
  ],
};

async function initDb() {
  await q(`CREATE TABLE IF NOT EXISTS users (id SERIAL PRIMARY KEY, username TEXT UNIQUE NOT NULL, name TEXT, role TEXT NOT NULL DEFAULT 'admin', pass_hash TEXT NOT NULL, active BOOLEAN NOT NULL DEFAULT true, created_at TIMESTAMPTZ DEFAULT now())`);
  await q(`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value JSONB NOT NULL, updated_at TIMESTAMPTZ DEFAULT now())`);
  await q(`CREATE TABLE IF NOT EXISTS listings (id SERIAL PRIMARY KEY, ref TEXT UNIQUE NOT NULL, title TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'house', status TEXT NOT NULL DEFAULT 'sale', price NUMERIC DEFAULT 0, currency TEXT DEFAULT 'USD', beds INTEGER, baths INTEGER, size TEXT, location TEXT, description TEXT, features JSONB, tags JSONB, published BOOLEAN NOT NULL DEFAULT true, sort INTEGER DEFAULT 0, created_at TIMESTAMPTZ DEFAULT now())`);
  await q(`CREATE TABLE IF NOT EXISTS photos (id SERIAL PRIMARY KEY, listing_id INTEGER REFERENCES listings(id) ON DELETE CASCADE, sort INTEGER DEFAULT 0, mime TEXT NOT NULL, data TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT now())`);
  await q(`CREATE TABLE IF NOT EXISTS leads (id SERIAL PRIMARY KEY, name TEXT NOT NULL, phone TEXT, email TEXT, interest TEXT, listing_id INTEGER REFERENCES listings(id) ON DELETE SET NULL, budget TEXT, message TEXT, source TEXT DEFAULT 'website', stage TEXT NOT NULL DEFAULT 'new', assigned_to INTEGER REFERENCES users(id) ON DELETE SET NULL, created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now())`);
  await q(`CREATE TABLE IF NOT EXISTS lead_notes (id SERIAL PRIMARY KEY, lead_id INTEGER REFERENCES leads(id) ON DELETE CASCADE, user_id INTEGER REFERENCES users(id) ON DELETE SET NULL, text TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT now())`);
  await q(`CREATE TABLE IF NOT EXISTS viewings (id SERIAL PRIMARY KEY, lead_id INTEGER REFERENCES leads(id) ON DELETE CASCADE, listing_id INTEGER REFERENCES listings(id) ON DELETE SET NULL, view_date TEXT, view_time TEXT, status TEXT NOT NULL DEFAULT 'booked', notes TEXT, created_at TIMESTAMPTZ DEFAULT now())`);

  if (!(await q(`SELECT key FROM settings WHERE key='content'`)).length)
    await q(`INSERT INTO settings (key, value) VALUES ('content', $1)`, [JSON.stringify(DEFAULT_CONTENT)]);

  // First listings and photos come from the seed folder, once.
  if (!(await q(`SELECT id FROM listings LIMIT 1`)).length) {
    const seed = JSON.parse(fs.readFileSync(path.join(__dirname, "seed", "listings.json"), "utf8"));
    for (const [i, l] of seed.entries()) {
      const [row] = await q(`INSERT INTO listings (ref, title, type, status, price, currency, beds, baths, size, location, description, features, tags, sort) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
        [l.ref, l.title, l.type, l.status, l.price, l.currency, l.beds, l.baths, l.size, l.location, l.description, JSON.stringify(l.features || []), JSON.stringify(l.tags || []), i]);
      for (const [j, f] of (l.photos || []).entries()) {
        const data = fs.readFileSync(path.join(__dirname, "seed", "photos", f)).toString("base64");
        await q(`INSERT INTO photos (listing_id, sort, mime, data) VALUES ($1,$2,'image/webp',$3)`, [row.id, j, data]);
      }
    }
    console.log("Seeded", seed.length, "listings");
  }

  // Super Admin from environment variables (set in the hosting dashboard), created if that username is new.
  const su = (process.env.SUPER_ADMIN_USERNAME || "").trim(), sp = process.env.SUPER_ADMIN_PASSWORD;
  if (su && sp && !(await q(`SELECT id FROM users WHERE lower(username)=lower($1)`, [su])).length) {
    await q(`INSERT INTO users (username, name, role, pass_hash) VALUES ($1,$1,'super',$2)`, [su, await bcrypt.hash(sp, 10)]);
    console.log("Super Admin account created:", su);
  }
}

// ---------- helpers ----------
const sign = (d) => crypto.createHmac("sha256", SECRET).update(d).digest("base64url");
const makeToken = (id) => { const b = Buffer.from(JSON.stringify({ id, exp: Date.now() + SESSION_HOURS * 3600e3 })).toString("base64url"); return b + "." + sign(b); };
function readToken(t) {
  if (!t || !t.includes(".")) return null;
  const [b, s] = t.split("."), g = sign(b);
  if (s.length !== g.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(g))) return null;
  try { const d = JSON.parse(Buffer.from(b, "base64url").toString()); return d.exp > Date.now() ? d : null; } catch { return null; }
}
const cookies = (req) => Object.fromEntries((req.headers.cookie || "").split(";").map((c) => c.trim().split("=")).filter((p) => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join("="))]));
const setSession = (res, t, age) => res.setHeader("Set-Cookie", `${COOKIE}=${t}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${PROD ? "; Secure" : ""}`);
const str = (v, max = 200) => (v == null ? null : String(v).trim().slice(0, max) || null);
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const intOrNull = (v) => (v === "" || v == null || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const hits = new Map();
const limit = (key, max, ms) => { const now = Date.now(), h = (hits.get(key) || []).filter((t) => now - t < ms); h.push(now); hits.set(key, h); return h.length > max; };
const STAGES = ["new", "contacted", "viewing", "negotiating", "won", "lost"];

// ---------- app ----------
const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "12mb" }));
app.use((req, res, next) => { res.setHeader("X-Content-Type-Options", "nosniff"); res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin"); res.setHeader("X-Frame-Options", "SAMEORIGIN"); next(); });

const auth = wrap(async (req, res, next) => {
  const d = readToken(cookies(req)[COOKIE]);
  const [u] = d ? await q(`SELECT id, username, name, role, active FROM users WHERE id=$1`, [d.id]) : [];
  if (!u || !u.active) return res.status(401).json({ error: "Please sign in" });
  req.user = u; next();
});
const superOnly = (req, res, next) => (req.user.role === "super" ? next() : res.status(403).json({ error: "Only the Super Admin can do this." }));

// ---------- public ----------
async function publicListings(includeHidden) {
  const ls = await q(`SELECT * FROM listings ${includeHidden ? "" : "WHERE published=true"} ORDER BY sort, id`);
  const ps = await q(`SELECT id, listing_id, sort FROM photos WHERE listing_id IS NOT NULL ORDER BY sort, id`);
  return ls.map((l) => ({ ...l, price: num(l.price), photos: ps.filter((p) => p.listing_id === l.id).map((p) => p.id) }));
}
app.get("/api/site", wrap(async (req, res) => {
  const [c] = await q(`SELECT value FROM settings WHERE key='content'`);
  res.setHeader("Cache-Control", "no-store");
  res.json({ content: c ? c.value : DEFAULT_CONTENT, listings: (await publicListings(false)).map(({ created_at, sort, ...l }) => l) });
}));
app.get("/photos/:id", wrap(async (req, res) => {
  const [p] = await q(`SELECT mime, data FROM photos WHERE id=$1`, [num(req.params.id)]);
  if (!p) return res.status(404).end();
  res.setHeader("Content-Type", p.mime); res.setHeader("Cache-Control", "public, max-age=604800, immutable");
  res.end(Buffer.from(p.data, "base64"));
}));
app.post("/api/enquiries", wrap(async (req, res) => {
  if (limit("e:" + req.ip, 6, 10 * 60e3)) return res.status(429).json({ error: "Too many requests. Please try again later or WhatsApp us." });
  const b = req.body || {};
  if (b.website) return res.json({ ok: true });
  const name = str(b.name, 80), phone = str(b.phone, 30);
  if (!name || !phone || !/^[+\d][\d\s-]{6,}$/.test(phone)) return res.status(400).json({ error: "Please add your name and a phone number we can reach." });
  const [l] = b.ref ? await q(`SELECT id FROM listings WHERE ref=$1`, [str(b.ref, 20)]) : [];
  await q(`INSERT INTO leads (name, phone, email, interest, listing_id, message, source) VALUES ($1,$2,$3,$4,$5,$6,'website')`,
    [name, phone, str(b.email, 120), str(b.interest, 40), l ? l.id : null, str(b.message, 1000)]);
  res.json({ ok: true });
}));

// ---------- auth ----------
app.post("/api/login", wrap(async (req, res) => {
  if (limit("l:" + req.ip, 8, 15 * 60e3)) return res.status(429).json({ error: "Too many attempts. Wait 15 minutes and try again." });
  const un = str(req.body?.username, 80) || "", pw = String(req.body?.password || "");
  const [u] = await q(`SELECT id, pass_hash, active FROM users WHERE lower(username)=lower($1)`, [un]);
  if (!u || !u.active || !(await bcrypt.compare(pw, u.pass_hash))) return res.status(401).json({ error: "Username or password is incorrect." });
  setSession(res, makeToken(u.id), SESSION_HOURS * 3600); res.json({ ok: true });
}));
app.post("/api/logout", (req, res) => { setSession(res, "", 0); res.json({ ok: true }); });
app.get("/api/me", auth, (req, res) => res.json(req.user));
app.post("/api/me/password", auth, wrap(async (req, res) => {
  const { current, next: nw } = req.body || {};
  if (!nw || String(nw).length < 10) return res.status(400).json({ error: "New password must be at least 10 characters." });
  const [u] = await q(`SELECT pass_hash FROM users WHERE id=$1`, [req.user.id]);
  if (!(await bcrypt.compare(String(current || ""), u.pass_hash))) return res.status(400).json({ error: "Current password is incorrect." });
  await q(`UPDATE users SET pass_hash=$1 WHERE id=$2`, [await bcrypt.hash(String(nw), 10), req.user.id]); res.json({ ok: true });
}));

// ---------- users (Super Admin only) ----------
app.get("/api/admin/users", auth, wrap(async (req, res) => res.json(await q(`SELECT id, username, name, role, active, created_at FROM users ORDER BY id`))));
app.post("/api/admin/users", auth, superOnly, wrap(async (req, res) => {
  const b = req.body || {}, un = str(b.username, 60), pw = String(b.password || ""), role = b.role === "super" ? "super" : "admin";
  if (!un) return res.status(400).json({ error: "Username is required." });
  if (pw.length < 10) return res.status(400).json({ error: "Password must be at least 10 characters." });
  if ((await q(`SELECT id FROM users WHERE lower(username)=lower($1)`, [un])).length) return res.status(400).json({ error: "That username is taken." });
  await q(`INSERT INTO users (username, name, role, pass_hash) VALUES ($1,$2,$3,$4)`, [un, str(b.name, 80) || un, role, await bcrypt.hash(pw, 10)]); res.json({ ok: true });
}));
app.put("/api/admin/users/:id", auth, superOnly, wrap(async (req, res) => {
  const id = num(req.params.id), b = req.body || {};
  const [u] = await q(`SELECT * FROM users WHERE id=$1`, [id]); if (!u) return res.status(404).json({ error: "Not found" });
  const role = b.role === "super" ? "super" : b.role === "admin" ? "admin" : u.role, active = b.active == null ? u.active : !!b.active;
  if (id === req.user.id && (role !== "super" || !active)) return res.status(400).json({ error: "You can't demote or disable your own account." });
  await q(`UPDATE users SET name=$1, role=$2, active=$3 WHERE id=$4`, [str(b.name, 80) || u.name, role, active, id]);
  if (b.password) { if (String(b.password).length < 10) return res.status(400).json({ error: "Password must be at least 10 characters." }); await q(`UPDATE users SET pass_hash=$1 WHERE id=$2`, [await bcrypt.hash(String(b.password), 10), id]); }
  res.json({ ok: true });
}));
app.delete("/api/admin/users/:id", auth, superOnly, wrap(async (req, res) => {
  const id = num(req.params.id);
  if (id === req.user.id) return res.status(400).json({ error: "You can't delete your own account." });
  const [{ n }] = await q(`SELECT count(*)::int AS n FROM users WHERE role='super' AND active=true AND id<>$1`, [id]);
  const [u] = await q(`SELECT role FROM users WHERE id=$1`, [id]);
  if (u && u.role === "super" && n < 1) return res.status(400).json({ error: "Keep at least one Super Admin." });
  await q(`DELETE FROM users WHERE id=$1`, [id]); res.json({ ok: true });
}));

// ---------- CRM: leads, notes, viewings ----------
app.get("/api/admin/stats", auth, wrap(async (req, res) => {
  const leads = await q(`SELECT stage, created_at FROM leads`);
  const t = new Date(), today = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
  const vs = await q(`SELECT view_date, status FROM viewings`);
  const ls = await q(`SELECT published FROM listings`);
  res.json({ newLeads: leads.filter((l) => l.stage === "new").length, openLeads: leads.filter((l) => !["won", "lost"].includes(l.stage)).length,
    won: leads.filter((l) => l.stage === "won").length, upcomingViewings: vs.filter((v) => v.status === "booked" && (v.view_date || "") >= today).length,
    liveListings: ls.filter((l) => l.published).length, hiddenListings: ls.filter((l) => !l.published).length,
    byStage: Object.fromEntries(STAGES.map((s) => [s, leads.filter((l) => l.stage === s).length])) });
}));
app.get("/api/admin/leads", auth, wrap(async (req, res) => {
  const ls = await q(`SELECT * FROM leads ORDER BY id DESC LIMIT 2000`);
  const props = await q(`SELECT id, ref, title FROM listings`), us = await q(`SELECT id, name FROM users`);
  const notes = await q(`SELECT lead_id, count(*)::int AS n FROM lead_notes GROUP BY lead_id`);
  res.json(ls.map((l) => { const p = props.find((x) => x.id === l.listing_id); return { ...l, listing: p ? `${p.title} (${p.ref})` : null, assigned: us.find((u) => u.id === l.assigned_to)?.name || null, notes: notes.find((n) => n.lead_id === l.id)?.n || 0 }; }));
}));
const leadFields = (b) => [str(b.name, 80), str(b.phone, 30), str(b.email, 120), str(b.interest, 40), b.listing_id ? num(b.listing_id) : null, str(b.budget, 60), str(b.message, 1000), str(b.source, 40) || "manual", STAGES.includes(b.stage) ? b.stage : "new", b.assigned_to ? num(b.assigned_to) : null];
app.post("/api/admin/leads", auth, wrap(async (req, res) => {
  const f = leadFields(req.body || {}); if (!f[0]) return res.status(400).json({ error: "Name is required." });
  const [l] = await q(`INSERT INTO leads (name, phone, email, interest, listing_id, budget, message, source, stage, assigned_to) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`, f); res.json({ ok: true, id: l.id });
}));
app.put("/api/admin/leads/:id", auth, wrap(async (req, res) => {
  const f = leadFields(req.body || {}); if (!f[0]) return res.status(400).json({ error: "Name is required." });
  const [old] = await q(`SELECT stage FROM leads WHERE id=$1`, [num(req.params.id)]);
  await q(`UPDATE leads SET name=$1, phone=$2, email=$3, interest=$4, listing_id=$5, budget=$6, message=$7, source=$8, stage=$9, assigned_to=$10, updated_at=now() WHERE id=$11`, [...f, num(req.params.id)]);
  if (old && old.stage !== f[8]) await q(`INSERT INTO lead_notes (lead_id, user_id, text) VALUES ($1,$2,$3)`, [num(req.params.id), req.user.id, `Stage changed from ${old.stage} to ${f[8]}`]);
  res.json({ ok: true });
}));
app.patch("/api/admin/leads/:id", auth, wrap(async (req, res) => {
  const stage = str(req.body?.stage, 20); if (!STAGES.includes(stage)) return res.status(400).json({ error: "Unknown stage" });
  const [old] = await q(`SELECT stage FROM leads WHERE id=$1`, [num(req.params.id)]);
  await q(`UPDATE leads SET stage=$1, updated_at=now() WHERE id=$2`, [stage, num(req.params.id)]);
  if (old && old.stage !== stage) await q(`INSERT INTO lead_notes (lead_id, user_id, text) VALUES ($1,$2,$3)`, [num(req.params.id), req.user.id, `Stage changed from ${old.stage} to ${stage}`]);
  res.json({ ok: true });
}));
app.delete("/api/admin/leads/:id", auth, wrap(async (req, res) => { await q(`DELETE FROM leads WHERE id=$1`, [num(req.params.id)]); res.json({ ok: true }); }));
app.get("/api/admin/leads/:id/notes", auth, wrap(async (req, res) => {
  const ns = await q(`SELECT * FROM lead_notes WHERE lead_id=$1 ORDER BY id DESC`, [num(req.params.id)]), us = await q(`SELECT id, name FROM users`);
  res.json(ns.map((n) => ({ ...n, by: us.find((u) => u.id === n.user_id)?.name || "" })));
}));
app.post("/api/admin/leads/:id/notes", auth, wrap(async (req, res) => {
  const t = str(req.body?.text, 2000); if (!t) return res.status(400).json({ error: "Write a note first." });
  await q(`INSERT INTO lead_notes (lead_id, user_id, text) VALUES ($1,$2,$3)`, [num(req.params.id), req.user.id, t]); res.json({ ok: true });
}));
app.get("/api/admin/viewings", auth, wrap(async (req, res) => {
  const vs = await q(`SELECT * FROM viewings ORDER BY view_date, view_time, id`);
  const ls = await q(`SELECT id, name, phone FROM leads`), ps = await q(`SELECT id, ref, title FROM listings`);
  res.json(vs.map((v) => { const l = ls.find((x) => x.id === v.lead_id), p = ps.find((x) => x.id === v.listing_id); return { ...v, lead_name: l?.name || null, lead_phone: l?.phone || null, listing: p ? `${p.title} (${p.ref})` : null }; }));
}));
const VST = ["booked", "done", "no-show", "cancelled"];
const viewFields = (b) => [b.lead_id ? num(b.lead_id) : null, b.listing_id ? num(b.listing_id) : null, str(b.view_date, 20), str(b.view_time, 10), VST.includes(b.status) ? b.status : "booked", str(b.notes, 1000)];
app.post("/api/admin/viewings", auth, wrap(async (req, res) => {
  const f = viewFields(req.body || {}); if (!f[2]) return res.status(400).json({ error: "Choose a date." });
  await q(`INSERT INTO viewings (lead_id, listing_id, view_date, view_time, status, notes) VALUES ($1,$2,$3,$4,$5,$6)`, f);
  if (f[0]) { await q(`UPDATE leads SET stage='viewing', updated_at=now() WHERE id=$1 AND stage IN ('new','contacted')`, [f[0]]); await q(`INSERT INTO lead_notes (lead_id, user_id, text) VALUES ($1,$2,$3)`, [f[0], req.user.id, `Viewing booked for ${f[2]}${f[3] ? " at " + f[3] : ""}`]); }
  res.json({ ok: true });
}));
app.put("/api/admin/viewings/:id", auth, wrap(async (req, res) => { const f = viewFields(req.body || {}); await q(`UPDATE viewings SET lead_id=$1, listing_id=$2, view_date=$3, view_time=$4, status=$5, notes=$6 WHERE id=$7`, [...f, num(req.params.id)]); res.json({ ok: true }); }));
app.delete("/api/admin/viewings/:id", auth, wrap(async (req, res) => { await q(`DELETE FROM viewings WHERE id=$1`, [num(req.params.id)]); res.json({ ok: true }); }));

// ---------- listings and photos ----------
app.get("/api/admin/listings", auth, wrap(async (req, res) => res.json(await publicListings(true))));
const TYPES = ["house", "apartment", "estate", "land", "commercial"];
const listingFields = (b) => [str(b.title, 120), TYPES.includes(b.type) ? b.type : "house", b.status === "rent" ? "rent" : "sale", num(b.price), b.currency === "ZMW" ? "ZMW" : b.currency === "" ? "" : "USD", intOrNull(b.beds), intOrNull(b.baths), str(b.size, 40), str(b.location, 120), str(b.description, 4000),
  JSON.stringify((Array.isArray(b.features) ? b.features : []).map((x) => str(x, 80)).filter(Boolean).slice(0, 30)), JSON.stringify((Array.isArray(b.tags) ? b.tags : []).map((x) => str(x, 30)).filter(Boolean).slice(0, 4)), b.published !== false];
app.post("/api/admin/listings", auth, wrap(async (req, res) => {
  const f = listingFields(req.body || {}); if (!f[0]) return res.status(400).json({ error: "Title is required." });
  const refs = await q(`SELECT ref FROM listings`), next = refs.reduce((m, r) => Math.max(m, parseInt(String(r.ref).replace(/\D/g, ""), 10) || 0), 100) + 1;
  const [{ s }] = await q(`SELECT coalesce(max(sort),0)+1 AS s FROM listings`);
  const [l] = await q(`INSERT INTO listings (ref, title, type, status, price, currency, beds, baths, size, location, description, features, tags, published, sort) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id, ref`, ["SP-" + next, ...f, s]);
  res.json({ ok: true, id: l.id, ref: l.ref });
}));
app.put("/api/admin/listings/:id", auth, wrap(async (req, res) => {
  const f = listingFields(req.body || {}); if (!f[0]) return res.status(400).json({ error: "Title is required." });
  await q(`UPDATE listings SET title=$1, type=$2, status=$3, price=$4, currency=$5, beds=$6, baths=$7, size=$8, location=$9, description=$10, features=$11, tags=$12, published=$13 WHERE id=$14`, [...f, num(req.params.id)]); res.json({ ok: true });
}));
app.post("/api/admin/listings/:id/move", auth, wrap(async (req, res) => {
  const ls = await q(`SELECT id FROM listings ORDER BY sort, id`), i = ls.findIndex((l) => l.id === num(req.params.id)), j = i + (req.body?.dir < 0 ? -1 : 1);
  if (i < 0 || j < 0 || j >= ls.length) return res.json({ ok: true });
  [ls[i], ls[j]] = [ls[j], ls[i]];
  for (const [k, l] of ls.entries()) await q(`UPDATE listings SET sort=$1 WHERE id=$2`, [k, l.id]);
  res.json({ ok: true });
}));
app.delete("/api/admin/listings/:id", auth, wrap(async (req, res) => { await q(`DELETE FROM listings WHERE id=$1`, [num(req.params.id)]); res.json({ ok: true }); }));
const ALLOWED = ["image/jpeg", "image/png", "image/webp"];
app.post("/api/admin/photos", auth, wrap(async (req, res) => {
  const b = req.body || {}, m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(String(b.data || ""));
  if (!m || !ALLOWED.includes(m[1])) return res.status(400).json({ error: "Upload a JPG, PNG or WebP photo." });
  if (m[2].length > 8e6) return res.status(400).json({ error: "That photo is too large." });
  const lid = b.listing_id ? num(b.listing_id) : null;
  const sibs = lid ? await q(`SELECT sort FROM photos WHERE listing_id=$1`, [lid]) : await q(`SELECT sort FROM photos WHERE listing_id IS NULL`);
  const s = sibs.reduce((m, p) => Math.max(m, p.sort), -1) + 1;
  const [p] = await q(`INSERT INTO photos (listing_id, sort, mime, data) VALUES ($1,$2,$3,$4) RETURNING id`, [lid, s, m[1], m[2]]);
  res.json({ ok: true, id: p.id });
}));
app.put("/api/admin/listings/:id/photos", auth, wrap(async (req, res) => {
  const order = (Array.isArray(req.body?.order) ? req.body.order : []).map(num);
  for (const [i, pid] of order.entries()) await q(`UPDATE photos SET sort=$1 WHERE id=$2 AND listing_id=$3`, [i, pid, num(req.params.id)]);
  res.json({ ok: true });
}));
app.delete("/api/admin/photos/:id", auth, wrap(async (req, res) => { await q(`DELETE FROM photos WHERE id=$1`, [num(req.params.id)]); res.json({ ok: true }); }));

// ---------- site content ----------
app.put("/api/admin/content", auth, wrap(async (req, res) => {
  const c = req.body; if (!c || !c.contact || !Array.isArray(c.services)) return res.status(400).json({ error: "Content is incomplete." });
  await q(`UPDATE settings SET value=$1, updated_at=now() WHERE key='content'`, [JSON.stringify(c)]); res.json({ ok: true });
}));

// ---------- pages ----------
app.get("/healthz", (req, res) => res.send("ok"));
app.get("/admin", (req, res) => res.sendFile(path.join(__dirname, "public", "admin.html")));
app.use(express.static(path.join(__dirname, "public"), { maxAge: PROD ? "1h" : 0 }));
app.use((err, req, res, next) => { console.error(err); res.status(500).json({ error: "Something went wrong. Please try again." }); });

const PORT = process.env.PORT || 3000;
initDb().then(() => app.listen(PORT, () => console.log("Signature Properties running on port " + PORT))).catch((e) => { console.error("Database setup failed", e); process.exit(1); });
