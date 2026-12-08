// Shared app logic used by both the local server (server.js) and the Vercel function (api/[...path].js).
const crypto = require("crypto");
const { store, redisConfigured, postgresConfigured, onVercel } = require("./store");

const env = process.env;
const API_VERSION = env.GRAPH_API_VERSION || "v21.0";
const GRAPH_BASE = (env.GRAPH_BASE_URL || "https://graph.facebook.com").replace(/\/$/, "");
const APP_PASSWORD = env.APP_PASSWORD || "";
const CRON_SECRET = env.CRON_SECRET || "";

// ---- WhatsApp Cloud API credentials ----
// From the environment (Vercel settings / .env) if set; otherwise saved by an admin on the Setup page,
// stored encrypted (AES-256-GCM) in the database under settings:whatsapp.
const ENV_TOKEN = env.WHATSAPP_TOKEN || "";
const ENV_PHONE_ID = env.WHATSAPP_PHONE_NUMBER_ID || "";
const credsFromEnv = Boolean(ENV_TOKEN || ENV_PHONE_ID);
let TOKEN = ENV_TOKEN;
let PHONE_NUMBER_ID = ENV_PHONE_ID;
let credsSource = credsFromEnv ? "env" : null;
let credsLoadedAt = 0;
const CREDS_CACHE_MS = 30000;
const apiConfigured = () => Boolean(TOKEN && PHONE_NUMBER_ID);

const settingsKey = () => crypto.createHash("sha256").update("wa-settings:" + (env.SETTINGS_SECRET || env.SESSION_SECRET || "") + ":" + APP_PASSWORD).digest();
function encryptSecret(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", settingsKey(), iv);
  const data = Buffer.concat([c.update(String(text), "utf8"), c.final()]);
  return [iv, c.getAuthTag(), data].map((b) => b.toString("base64")).join(".");
}
function decryptSecret(blob) {
  const [iv, tag, data] = String(blob).split(".").map((s) => Buffer.from(s, "base64"));
  const d = crypto.createDecipheriv("aes-256-gcm", settingsKey(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString("utf8");
}

// Refresh the credentials saved in the app (cached for 30 s; env values always win)
let credsError = null;
async function loadCreds(force) {
  if (credsFromEnv || !store) return;
  if (!force && Date.now() - credsLoadedAt < CREDS_CACHE_MS) return;
  credsLoadedAt = Date.now();
  try {
    const s = await store.get("settings:whatsapp");
    credsError = null;
    if (!s) { TOKEN = ""; PHONE_NUMBER_ID = ""; credsSource = null; return; }
    PHONE_NUMBER_ID = s.phoneNumberId || "";
    try { TOKEN = s.token ? decryptSecret(s.token) : ""; }
    catch { TOKEN = ""; credsError = "The saved access token can't be read (APP_PASSWORD changed?). Enter it again on the Setup page."; }
    credsSource = "app";
  } catch (e) {
    credsError = "Could not read WhatsApp settings: " + e.message;
  }
}

// ---- Telegram (the user's own account; see lib/telegram.js) ----
const tg = require("./telegram").createTelegram({ store, encryptSecret, decryptSecret, log: (...a) => log(...a) });
const channelOf = (c) => (c && c.channel === "telegram" ? "telegram" : "whatsapp");
const channelReady = async (ch) => (ch === "telegram" ? tg.ready() : apiConfigured());
const notReadyText = (ch) => (ch === "telegram" ? "Telegram account not connected" : "Cloud API not configured");
// Do-not-contact keys of a contact: its number (digits) and, for Telegram, tg:<id> or tg:<username>
function contactKeys(ct) {
  const keys = [];
  if (ct.phone) keys.push(ct.phone);
  const t = String(ct.tg || "");
  const m = /^u:(\d+):/.exec(t);
  if (m) keys.push("tg:" + m[1]);
  else if (/^@/.test(t)) keys.push("tg:" + t.slice(1).toLowerCase());
  return keys;
}
// On the do-not-contact list under any of its keys (number, Telegram id or username)
const isBlocked = (set, ct) => contactKeys(ct).some((k) => set.has(k));

// On Vercel a function may run for maxDuration seconds (vercel.json). A run stops sending
// a bit before that and continues on the next cron call.
const RUN_BUDGET_MS = onVercel ? (Number(env.RUN_BUDGET_SECONDS) || 270) * 1000 : Infinity;
// A scheduled run found more than this late is skipped instead of sent late
const MISSED_GRACE_MS = (Number(env.MISSED_GRACE_HOURS) || 6) * 3600000;
// Vercel rejects request bodies over 4.5 MB
const VERCEL_BODY_LIMIT = 4.4 * 1024 * 1024;

function log(...a) { console.log(new Date().toISOString(), "-", ...a); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sendJson(res, status, obj, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers });
  res.end(JSON.stringify(obj));
}

function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(new Error("File too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readBody(req, limit = 1e6) {
  const buf = await readRaw(req, limit);
  return buf.length ? JSON.parse(buf.toString("utf8")) : {};
}

// ======================= Login and user accounts =======================
// Users are stored as user:<username> = { username, name, role: "admin"|"user", salt, hash, pwv, mustChange,
// createdAt, createdBy, lastLoginAt }. Passwords are scrypt hashes; pwv changes on every password change,
// which signs out that user's other sessions.
// The first admin is APP_USERNAME (default "admin") with the APP_PASSWORD from the environment. That login
// also works later as a recovery login for that admin (and then asks for a new password).
// With no database, only that one APP_USERNAME / APP_PASSWORD login exists.
// On Vercel the app is public, so it refuses to work until APP_PASSWORD is set.

const ADMIN_USERNAME = String(env.APP_USERNAME || "admin").trim().toLowerCase();
const authRequired = Boolean(APP_PASSWORD) || onVercel;
const authMisconfigured = onVercel && !APP_PASSWORD;
const SESSION_DAYS = 30;
const MAX_FAILS = 5;
const LOCK_SECONDS = 600;
const sessionKey = crypto.createHash("sha256").update("wa-session:" + (env.SESSION_SECRET || "") + ":" + APP_PASSWORD).digest();
const sign = (s) => crypto.createHmac("sha256", sessionKey).update(s).digest("base64url");
const USERNAME_RE = /^[a-z0-9._-]{3,32}$/;

function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function getCookie(req, name) {
  const m = String(req.headers.cookie || "").match(new RegExp("(?:^|;\\s*)" + name + "=([^;]+)"));
  return m ? decodeURIComponent(m[1]) : null;
}

function cookieAttrs(req) {
  const secure = onVercel || req.headers["x-forwarded-proto"] === "https";
  return `Path=/; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`;
}

// Async scrypt: runs in Node's thread pool, so logins don't hold up the server for everyone else
const scryptAsync = (p, salt) => new Promise((ok, fail) => crypto.scrypt(p, salt, 32, (e, k) => (e ? fail(e) : ok(k))));
async function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = (await scryptAsync(String(password), salt)).toString("hex");
  return { salt, hash };
}
async function checkPassword(user, password) {
  if (!user?.salt || !user?.hash) return false;
  const { hash } = await hashPassword(password || "", user.salt);
  return crypto.timingSafeEqual(Buffer.from(hash, "hex"), Buffer.from(user.hash, "hex"));
}
function passwordProblem(p) {
  if (String(p || "").length < 8) return "Password must be at least 8 characters";
  if (String(p).length > 200) return "Password is too long";
  return null;
}
// Readable one-time password for admin resets (no look-alike characters)
function tempPassword() {
  const chars = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from(crypto.randomBytes(12), (b) => chars[b % chars.length]).join("");
}

const getUser = async (u) => (store ? store.get("user:" + u) : null);
const saveUser = async (user) => store.set("user:" + user.username, user);
async function userNames() { const a = store && (await store.get("users")); return Array.isArray(a) ? a : []; }
// Access period: a user (never an admin) can have an end date; after it they can't log in
const EXPIRED_MSG = "Your plan has expired. Contact your admin to renew it.";
const userExpiresAt = (u) => (u.role !== "admin" && u.expiresAt ? u.expiresAt : null);
const isExpired = (u) => { const e = userExpiresAt(u); return Boolean(e && Date.parse(e) <= Date.now()); };
// An end date from the admin: null (no limit) or an ISO time in the future, at most 10 years ahead
function parseExpiry(v) {
  if (v == null || v === "") return { value: null };
  const t = Date.parse(v);
  if (!Number.isFinite(t)) return { error: "Choose a valid end date" };
  if (t <= Date.now()) return { error: "The end date must be in the future" };
  if (t > Date.now() + 3660 * 86400000) return { error: "The end date is too far ahead (max 10 years)" };
  return { value: new Date(t).toISOString() };
}
// Contact details every account fills in once, after its first login
const PROFILE_FIELDS = ["phone", "email", "country", "state"];
const profileOf = (u) => { const p = u.profile || {}; return { phone: p.phone || "", email: p.email || "", country: p.country || "", state: p.state || "" }; };
const profileComplete = (u) => PROFILE_FIELDS.every((k) => profileOf(u)[k]);
function checkProfile(b) {
  const name = String(b.name || "").trim().replace(/\s+/g, " ");
  const phone = String(b.phone || "").trim().replace(/[\s\-().]/g, "");
  const email = String(b.email || "").trim().toLowerCase();
  const country = String(b.country || "").trim().replace(/\s+/g, " ");
  const state = String(b.state || "").trim().replace(/\s+/g, " ");
  if (name.length < 2 || name.length > 60) return { error: "Enter your full name (2–60 characters)" };
  if (!/^\+?\d{7,15}$/.test(phone)) return { error: "Enter a valid contact number (7–15 digits, e.g. +91 98765 43210)" };
  if (email.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return { error: "Enter a valid email address" };
  if (!country || country.length > 60) return { error: "Choose your country" };
  if (!state || state.length > 60) return { error: "Enter your state" };
  return { name, profile: { phone, email, country, state } };
}
const publicUser = (u) => ({ username: u.username, name: u.name || u.username, role: u.role, mustChange: Boolean(u.mustChange), expiresAt: userExpiresAt(u), profile: profileOf(u), needsProfile: Boolean(store) && !profileComplete(u) });

function makeSession(username, pwv) {
  const exp = String(Date.now() + SESSION_DAYS * 86400000);
  const u = Buffer.from(username).toString("base64url");
  const body = `${u}.${exp}.${pwv}`;
  return `${body}.${sign(body)}`;
}
const sessionCookie = (req, value) => `wa_session=${value}; Max-Age=${SESSION_DAYS * 86400}; ${cookieAttrs(req)}`;

// The logged-in user for this request, or null
async function currentUser(req) {
  if (!authRequired) return { username: "local", name: "Local", role: "admin", mustChange: false };
  if (authMisconfigured) return null;
  const v = getCookie(req, "wa_session");
  if (!v) return null;
  const parts = v.split(".");
  if (parts.length !== 4) return null;
  const [u, exp, pwv, sig] = parts;
  if (!(Number(exp) > Date.now()) || !safeEqual(sig, sign(`${u}.${exp}.${pwv}`))) return null;
  const username = Buffer.from(u, "base64url").toString();
  if (pwv === "env") return username === ADMIN_USERNAME && !store ? { username, name: "Admin", role: "admin", mustChange: false } : null;
  const user = await getUser(username);
  if (!user || String(user.pwv) !== pwv) return null; // deleted, or password changed since
  if (isExpired(user)) { req.authExpired = true; return null; } // access period over: logged out
  return publicUser(user);
}

async function handleLogin(req, res) {
  if (authMisconfigured) return sendJson(res, 503, { ok: false, error: "Set the APP_PASSWORD environment variable in Vercel, then redeploy." });
  if (!authRequired) return sendJson(res, 200, { ok: true, user: await currentUser(req) });
  let b;
  try { b = await readBody(req); } catch { return sendJson(res, 400, { ok: false, error: "Invalid JSON" }); }
  const username = String(b.username || "").trim().toLowerCase();
  const password = String(b.password || "");
  const bad = async () => {
    if (store && username) await store.set("fail:" + username, ((await store.get("fail:" + username)) || 0) + 1, LOCK_SECONDS);
    await sleep(700); // slow down guessing
    return sendJson(res, 401, { ok: false, error: "Wrong username or password" });
  };
  if (!username || !password) return sendJson(res, 400, { ok: false, error: "Enter your username and password" });
  if (store && ((await store.get("fail:" + username)) || 0) >= MAX_FAILS) {
    return sendJson(res, 429, { ok: false, error: "Too many wrong tries. Wait 10 minutes, or ask your admin." });
  }

  // No database: one login from the environment
  if (!store) {
    if (username !== ADMIN_USERNAME || !safeEqual(password, APP_PASSWORD)) return bad();
    return sendJson(res, 200, { ok: true, user: { username, name: "Admin", role: "admin", mustChange: false } }, { "Set-Cookie": sessionCookie(req, makeSession(username, "env")) });
  }

  let user = await getUser(username);
  let recovery = false;
  if (!(user && (await checkPassword(user, password)))) {
    // The environment admin login: creates the first admin, or works as a recovery login for that admin
    if (username === ADMIN_USERNAME && safeEqual(password, APP_PASSWORD)) {
      if (!user) {
        user = { username, name: "Admin", role: "admin", ...(await hashPassword(password)), pwv: 1, mustChange: false, createdAt: new Date().toISOString(), createdBy: "setup" };
        await store.listAdd("users", username);
        log(`User "${username}" created from APP_PASSWORD`);
      } else {
        recovery = true;
        user.mustChange = true; // recovery login: choose a new password now
      }
    } else {
      return bad();
    }
  }
  // Right password, but the access period is over (checked after the password, so it reveals nothing)
  if (isExpired(user)) {
    await store.del("fail:" + username);
    return sendJson(res, 403, { ok: false, expired: true, error: EXPIRED_MSG });
  }
  user.lastLoginAt = new Date().toISOString();
  await saveUser(user);
  await store.del("fail:" + username);
  if (recovery) log(`Recovery login for "${username}"`);
  return sendJson(res, 200, { ok: true, user: publicUser(user) }, { "Set-Cookie": sessionCookie(req, makeSession(username, user.pwv)) });
}

function handleLogout(req, res) {
  sendJson(res, 200, { ok: true }, { "Set-Cookie": `wa_session=; Max-Age=0; ${cookieAttrs(req)}` });
}

// Change your own password (also used after an admin reset or a recovery login)
async function handleChangePassword(req, res, me) {
  if (!store) return sendJson(res, 400, { ok: false, error: "Without a database, change APP_PASSWORD in Vercel instead." });
  let b;
  try { b = await readBody(req); } catch { return sendJson(res, 400, { ok: false, error: "Invalid JSON" }); }
  const user = await getUser(me.username);
  if (!user) return sendJson(res, 404, { ok: false, error: "User not found" });
  if (!user.mustChange && !(await checkPassword(user, b.current))) return sendJson(res, 400, { ok: false, error: "Your current password is not right" });
  const problem = passwordProblem(b.next);
  if (problem) return sendJson(res, 400, { ok: false, error: problem });
  if (await checkPassword(user, b.next)) return sendJson(res, 400, { ok: false, error: "Choose a password different from the old one" });
  Object.assign(user, await hashPassword(b.next), { pwv: (Number(user.pwv) || 0) + 1, mustChange: false, passwordChangedAt: new Date().toISOString() });
  await saveUser(user);
  log(`User "${user.username}" changed their password`);
  // new session cookie, since the old one carries the old password version
  return sendJson(res, 200, { ok: true, user: publicUser(user) }, { "Set-Cookie": sessionCookie(req, makeSession(user.username, user.pwv)) });
}

// Fill in or update your own profile
async function handleProfile(req, res, me) {
  if (!store) return sendJson(res, 400, { ok: false, error: "Profiles need a database." });
  let b;
  try { b = await readBody(req); } catch { return sendJson(res, 400, { ok: false, error: "Invalid JSON" }); }
  const user = await getUser(me.username);
  if (!user) return sendJson(res, 404, { ok: false, error: "User not found" });
  const p = checkProfile(b);
  if (p.error) return sendJson(res, 400, { ok: false, error: p.error });
  const first = !profileComplete(user);
  user.name = p.name;
  user.profile = { ...p.profile, updatedAt: new Date().toISOString() };
  await saveUser(user);
  log(`User "${user.username}" ${first ? "filled in" : "updated"} their profile`);
  return sendJson(res, 200, { ok: true, user: publicUser(user) });
}

// ---- Admin: manage users ----
async function listUsers() {
  const list = (await Promise.all((await userNames()).map(getUser))).filter(Boolean);
  return list.map((u) => ({ ...publicUser(u), expired: isExpired(u), createdAt: u.createdAt, createdBy: u.createdBy, lastLoginAt: u.lastLoginAt || null }));
}

async function handleUsers(req, res, me, sub, action) {
  if (!store) return sendJson(res, 400, { ok: false, error: "User accounts need a database (connect Neon in Vercel)." });
  if (me.role !== "admin") return sendJson(res, 403, { ok: false, error: "Only admins can manage users" });
  const admins = async () => (await listUsers()).filter((u) => u.role === "admin").map((u) => u.username);

  if (!sub && req.method === "GET") return sendJson(res, 200, { ok: true, users: await listUsers() });

  if (!sub && req.method === "POST") {
    let b;
    try { b = await readBody(req); } catch { return sendJson(res, 400, { ok: false, error: "Invalid JSON" }); }
    const username = String(b.username || "").trim().toLowerCase();
    if (!USERNAME_RE.test(username)) return sendJson(res, 400, { ok: false, error: "Username: 3–32 characters, letters, numbers, dot, dash or underscore" });
    if (await getUser(username)) return sendJson(res, 409, { ok: false, error: "That username is taken" });
    const exp = b.role === "admin" ? { value: null } : parseExpiry(b.expiresAt);
    if (exp.error) return sendJson(res, 400, { ok: false, error: exp.error });
    const temp = tempPassword();
    const user = {
      username, name: String(b.name || "").trim().slice(0, 60) || username, role: b.role === "admin" ? "admin" : "user",
      ...(await hashPassword(temp)), pwv: 1, mustChange: true, createdAt: new Date().toISOString(), createdBy: me.username,
      expiresAt: exp.value,
    };
    await saveUser(user);
    await store.listAdd("users", username);
    log(`User "${username}" added by "${me.username}"`);
    return sendJson(res, 200, { ok: true, tempPassword: temp, users: await listUsers() });
  }

  if (sub === "requests" && req.method === "GET") return sendJson(res, 200, { ok: true, requests: await listResetRequests(), renewals: await listRenewRequests() });
  const user = await getUser(sub);
  if (!user) return sendJson(res, 404, { ok: false, error: "User not found" });
  if (action === "approve-reset" || action === "decline-reset") {
    const r = await decideResetRequest(user.username, action === "approve-reset", me);
    if (!r.ok) return sendJson(res, 404, r);
    return sendJson(res, 200, { ok: true, requests: await listResetRequests() });
  }
  if (action === "dismiss-renew") {
    await clearRenewRequest(user.username);
    return sendJson(res, 200, { ok: true, requests: await listResetRequests(), renewals: await listRenewRequests() });
  }
  if (action === "reset") {
    const temp = tempPassword();
    Object.assign(user, await hashPassword(temp), { pwv: (Number(user.pwv) || 0) + 1, mustChange: true });
    await saveUser(user);
    await store.del("fail:" + user.username);
    log(`Password of "${user.username}" reset by "${me.username}"`);
    return sendJson(res, 200, { ok: true, tempPassword: temp, users: await listUsers() });
  }
  if (action === "role") {
    let b;
    try { b = await readBody(req); } catch { return sendJson(res, 400, { ok: false, error: "Invalid JSON" }); }
    const role = b.role === "admin" ? "admin" : "user";
    if (role === "user" && user.role === "admin" && (await admins()).length <= 1) return sendJson(res, 400, { ok: false, error: "There must be at least one admin" });
    user.role = role;
    await saveUser(user);
    return sendJson(res, 200, { ok: true, users: await listUsers() });
  }
  if (action === "access") {
    let b;
    try { b = await readBody(req); } catch { return sendJson(res, 400, { ok: false, error: "Invalid JSON" }); }
    if (user.role === "admin") return sendJson(res, 400, { ok: false, error: "Admins have no end date. Make them a user first." });
    const exp = parseExpiry(b.expiresAt);
    if (exp.error) return sendJson(res, 400, { ok: false, error: exp.error });
    user.expiresAt = exp.value;
    await saveUser(user);
    if (!isExpired(user)) await clearRenewRequest(user.username);
    log(`Access of "${user.username}" set to ${exp.value || "no limit"} by "${me.username}"`);
    return sendJson(res, 200, { ok: true, users: await listUsers(), renewals: await listRenewRequests() });
  }
  if (action === "delete") {
    if (user.username === me.username) return sendJson(res, 400, { ok: false, error: "You can't delete your own account" });
    if (user.role === "admin" && (await admins()).length <= 1) return sendJson(res, 400, { ok: false, error: "There must be at least one admin" });
    await store.del("user:" + user.username);
    await store.listRemove("users", user.username);
    log(`User "${user.username}" deleted by "${me.username}"`);
    return sendJson(res, 200, { ok: true, users: await listUsers() });
  }
  return sendJson(res, 404, { ok: false, error: "Unknown action" });
}

// ---- Forgot password: request → admin approves → user sets a new password ----
// resetreq:<username> = { username, checkCode, codeHash, createdAt, expiresAt, status: "pending"|"approved"|"declined",
//                         decidedBy, decidedAt }   (kept 24 h)
// resetreqs = list of usernames with a request (index for the admin list)
// The requester gets a short check code (to read to the admin, proving the request is theirs) and a
// request code (secret, used to set the new password after approval). Answers never reveal whether
// a username exists.
const RESET_HOURS = 24;
const RESET_THROTTLE_MS = 2 * 60 * 1000;
const codeHash = (username, code) => crypto.createHash("sha256").update(`reset:${username}:${String(code).replace(/[^A-Za-z0-9]/g, "").toUpperCase()}`).digest("hex");
const requestCode = () => { const c = tempPassword().slice(0, 10).toUpperCase(); return `${c.slice(0, 5)}-${c.slice(5)}`; };
const checkCode = () => String(crypto.randomInt(1000, 10000));

async function getResetRequest(username) {
  const r = await store.get("resetreq:" + username);
  if (r && Date.parse(r.expiresAt) < Date.now()) { await store.del("resetreq:" + username); return null; }
  return r;
}

async function handleResetRequest(req, res) {
  if (!store) return sendJson(res, 400, { ok: false, error: "Password reset requests need a database. Ask your admin." });
  let b;
  try { b = await readBody(req); } catch { return sendJson(res, 400, { ok: false, error: "Invalid JSON" }); }
  const username = String(b.username || "").trim().toLowerCase();
  if (!USERNAME_RE.test(username)) return sendJson(res, 400, { ok: false, error: "Enter your username" });
  // One request per username every 2 minutes; applied to every username so it reveals nothing
  if (await store.get("resetthrottle:" + username)) {
    return sendJson(res, 429, { ok: false, error: "A request was just made for this username. Wait 2 minutes before asking again." });
  }
  await store.set("resetthrottle:" + username, 1, RESET_THROTTLE_MS / 1000);
  const code = requestCode(), check = checkCode();
  const user = await getUser(username);
  if (user) {
    const now = Date.now();
    await store.set("resetreq:" + username, {
      username, checkCode: check, codeHash: codeHash(username, code), status: "pending",
      createdAt: new Date(now).toISOString(), expiresAt: new Date(now + RESET_HOURS * 3600000).toISOString(),
    }, RESET_HOURS * 3600);
    await store.listAdd("resetreqs", username);
    log(`Password reset requested for "${username}"`);
  } else {
    await sleep(200 + Math.random() * 300); // same answer and similar timing for unknown usernames
  }
  return sendJson(res, 200, { ok: true, requestCode: code, checkCode: check, expiresInHours: RESET_HOURS });
}

// Check a request (and, with a new password, finish it)
async function handleResetComplete(req, res, finish) {
  if (!store) return sendJson(res, 400, { ok: false, error: "Password reset requests need a database. Ask your admin." });
  let b;
  try { b = await readBody(req); } catch { return sendJson(res, 400, { ok: false, error: "Invalid JSON" }); }
  const username = String(b.username || "").trim().toLowerCase();
  const failKey = "resetfail:" + username;
  if (((await store.get(failKey)) || 0) >= MAX_FAILS) return sendJson(res, 429, { ok: false, error: "Too many wrong codes. Wait 10 minutes." });
  const r = USERNAME_RE.test(username) ? await getResetRequest(username) : null;
  if (!r || !safeEqual(r.codeHash, codeHash(username, b.requestCode))) {
    await store.set(failKey, ((await store.get(failKey)) || 0) + 1, LOCK_SECONDS);
    await sleep(500);
    return sendJson(res, 404, { ok: false, status: "none", error: "No request matches this username and request code. It may have expired (24 h); make a new request." });
  }
  if (r.status === "pending") return sendJson(res, 200, { ok: true, status: "pending", requestedAt: r.createdAt });
  if (r.status === "declined") return sendJson(res, 200, { ok: true, status: "declined" });
  if (!finish) return sendJson(res, 200, { ok: true, status: "approved" });

  const problem = passwordProblem(b.newPassword);
  if (problem) return sendJson(res, 400, { ok: false, status: "approved", error: problem });
  const user = await getUser(username);
  if (!user) return sendJson(res, 404, { ok: false, status: "none", error: "This account no longer exists" });
  Object.assign(user, await hashPassword(b.newPassword), { pwv: (Number(user.pwv) || 0) + 1, mustChange: false, passwordChangedAt: new Date().toISOString() });
  await saveUser(user);
  await store.del("resetreq:" + username);
  await store.listRemove("resetreqs", username);
  await store.del(failKey);
  await store.del("fail:" + username);
  log(`Password of "${username}" set through an approved reset request`);
  return sendJson(res, 200, { ok: true, status: "done" });
}

// Admin: list open requests (also tidies the index)
async function listResetRequests() {
  const raw = await store.get("resetreqs");
  const idx = Array.isArray(raw) ? raw : [];
  const items = [];
  for (const u of idx) {
    const r = await getResetRequest(u);
    if (!r) { await store.listRemove("resetreqs", u); continue; }
    const user = await getUser(u);
    if (!user) { await store.del("resetreq:" + u); await store.listRemove("resetreqs", u); continue; }
    items.push({ username: u, name: user.name || u, checkCode: r.checkCode, status: r.status, createdAt: r.createdAt, expiresAt: r.expiresAt, decidedBy: r.decidedBy || null });
  }
  return items.sort((a, b) => (a.status === "pending" ? -1 : 1) - (b.status === "pending" ? -1 : 1) || Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

async function decideResetRequest(username, approve, me) {
  const r = await getResetRequest(username);
  if (!r) return { ok: false, error: "This request has expired or was already used" };
  r.status = approve ? "approved" : "declined";
  r.decidedBy = me.username;
  r.decidedAt = new Date().toISOString();
  await store.set("resetreq:" + username, r, Math.max(60, Math.round((Date.parse(r.expiresAt) - Date.now()) / 1000)));
  if (approve) {
    // sign the user out everywhere; they set the new password with their request code
    const user = await getUser(username);
    if (user) { user.pwv = (Number(user.pwv) || 0) + 1; await saveUser(user); }
  }
  log(`Reset request of "${username}" ${r.status} by "${me.username}"`);
  return { ok: true };
}

// ---- Plan renewal: an expired user asks their admin to renew (once per day) ----
// renewreq:<username> = { username, message, createdAt }   (kept 30 days, until renewed or dismissed)
// renewreqs = index for the admin list
// renewday:<username> = the requester's local date of their last request (one request per day)
const RENEW_KEEP_S = 30 * 86400;
function dayKey(ms, tz) {
  const p = tzParts(ms, validTz(tz) ? tz : "UTC");
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}
async function handleRenewRequest(req, res) {
  if (!store) return sendJson(res, 400, { ok: false, error: "Renewal requests need a database. Contact your admin directly." });
  let b;
  try { b = await readBody(req); } catch { return sendJson(res, 400, { ok: false, error: "Invalid JSON" }); }
  const username = String(b.username || "").trim().toLowerCase();
  const failKey = "fail:" + username;
  if (!USERNAME_RE.test(username) || !b.password) return sendJson(res, 400, { ok: false, error: "Enter your username and password first" });
  if (((await store.get(failKey)) || 0) >= MAX_FAILS) return sendJson(res, 429, { ok: false, error: "Too many wrong tries. Wait 10 minutes." });
  const user = await getUser(username);
  // Same check as logging in, so only the account owner can send it
  if (!(user && (await checkPassword(user, String(b.password))))) {
    await store.set(failKey, ((await store.get(failKey)) || 0) + 1, LOCK_SECONDS);
    await sleep(700);
    return sendJson(res, 401, { ok: false, error: "Wrong username or password" });
  }
  if (!isExpired(user)) return sendJson(res, 400, { ok: false, error: "Your plan is active. Just log in." });
  const tz = validTz(b.tz) ? b.tz : "UTC";
  const today = dayKey(Date.now(), tz);
  const last = await store.get("renewday:" + username);
  if (last && dayKey(Date.parse(last.at), tz) === today) {
    return sendJson(res, 429, { ok: false, sentToday: true, day: today, error: "You already sent a request today. You can send another tomorrow." });
  }
  const now = new Date().toISOString();
  await store.set("renewreq:" + username, { username, message: String(b.message || "").trim().slice(0, 500), createdAt: now }, RENEW_KEEP_S);
  await store.listAdd("renewreqs", username);
  await store.set("renewday:" + username, { day: today, at: now }, 2 * 86400);
  log(`Plan renewal requested by "${username}"`);
  return sendJson(res, 200, { ok: true, day: today });
}
async function listRenewRequests() {
  const raw = await store.get("renewreqs");
  const out = [];
  for (const u of Array.isArray(raw) ? raw : []) {
    const r = await store.get("renewreq:" + u);
    const user = r && (await getUser(u));
    if (!r || !user) { await store.del("renewreq:" + u); await store.listRemove("renewreqs", u); continue; }
    out.push({ username: u, name: user.name || u, message: r.message || "", createdAt: r.createdAt, expiresAt: userExpiresAt(user), expired: isExpired(user) });
  }
  return out.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}
async function clearRenewRequest(username) {
  await store.del("renewreq:" + username);
  await store.listRemove("renewreqs", username);
}

// ======================= WhatsApp Cloud API =======================

const MEDIA_RULES = {
  image: { max: 5 * 1024 * 1024, types: ["image/jpeg", "image/png"] },
  document: { max: 100 * 1024 * 1024, types: null },
};
const mediaKind = (mime) => (MEDIA_RULES.image.types.includes(mime) ? "image" : "document");
const maxUpload = (kind) => Math.min(MEDIA_RULES[kind].max, onVercel ? VERCEL_BODY_LIMIT : Infinity);

function mediaObject(media) {
  const obj = media.id ? { id: media.id } : { link: media.link };
  if (media.kind === "document" && media.filename) obj.filename = media.filename;
  return obj;
}

// ---- Several attachments in one message ----
// Images go first, then documents. The text rides on the first attachment as its caption; text longer than a
// caption allows goes first as a message of its own. Each part is a separate WhatsApp/Telegram message.
const MAX_ATTACHMENTS = 10;
const CAPTION_MAX = 1024;
// album: 2+ pictures go as one part whose media is a list (Telegram sends that as one album)
function messageParts(text, medias, album = false) {
  const imgs = (medias || []).filter((m) => m.kind === "image"), docs = (medias || []).filter((m) => m.kind !== "image");
  const list = album && imgs.length > 1 ? [imgs, ...docs] : [...imgs, ...docs];
  const t = String(text || "");
  if (!list.length) return [{ text: t, media: null }];
  if (t.trim() && t.length > CAPTION_MAX) return [{ text: t, media: null }, ...list.map((m) => ({ text: "", media: m }))];
  return list.map((m, i) => ({ text: i === 0 ? t : "", media: m }));
}
// Send the parts from part "from" on. Stops at the first failure or Telegram "slow down" (then .part says where to resume).
async function sendParts(sendOne, text, medias, from = 0, gapMs = 400, album = false) {
  const parts = messageParts(text, medias, album);
  let firstId = null, firstPeer = null;
  for (let i = from; i < parts.length; i++) {
    const r = await sendOne(parts[i].text, parts[i].media);
    if (r.ok && r.peer) firstPeer = firstPeer || r.peer;
    if (r.floodWait != null) return { ...r, part: i };
    if (!r.ok) return { ...r, part: i, error: parts.length > 1 ? `${r.error} (part ${i + 1} of ${parts.length}${i ? "; the earlier parts were sent" : ""})` : r.error };
    if (firstId == null) firstId = r.id || null;
    if (i < parts.length - 1) await sleep(gapMs);
  }
  return { ok: true, id: firstId, peer: firstPeer, parts: parts.length };
}
// The attachments a request asked for: "medias" (list) or the older single "media"
const askedMedias = (b) => (Array.isArray(b.medias) ? b.medias : b.media ? [b.media] : []).filter(Boolean);

// Build the Cloud API payload for one recipient
function buildPayload({ to, type, text, template, media }) {
  if (type === "template") {
    const payload = {
      messaging_product: "whatsapp",
      to,
      type: "template",
      template: { name: template.name, language: { code: template.language || "en_US" } },
    };
    const components = [];
    // Template with an IMAGE or DOCUMENT header: the attachment goes in the header
    if (media) components.push({ type: "header", parameters: [{ type: media.kind, [media.kind]: mediaObject(media) }] });
    const params = (template.params || []).filter((p) => p !== undefined);
    if (params.length) components.push({ type: "body", parameters: params.map((p) => ({ type: "text", text: String(p) })) });
    if (components.length) payload.template.components = components;
    return payload;
  }
  if (media) {
    const obj = mediaObject(media);
    if (text && text.trim()) obj.caption = text;
    return { messaging_product: "whatsapp", recipient_type: "individual", to, type: media.kind, [media.kind]: obj };
  }
  return { messaging_product: "whatsapp", recipient_type: "individual", to, type: "text", text: { preview_url: true, body: text } };
}

async function sendMessage(msg) {
  try {
    const r = await fetch(`${GRAPH_BASE}/${API_VERSION}/${PHONE_NUMBER_ID}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify(buildPayload(msg)),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) return { ok: false, error: data?.error?.message || `HTTP ${r.status}` };
    return { ok: true, id: data?.messages?.[0]?.id || null };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function uploadMedia(buf, mime, filename) {
  const form = new FormData();
  form.append("messaging_product", "whatsapp");
  form.append("type", mime);
  form.append("file", new Blob([buf], { type: mime }), filename);
  try {
    const r = await fetch(`${GRAPH_BASE}/${API_VERSION}/${PHONE_NUMBER_ID}/media`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: form,
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.id) return { ok: false, error: data?.error?.message || `HTTP ${r.status}` };
    return { ok: true, id: data.id };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function readMediaRequest(req) {
  const mime = String(req.headers["content-type"] || "application/octet-stream").split(";")[0].trim();
  const filename = decodeURIComponent(String(req.headers["x-filename"] || "file"));
  // X-Kind: document sends any file (pictures included) as a file rather than a picture
  const asDoc = String(req.headers["x-kind"] || "").toLowerCase() === "document";
  const kind = asDoc ? "document" : mediaKind(mime);
  if (!asDoc && mime.startsWith("image/") && kind !== "image") throw new Error("Images must be JPEG or PNG");
  const max = maxUpload(kind);
  let buf;
  try { buf = await readRaw(req, max); }
  catch (e) { throw new Error(`${e.message} (max ${(max / 1048576).toFixed(1)} MB for ${kind}s here${onVercel ? "; use a public https link for bigger files" : ""})`); }
  if (!buf.length) throw new Error("Empty file");
  return { buf, mime, filename, kind };
}

// ======================= Single sends from the page =======================

function validateMedia(m) {
  if (!m) return null;
  if (!["image", "document"].includes(m.kind)) return "Attachment must be an image or document";
  if (!m.id && !/^https:\/\//i.test(m.link || "")) return "Attachment needs an uploaded file or an https link";
  return null;
}

const tgNotConnected = (res) => sendJson(res, 400, { ok: false, error: "The Telegram account isn't connected yet. An admin can connect it on the Setup page." });
const notConfigured = (res) => sendJson(res, 400, { ok: false, error: credsError || "WhatsApp Cloud API not set up yet. An admin can add it on the Setup page." });

// ======================= Do-not-contact list =======================
// dnc = [{ phone, name, reason, addedBy, addedAt }]: shared by everyone; numbers on it are never messaged.
const dncDigits = (p) => String(p || "").replace(/\D/g, "").replace(/^00/, "");
async function dncList() { const a = store && (await store.get("dnc")); return Array.isArray(a) ? a : []; }
// Run fn while holding a short lock, so two changes to the same list can't overwrite each other
async function withLock(name, fn) {
  for (let i = 0; i < 100; i++) {
    if (await store.lock(name, 20)) {
      try { return await fn(); } finally { await store.unlock(name).catch(() => {}); }
    }
    await sleep(100 + Math.random() * 100);
  }
  throw new Error("Busy: please try again in a moment");
}
async function dncSet() { return new Set((await dncList()).map((e) => e.phone)); }

async function handleDnc(req, res, me, action) {
  if (!store) return sendJson(res, 400, { ok: false, error: "The do-not-contact list needs a database." });
  if (req.method === "GET") return sendJson(res, 200, { ok: true, list: await dncList() });
  let b;
  try { b = await readBody(req, 2e6); } catch { return sendJson(res, 400, { ok: false, error: "Invalid JSON" }); }
  if (action === "remove") {
    if (me.role !== "admin") return sendJson(res, 403, { ok: false, error: "Only admins can remove numbers from the do-not-contact list" });
    const phone = /^tg:/.test(String(b.phone || "")) ? String(b.phone) : dncDigits(b.phone);
    let next;
    try {
      next = await withLock("dnc", async () => {
        const list = await dncList();
        const n = list.filter((e) => e.phone !== phone);
        if (n.length === list.length) return null;
        await store.set("dnc", n);
        return n;
      });
    } catch (e) { return sendJson(res, 503, { ok: false, error: e.message }); }
    if (!next) return sendJson(res, 404, { ok: false, error: "That number isn't on the list" });
    log(`Do-not-contact: ${phone.slice(0, -4).replace(/\d/g, "•")}${phone.slice(-4)} removed by "${me.username}"`);
    return sendJson(res, 200, { ok: true, list: next });
  }
  // add: [{ phone, name }] (numbers already include the country code, as the page normalises them)
  const entries = (Array.isArray(b.entries) ? b.entries : []).slice(0, 5000);
  const reason = String(b.reason || "").trim().slice(0, 120);
  let added = 0, already = 0, bad = 0, list;
  try { await withLock("dnc", async () => {
  list = await dncList();
  const have = new Set(list.map((e) => e.phone));
  for (const e of entries) {
    const tgKey = /^tg:[a-z0-9_]{3,40}$/i.test(String(e.phone || "")) ? String(e.phone).toLowerCase() : null;
    const phone = tgKey || dncDigits(e.phone);
    if (!tgKey && (phone.length < 8 || phone.length > 15)) { bad++; continue; }
    if (have.has(phone)) { already++; continue; }
    have.add(phone);
    list.push({ phone, name: String(e.name || "").trim().slice(0, 60), reason, addedBy: me.username, addedAt: new Date().toISOString() });
    added++;
  }
  if (added) await store.set("dnc", list);
  }); } catch (e) { return sendJson(res, 503, { ok: false, error: e.message }); }
  if (added) log(`Do-not-contact: ${added} number(s) added by "${me.username}"`);
  return sendJson(res, 200, { ok: true, added, already, bad, list });
}

// ======================= Saved contact lists =======================
// lists = [id, ...]; list:<id> = { id, name, channel, csv, count, createdBy, createdAt, updatedBy, updatedAt }
// Shared by everyone, like campaigns. Anyone can save and use; the person who saved it or an admin can delete.
const LIST_MAX_BYTES = 3e6;
const listMeta = (l) => ({ id: l.id, name: l.name, channel: l.channel, count: l.count, createdBy: l.createdBy, createdAt: l.createdAt, updatedBy: l.updatedBy, updatedAt: l.updatedAt });
async function allLists() {
  const ids = (await store.get("lists")) || [];
  return (await store.mget(ids.map((id) => "list:" + id))).filter(Boolean)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}
async function handleLists(req, res, me, id, action) {
  if (!store) return sendJson(res, 400, { ok: false, error: "Saved lists need a database." });
  if (req.method === "GET" && !id) {
    // ?channel=whatsapp|telegram: only that messenger's lists (WhatsApp and Telegram lists are kept apart)
    const ch = new URL(req.url, "http://x").searchParams.get("channel");
    return sendJson(res, 200, { ok: true, lists: (await allLists()).filter((l) => !ch || l.channel === ch).map(listMeta) });
  }
  if (req.method === "GET") {
    const l = await store.get("list:" + id);
    return l ? sendJson(res, 200, { ok: true, list: l }) : sendJson(res, 404, { ok: false, error: "That list was deleted" });
  }
  if (action === "delete") {
    const l = await store.get("list:" + id);
    if (!l) return sendJson(res, 404, { ok: false, error: "That list was already deleted" });
    if (me.role !== "admin" && l.createdBy !== me.username) return sendJson(res, 403, { ok: false, error: `Only ${l.createdBy} or an admin can delete this list` });
    await store.listRemove("lists", id);
    await store.del("list:" + id);
    log(`Contact list "${l.name}" deleted by "${me.username}"`);
    return sendJson(res, 200, { ok: true, lists: (await allLists()).map(listMeta) });
  }
  // save: { name, csv, channel } — the same name for the same messenger replaces that list (the page asks first)
  let b;
  try { b = await readBody(req, LIST_MAX_BYTES + 1e5); } catch { return sendJson(res, 400, { ok: false, error: "This list is too big to save (limit about 3 MB)" }); }
  const name = String(b.name || "").trim().replace(/\s+/g, " ").slice(0, 60);
  const csv = String(b.csv || "").replace(/\r\n?/g, "\n").trim();
  if (!name) return sendJson(res, 400, { ok: false, error: "Give the list a name" });
  const lines = csv.split("\n").filter((s) => s.trim());
  if (lines.length < 2) return sendJson(res, 400, { ok: false, error: "Need a header row and at least one contact" });
  if (Buffer.byteLength(csv) > LIST_MAX_BYTES) return sendJson(res, 400, { ok: false, error: "This list is too big to save (limit about 3 MB)" });
  const count = Math.max(0, Math.min(Number(b.count) || lines.length - 1, lines.length - 1));
  const channel = b.channel === "telegram" ? "telegram" : "whatsapp";
  const now = new Date().toISOString();
  const same = (await allLists()).find((l) => l.channel === channel && l.name.toLowerCase() === name.toLowerCase());
  const list = same
    ? { ...same, name, channel, csv, count, updatedBy: me.username, updatedAt: now }
    : { id: newId(), name, channel, csv, count, createdBy: me.username, createdAt: now, updatedBy: me.username, updatedAt: now };
  await store.set("list:" + list.id, list);
  if (!same) await store.listAdd("lists", list.id);
  log(`Contact list "${name}" (${count}) ${same ? "updated" : "saved"} by "${me.username}"`);
  return sendJson(res, 200, { ok: true, replaced: !!same, list: listMeta(list), lists: (await allLists()).map(listMeta) });
}

async function handleSend(req, res) {
  if (!apiConfigured()) return notConfigured(res);
  let body;
  try { body = await readBody(req); } catch { return sendJson(res, 400, { ok: false, error: "Invalid JSON" }); }
  const to = String(body.to || "").replace(/\D/g, "");
  if (to.length < 8) return sendJson(res, 400, { ok: false, error: "Invalid phone number" });
  if ((await dncSet()).has(dncDigits(to))) return sendJson(res, 200, { ok: false, dnc: true, error: "This number is on the do-not-contact list" });
  if (body.type === "template" && !body.template?.name) return sendJson(res, 400, { ok: false, error: "Template name missing" });
  const medias = askedMedias(body);
  if (medias.length > MAX_ATTACHMENTS) return sendJson(res, 400, { ok: false, error: `At most ${MAX_ATTACHMENTS} attachments per message` });
  for (const m of medias) { const mErr = validateMedia(m); if (mErr) return sendJson(res, 400, { ok: false, error: mErr }); }
  if (body.type === "template") {
    if (medias.length > 1) return sendJson(res, 400, { ok: false, error: "A template can carry only one attachment (in its header)" });
    return sendJson(res, 200, await sendMessage({ ...body, to, media: medias[0] || null }));
  }
  if (!medias.length && !String(body.text || "").trim()) return sendJson(res, 400, { ok: false, error: "Message is empty" });
  return sendJson(res, 200, await sendParts((text, media) => sendMessage({ ...body, to, text, media }), body.text, medias));
}

async function handleUpload(req, res) {
  if (!apiConfigured()) return notConfigured(res);
  let f;
  try { f = await readMediaRequest(req); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
  const r = await uploadMedia(f.buf, f.mime, f.filename);
  return sendJson(res, 200, r.ok ? { ...r, kind: f.kind, filename: f.filename } : r);
}

// ======================= Time zones =======================

function validTz(tz) {
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return Boolean(tz); } catch { return false; }
}
function tzParts(ms, tz) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(ms));
  const o = {};
  for (const p of parts) if (p.type !== "literal") o[p.type] = Number(p.value);
  return o;
}
function tzOffset(ms, tz) {
  const t = Math.floor(ms / 1000) * 1000;
  const p = tzParts(t, tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - t;
}
// UTC time of a wall-clock time in a time zone
function zonedToUtc(y, mo, d, h, mi, tz) {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const off = tzOffset(guess, tz);
  let t = guess - off;
  const off2 = tzOffset(t, tz);
  if (off2 !== off) t = guess - off2;
  return t;
}

// Next run time (ISO) after `from`, or null when a one-time campaign's time has passed
function computeNext(schedule, from = Date.now()) {
  if (schedule.type === "once") {
    const t = Date.parse(schedule.at);
    return t > from ? new Date(t).toISOString() : null;
  }
  if (schedule.type === "daily") {
    const tz = validTz(schedule.tz) ? schedule.tz : Intl.DateTimeFormat().resolvedOptions().timeZone;
    const [h, m] = String(schedule.time || "09:00").split(":").map(Number);
    const p = tzParts(from, tz);
    let t = zonedToUtc(p.year, p.month, p.day, h, m, tz);
    if (t <= from) {
      const next = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
      t = zonedToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), h, m, tz);
    }
    return new Date(t).toISOString();
  }
  const n = Math.max(1, Number(schedule.every) || 1);
  return new Date(from + n * (schedule.type === "hours" ? 3600000 : 60000)).toISOString();
}

// ======================= Campaigns =======================
// Stored keys:
//   campaigns        list of campaign ids
//   c:<id>           campaign = { id, name, enabled, finished, schedule:{type,time,every,at,tz},
//                      interval:{min,max,batchSize,batchPause}, message:{type,template?},
//                      medias:[{kind,source,link?,filename,key?}] (older campaigns: media:{…}|null), contacts:[{phone,name,text,params}],
//                      nextRunAt, runNowRequested, createdAt, runs:[{at,text}], lastResults:[...] }
//   m:<id>:<n>       attachment files of a campaign { mime, filename, kind, base64 } (older campaigns: m:<id>)
//   u:<uploadId>     uploaded file waiting to be attached to a new campaign
//   r:<id>           run in progress (survives function time limits and restarts)
//   s:<id>           stop request for a run
// Campaigns send side by side (one sending loop, global lock "run"), with a minimum gap between any two messages.

const noStore = (res) => sendJson(res, 503, {
  ok: false,
  error: onVercel ? "No database connected. Connect a database (Neon Postgres or Upstash Redis) in the Vercel project's Storage tab, then redeploy." : "Storage not available",
});

const newId = () => crypto.randomBytes(6).toString("hex");

function addRun(c, text) {
  c.runs = [{ at: new Date().toISOString(), text }, ...(c.runs || [])].slice(0, 20);
  log(`Campaign "${c.name}":`, text);
}

// Campaign ids. Converts the older single saved schedule ("job") into a campaign once.
async function campaignIds() {
  let ids = await store.get("campaigns");
  if (Array.isArray(ids)) return ids;
  ids = [];
  const job = await store.get("job");
  if (job) {
    const id = newId();
    const media = await store.get("media");
    await store.set("c:" + id, { ...job, id, name: "Campaign 1", finished: false, runNowRequested: false, createdAt: job.savedAt || new Date().toISOString() });
    if (media) await store.set("m:" + id, media);
    await store.del("job"); await store.del("media"); await store.del("run"); await store.del("stop");
    ids.push(id);
    await store.listAdd("campaigns", id); // atomic, so it can't wipe a campaign saved at the same moment
  }
  return ids;
}

async function allCampaigns() {
  const ids = await campaignIds();
  return (await store.mget(ids.map((id) => "c:" + id))).filter(Boolean); // one query, however many campaigns
}

function randomGap(interval) {
  let a = Math.max(1, Number(interval.min) || 1);
  let b = Math.max(1, Number(interval.max) || a);
  if (b < a) [a, b] = [b, a];
  return (a + Math.random() * (b - a)) * 1000;
}

// A campaign's attachments as a list (older campaigns stored one, under m:<id>)
const campaignMedias = (c) => Array.isArray(c.medias) ? c.medias : c.media ? [{ ...c.media, key: c.media.source === "file" ? "m:" + c.id : undefined }] : [];
const mediaInfo = (c) => campaignMedias(c).map((m) => ({ kind: m.kind, filename: m.filename, source: m.source, link: m.link || null }));

const newRun = (c, trigger) => ({
  id: newId(), trigger, startedAt: new Date().toISOString(), cursor: 0, total: c.contacts.length,
  sent: 0, failed: 0, results: [], mediaId: null, waitUntil: null, waitLabel: null, pausedAt: null,
});

async function finishRun(id, run, note) {
  const c = await store.get("c:" + id); // re-read: it may have been paused/resumed meanwhile
  if (c) {
    const name = run.trigger === "scheduled" ? "Scheduled" : "Manual";
    addRun(c, note
      ? `${name} run failed: ${note}`
      : run.cancelled
        ? `${name} run cancelled: sent ${run.sent}, failed ${run.failed}, not sent ${run.total - run.cursor} of ${run.total}`
        : `${name} run finished: sent ${run.sent}, failed ${run.failed}${run.skipped ? `, skipped ${run.skipped} (do not contact)` : ""} of ${run.total}`);
    c.lastResults = run.results;
    // one summary per run, for the Performance popup (last 30 runs)
    const summary = {
      runId: run.id || null, trigger: run.trigger, startedAt: run.startedAt, finishedAt: new Date().toISOString(),
      total: run.total, sent: run.sent || 0, failed: run.failed || 0, skipped: run.skipped || 0,
      notSent: Math.max(0, run.total - run.cursor), outcome: note ? "error" : run.cancelled ? "cancelled" : "finished", note: note || null,
    };
    c.runStats = [summary, ...(c.runStats || [])].slice(0, 30);
    await store.set("c:" + id, c);
  }
  await store.del("r:" + id);
  await store.del("s:" + id);
  return "finished";
}

// ---- Performance numbers for one campaign ----
// Groups failure messages so the same Meta error shows once with a count
function failureReasons(results) {
  const m = new Map();
  for (const r of results || []) {
    if (r.status !== "failed") continue;
    const key = String(r.note || "Unknown error").slice(0, 200);
    m.set(key, (m.get(key) || 0) + 1);
  }
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([reason, count]) => ({ reason, count }));
}
// Average seconds per message for a campaign's speed settings (gaps + breaks)
function secondsPerMessage(iv) {
  const a = Math.max(1, Number(iv.min) || 1), b = Math.max(a, Number(iv.max) || a);
  const n = Number(iv.batchSize) || 0, p = Number(iv.batchPause) || 0;
  const avg = (a + b) / 2;
  return n && p ? (n * avg + p) / n : avg;
}
async function campaignStats(c) {
  const run = await store.get("r:" + c.id);
  let current = null;
  if (run) {
    const done = run.cursor, remaining = run.total - run.cursor;
    const elapsedS = Math.max(1, (Date.now() - Date.parse(run.startedAt)) / 1000);
    const attempted = (run.sent || 0) + (run.failed || 0);
    current = {
      trigger: run.trigger, startedAt: run.startedAt, total: run.total, done, remaining,
      sent: run.sent || 0, failed: run.failed || 0, skipped: run.skipped || 0,
      state: run.held ? "stopped" : run.pausedAt ? "waiting" : "sending",
      perMinute: attempted ? +(attempted / (elapsedS / 60)).toFixed(1) : 0,
      etaSeconds: run.held ? null : Math.round(remaining * secondsPerMessage(c.interval)),
      failures: failureReasons(run.results),
    };
  }
  const runStats = c.runStats || [];
  // older campaigns have no summaries yet: build one from the last results
  let last = runStats[0] || null;
  if (!last && (c.lastResults || []).length) {
    const lr = c.lastResults;
    last = { trigger: null, startedAt: null, finishedAt: null, total: lr.length, sent: lr.filter((x) => x.status === "sent").length,
      failed: lr.filter((x) => x.status === "failed").length, skipped: lr.filter((x) => x.status === "skipped").length, notSent: 0, outcome: "finished" };
  }
  const totals = runStats.reduce((t, s) => ({ runs: t.runs + 1, sent: t.sent + s.sent, failed: t.failed + s.failed, skipped: t.skipped + s.skipped, notSent: t.notSent + s.notSent }),
    { runs: 0, sent: 0, failed: 0, skipped: 0, notSent: 0 });
  // delivered/read counts come from WhatsApp's webhook; Telegram's read ticks are in the contact list instead
  const tgc = channelOf(c) === "telegram";
  if (current && !tgc) current.delivery = await deliveryStats(run.id);
  if (last && !tgc) last.delivery = await deliveryStats(last.runId);
  const recent = tgc ? [] : runStats.slice(0, 10);
  const recentDelivery = await Promise.all(recent.map((s) => deliveryStats(s.runId)));
  recent.forEach((s, i) => { s.delivery = recentDelivery[i]; });
  return {
    id: c.id, name: c.name, channel: channelOf(c), contactsCount: c.contacts.length, interval: c.interval,
    secondsPerMessage: Math.round(secondsPerMessage(c.interval)),
    current, last, lastFailures: failureReasons(c.lastResults), runStats, totals,
  };
}

// Send the run's remaining messages until done, stopped, or the time budget is used up.
// ---- Sending engine: several campaigns side by side ----
// Every active run is a "slot". Each slot keeps its own pace (its campaign's gaps and breaks); the
// scheduler always sends the message that is due first, with at least MIN_SEND_GAP_MS between any two
// messages from the number, whichever campaign they belong to.
const MIN_SEND_GAP_MS = Math.max(0, Number(env.MIN_SEND_GAP_SECONDS ?? 3)) * 1000;
// Telegram: at least this long between two messages from the account (Telegram limits fast senders)
const TG_MIN_GAP_MS = Math.max(1, Number(env.TELEGRAM_MIN_GAP_SECONDS ?? 3)) * 1000;
const STOP_CHECK_MS = 2000;   // how often waiting runs look for Stop / Cancel
const DUE_CHECK_MS = 5000;    // how often a running loop picks up newly due campaigns and Start now

// Stop / Cancel requested for this run: "held" (resumable) or finished as cancelled
async function applyStop(slot) {
  const { c, run } = slot;
  const id = c.id;
  const req = await store.get("s:" + id);
  await store.del("s:" + id);
  if (req === "cancel") { run.cancelled = true; return finishRun(id, run); }
  run.held = true;
  run.waitUntil = null;
  await store.set("r:" + id, run);
  const cur = await store.get("c:" + id);
  if (cur) { addRun(cur, `Stopped after ${run.cursor} of ${run.total} (sent ${run.sent}, failed ${run.failed})`); await store.set("c:" + id, cur); }
  return "held";
}

// Get a run ready to send (uploads its attachment once). Returns false if it ended instead.
async function prepareSlot(slot) {
  const { c, run } = slot;
  const id = c.id;
  run.pausedAt = null;
  slot.channel = channelOf(c);
  slot.medias = [];
  const list = campaignMedias(c);
  // runs started before several attachments existed kept one uploaded id
  run.mediaIds = run.mediaIds || (run.mediaId ? [run.mediaId] : []);
  for (let i = 0; i < list.length; i++) {
    const cm = list[i];
    if (cm.source === "link") { slot.medias.push({ kind: cm.kind, link: cm.link, filename: cm.filename }); continue; }
    if (slot.channel === "telegram") {
      const m = await store.get(cm.key);
      if (!m) { await finishRun(id, run, `attachment file missing (${cm.filename || "file"})`); return false; }
      slot.medias.push({ kind: cm.kind, buf: Buffer.from(m.base64, "base64"), mime: m.mime, filename: m.filename });
      continue;
    }
    if (!run.mediaIds[i]) {
      const m = await store.get(cm.key);
      if (!m) { await finishRun(id, run, `attachment file missing (${cm.filename || "file"})`); return false; }
      const up = await uploadMedia(Buffer.from(m.base64, "base64"), m.mime, m.filename);
      if (!up.ok) { await finishRun(id, run, `attachment upload failed (${cm.filename || "file"}): ` + up.error); return false; }
      run.mediaIds[i] = up.id;
      await store.set("r:" + id, run);
    }
    slot.medias.push({ kind: cm.kind, id: run.mediaIds[i], filename: cm.filename });
  }
  slot.blocked = await dncSet();
  return true;
}

// Send this run's next message (or skip a do-not-contact number). Returns "sent" | "skipped" | "finished".
async function stepSlot(slot) {
  const { c, run } = slot;
  const id = c.id;
  const ct = c.contacts[run.cursor];
  if (isBlocked(slot.blocked, ct)) {
    // added to the do-not-contact list after the campaign was saved
    run.results.push({ phone: ct.phone, name: ct.name || "", status: "skipped", note: "On the do-not-contact list" });
    run.skipped = (run.skipped || 0) + 1;
    run.cursor++;
    if (run.cursor >= run.total) { await finishRun(id, run); return "finished"; }
    await store.set("r:" + id, run);
    return "skipped";
  }
  const r = slot.channel === "telegram"
    ? await sendParts((text, media) => tg.send(ct.tg || ct.phone, text, media), ct.text, slot.medias, run.part || 0, TG_MIN_GAP_MS, true)
    : c.message.type === "template"
      ? await sendMessage({ to: ct.phone, type: "template", text: ct.text, template: { ...c.message.template, params: ct.params || [] }, media: slot.medias[0] || null })
      : await sendParts((text, media) => sendMessage({ to: ct.phone, type: c.message.type, text, media }), ct.text, slot.medias, run.part || 0);
  if (r.floodWait != null) {
    // Telegram asked to slow down: wait as long as it says, then go on with the same contact where it stopped
    run.part = r.part || 0;
    run.waitUntil = Date.now() + (r.floodWait + 2) * 1000;
    run.waitLabel = "Telegram asked to slow down, retrying in";
    await store.set("r:" + id, run);
    return "waiting";
  }
  const row = { phone: ct.phone || (ct.tg && ct.tg.startsWith("@") ? ct.tg : ""), name: ct.name || "", status: r.ok ? "sent" : "failed", note: r.ok ? (slot.channel === "telegram" ? "" : r.id || "") : r.error };
  if (r.ok && slot.channel === "telegram" && r.peer && r.id) { row.tgPeer = r.peer; row.tgId = r.id; }
  run.results.push(row);
  if (r.ok && r.id && slot.channel !== "telegram") await trackSent(r.id, id, run.id, ct.phone).catch(() => {});
  r.ok ? run.sent++ : run.failed++;
  run.part = 0;
  run.cursor++;
  if (run.cursor >= run.total) { await finishRun(id, run); return "finished"; }
  // read the speed fresh, so an edit made while the campaign is sending applies to the next gap
  const fresh = await store.get("c:" + id);
  const interval = fresh?.interval || c.interval;
  c.interval = interval;
  const batchSize = Math.max(0, Number(interval.batchSize) || 0);
  const batchPause = Math.max(0, Number(interval.batchPause) || 0) * 1000;
  const batchBreak = batchSize && batchPause && run.cursor % batchSize === 0;
  run.waitUntil = Date.now() + (batchBreak ? batchPause : randomGap(interval));
  run.waitLabel = batchBreak ? `Batch pause after ${run.cursor} messages` : "Next message in";
  await store.set("r:" + id, run);
  return "sent";
}

const lockTtl = () => (Number.isFinite(RUN_BUDGET_MS) ? RUN_BUDGET_MS / 1000 + 60 : 7 * 86400);

// Start runs for every campaign that is due now (or asked to Start now). Returns [{ c, run }].
async function startDueRuns() {
  const now = Date.now();
  const due = (await allCampaigns())
    .filter((c) => c.runNowRequested || (c.enabled && c.nextRunAt && now >= Date.parse(c.nextRunAt)))
    .sort((a, b) => (b.runNowRequested - a.runNowRequested) || (Date.parse(a.nextRunAt || 0) - Date.parse(b.nextRunAt || 0)));
  const started = [];
  const existingRuns = await store.mget(due.map((c) => "r:" + c.id));
  for (const [i, c] of due.entries()) {
    const existing = existingRuns[i];
    if (existing) {
      // already sending, or stopped and waiting for Resume sending / Cancel: don't start a second run of it
      if (c.runNowRequested) { c.runNowRequested = false; await store.set("c:" + c.id, c); continue; }
      const dueAt = c.nextRunAt;
      c.nextRunAt = c.schedule.type === "once" ? null : computeNext(c.schedule);
      if (c.schedule.type === "once") { c.enabled = false; c.finished = true; }
      const why = existing.held ? "a stopped run is waiting (Resume sending or Cancel it)" : "the previous run is still sending";
      addRun(c, `Skipped scheduled run due ${new Date(dueAt).toLocaleString("en-GB", { timeZone: c.schedule.tz || undefined })}: ${why}`);
      await store.set("c:" + c.id, c);
      continue;
    }
    if (c.runNowRequested) {
      c.runNowRequested = false;
      if (!(await channelReady(channelOf(c)))) { addRun(c, "Start now skipped: " + notReadyText(channelOf(c))); await store.set("c:" + c.id, c); continue; }
      await store.set("c:" + c.id, c);
      const run = newRun(c, "manual");
      await store.set("r:" + c.id, run);
      started.push({ c, run });
      continue;
    }
    const dueAt = c.nextRunAt;
    const late = now - Date.parse(dueAt);
    c.nextRunAt = c.schedule.type === "once" ? null : computeNext(c.schedule);
    if (c.schedule.type === "once") { c.enabled = false; c.finished = true; }
    if (late > MISSED_GRACE_MS) {
      addRun(c, `Missed run due ${new Date(dueAt).toLocaleString("en-GB", { timeZone: c.schedule.tz || undefined })} (more than ${MISSED_GRACE_MS / 3600000} h late), not sent`);
      await store.set("c:" + c.id, c);
      continue;
    }
    if (!(await channelReady(channelOf(c)))) { addRun(c, "Skipped scheduled run: " + notReadyText(channelOf(c))); await store.set("c:" + c.id, c); continue; }
    // The user who made it has no access any more (plan expired): don't send for them
    const owner = c.createdBy ? await getUser(c.createdBy) : null;
    if (owner && isExpired(owner)) { addRun(c, `Skipped scheduled run: ${c.createdBy}'s plan has expired`); await store.set("c:" + c.id, c); continue; }
    await store.set("c:" + c.id, c);
    const run = newRun(c, "scheduled");
    await store.set("r:" + c.id, run);
    started.push({ c, run });
  }
  return started;
}

// Called by the cron (Vercel), every second by the local server, and after Start now / Resume sending.
// Sends all active campaigns side by side until they finish or the time budget ends.
async function cronTick() {
  if (!store) return { ok: false, error: "no storage" };
  await loadCreds();
  const deadline = Date.now() + RUN_BUDGET_MS;
  if (!(await store.lock("run", lockTtl()))) return { ok: true, result: "busy" };
  const slots = [];
  const done = new Set();
  const addSlot = async (c, run) => {
    const slot = { c, run };
    if (await prepareSlot(slot)) slots.push(slot); else done.add(c.name);
  };
  const removeSlot = (slot) => { slots.splice(slots.indexOf(slot), 1); done.add(slot.c.name); };
  try {
    // 1. continue runs that are part-way (not the ones stopped by the user)
    const camps = await allCampaigns();
    const runs = await store.mget(camps.map((c) => "r:" + c.id));
    for (let i = 0; i < camps.length; i++) if (runs[i] && !runs[i].held) await addSlot(camps[i], runs[i]);
    // 2. start everything that is due now
    for (const { c, run } of await startDueRuns()) await addSlot(c, run);

    const lastSend = { whatsapp: 0, telegram: 0 };
    let lastDueCheck = Date.now(), lastStopCheck = 0;
    const checkStops = async () => {
      lastStopCheck = Date.now();
      const cur = [...slots];
      const flags = await store.mget(cur.map((s) => "s:" + s.c.id));
      for (let i = 0; i < cur.length; i++) if (flags[i]) { await applyStop(cur[i]); removeSlot(cur[i]); }
    };
    const checkDue = async () => {
      lastDueCheck = Date.now();
      for (const { c, run } of await startDueRuns()) await addSlot(c, run);
    };

    while (Date.now() < deadline - 10000) {
      if (!slots.length) {
        if (!Number.isFinite(RUN_BUDGET_MS)) break;     // local server: the 1-second timer starts the next ones
        await checkDue();
        if (!slots.length) break;
      }
      // the message due first, whichever campaign it belongs to
      const dueAt = (sl) => Math.max(sl.run.waitUntil || 0, lastSend[sl.channel] + (sl.channel === "telegram" ? TG_MIN_GAP_MS : MIN_SEND_GAP_MS));
      slots.sort((a, b) => dueAt(a) - dueAt(b));
      const slot = slots[0];
      const at = dueAt(slot);
      // wait for it, watching for Stop / Cancel and new campaigns
      while (Date.now() < at && Date.now() < deadline - 5000) {
        await sleep(Math.max(50, Math.min(500, at - Date.now())));
        if (Date.now() - lastStopCheck >= STOP_CHECK_MS) await checkStops();
        if (Date.now() - lastDueCheck >= DUE_CHECK_MS) await checkDue();
        if (!slots.includes(slot)) break;
      }
      if (!slots.includes(slot)) continue;               // it was stopped while waiting
      if (Date.now() < at) break;                         // time budget used up
      if (await store.get("s:" + slot.c.id)) { await applyStop(slot); removeSlot(slot); continue; }
      const r = await stepSlot(slot);
      if (r === "sent") lastSend[slot.channel] = Date.now();
      if (r === "finished") removeSlot(slot);
      if (Date.now() - lastDueCheck >= DUE_CHECK_MS) await checkDue();
    }
    // 3. time budget used up: the rest continues on the next cron call
    for (const s of slots) { s.run.pausedAt = new Date().toISOString(); await store.set("r:" + s.c.id, s.run); }
    return { ok: true, result: slots.length ? "paused" : done.size ? "sent" : "nothing due", done: [...done], paused: slots.map((s) => s.c.name) };
  } catch (e) {
    log("Cron error:", e.message);
    return { ok: false, error: e.message };
  } finally {
    await store.unlock("run").catch(() => {});
  }
}

function campaignStatus(c, run) {
  return {
    id: c.id,
    name: c.name,
    channel: channelOf(c),
    enabled: c.enabled,
    finished: Boolean(c.finished),
    schedule: c.schedule,
    interval: c.interval,
    message: c.message,
    media: mediaInfo(c)[0] || null,
    medias: mediaInfo(c),
    contactsCount: c.contacts.length,
    sampleText: c.contacts[0]?.text || "",
    hasPage: Boolean(c.page),
    nextRunAt: c.enabled ? c.nextRunAt : null,
    queued: Boolean(c.runNowRequested),
    createdAt: c.createdAt,
    createdBy: c.createdBy || null,
    runs: c.runs || [],
    lastResultsCount: (c.lastResults || []).length,
    running: Boolean(run && !run.held),
    held: Boolean(run && run.held),
    progress: run && {
      total: run.total, done: run.cursor, sent: run.sent, failed: run.failed,
      waitLabel: run.waitLabel,
      waitSeconds: run.waitUntil && run.waitUntil > Date.now() ? Math.ceil((run.waitUntil - Date.now()) / 1000) : null,
      waitingForCron: Boolean(run.pausedAt),
    },
  };
}

async function listStatus() {
  const base = { apiConfigured: apiConfigured(), telegramReady: await tg.ready().catch(() => false), storage: store?.kind || null };
  if (!store) return { ...base, campaigns: [] };
  const list = await allCampaigns();
  const [runs, stops] = await Promise.all([store.mget(list.map((c) => "r:" + c.id)), store.mget(list.map((c) => "s:" + c.id))]);
  for (let i = 0; i < list.length; i++) if (!runs[i] || runs[i].held) stops[i] = null;
  return { ...base, campaigns: list.map((c, i) => ({ ...campaignStatus(c, runs[i]), stopRequested: stops[i] || null })) };
}

// What the page showed when the campaign was saved: CSV columns and rows, message and template fields
function cleanPage(p) {
  if (!p || typeof p !== "object") return null;
  const str = (v, n = 5000) => String(v ?? "").slice(0, n);
  const headers = (Array.isArray(p.headers) ? p.headers : []).map((h) => str(h, 100)).slice(0, 50);
  const rows = (Array.isArray(p.rows) ? p.rows : []).map((r) => (Array.isArray(r) ? r : []).map((v) => str(v, 1000)).slice(0, 50));
  return { headers, rows, msg: str(p.msg, 5000), tplParams: str(p.tplParams, 2000), tplName: str(p.tplName, 200), tplLang: str(p.tplLang, 20), apiType: p.apiType === "template" ? "template" : "text", cc: str(p.cc, 5) };
}

async function handleCampaignCreate(req, res, me) {
  // Saving works without the Cloud API; sending (Start now / schedule) needs it
  let b;
  try { b = await readBody(req, onVercel ? VERCEL_BODY_LIMIT : 20e6); } catch { return sendJson(res, 400, { ok: false, error: "Invalid JSON or too many contacts" }); }

  const name = String(b.name || "").trim().slice(0, 80);
  if (!name) return sendJson(res, 400, { ok: false, error: "Give the campaign a name" });

  const s = b.schedule || {};
  if (!["once", "daily", "hours", "minutes"].includes(s.type)) return sendJson(res, 400, { ok: false, error: "Invalid schedule type" });
  if (s.type === "once" && !(Date.parse(s.at) > Date.now())) return sendJson(res, 400, { ok: false, error: "Pick a send time in the future" });
  if (s.type === "daily" && !/^\d{1,2}:\d{2}$/.test(s.time || "")) return sendJson(res, 400, { ok: false, error: "Invalid daily time" });
  if ((s.type === "hours" || s.type === "minutes") && !(Number(s.every) >= 1)) return sendJson(res, 400, { ok: false, error: "Repeat every must be at least 1" });

  const channel = b.channel === "telegram" ? "telegram" : "whatsapp";
  const msg = channel === "telegram" ? { type: "text" } : (b.message || {});
  if (!["text", "template"].includes(msg.type)) return sendJson(res, 400, { ok: false, error: "Invalid message type" });
  if (msg.type === "template" && !msg.template?.name) return sendJson(res, 400, { ok: false, error: "Template name missing" });

  const asked = askedMedias(b);
  if (asked.length > MAX_ATTACHMENTS) return sendJson(res, 400, { ok: false, error: `At most ${MAX_ATTACHMENTS} attachments per message` });
  if (msg.type === "template" && asked.length > 1) return sendJson(res, 400, { ok: false, error: "A template can carry only one attachment (in its header)" });
  const medias = [], uploads = [];
  for (const am of asked) {
    if (am.source === "upload") {
      const up = await store.get("u:" + String(am.uploadId || ""));
      if (!up) return sendJson(res, 400, { ok: false, error: "Attachment upload not found; attach the file again" });
      uploads.push({ up, uploadId: am.uploadId, n: medias.length });
      medias.push({ kind: up.kind, source: "file", filename: up.filename });
    } else if (am.source === "link") {
      if (!/^https:\/\//i.test(am.link || "")) return sendJson(res, 400, { ok: false, error: "Attachment link must start with https://" });
      medias.push({ kind: am.kind === "image" ? "image" : "document", source: "link", link: am.link, filename: am.filename || "" });
    }
  }

  const validTg = (t) => /^u:\d+:-?\d+$/.test(t) || /^@[A-Za-z][A-Za-z0-9_]{3,31}$/.test(t);
  const contacts = (Array.isArray(b.contacts) ? b.contacts : [])
    .map((c) => {
      const x = { phone: String(c.phone || "").replace(/\D/g, ""), name: String(c.name || "").slice(0, 100), text: String(c.text || ""), params: (c.params || []).map(String) };
      if (channel === "telegram") { const t = String(c.tg || "").trim(); if (validTg(t)) x.tg = t; if (x.phone.length < 8) x.phone = ""; }
      return x;
    })
    .filter((c) => (channel === "telegram" ? c.tg || c.phone : c.phone.length >= 8));
  const blockedNow = await dncSet();
  const leftOut = contacts.filter((c) => isBlocked(blockedNow, c)).length;
  for (let i = contacts.length - 1; i >= 0; i--) if (isBlocked(blockedNow, contacts[i])) contacts.splice(i, 1);
  if (!contacts.length) return sendJson(res, 400, { ok: false, error: leftOut ? "Every contact in this campaign is on the do-not-contact list" : "No contacts in this campaign" });
  if (msg.type === "text" && !medias.length && contacts.some((c) => !c.text.trim())) return sendJson(res, 400, { ok: false, error: "Message is empty" });

  const iv = b.interval || {};
  const schedule = {
    type: s.type,
    time: s.time || "09:00",
    every: Number(s.every) || 1,
    at: s.type === "once" ? new Date(Date.parse(s.at)).toISOString() : null,
    tz: validTz(s.tz) ? s.tz : null,
  };
  const id = newId();
  const c = {
    id,
    name,
    channel,
    enabled: true,
    finished: false,
    schedule,
    interval: { min: Number(iv.min) || 5, max: Number(iv.max) || 15, batchSize: Number(iv.batchSize) || 0, batchPause: Number(iv.batchPause) || 0 },
    message: msg.type === "template" ? { type: "template", template: { name: msg.template.name, language: msg.template.language || "en_US" } } : { type: "text" },
    medias,
    contacts,
    page: cleanPage(b.page),
    nextRunAt: computeNext(schedule),
    runNowRequested: false,
    createdAt: new Date().toISOString(),
    createdBy: me?.username || null,
    runs: [],
    lastResults: [],
  };
  addRun(c, `Created with ${contacts.length} contacts${leftOut ? ` (${leftOut} left out: do not contact)` : ""}`);
  for (const u of uploads) {
    const key = `m:${id}:${u.n}`;
    medias[u.n].key = key;
    await store.set(key, u.up);
    await store.del("u:" + u.uploadId);
  }
  await store.set("c:" + id, c);
  await campaignIds(); // one-time conversion of the older format
  await store.listAdd("campaigns", id); // atomic: many users can save at the same moment
  return sendJson(res, 200, { ok: true, id, status: await listStatus() });
}

// Upload an attachment for a campaign that is about to be created
async function handleCampaignUpload(req, res) {
  let f;
  try { f = await readMediaRequest(req); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
  const uploadId = newId();
  await store.set("u:" + uploadId, { mime: f.mime, filename: f.filename, kind: f.kind, base64: f.buf.toString("base64") }, 86400);
  return sendJson(res, 200, { ok: true, uploadId, kind: f.kind, filename: f.filename });
}

async function handleCampaignAction(req, res, id, action, me = { username: "?" }) {
  const c = await store.get("c:" + id);
  if (!c) return sendJson(res, 404, { ok: false, error: "Campaign not found" });
  const run = await store.get("r:" + id);

  if (action === "results") {
    const channel = channelOf(c);
    const results = (c.lastResults || []).map((r) => ({ ...r }));
    let readNote = null;
    if (channel === "telegram") {
      // read ticks, checked at most once a minute per campaign
      const want = results.filter((r) => r.status === "sent" && r.tgPeer && r.tgId);
      if (want.length) {
        const cacheKey = "tgread:" + c.id;
        let cache = await store.get(cacheKey);
        const sig = want.length + ":" + want[0].tgId + ":" + want[want.length - 1].tgId;
        if (!cache || cache.sig !== sig || Date.now() - cache.at > 60000) {
          try {
            const st = await tg.readState(want.map((r) => ({ peer: r.tgPeer, id: r.tgId })));
            cache = { sig, at: Date.now(), read: st };
            await store.set(cacheKey, cache);
          } catch (e) { readNote = "Couldn't check Telegram read ticks just now: " + (e?.message || e); cache = null; }
        }
        if (cache) want.forEach((r, i) => {
          const x = cache.read[i];
          if (!x) return;
          r.delivery = x.read ? "read" : "sent";
          if (x.replied) { r.replied = true; r.replyText = x.replyText || ""; }
        });
      }
    } else {
      for (let i = 0; i < results.length; i += 50) {
        await Promise.all(results.slice(i, i + 50).map(async (r) => {
          if (r.status !== "sent" || !r.note) return;
          const m = await store.get("msg:" + r.note);
          if (m) { r.delivery = m.status; if (m.error) r.deliveryError = m.error; }
          // a message from them after ours = replied
          const inb = await store.get("in:" + dncDigits(r.phone));
          if (inb && m && inb.at >= m.at) { r.replied = true; r.replyText = inb.text || ""; }
        }));
      }
    }
    // a stopped run: everyone after the last one tried was not sent
    const lastRun = (c.runStats || [])[0];
    if (lastRun && lastRun.outcome !== "finished" && results.length < Math.min(lastRun.total, c.contacts.length)) {
      for (const ct of c.contacts.slice(results.length, lastRun.total)) {
        results.push({ phone: ct.phone || ct.tg || "", name: ct.name || "", status: "not_sent", note: lastRun.outcome === "cancelled" ? "Run was stopped before this contact" : "Run ended early" });
      }
    }
    // one simple result per contact, for the Performance contact list
    for (const r of results) {
      r.result = r.status === "skipped" ? "skipped" : r.status === "not_sent" ? "not_sent" : r.status === "failed" ? "failed"
        : r.delivery === "read" || r.replied ? "read" : r.delivery === "delivered" ? "delivered" : r.delivery === "failed" ? "undelivered" : "sent";
      delete r.tgPeer; delete r.tgId;
    }
    return sendJson(res, 200, { ok: true, name: c.name, channel, tracked: channel === "telegram" ? true : await (async () => { try { const w = await webhookSettings(); return Boolean(w.appSecret && w.verifyToken); } catch { return false; } })(), readNote, results });
  }
  if (action === "stats") return sendJson(res, 200, { ok: true, stats: await campaignStats(c) });

  // Change the sending speed and/or schedule of a saved campaign
  if (action === "update") {
    let b;
    try { b = await readBody(req); } catch { return sendJson(res, 400, { ok: false, error: "Invalid JSON" }); }
    const changes = [];
    if (b.interval) {
      const num = (v, lo, hi, name) => {
        const n = Number(v);
        if (!Number.isFinite(n) || n < lo || n > hi) throw new Error(`${name} must be between ${lo} and ${hi}`);
        return Math.round(n);
      };
      let iv;
      try {
        iv = {
          min: num(b.interval.min, 1, 3600, "Wait at least"),
          max: num(b.interval.max, 1, 3600, "Wait at most"),
          batchSize: num(b.interval.batchSize ?? 0, 0, 10000, "Break every"),
          batchPause: num(b.interval.batchPause ?? 0, 0, 86400, "Break length"),
        };
      } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
      if (iv.max < iv.min) [iv.min, iv.max] = [iv.max, iv.min];
      c.interval = iv;
      changes.push(`speed ${iv.min}–${iv.max} s${iv.batchSize && iv.batchPause ? `, break ${iv.batchPause} s every ${iv.batchSize}` : ", no breaks"}`);
    }
    if (b.schedule) {
      const s = b.schedule;
      if (!["once", "daily", "hours", "minutes"].includes(s.type)) return sendJson(res, 400, { ok: false, error: "Invalid schedule type" });
      if (s.type === "once" && !(Date.parse(s.at) > Date.now())) return sendJson(res, 400, { ok: false, error: "Pick a send time in the future" });
      if (s.type === "daily" && !/^\d{1,2}:\d{2}$/.test(s.time || "")) return sendJson(res, 400, { ok: false, error: "Invalid daily time" });
      if ((s.type === "hours" || s.type === "minutes") && !(Number(s.every) >= 1)) return sendJson(res, 400, { ok: false, error: "Repeat every must be at least 1" });
      c.schedule = {
        type: s.type, time: s.time || c.schedule.time || "09:00", every: Number(s.every) || c.schedule.every || 1,
        at: s.type === "once" ? new Date(Date.parse(s.at)).toISOString() : null,
        tz: validTz(s.tz) ? s.tz : c.schedule.tz,
      };
      c.nextRunAt = computeNext(c.schedule);
      if (c.nextRunAt) { c.enabled = true; c.finished = false; }
      changes.push(`schedule ${c.schedule.type === "once" ? "once" : c.schedule.type === "daily" ? "daily at " + c.schedule.time : `every ${c.schedule.every} ${c.schedule.type}`}`);
    }
    if (!changes.length) return sendJson(res, 400, { ok: false, error: "Nothing to change" });
    addRun(c, `Edited by ${me.username}: ${changes.join("; ")}`);
    await store.set("c:" + id, c);
    return sendJson(res, 200, { ok: true, status: await listStatus() });
  }
  if (action === "page") {
    // Older campaigns have no saved page: rebuild a simple one from the contacts
    const page = c.page || { headers: ["phone", "name"], rows: c.contacts.map((x) => [x.phone, x.name]), msg: c.contacts[0]?.text || "", tplParams: "", tplName: c.message.template?.name || "", tplLang: c.message.template?.language || "en_US", apiType: c.message.type, cc: "" };
    return sendJson(res, 200, { ok: true, name: c.name, channel: channelOf(c), media: mediaInfo(c)[0] || null, medias: mediaInfo(c), page });
  }

  let startSending = false;
  if (action === "pause") {
    // Pause the schedule (no new runs); a run that is sending keeps going
    c.enabled = false;
    addRun(c, "Schedule paused");
  } else if (action === "resume") {
    // Resume the schedule
    const next = computeNext(c.schedule);
    if (!next) return sendJson(res, 400, { ok: false, error: "This one-time campaign's send time has passed. Use Start now, or create a new campaign." });
    c.enabled = true; c.finished = false; c.nextRunAt = next;
    addRun(c, "Schedule resumed");
  } else if (action === "run-now") {
    // Start a new run to every contact now (queued if another campaign is sending)
    if (run) return sendJson(res, 409, { ok: false, error: run.held ? "This campaign has a stopped run. Resume sending or Cancel it first." : "This campaign is already sending" });
    if (!(await channelReady(channelOf(c)))) return channelOf(c) === "telegram" ? tgNotConnected(res) : notConfigured(res);
    c.runNowRequested = true;
    addRun(c, "Start now requested");
    startSending = true;
  } else if (action === "stop") {
    // Stop sending but keep the place, so Resume sending continues with the next contact
    if (c.runNowRequested && !run) { c.runNowRequested = false; addRun(c, "Start now cancelled before it began"); }
    else if (!run || run.held) return sendJson(res, 409, { ok: false, error: "This campaign is not sending" });
    else await store.set("s:" + id, "stop");
  } else if (action === "resume-run") {
    // Continue a stopped run from the next contact
    if (!run || !run.held) return sendJson(res, 409, { ok: false, error: "There is no stopped run to resume" });
    if (!(await channelReady(channelOf(c)))) return channelOf(c) === "telegram" ? tgNotConnected(res) : notConfigured(res);
    run.held = false;
    run.waitUntil = null;
    await store.set("r:" + id, run);
    addRun(c, `Sending resumed from contact ${run.cursor + 1} of ${run.total}`);
    startSending = true;
  } else if (action === "cancel") {
    // Drop the rest of the run (or a queued Start now)
    if (run?.held) {
      await store.set("c:" + id, c);
      run.cancelled = true;
      await finishRun(id, run);
      return sendJson(res, 200, { ok: true, status: await listStatus() });
    }
    if (run) await store.set("s:" + id, "cancel");
    else if (c.runNowRequested) { c.runNowRequested = false; addRun(c, "Start now cancelled before it began"); }
    else return sendJson(res, 409, { ok: false, error: "Nothing to cancel" });
  } else if (action === "delete") {
    if (run && !run.held) return sendJson(res, 409, { ok: false, error: "Stop or cancel this campaign's run first" });
    await store.del("r:" + id);
    await store.del("s:" + id);
    await store.del("c:" + id);
    for (const m of campaignMedias(c)) if (m.key) await store.del(m.key);
    await store.del("m:" + id);
    await store.listRemove("campaigns", id);
    log(`Campaign "${c.name}" deleted`);
    return sendJson(res, 200, { ok: true, status: await listStatus() });
  } else {
    return sendJson(res, 404, { ok: false, error: "Unknown action" });
  }
  await store.set("c:" + id, c);

  if (startSending) {
    if (onVercel) {
      // The function must stay alive while sending, so this request lasts until sending finishes or the time budget ends.
      // If a sending loop is already running elsewhere, it picks this campaign up within a few seconds.
      await cronTick();
    } else {
      cronTick().catch((e) => log("Run now:", e.message)); // runs in the background
      await sleep(300);
    }
  }
  return sendJson(res, 200, { ok: true, status: await listStatus() });
}

// Ask Meta about a phone number ID with a token: { ok, phone, name, quality } or { ok:false, error, code }
async function metaPhoneCheck(token, phoneNumberId) {
  try {
    const r = await fetch(`${GRAPH_BASE}/${API_VERSION}/${encodeURIComponent(phoneNumberId)}?fields=display_phone_number,verified_name,quality_rating,code_verification_status`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = data.error || {};
      return { ok: false, error: e.message || `HTTP ${r.status}`, code: e.code || null, subcode: e.error_subcode || null };
    }
    return { ok: true, phone: data.display_phone_number || null, name: data.verified_name || null, quality: data.quality_rating || null, verification: data.code_verification_status || null };
  } catch (e) {
    return { ok: false, error: "Could not reach Meta: " + e.message };
  }
}

// Admin: check the saved/active settings
async function handleSetupCheck(req, res, me) {
  if (me.role !== "admin") return sendJson(res, 403, { ok: false, error: "Only admins can check the setup" });
  if (!apiConfigured()) {
    return sendJson(res, 200, { ok: false, configured: false, error: credsError, missing: [!TOKEN && "access token", !PHONE_NUMBER_ID && "Phone number ID"].filter(Boolean) });
  }
  return sendJson(res, 200, { configured: true, source: credsSource, ...(await metaPhoneCheck(TOKEN, PHONE_NUMBER_ID)) });
}

// Admin: what is set (never returns the token itself)
function settingsStatus() {
  return {
    source: credsSource, fromEnv: credsFromEnv, canEdit: !credsFromEnv && Boolean(store),
    phoneNumberId: PHONE_NUMBER_ID || "", tokenSet: Boolean(TOKEN), tokenHint: TOKEN ? "…" + TOKEN.slice(-4) : "",
    error: credsError,
  };
}

// Admin: save the token and Phone number ID in the app (encrypted), then check them with Meta
async function handleSetupSettings(req, res, me, action) {
  if (me.role !== "admin") return sendJson(res, 403, { ok: false, error: "Only admins can change WhatsApp settings" });
  if (req.method === "GET") return sendJson(res, 200, { ok: true, settings: settingsStatus() });
  if (credsFromEnv) return sendJson(res, 400, { ok: false, error: "These are set in Vercel (WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID). Remove them there to manage them here." });
  if (!store) return sendJson(res, 400, { ok: false, error: "Saving settings needs a database." });
  if (action === "clear") {
    await store.del("settings:whatsapp");
    await loadCreds(true);
    log(`WhatsApp settings removed by "${me.username}"`);
    return sendJson(res, 200, { ok: true, settings: settingsStatus() });
  }
  let b;
  try { b = await readBody(req); } catch { return sendJson(res, 400, { ok: false, error: "Invalid JSON" }); }
  const phoneNumberId = String(b.phoneNumberId || "").replace(/\s+/g, "");
  if (!/^\d{6,25}$/.test(phoneNumberId)) return sendJson(res, 400, { ok: false, error: "Phone number ID should be only digits (the long ID from API Setup, not the phone number)." });
  // keep the saved token when the box is left empty
  const newToken = String(b.token || "").trim();
  const token = newToken || TOKEN;
  if (!token) return sendJson(res, 400, { ok: false, error: "Paste the access token." });
  if (newToken && (newToken.length < 30 || /\s/.test(newToken))) return sendJson(res, 400, { ok: false, error: "That doesn't look like an access token (it usually starts with EAA and is very long)." });
  const check = await metaPhoneCheck(token, phoneNumberId);
  await store.set("settings:whatsapp", { phoneNumberId, token: encryptSecret(token), savedBy: me.username, savedAt: new Date().toISOString() });
  await loadCreds(true);
  log(`WhatsApp settings saved by "${me.username}" (Meta check: ${check.ok ? "ok" : "failed"})`);
  return sendJson(res, 200, { ok: true, settings: settingsStatus(), check });
}

// ======================= Telegram account (Setup) and page sending =======================
async function handleTelegram(req, res, me, action) {
  if (!store) return sendJson(res, 400, { ok: false, error: "Telegram needs a database." });
  const admin = me.role === "admin";
  if (action === "status") {
    const st = await tg.status();
    return sendJson(res, 200, { ok: true, telegram: admin ? st : { connected: st.connected, me: st.me && { name: st.me.name, username: st.me.username } } });
  }
  if (action === "chats") {
    if (!(await tg.ready())) return tgNotConnected(res);
    try { return sendJson(res, 200, { ok: true, chats: await tg.chats() }); }
    catch (e) { return sendJson(res, 502, { ok: false, error: "Could not load your Telegram chats: " + e.message }); }
  }
  if (action === "send") {
    if (!(await tg.ready())) return tgNotConnected(res);
    let b;
    try { b = await readBody(req); } catch { return sendJson(res, 400, { ok: false, error: "Invalid JSON" }); }
    const to = String(b.to || "").trim();
    const who = { phone: /^\+?\d{8,15}$/.test(to) ? to.replace(/\D/g, "") : String(b.phone || "").replace(/\D/g, ""), tg: to };
    if (isBlocked(await dncSet(), who)) return sendJson(res, 200, { ok: false, dnc: true, error: "This contact is on the do-not-contact list" });
    const asked = askedMedias(b);
    if (asked.length > MAX_ATTACHMENTS) return sendJson(res, 400, { ok: false, error: `At most ${MAX_ATTACHMENTS} attachments per message` });
    const medias = [];
    for (const am of asked) {
      if (am.uploadId) {
        const u = await store.get("u:" + String(am.uploadId));
        if (!u) return sendJson(res, 400, { ok: false, error: "Attachment upload not found; attach the file again" });
        medias.push({ kind: u.kind, buf: Buffer.from(u.base64, "base64"), mime: u.mime, filename: u.filename });
      } else if (am.link) {
        if (!/^https:\/\//i.test(am.link)) return sendJson(res, 400, { ok: false, error: "Attachment link must start with https://" });
        medias.push({ kind: am.kind === "image" ? "image" : "document", link: am.link, filename: am.filename || "" });
      }
    }
    if (!medias.length && !String(b.text || "").trim()) return sendJson(res, 400, { ok: false, error: "Message is empty" });
    return sendJson(res, 200, await sendParts((text, media) => tg.send(to, text, media), b.text, medias, 0, 1500, true));
  }
  if (!admin) return sendJson(res, 403, { ok: false, error: "Only admins can connect the Telegram account" });
  let b = {};
  if (req.method === "POST") { try { b = await readBody(req); } catch { return sendJson(res, 400, { ok: false, error: "Invalid JSON" }); } }
  if (action === "start") return sendJson(res, 200, await tg.startLogin(b));
  if (action === "finish") return sendJson(res, 200, await tg.finishLogin(b, me.username));
  if (action === "cancel") return sendJson(res, 200, await tg.cancelLogin());
  if (action === "logout") return sendJson(res, 200, await tg.logout(me.username));
  return sendJson(res, 404, { ok: false, error: "Unknown action" });
}

async function handleCron(req, res) {
  if (!CRON_SECRET) return sendJson(res, 503, { ok: false, error: "Set CRON_SECRET to use /api/cron" });
  if (!safeEqual(req.headers.authorization || "", `Bearer ${CRON_SECRET}`)) return sendJson(res, 401, { ok: false, error: "Unauthorized" });
  return sendJson(res, 200, await cronTick());
}

// ======================= Delivery tracking (WhatsApp webhook) =======================
// Meta calls POST /api/webhook whenever a message's status changes (sent / delivered / read / failed)
// and when someone writes to the number. Calls are verified with the Meta App Secret (X-Hub-Signature-256).
// settings:webhook = { verifyToken, appSecret (encrypted) }  (or env WEBHOOK_VERIFY_TOKEN / META_APP_SECRET)
// msg:<wamid>      = { cid, runId, phone, status, at, error }  - links a WhatsApp message id to its campaign run
// ds:<runId>:delivered | :read | :failed  - atomic counters per run;  dsr:<runId> = { reason: count }
// mk:<wamid>:d|r|f - "counted once" markers (webhooks can repeat or arrive out of order)
const MSG_TTL = 35 * 86400;
const STATUS_LEVEL = { sent: 1, delivered: 2, read: 3, failed: 9 };
const STOP_WORDS = /^\s*(stop|unsubscribe|opt[\s-]?out|stop all|remove me)\s*[.!]*\s*$/i;

async function webhookSettings() {
  const s = (store && (await store.get("settings:webhook"))) || {};
  let appSecret = env.META_APP_SECRET || "";
  if (!appSecret && s.appSecret) { try { appSecret = decryptSecret(s.appSecret); } catch { appSecret = ""; } }
  return {
    verifyToken: env.WEBHOOK_VERIFY_TOKEN || s.verifyToken || "",
    appSecret,
    tokenFromEnv: Boolean(env.WEBHOOK_VERIFY_TOKEN),
    secretFromEnv: Boolean(env.META_APP_SECRET),
    raw: s,
  };
}

// Remember which campaign run a sent message belongs to
async function trackSent(wamid, cid, runId, phone) {
  if (!wamid || !runId) return;
  await store.set("msg:" + wamid, { cid, runId, phone, status: "sent", at: new Date().toISOString() }, MSG_TTL);
}

// One status update from Meta. Returns true if it belonged to one of our campaign messages.
async function applyStatus(st) {
  if (!st || !st.id) return false;
  const m = await store.get("msg:" + st.id);
  if (!m) return false; // not sent by a campaign (e.g. typed on the phone, or a test message)
  const once = (what) => store.lock(`mk:${st.id}:${what}`, MSG_TTL); // true only the first time
  if ((st.status === "delivered" || st.status === "read") && (await once("d"))) await store.incr(`ds:${m.runId}:delivered`);
  if (st.status === "read" && (await once("r"))) await store.incr(`ds:${m.runId}:read`);
  let error = null;
  if (st.status === "failed" && (await once("f"))) {
    await store.incr(`ds:${m.runId}:failed`);
    const e = (st.errors || [])[0] || {};
    error = (e.code ? `(#${e.code}) ` : "") + (e.title || e.message || "Not delivered");
    const reasons = (await store.get("dsr:" + m.runId)) || {};
    reasons[error] = (reasons[error] || 0) + 1;
    await store.set("dsr:" + m.runId, reasons, MSG_TTL);
  }
  if ((STATUS_LEVEL[st.status] || 0) >= (STATUS_LEVEL[m.status] || 0)) {
    m.status = st.status;
    m.at = st.timestamp ? new Date(Number(st.timestamp) * 1000).toISOString() : new Date().toISOString();
    if (error) m.error = error;
    await store.set("msg:" + st.id, m, MSG_TTL);
  }
  return true;
}

// Someone replied STOP: add them to the do-not-contact list
async function applyStopReply(msg, contacts) {
  const text = msg.text?.body || msg.button?.text || msg.interactive?.button_reply?.title || "";
  if (!STOP_WORDS.test(text)) return false;
  const phone = dncDigits(msg.from);
  if (phone.length < 8) return false;
  const name = (contacts || []).find((c) => c.wa_id === msg.from)?.profile?.name || "";
  const entry = { phone, name: String(name).slice(0, 60), reason: `Replied "${String(text).trim().slice(0, 20)}" (automatic)`, addedBy: "WhatsApp reply", addedAt: new Date().toISOString() };
  if (!(await withLock("dnc", async () => {
    const list = await dncList();
    if (list.some((e) => e.phone === phone)) return false;
    list.push(entry);
    await store.set("dnc", list);
    return true;
  }))) return false;
  log(`Do-not-contact: …${phone.slice(-4)} added automatically (replied STOP)`);
  return true;
}

async function handleWebhook(req, res) {
  if (!store) return sendJson(res, 503, { ok: false, error: "No database" });
  const ws = await webhookSettings();
  const url = new URL(req.url, "http://localhost");
  if (req.method === "GET") {
    // Meta's one-time check when you save the callback URL
    const q = url.searchParams;
    if (q.get("hub.mode") === "subscribe" && ws.verifyToken && safeEqual(q.get("hub.verify_token") || "", ws.verifyToken)) {
      res.writeHead(200, { "Content-Type": "text/plain" });
      return res.end(q.get("hub.challenge") || "");
    }
    return sendJson(res, 403, { ok: false, error: "Verify token does not match" });
  }
  let raw;
  try { raw = await readRaw(req, 3e6); } catch { return sendJson(res, 413, { ok: false }); }
  if (!ws.appSecret) return sendJson(res, 401, { ok: false, error: "App Secret not set on the Setup page" });
  const expected = "sha256=" + crypto.createHmac("sha256", ws.appSecret).update(raw).digest("hex");
  if (!safeEqual(String(req.headers["x-hub-signature-256"] || ""), expected)) {
    log("Webhook: rejected a call with a bad signature");
    return sendJson(res, 401, { ok: false, error: "Bad signature" });
  }
  let body;
  try { body = JSON.parse(raw.toString("utf8")); } catch { return sendJson(res, 400, { ok: false }); }
  let statuses = 0, stops = 0;
  const byMsg = new Map(); // updates for the same message stay in order; different messages run side by side
  const replies = [];
  for (const entry of body.entry || []) {
    for (const ch of entry.changes || []) {
      const v = ch.value || {};
      for (const st of v.statuses || []) { if (!byMsg.has(st?.id)) byMsg.set(st?.id, []); byMsg.get(st?.id).push(st); }
      for (const msg of v.messages || []) replies.push([msg, v.contacts]);
    }
  }
  const groups = [...byMsg.values()];
  let next = 0;
  await Promise.all([...Array(Math.min(8, groups.length))].map(async () => {
    while (next < groups.length) {
      const g = groups[next++];
      for (const st of g) if (await applyStatus(st)) statuses++;
    }
  }));
  for (const [msg, contacts] of replies) {
    // remember each person's latest reply, for "Replied" on the Performance contact list
    const from = dncDigits(msg.from);
    if (from.length >= 8) {
      const text = msg.text?.body || msg.button?.text || msg.interactive?.button_reply?.title || msg.interactive?.list_reply?.title || (msg.type ? `[${msg.type}]` : "");
      const at = msg.timestamp ? new Date(Number(msg.timestamp) * 1000).toISOString() : new Date().toISOString();
      await store.set("in:" + from, { at, text: String(text).slice(0, 100) }, MSG_TTL).catch(() => {});
    }
    if (await applyStopReply(msg, contacts)) stops++;
  }
  await store.set("webhook:last", { at: new Date().toISOString(), statuses, stops });
  return sendJson(res, 200, { ok: true });
}

// Delivered / read numbers for a run (null when the run has no id, i.e. older runs)
async function deliveryStats(runId) {
  if (!runId) return null;
  const [d, r, f, reasons] = await Promise.all([
    store.get(`ds:${runId}:delivered`), store.get(`ds:${runId}:read`), store.get(`ds:${runId}:failed`), store.get("dsr:" + runId),
  ]);
  return {
    delivered: Number(d) || 0, read: Number(r) || 0, notDelivered: Number(f) || 0,
    reasons: Object.entries(reasons || {}).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([reason, count]) => ({ reason, count })),
  };
}

// Admin: webhook settings for the Setup page (creates the verify token the first time)
async function handleWebhookSettings(req, res, me) {
  if (me.role !== "admin") return sendJson(res, 403, { ok: false, error: "Only admins can change delivery tracking" });
  if (!store) return sendJson(res, 400, { ok: false, error: "Delivery tracking needs a database." });
  const ws = await webhookSettings();
  const s = ws.raw;
  if (req.method === "POST") {
    let b;
    try { b = await readBody(req); } catch { return sendJson(res, 400, { ok: false, error: "Invalid JSON" }); }
    if (b.newToken) s.verifyToken = crypto.randomBytes(16).toString("hex");
    if (typeof b.appSecret === "string" && b.appSecret.trim()) {
      if (ws.secretFromEnv) return sendJson(res, 400, { ok: false, error: "The App Secret is set in Vercel (META_APP_SECRET)." });
      const secret = b.appSecret.trim();
      if (!/^[A-Za-z0-9]{16,64}$/.test(secret)) return sendJson(res, 400, { ok: false, error: "That doesn't look like an App Secret (Meta app → App settings → Basic → App secret, 32 letters/numbers)." });
      s.appSecret = encryptSecret(secret);
    }
    if (b.clearSecret) delete s.appSecret;
    await store.set("settings:webhook", s);
    log(`Delivery tracking settings changed by "${me.username}"`);
  } else if (!s.verifyToken && !ws.tokenFromEnv) {
    s.verifyToken = crypto.randomBytes(16).toString("hex");
    await store.set("settings:webhook", s);
  }
  const now = await webhookSettings();
  const last = await store.get("webhook:last");
  return sendJson(res, 200, {
    ok: true,
    webhook: {
      path: "/api/webhook", verifyToken: now.verifyToken, tokenFromEnv: now.tokenFromEnv,
      secretSet: Boolean(now.appSecret), secretFromEnv: now.secretFromEnv, lastAt: last?.at || null,
    },
  });
}

// ======================= Router =======================

async function config(req) {
  // Check the database answers, so a wrong connection shows up without logging in
  let storageOk = null, storageError = null;
  if (store?.ping) {
    try { await store.ping(); storageOk = true; } catch (e) { storageOk = false; storageError = String(e.message || e).slice(0, 200); }
  }
  let me = null;
  try { me = await currentUser(req); } catch { /* database down: treated as logged out */ }
  return {
    apiConfigured: apiConfigured(),
    phoneNumberId: PHONE_NUMBER_ID ? "…" + PHONE_NUMBER_ID.slice(-4) : null,
    whatsappSource: credsSource,
    platform: onVercel ? "vercel" : "local",
    // Lets an open page notice a newer deploy and offer a reload
    version: (process.env.VERCEL_GIT_COMMIT_SHA || process.env.APP_VERSION || "").slice(0, 12) || null,
    authRequired,
    authMisconfigured,
    loggedIn: Boolean(me),
    user: me,
    accounts: Boolean(store), // user accounts (Users tab) need a database
    storage: store?.kind || null,
    redisConfigured,
    postgresConfigured,
    storageOk,
    storageError,
    cronConfigured: Boolean(CRON_SECRET),
    telegram: await (async () => {
      try { const s = await tg.settings(); return s && s.session && !s.broken ? { connected: true, name: s.me?.name || "", username: s.me?.username || "" } : { connected: false }; }
      catch { return { connected: false }; }
    })(),
    deliveryTracking: await (async () => { try { const w = await webhookSettings(); return Boolean(w.appSecret && w.verifyToken); } catch { return false; } })(),
    maxUpload: { image: maxUpload("image"), document: maxUpload("document") },
  };
}

// Handles /api/* requests. Returns false for other paths.
async function handleApi(req, res, pathname) {
  if (!pathname.startsWith("/api/")) return false;
  const m = req.method;
  try {
    await loadCreds();
    if (m === "GET" && pathname === "/api/config") return sendJson(res, 200, await config(req)), true;
    if (m === "POST" && pathname === "/api/login") return await handleLogin(req, res), true;
    if (m === "POST" && pathname === "/api/logout") return handleLogout(req, res), true;
    if ((m === "GET" || m === "POST") && pathname === "/api/cron") return await handleCron(req, res), true;
    if ((m === "GET" || m === "POST") && pathname === "/api/webhook") return await handleWebhook(req, res), true;
    // Forgot password (no login needed)
    if (m === "POST" && pathname === "/api/reset/request") return await handleResetRequest(req, res), true;
    if (m === "POST" && pathname === "/api/reset/status") return await handleResetComplete(req, res, false), true;
    if (m === "POST" && pathname === "/api/reset/complete") return await handleResetComplete(req, res, true), true;
    if (m === "POST" && pathname === "/api/renew/request") return await handleRenewRequest(req, res), true;

    const me = await currentUser(req);
    if (!me) {
      sendJson(res, 401, { ok: false, expired: Boolean(req.authExpired), error: authMisconfigured ? "Set APP_PASSWORD in Vercel, then redeploy." : req.authExpired ? EXPIRED_MSG : "Please log in" });
      return true;
    }
    if (m === "GET" && pathname === "/api/me") return sendJson(res, 200, { ok: true, user: me }), true;
    if (m === "POST" && pathname === "/api/me/password") return await handleChangePassword(req, res, me), true;
    // After an admin reset or a recovery login, nothing else works until a new password is set
    if (me.mustChange) return sendJson(res, 403, { ok: false, mustChange: true, error: "Set a new password first" }), true;
    if (m === "POST" && pathname === "/api/me/profile") return await handleProfile(req, res, me), true;
    // First login: nothing else works until the contact details are filled in
    if (me.needsProfile) return sendJson(res, 403, { ok: false, needsProfile: true, error: "Fill in your profile first" }), true;
    if (m === "GET" && pathname === "/api/users/requests") return await handleUsers(req, res, me, "requests"), true;
    const um = pathname.match(/^\/api\/users(?:\/([a-z0-9._-]{3,32})\/(reset|role|access|delete|approve-reset|decline-reset|dismiss-renew))?$/);
    if (um && (m === "GET" || m === "POST")) return await handleUsers(req, res, me, um[1], um[2]), true;
    if ((m === "GET" || m === "POST") && pathname === "/api/dnc") return await handleDnc(req, res, me), true;
    if (m === "POST" && pathname === "/api/dnc/remove") return await handleDnc(req, res, me, "remove"), true;
    if ((m === "GET" || m === "POST") && pathname === "/api/lists") return await handleLists(req, res, me), true;
    const lm = pathname.match(/^\/api\/lists\/([a-f0-9]{12})(?:\/(delete))?$/);
    if (lm && ((m === "GET" && !lm[2]) || (m === "POST" && lm[2]))) return await handleLists(req, res, me, lm[1], lm[2]), true;
    if (m === "GET" && pathname === "/api/setup/check") return await handleSetupCheck(req, res, me), true;
    if ((m === "GET" || m === "POST") && pathname === "/api/setup/webhook") return await handleWebhookSettings(req, res, me), true;
    if ((m === "GET" || m === "POST") && pathname === "/api/setup/settings") return await handleSetupSettings(req, res, me), true;
    if (m === "POST" && pathname === "/api/setup/settings/clear") return await handleSetupSettings(req, res, me, "clear"), true;
    if (m === "POST" && pathname === "/api/send") return await handleSend(req, res), true;
    if (m === "GET" && pathname === "/api/telegram") return await handleTelegram(req, res, me, "status"), true;
    if (m === "GET" && pathname === "/api/telegram/chats") return await handleTelegram(req, res, me, "chats"), true;
    const tgm = pathname.match(/^\/api\/telegram\/(send|start|finish|cancel|logout)$/);
    if (tgm && m === "POST") return await handleTelegram(req, res, me, tgm[1]), true;
    if (m === "POST" && pathname === "/api/upload") return await handleUpload(req, res), true;

    if (pathname.startsWith("/api/campaigns") && !store) return noStore(res), true;
    if (m === "GET" && pathname === "/api/campaigns") return sendJson(res, 200, await listStatus()), true;
    if (m === "POST" && pathname === "/api/campaigns") return await handleCampaignCreate(req, res, me), true;
    if (m === "POST" && pathname === "/api/campaigns/upload") return await handleCampaignUpload(req, res), true;
    const act = pathname.match(/^\/api\/campaigns\/([a-f0-9]{12})\/(pause|resume|run-now|stop|resume-run|cancel|delete|results|page|update|stats)$/);
    if (act && (m === "POST" || (m === "GET" && (act[2] === "results" || act[2] === "page" || act[2] === "stats")))) return await handleCampaignAction(req, res, act[1], act[2], me), true;

    sendJson(res, 404, { ok: false, error: "Not found" });
  } catch (e) {
    log("API error:", e.message);
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: e.message });
  }
  return true;
}

module.exports = { handleApi, cronTick, apiConfigured, buildPayload, computeNext, store, log, authRequired, campaignIds };
