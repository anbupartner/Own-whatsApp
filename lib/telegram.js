// Telegram: sends from the user's own Telegram account through Telegram's official API (MTProto, GramJS),
// to people they already chat with. Bots can't do this: a bot can only message people who pressed Start.
//
// settings:telegram = { apiId, apiHash (encrypted), session (encrypted), me: { id, name, username, phone }, savedBy, savedAt }
// tg:login          = { apiId, apiHash (encrypted), phone, phoneCodeHash, session (encrypted), needPassword }  (15 min)
//
// TELEGRAM_FAKE=1 swaps in a pretend Telegram (for tests): login code 12345, 2-step password "fake-2fa"
// for phone numbers ending in 2, a few sample chats, and sends counted at TELEGRAM_FAKE_URL if set.

const LOGIN_TTL = 15 * 60;
const STATUS_CACHE_MS = 30000;

function createTelegram({ store, encryptSecret, decryptSecret, log }) {
  const fake = process.env.TELEGRAM_FAKE === "1";
  let cached = null, cachedAt = 0;   // settings:telegram, decrypted
  let live = null;                    // { key, client } connected client, reused while the process lives

  // ---------- settings ----------
  async function settings(force) {
    if (!store) return null;
    if (!force && Date.now() - cachedAt < STATUS_CACHE_MS) return cached;
    cachedAt = Date.now();
    const s = await store.get("settings:telegram").catch(() => null);
    if (!s) { cached = null; return null; }
    try { cached = { ...s, apiHash: decryptSecret(s.apiHash), session: decryptSecret(s.session), broken: false }; }
    catch { cached = { ...s, apiHash: "", session: "", broken: true }; }
    return cached;
  }
  const ready = async () => { const s = await settings(); return Boolean(s && s.session && !s.broken); };

  async function status() {
    const s = await settings();
    const p = store ? await store.get("tg:login").catch(() => null) : null;
    return {
      connected: Boolean(s && s.session && !s.broken),
      broken: Boolean(s?.broken),
      me: s?.me || null,
      savedBy: s?.savedBy || null, savedAt: s?.savedAt || null,
      pending: p ? { phone: p.phone, needPassword: Boolean(p.needPassword), hint: p.hint || "" } : null,
      fake,
    };
  }

  // ---------- GramJS ----------
  function lib() {
    const { TelegramClient, Api } = require("telegram");
    const { StringSession } = require("telegram/sessions");
    return { TelegramClient, Api, StringSession };
  }
  async function connect(apiId, apiHash, session) {
    const { TelegramClient, StringSession } = lib();
    const c = new TelegramClient(new StringSession(session || ""), Number(apiId), apiHash, {
      connectionRetries: 3, floodSleepThreshold: 0, deviceModel: "NexGrowth Sender", appVersion: "1.0",
    });
    c.setLogLevel("error");
    await c.connect();
    return c;
  }
  // The saved account's client (connected once, then reused)
  async function client() {
    const s = await settings();
    if (!s || !s.session || s.broken) throw new Error("Telegram account not connected. An admin can connect it on the Setup page.");
    const key = s.savedAt + ":" + s.apiId;
    if (live && live.key === key) {
      if (!live.client.connected) await live.client.connect();
      return live.client;
    }
    if (live) live.client.disconnect().catch(() => {});
    live = { key, client: await connect(s.apiId, s.apiHash, s.session) };
    return live.client;
  }
  const errText = (e) => {
    const m = e?.errorMessage || e?.message || String(e);
    const known = {
      PHONE_CODE_INVALID: "That code is not right. Check the code Telegram sent and try again.",
      PHONE_CODE_EXPIRED: "That code has expired. Click Start over and send a new code.",
      PHONE_NUMBER_INVALID: "Telegram doesn't know this phone number. Write it with the country code, e.g. +91 98765 43210.",
      PHONE_NUMBER_BANNED: "This phone number is banned by Telegram.",
      API_ID_INVALID: "The api_id / api_hash pair is wrong. Copy both again from my.telegram.org → API development tools.",
      PASSWORD_HASH_INVALID: "Wrong 2-step verification password.",
      USERNAME_NOT_OCCUPIED: "No Telegram user has this username.",
      USERNAME_INVALID: "This username is not valid.",
      PEER_FLOOD: "Telegram limited this account for sending to too many people who don't have you in contacts. Wait a day and slow down.",
      USER_PRIVACY_RESTRICTED: "This person's privacy settings don't allow your message.",
      INPUT_USER_DEACTIVATED: "This account was deleted.",
      USER_IS_BLOCKED: "This person blocked your account.",
      CHAT_WRITE_FORBIDDEN: "You can't write in this chat.",
      AUTH_KEY_UNREGISTERED: "The Telegram login has ended (logged out from another device?). Connect the account again on the Setup page.",
      SESSION_REVOKED: "The Telegram login was ended from another device. Connect the account again on the Setup page.",
    };
    return known[m] || m;
  };
  const floodSeconds = (e) => (e?.seconds != null && /FLOOD/.test(e?.errorMessage || e?.message || "") ? Number(e.seconds) : null);

  // ---------- login ----------
  async function startLogin({ apiId, apiHash, phone }) {
    apiId = String(apiId || "").trim(); apiHash = String(apiHash || "").trim();
    phone = "+" + String(phone || "").replace(/\D/g, "").replace(/^00/, "");
    if (!/^\d{3,12}$/.test(apiId)) return { ok: false, error: "api_id is a number from my.telegram.org → API development tools." };
    if (!/^[a-f0-9]{32}$/i.test(apiHash)) return { ok: false, error: "api_hash is 32 letters and digits from my.telegram.org → API development tools." };
    if (phone.length < 9) return { ok: false, error: "Enter the account's phone number with country code, e.g. +91 98765 43210." };
    let phoneCodeHash, session, via = "app";
    if (fake) {
      phoneCodeHash = "fakehash"; session = "fake-session-" + phone;
    } else {
      let c;
      try {
        c = await connect(apiId, apiHash, "");
        const r = await c.sendCode({ apiId: Number(apiId), apiHash }, phone);
        phoneCodeHash = r.phoneCodeHash; via = r.isCodeViaApp ? "app" : "sms";
        session = c.session.save();
      } catch (e) {
        const s = floodSeconds(e);
        return { ok: false, error: s ? `Telegram asks to wait ${Math.ceil(s / 60)} min before another code.` : errText(e) };
      } finally { c?.disconnect().catch(() => {}); }
    }
    await store.set("tg:login", { apiId, apiHash: encryptSecret(apiHash), phone, phoneCodeHash, session: encryptSecret(session), needPassword: false }, LOGIN_TTL);
    return { ok: true, via };
  }

  async function finishLogin({ code, password }, who) {
    const p = await store.get("tg:login");
    if (!p) return { ok: false, error: "The login has expired. Start again and send a new code." };
    const apiHash = decryptSecret(p.apiHash);
    code = String(code || "").replace(/\D/g, "");
    let me, session;
    if (fake) {
      if (!p.needPassword && code !== "12345") return { ok: false, error: "That code is not right. Check the code Telegram sent and try again." };
      if (p.phone.endsWith("2")) {
        if (!password) { await store.set("tg:login", { ...p, needPassword: true, hint: "fake" }, LOGIN_TTL); return { ok: true, needPassword: true, hint: "fake" }; }
        if (password !== "fake-2fa") return { ok: false, needPassword: true, error: "Wrong 2-step verification password." };
      }
      me = { id: "1000", name: "Test Account", username: "nexgrowth_test", phone: p.phone.replace("+", "") };
      session = decryptSecret(p.session);
    } else {
      const { Api } = lib();
      let c;
      try {
        c = await connect(p.apiId, apiHash, decryptSecret(p.session));
        if (!p.needPassword) {
          if (!code) return { ok: false, error: "Enter the code Telegram sent you." };
          try {
            await c.invoke(new Api.auth.SignIn({ phoneNumber: p.phone, phoneCodeHash: p.phoneCodeHash, phoneCode: code }));
          } catch (e) {
            if ((e.errorMessage || "") !== "SESSION_PASSWORD_NEEDED") throw e;
            const pwd = await c.invoke(new Api.account.GetPassword());
            await store.set("tg:login", { ...p, needPassword: true, hint: pwd.hint || "", session: encryptSecret(c.session.save()) }, LOGIN_TTL);
            if (!password) return { ok: true, needPassword: true, hint: pwd.hint || "" };
          }
        }
        if (p.needPassword || password) {
          if (!password) return { ok: false, needPassword: true, error: "Enter your Telegram 2-step verification password." };
          const { computeCheck } = require("telegram/Password");
          const pwd = await c.invoke(new Api.account.GetPassword());
          await c.invoke(new Api.auth.CheckPassword({ password: await computeCheck(pwd, password) }));
        }
        const u = await c.getMe();
        me = { id: String(u.id), name: [u.firstName, u.lastName].filter(Boolean).join(" "), username: u.username || "", phone: u.phone || "" };
        session = c.session.save();
      } catch (e) {
        const s = floodSeconds(e);
        return { ok: false, needPassword: Boolean(p.needPassword), error: s ? `Telegram asks to wait ${Math.ceil(s / 60)} min, then try again.` : errText(e) };
      } finally { c?.disconnect().catch(() => {}); }
    }
    await store.set("settings:telegram", { apiId: p.apiId, apiHash: encryptSecret(apiHash), session: encryptSecret(session), me, savedBy: who, savedAt: new Date().toISOString() });
    await store.del("tg:login");
    cachedAt = 0;
    log(`Telegram account connected by "${who}" (${me.username ? "@" + me.username : me.name})`);
    return { ok: true, connected: true, me };
  }

  async function cancelLogin() { await store.del("tg:login"); return { ok: true }; }

  async function logout(who) {
    if (!fake) {
      try { const c = await client(); const { Api } = lib(); await c.invoke(new Api.auth.LogOut()); } catch { /* already ended */ }
      if (live) { live.client.disconnect().catch(() => {}); live = null; }
    }
    await store.del("settings:telegram");
    cachedAt = 0;
    log(`Telegram account disconnected by "${who}"`);
    return { ok: true };
  }

  // ---------- chats ----------
  // People you already chat with (private chats, newest first). peer = "u:<id>:<accessHash>"
  // The first entry is your own Saved Messages (self: true), for a safe test send.
  async function chats() {
    if (fake) {
      const names = ["Ravi Kumar", "Priya S", "Arun", "Divya", "Karthik R", "Meena", "Suresh", "Anitha"];
      const self = { peer: "u:1000:1000", name: "Test", username: "", phone: "", lastAt: null, self: true };
      return [self, ...names.map((n, i) => ({ peer: `u:${2000 + i}:${900000 + i}`, name: n, username: i % 2 ? "" : n.split(" ")[0].toLowerCase() + "_" + i, phone: i % 3 ? "9198765432" + (10 + i) : "", lastAt: new Date(Date.now() - i * 86400000).toISOString() }))];
    }
    const c = await client();
    const [u, list] = await Promise.all([c.getMe(), c.getDialogs({ limit: 1000 })]);
    // name = your first name, so {name} in the message fills like it would for anyone else
    const self = { peer: `u:${u.id.toString()}:${u.accessHash ? u.accessHash.toString() : "0"}`, name: u.firstName || u.username || "Me", username: "", phone: "", lastAt: null, self: true };
    return [self, ...list
      .filter((d) => d.isUser && d.entity && !d.entity.bot && !d.entity.self && !d.entity.deleted && d.entity.id?.toString() !== "777000")
      .map((d) => ({
        peer: `u:${d.entity.id.toString()}:${d.entity.accessHash ? d.entity.accessHash.toString() : "0"}`,
        name: [d.entity.firstName, d.entity.lastName].filter(Boolean).join(" ") || d.entity.username || "Unknown",
        username: d.entity.username || "",
        phone: d.entity.phone || "",
        lastAt: d.date ? new Date(d.date * 1000).toISOString() : null,
      }))
      // Most recent chat first; pinned chats are not kept at the top
      .sort((a, b) => (b.lastAt || "").localeCompare(a.lastAt || ""))];
  }

  // ---------- send ----------
  // to: "u:<id>:<hash>" (picked from chats), "@username", or a phone number (must be in your contacts / allow it)
  async function resolve(c, to) {
    const { Api } = lib();
    const bigInt = require("big-integer");
    let m = /^u:(\d+):(-?\d+)$/.exec(to);
    if (m) return new Api.InputPeerUser({ userId: bigInt(m[1]), accessHash: bigInt(m[2]) });
    if (/^@?[A-Za-z][A-Za-z0-9_]{3,31}$/.test(to)) return to.replace(/^@?/, "@");
    const digits = to.replace(/\D/g, "");
    if (digits.length >= 8) {
      const r = await c.invoke(new Api.contacts.ResolvePhone({ phone: digits }));
      if (r.users?.[0]) return r.users[0];
    }
    throw new Error("Can't find this person on Telegram (not in your chats, or their privacy hides their number)");
  }

  let fakeCount = 0;
  const fakeInfo = (m) => ({ kind: m.kind, filename: m.filename, link: m.link || null, bytes: m.buf?.length || 0 });
  // media: one attachment, or a list of pictures sent together as one album (caption on the first)
  async function send(to, text, media) {
    to = String(to || "").trim();
    if (Array.isArray(media) && media.length < 2) media = media[0] || null;
    if (!to) return { ok: false, error: "No Telegram user for this contact" };
    if (fake) {
      if (/fail/i.test(to)) return { ok: false, error: "This person's privacy settings don't allow your message." };
      const id = String(++fakeCount);
      if (process.env.TELEGRAM_FAKE_URL) {
        await fetch(process.env.TELEGRAM_FAKE_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ to, text, media: Array.isArray(media) ? media.map(fakeInfo) : media ? fakeInfo(media) : null }) }).catch(() => {});
      }
      return { ok: true, id, peer: "u:" + (5000 + Number(id)) + ":1" };
    }
    try {
      const c = await client();
      let peer = await resolve(c, to);
      // keep who it went to (id + access hash), so read receipts can be checked later
      let peerKey = null;
      try { peer = await c.getInputEntity(peer); if (peer?.userId != null) peerKey = `u:${peer.userId.toString()}:${peer.accessHash ? peer.accessHash.toString() : "0"}`; } catch { /* sending below reports the problem */ }
      let msg;
      if (Array.isArray(media)) {
        const { CustomFile } = require("telegram/client/uploads");
        const files = media.map((m) => m.buf ? new CustomFile(m.filename || "photo.jpg", m.buf.length, "", m.buf) : m.link);
        msg = await c.sendFile(peer, { file: files, caption: String(text || "").slice(0, 1024) });
        if (Array.isArray(msg)) msg = msg[0];
      } else if (media) {
        const caption = String(text || "").slice(0, 1024);
        if (media.buf) {
          const { CustomFile } = require("telegram/client/uploads");
          msg = await c.sendFile(peer, { file: new CustomFile(media.filename || "file", media.buf.length, "", media.buf), caption, forceDocument: media.kind === "document" });
        } else {
          msg = await c.sendFile(peer, { file: media.link, caption, forceDocument: media.kind === "document" });
        }
      } else {
        msg = await c.sendMessage(peer, { message: String(text || "") });
      }
      return { ok: true, id: msg?.id != null ? String(msg.id) : null, peer: peerKey };
    } catch (e) {
      const s = floodSeconds(e);
      if (s != null) return { ok: false, floodWait: s, error: `Telegram asked to wait ${s} s (sending too fast)` };
      if (/AUTH_KEY_UNREGISTERED|SESSION_REVOKED/.test(e?.errorMessage || "")) { cachedAt = 0; live = null; }
      return { ok: false, error: errText(e) };
    }
  }

  // Read and reply state of sent messages: items [{ peer: "u:<id>:<hash>", id: "<message id>" }]
  //   -> [{ read: bool, replied: bool, replyText } | null]
  // Telegram has no "delivered" tick for a user account: a message is either read or not yet.
  // "Replied" = the newest message in that chat is theirs and came after ours.
  async function readState(items) {
    const out = items.map(() => null);
    if (fake) return items.map((x) => (x.peer && x.id ? { read: Number(x.id) % 3 !== 0, replied: Number(x.id) % 4 === 0, replyText: Number(x.id) % 4 === 0 ? "Interested, send details" : "" } : null));
    const { Api } = lib();
    const bigInt = require("big-integer");
    const c = await client();
    const byPeer = new Map();
    items.forEach((x, i) => { const m = /^u:(d+):(-?d+)$/.exec(x.peer || ""); if (m && x.id) (byPeer.get(x.peer) || byPeer.set(x.peer, { m, idx: [] }).get(x.peer)).idx.push(i); });
    const peers = [...byPeer.values()];
    for (let i = 0; i < peers.length; i += 50) {
      const chunk = peers.slice(i, i + 50);
      const r = await c.invoke(new Api.messages.GetPeerDialogs({
        peers: chunk.map((p) => new Api.InputDialogPeer({ peer: new Api.InputPeerUser({ userId: bigInt(p.m[1]), accessHash: bigInt(p.m[2]) }) })),
      }));
      const msgs = new Map((r.messages || []).map((m) => [m.peerId?.userId?.toString() + ":" + m.id, m]));
      const dl = new Map((r.dialogs || []).map((d) => [d.peer?.userId?.toString(), d]));
      for (const p of chunk) {
        const d = dl.get(p.m[1]);
        if (!d) continue;
        const top = msgs.get(p.m[1] + ":" + d.topMessage);
        for (const k of p.idx) {
          const mine = Number(items[k].id);
          const replied = Boolean(top && !top.out && Number(top.id) > mine);
          out[k] = { read: replied || mine <= Number(d.readOutboxMaxId || 0), replied, replyText: replied ? String(top.message || "[media]").slice(0, 100) : "" };
        }
      }
    }
    return out;
  }

  return { ready, status, readState, startLogin, finishLogin, cancelLogin, logout, chats, send, settings };
}

module.exports = { createTelegram };
