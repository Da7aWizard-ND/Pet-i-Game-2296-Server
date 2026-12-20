"use strict";

const crypto = require("crypto");
const { promisify } = require("util");

const P = require("./profile");
const { cleanTag } = require("./filter");
const { createEconomy } = require("./economy");

const scrypt = promisify(crypto.scrypt);
const DUMMY_PASSWORD_HASH = hashPassword(crypto.randomBytes(24).toString("hex"));
const EMAIL_CODE_TTL = 15 * 60 * 1000;
const SESSION_TTL = 30 * 24 * 60 * 60 * 1000;
const SESSION_ONLY_TTL = 12 * 60 * 60 * 1000;
const PROFILE_MAX_BYTES = 32 * 1024;
const BONUS_BOLTS = 250;
const USERNAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{2,23}$/;
const PROFILE_KEYS = new Set([
  "version", "species", "record", "daily", "bonus", "guide_done", "ctf_guide_done",
	"bolts", "vend_passes", "wardrobe_owned", "outfit", "outfits", "specials", "lifetime", "badges",
  "specials_seen", "special_equipped", "special_daily",
]);

function normalizeEmail(value) {
  if (typeof value !== "string") return "";
  const email = value.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : "";
}

function cleanPersonName(value) {
  const name = typeof value === "string" ? value.trim().normalize("NFC").replace(/\s+/gu, " ") : "";
  if (!name || [...name].length > 80 || !/\p{L}/u.test(name)
    || /[^\p{L}\p{M} .'\u2019\u02BC\u2010-\u2015-]/u.test(name)) return "";
  return name;
}

function cleanCountry(value) {
  const country = typeof value === "string" ? value.trim().normalize("NFC").replace(/\s+/gu, " ") : "";
  if ([...country].length < 2 || [...country].length > 80 || !/\p{L}/u.test(country)
    || /[\p{Cc}\p{Cf}]/u.test(country)) return "";
  return country;
}

function ageFromDateOfBirth(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return -1;
  const [year, month, day] = value.split("-").map(Number);
  if (year < 1900) return -1;
  const birthDate = new Date(Date.UTC(year, month - 1, day));
  if (birthDate.getUTCFullYear() !== year || birthDate.getUTCMonth() !== month - 1
    || birthDate.getUTCDate() !== day) return -1;
  const today = new Date();
  let age = today.getUTCFullYear() - year;
  if (today.getUTCMonth() + 1 < month
    || (today.getUTCMonth() + 1 === month && today.getUTCDate() < day)) age--;
  return age >= 0 && age <= 120 ? age : -1;
}

function cleanRegistrationDetails(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const username = typeof value.username === "string" ? value.username.trim() : "";
  const firstName = cleanPersonName(value.first_name);
  const surname = cleanPersonName(value.surname);
  const country = cleanCountry(value.country);
  const age = value.age;
  const dateOfBirth = typeof value.date_of_birth === "string" ? value.date_of_birth.trim() : "";
  if (!USERNAME_PATTERN.test(username) || !firstName || !surname || !country
    || !Number.isSafeInteger(age) || age < 0 || age > 120 || ageFromDateOfBirth(dateOfBirth) !== age) {
    return null;
  }
  return { username, firstName, surname, country, age, dateOfBirth };
}

function emailKey(email) {
  return crypto.createHash("sha256").update(email).digest("hex");
}

function boundedClone(value, depth = 0, budget = { count: 0 }) {
  if (++budget.count > 5000 || depth > 10) throw new Error("profile_complex");
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("profile_number");
    return value;
  }
  if (typeof value === "string") {
    if (value.length > 512) throw new Error("profile_string");
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > 512) throw new Error("profile_array");
    return value.map((item) => boundedClone(item, depth + 1, budget));
  }
  if (!value || typeof value !== "object") throw new Error("profile_value");
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (!/^[a-zA-Z0-9_:-]{1,64}$/.test(key) || key === "__proto__" || key === "constructor") {
      throw new Error("profile_key");
    }
    result[key] = boundedClone(item, depth + 1, budget);
  }
  return result;
}

function cleanProfile(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || value.version !== 1) return null;
  try {
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      if (!PROFILE_KEYS.has(key)) continue;
      result[key] = boundedClone(item);
    }
    if (!Number.isInteger(result.bolts) || result.bolts < 0 || result.bolts > 1_000_000_000) return null;
    if (Buffer.byteLength(JSON.stringify(result), "utf8") > PROFILE_MAX_BYTES) return null;
    return result;
  } catch {
    return null;
  }
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = await scrypt(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `${salt.toString("hex")}:${derived.toString("hex")}`;
}

async function verifyPassword(password, stored) {
  if (typeof stored !== "string") return false;
  const [saltHex, hashHex] = stored.split(":");
  if (!/^[a-f0-9]{32}$/i.test(saltHex || "") || !/^[a-f0-9]{128}$/i.test(hashHex || "")) return false;
  const expected = Buffer.from(hashHex, "hex");
  const actual = await scrypt(password, Buffer.from(saltHex, "hex"), expected.length,
    { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return crypto.timingSafeEqual(actual, expected);
}

// Admin accounts: the hidden player IDs (24 hex characters, shown in the admin
// panel's Users list as "Player profile ID") listed in ADMIN_ACCOUNT_IDS,
// comma separated, plus accounts an admin promoted in the User Manager
// (saved as account.admin = true). The ID, not the email, decides it: emails are not
// confirmed, so anyone could register an address first, but a player ID is
// random and fixed when the account is made.
function parseAdminIds(value) {
  return new Set(String(value || "").split(/[\s,]+/).map((id) => id.toLowerCase())
    .filter((id) => /^[a-f0-9]{24}$/.test(id)));
}

function createAccounts({
  store, clients = new Map(), send, error, log = console.log, mailer = null, secret = "",
  onPasswordReset = () => {}, adminIds = process.env.ADMIN_ACCOUNT_IDS,
  config = null, economyOptions = {},
}) {
  const economy = createEconomy({ config, log, ...economyOptions });
  const ADMIN_IDS = adminIds instanceof Set ? adminIds : parseAdminIds(adminIds);
  const sessionIndex = new Map();
  const limits = new Map();
  const ADMIN_USER_PAGE_SIZE = 25;
  const ADMIN_LOG_MAX = 50;          // admin edits kept per account (account.adminLog)
  const ADMIN_LOG_CHANGES = 120;     // changed fields kept per edit
  const ADMIN_NOTE_MAX = 120;
  for (const [key, account] of store.accounts) {
    for (const session of account.sessions || []) sessionIndex.set(session.hash, key);
    // Saved before profile version 2: convert once (the old fields are kept in `extra`).
    const p = account.profile;
    if (!p || p.version !== P.PROFILE_VERSION
        || !["identity", "wallet", "items", "wardrobe", "progress", "extra"].every((k) => p[k] && typeof p[k] === "object")) {
      account.profile = P.normalizeStored(account.profile);
      store.touchAccount(account);
    }
  }

  // The flat version-1 profile that games up to 1.14 load.
  function legacyProfile(account) {
    return P.toLegacy(account.profile);
  }

  function limited(key, maximum, windowMs) {
    const now = Date.now();
    let bucket = limits.get(key);
    if (!bucket || bucket.until <= now) {
      bucket = { count: 0, until: now + windowMs };
      limits.set(key, bucket);
    }
    if (bucket.count >= maximum) return false;
    bucket.count++;
    if (limits.size > 10000) {
      for (const [id, value] of limits) if (value.until <= now) limits.delete(id);
    }
    return true;
  }

  function canUseAccount(c) {
    if (!c.secure) {
      error(c, "account_secure", "Account actions need a secure connection. Use the server's wss:// address.");
      return false;
    }
    return true;
  }

  function codeHash(email, code) {
    return crypto.createHmac("sha256", secret).update(`${email}:${code}`).digest("hex");
  }

  function linkedAccount(pid, exceptKey = "") {
    for (const [key, account] of store.accounts) {
      if (key !== exceptKey && account.pid === pid) return account;
    }
    return null;
  }

  function usernameTaken(username, ignoredKeys = []) {
    const ignored = new Set(ignoredKeys.filter(Boolean));
    const normalized = username.toLowerCase();
    for (const [key, account] of store.accounts) {
      if (ignored.has(key)) continue;
      if (typeof account.username === "string" && account.username.toLowerCase() === normalized) return true;
    }
    return false;
  }

  function activateAccount(account) {
    if (!account.verifiedAt) account.verifiedAt = Date.now();
    account.codeHash = "";
    account.codeExpiresAt = 0;
    account.verifyAttempts = 0;
    if (!account.rewardGranted) {
      const profile = P.normalizeStored(account.profile);
      profile.wallet.bolts = Math.min(P.MAX_BOLTS, profile.wallet.bolts + BONUS_BOLTS);
      account.profile = profile;
      economy.record(account, "welcome_bonus", BONUS_BOLTS);
      account.rewardGranted = true;
      account.rewardGrantedAt = Date.now();
    }
  }

  function isConfigAdmin(account) {
    return Boolean(account && ADMIN_IDS.has(String(account.pid || "").toLowerCase()));
  }

  function isAdminAccount(account) {
    return Boolean(account && account.verifiedAt && !account.suspendedAt
      && (isConfigAdmin(account) || account.admin === true));
  }

  // Gives or takes back admin rights that came from a signed-in account.
  // Rights from the admin password (codes.js) are left alone.
  function applyAccountAdmin(c, account) {
    if (!c) return false;
    if (isAdminAccount(account)) {
      if (!c.accountAdmin && typeof c.tag === "string") log(`admin rights for ${c.tag} from account ${account.pid}`);
      c.admin = true;
      c.accountAdmin = true;
      return true;
    }
    clearAccountAdmin(c);
    return false;
  }

  function clearAccountAdmin(c) {
    if (c && c.accountAdmin) {
      c.admin = false;
      c.accountAdmin = false;
    }
  }

  function makeSession(c, account, key, ttl = 0) {
    const token = crypto.randomBytes(32).toString("hex");
    const hash = crypto.createHash("sha256").update(token).digest("hex");
    const expiresAt = ttl > 0 ? Date.now() + ttl : 0;
    account.sessions = (account.sessions || []).filter((item) => item.hash !== hash);
    account.sessions.push({ hash, createdAt: Date.now(), expiresAt });
    while (account.sessions.length > 8) {
      const expired = account.sessions.shift();
      sessionIndex.delete(expired.hash);
    }
    sessionIndex.set(hash, key);
    c.account = key;
    c.accountToken = token;
    c.pid = account.pid;
    c.accountExpiresAt = expiresAt;
    applyAccountAdmin(c, account);
    store.touchAccount(account);
    return token;
  }

  function getProfileRevision(account) {
    return Number.isSafeInteger(account.profileRevision) && account.profileRevision >= 0
      ? account.profileRevision : 0;
  }

  function accountForSession(token, secure) {
    if (!secure || typeof token !== "string" || !/^[a-f0-9]{64}$/i.test(token)) return null;
    const hash = crypto.createHash("sha256").update(token).digest("hex");
    const key = sessionIndex.get(hash);
    const account = key ? store.accounts.get(key) : null;
    const session = account && (account.sessions || []).find((item) => item.hash === hash);
    if (!account || !account.verifiedAt || account.suspendedAt || !session) {
      sessionIndex.delete(hash);
      return null;
    }
    if (session.expiresAt && session.expiresAt <= Date.now()) {
      account.sessions = account.sessions.filter((item) => item.hash !== hash);
      sessionIndex.delete(hash);
      store.touchAccount(account);
      return null;
    }
    return {
      key, email: account.email, pid: account.pid, profile: legacyProfile(account),
      profileRevision: getProfileRevision(account), admin: isAdminAccount(account),
    };
  }

  function restoreSession(c, token) {
    const session = accountForSession(token, c.secure);
    if (!session) {
      // A hello without a (working) token: this connection is signed out, even if
      // an earlier hello on it was signed in (the game dropped its token).
      if (c.account) {
        c.account = null;
        c.accountToken = "";
        c.accountExpiresAt = 0;
        clearAccountAdmin(c);
      }
      return null;
    }
    c.account = session.key;
    c.accountToken = token;
    c.pid = session.pid;
    const admin = applyAccountAdmin(c, store.accounts.get(session.key));
    return { email: session.email, profile: session.profile, profileRevision: session.profileRevision, admin };
  }

  async function authenticate(emailValue, passwordValue, {
    secure, ip, client = null, remember = null, profileValue = null,
  } = {}) {
    if (!secure) {
      return { ok: false, code: "account_secure", message: "Account actions need a secure connection." };
    }
    const email = normalizeEmail(emailValue);
    const password = typeof passwordValue === "string" ? passwordValue : "";
    const key = email ? emailKey(email) : "";
    if (!limited(`login-ip:${ip}`, 12, 15 * 60 * 1000)
      || !limited(`login-email:${key}`, 8, 15 * 60 * 1000)) {
      return { ok: false, code: "account_rate", message: "Too many sign-in attempts. Please wait before trying again." };
    }
    const account = key ? store.accounts.get(key) : null;
    const storedHash = account && account.passwordHash ? account.passwordHash : await DUMMY_PASSWORD_HASH;
    const matches = password.length <= 128 && await verifyPassword(password, storedHash);
    if (!account || !matches) {
      return { ok: false, code: "account_login", message: "Email or password is incorrect." };
    }
    if (account.suspendedAt) {
      return { ok: false, code: "account_suspended", message: "This account is suspended. Contact the game administrator." };
    }
    let profileLink = null;
    if (client && account.websiteRegistrationPending) {
      const pid = typeof client.localPid === "string" && client.localPid
        ? client.localPid : typeof client.pid === "string" ? client.pid : "";
      const profile = cleanProfile(profileValue);
      if (!pid || !profile) {
        return {
          ok: false,
          code: "account_profile",
          message: "Update the game before signing in so your local profile can be linked safely.",
        };
      }
      if (linkedAccount(pid, key)) {
        return {
          ok: false,
          code: "account_profile_linked",
          message: "This game profile is already linked to another account.",
        };
      }
      profileLink = {
        pid: account.pid,
        profile: account.profile,
        profileRevision: account.profileRevision,
        profileUpdatedAt: account.profileUpdatedAt,
        websiteRegistrationPending: account.websiteRegistrationPending,
      };
      profile.bolts = Math.min(1_000_000_000, profile.bolts + BONUS_BOLTS);
      account.pid = pid;
      account.profile = P.normalizeStored(profile);
      economy.record(account, "welcome_bonus", BONUS_BOLTS);
      account.profileRevision = 0;
      account.profileUpdatedAt = Date.now();
      account.websiteRegistrationPending = false;
    }
    if (!account.verifiedAt) {
      activateAccount(account);
      store.touchAccount(account);
    }
    const sessionClient = client || {};
    const ttl = remember === null ? 0 : remember ? SESSION_TTL : SESSION_ONLY_TTL;
    const previousSessions = (account.sessions || []).slice();
    const previousClientState = client ? {
      account: client.account,
      accountToken: client.accountToken,
      accountExpiresAt: client.accountExpiresAt,
      pid: client.pid,
      admin: client.admin,
      accountAdmin: client.accountAdmin,
    } : null;
    const token = makeSession(sessionClient, account, key, ttl);
    if (!await store.flush()) {
      sessionIndex.delete(crypto.createHash("sha256").update(token).digest("hex"));
      account.sessions = previousSessions;
      for (const [hash, accountKey] of sessionIndex) {
        if (accountKey === key) sessionIndex.delete(hash);
      }
      for (const session of previousSessions) sessionIndex.set(session.hash, key);
      if (profileLink) {
        account.pid = profileLink.pid;
        account.profile = profileLink.profile;
        if (profileLink.profileRevision === undefined) delete account.profileRevision;
        else account.profileRevision = profileLink.profileRevision;
        if (profileLink.profileUpdatedAt === undefined) delete account.profileUpdatedAt;
        else account.profileUpdatedAt = profileLink.profileUpdatedAt;
        account.websiteRegistrationPending = profileLink.websiteRegistrationPending;
      }
      if (previousClientState) {
        for (const [field, value] of Object.entries(previousClientState)) {
          if (value === undefined) delete client[field];
          else client[field] = value;
        }
      }
      store.touchAccount(account);
      return { ok: false, code: "account_storage", message: "Your sign-in could not be saved. Please try again." };
    }
    return {
      ok: true, email, token, expiresAt: sessionClient.accountExpiresAt, profile: legacyProfile(account),
      profileRevision: getProfileRevision(account),
    };
  }

  async function revokeSession(token, secure) {
    if (!secure || typeof token !== "string" || !/^[a-f0-9]{64}$/i.test(token)) return true;
    const hash = crypto.createHash("sha256").update(token).digest("hex");
    const key = sessionIndex.get(hash);
    const account = key ? store.accounts.get(key) : null;
    if (!account || !(account.sessions || []).some((session) => session.hash === hash)) {
      sessionIndex.delete(hash);
      return true;
    }
    account.sessions = account.sessions.filter((session) => session.hash !== hash);
    sessionIndex.delete(hash);
    store.touchAccount(account);
    return store.flush();
  }

  async function requestPasswordReset(emailValue, { secure, ip } = {}) {
    if (!secure) return { ok: false, code: "account_secure" };
    if (!mailer || typeof mailer.sendMail !== "function" || secret.length < 32) {
      return { ok: false, code: "account_unconfigured" };
    }
    const email = normalizeEmail(emailValue);
    const key = email ? emailKey(email) : "";
    if (!limited(`reset-ip:${ip}`, 5, 60 * 60 * 1000)
      || !limited(`reset-email:${key || "invalid"}`, 3, 60 * 60 * 1000)) {
      return { ok: false, code: "account_rate" };
    }
    const account = key ? store.accounts.get(key) : null;
    if (!account || !account.verifiedAt) return { ok: true };

    const code = String(crypto.randomInt(100000, 1000000));
    account.codeHash = codeHash(email, code);
    account.codeExpiresAt = Date.now() + EMAIL_CODE_TTL;
    account.verifyAttempts = 0;
    store.touchAccount(account);
    if (!await store.flush()) return { ok: false, code: "account_storage" };
    try {
      const delivery = await mailer.sendMail({
        to: email,
        subject: "Reset your i-Pet account password",
        text: `Your i-Pet Cyber Store 2096 password reset code is ${code}.\n\nIt expires in 15 minutes. If you did not request this, you can ignore this email.`,
      });
      if (delivery && delivery.messageId) log("password reset email accepted by gateway:", delivery.messageId);
    } catch (e) {
      log("password reset email delivery failed:", e instanceof Error ? e.message : "Unknown email gateway error");
      return { ok: false, code: "email_failed" };
    }
    return { ok: true };
  }

  async function resetPassword(emailValue, codeValue, passwordValue, { secure, ip } = {}) {
    if (!secure) return { ok: false, code: "account_secure" };
    const email = normalizeEmail(emailValue);
    const code = typeof codeValue === "string" ? codeValue.trim() : "";
    const password = typeof passwordValue === "string" ? passwordValue : "";
    if (!email || !/^\d{6}$/.test(code) || password.length < 10 || password.length > 128) {
      return { ok: false, code: "account_reset_input" };
    }
    const key = emailKey(email);
    if (!limited(`reset-confirm-ip:${ip}`, 10, 30 * 60 * 1000)
      || !limited(`reset-confirm-email:${key}`, 8, 30 * 60 * 1000)) {
      return { ok: false, code: "account_rate" };
    }
    const account = store.accounts.get(key);
    const expected = Buffer.from(account && account.verifiedAt && account.codeHash
      ? account.codeHash
      : codeHash(email, "000000"), "hex");
    const actual = Buffer.from(codeHash(email, code), "hex");
    const matches = expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
    if (!account || !account.verifiedAt || !matches || account.codeExpiresAt <= Date.now()
      || (account.verifyAttempts || 0) >= 8) {
      if (account && account.verifiedAt) {
        account.verifyAttempts = (account.verifyAttempts || 0) + 1;
        store.touchAccount(account);
        if (!await store.flush()) return { ok: false, code: "account_storage" };
      }
      return { ok: false, code: "account_reset_invalid" };
    }

    const passwordHashValue = await hashPassword(password);
    const previousPasswordHash = account.passwordHash;
    const previousCodeHash = account.codeHash;
    const previousCodeExpiresAt = account.codeExpiresAt;
    const previousVerifyAttempts = account.verifyAttempts;
    const previousSessions = (account.sessions || []).slice();
    account.passwordHash = passwordHashValue;
    account.codeHash = "";
    account.codeExpiresAt = 0;
    account.verifyAttempts = 0;
    for (const session of account.sessions || []) sessionIndex.delete(session.hash);
    account.sessions = [];
    store.touchAccount(account);
    onPasswordReset(key);
    if (!await store.flush()) {
      account.passwordHash = previousPasswordHash;
      account.codeHash = previousCodeHash;
      account.codeExpiresAt = previousCodeExpiresAt;
      account.verifyAttempts = previousVerifyAttempts;
      account.sessions = previousSessions;
      for (const session of previousSessions) sessionIndex.set(session.hash, key);
      store.touchAccount(account);
      return { ok: false, code: "account_storage" };
    }
    return { ok: true };
  }

  async function register(c, m) {
    if (!canUseAccount(c)) return;
    if (c.account) return error(c, "account_signed_in", "Sign out before registering another account.");
    const email = normalizeEmail(m.email);
    const password = typeof m.password === "string" ? m.password : "";
    const profile = cleanProfile(m.profile);
    const details = cleanRegistrationDetails(m);
    if (!email) return error(c, "account_input", "Enter a valid email address.");
    if (password.length < 10 || password.length > 128) {
      return error(c, "account_input", "Password must be between 10 and 128 characters.");
    }
    if (!profile) {
      return error(c, "account_input", "Your game profile could not be validated. Restart the game and try again.");
    }
    if (!c.pid) {
      return error(c, "account_input", "Your player profile is not ready. Reconnect to the server and try again.");
    }
    if (!details) {
      return error(c, "account_input", "Check your username, names, country, age, and date of birth. Age must match date of birth.");
    }
    const key = emailKey(email);
    if (!limited(`register-ip:${c.ip}`, 5, 60 * 60 * 1000)
      || !limited(`register-email:${key}`, 3, 60 * 60 * 1000)) {
      return error(c, "account_rate", "Too many registration attempts. Please wait before trying again.");
    }
    let account = store.accounts.get(key);
    let linked = linkedAccount(c.pid, key);
    if (linked && linked.verifiedAt) {
      return error(c, "account_profile_linked", "This profile already has an account registration in progress or completed.");
    }
    if (account && (account.verifiedAt || account.pid !== c.pid)) {
      return error(c, "account_exists", "That email cannot be registered here. Try signing in instead.");
    }
    if (usernameTaken(details.username, [key, linked && linked.emailKey])) {
      return error(c, "account_username", "That username is already in use.");
    }
    const passwordHashValue = await hashPassword(password);
    linked = linkedAccount(c.pid, key);
    if (linked && linked.verifiedAt) {
      return error(c, "account_profile_linked", "This profile already has an account registration in progress or completed.");
    }
    account = store.accounts.get(key);
    if (account && (account.verifiedAt || account.pid !== c.pid)) {
      return error(c, "account_exists", "That email cannot be registered here. Try signing in instead.");
    }
    if (usernameTaken(details.username, [key, linked && linked.emailKey])) {
      return error(c, "account_username", "That username is already in use.");
    }
    const previousLinked = linked
      ? { key: linked.emailKey, account: { ...linked, sessions: (linked.sessions || []).slice() } }
      : null;
    if (linked) store.dropAccount(linked.emailKey);
    account = store.accounts.get(key);
    const previousAccount = account ? { ...account, sessions: (account.sessions || []).slice() } : null;
    if (!account) {
      account = {
        email, emailKey: key, pid: c.pid, passwordHash: passwordHashValue, profile: P.normalizeStored(profile),
        ...details, verifiedAt: 0, rewardGranted: false, sessions: [], createdAt: Date.now(),
      };
      store.accounts.set(key, account);
    } else {
      account.passwordHash = passwordHashValue;
      account.profile = P.normalizeStored(profile);
      Object.assign(account, details);
    }
    activateAccount(account);
    store.touchAccount(account);
    const token = makeSession(c, account, key);
    if (!await store.flush()) {
      const sessionHash = crypto.createHash("sha256").update(token).digest("hex");
      sessionIndex.delete(sessionHash);
      c.account = null;
      c.accountToken = "";
      c.accountExpiresAt = 0;
      c.pid = c.localPid || c.pid;
      clearAccountAdmin(c);
      if (previousAccount) {
        Object.assign(account, previousAccount);
        store.accounts.set(key, account);
        store.touchAccount(account);
      } else {
        store.dropAccount(key);
      }
      if (previousLinked) {
        store.accounts.set(previousLinked.key, previousLinked.account);
        store.touchAccount(previousLinked.account);
      }
      return error(c, "account_storage", "Your account could not be saved. Please try again.");
    }
    send(c, {
      t: "account", event: "signed_in", email, token, profile: legacyProfile(account),
      profile_revision: getProfileRevision(account), new_account: true, reward: BONUS_BOLTS,
      admin: Boolean(c.accountAdmin),
    });
  }

  async function registerWebsite(m, { secure, ip, remember = false } = {}) {
    if (!secure) {
      return { ok: false, code: "account_secure", message: "Account actions need a secure connection." };
    }
    const email = normalizeEmail(m.email);
    const password = typeof m.password === "string" ? m.password : "";
    const details = cleanRegistrationDetails(m);
    if (!email) return { ok: false, code: "account_input", message: "Enter a valid email address." };
    if (password.length < 10 || password.length > 128) {
      return { ok: false, code: "account_input", message: "Password must be between 10 and 128 characters." };
    }
    if (!details) {
      return {
        ok: false,
        code: "account_input",
        message: "Check your username, names, country, age, and date of birth. Age must match date of birth.",
      };
    }
    const key = emailKey(email);
    if (!limited(`register-ip:${ip}`, 5, 60 * 60 * 1000)
      || !limited(`register-email:${key}`, 3, 60 * 60 * 1000)) {
      return { ok: false, code: "account_rate", message: "Too many registration attempts. Please wait before trying again." };
    }
    if (store.accounts.has(key)) {
      return { ok: false, code: "account_exists", message: "An account with this email already exists. Sign in instead." };
    }
    if (usernameTaken(details.username)) {
      return { ok: false, code: "account_username", message: "That username is already in use." };
    }

    const passwordHashValue = await hashPassword(password);
    if (store.accounts.has(key)) {
      return { ok: false, code: "account_exists", message: "An account with this email already exists. Sign in instead." };
    }
    if (usernameTaken(details.username)) {
      return { ok: false, code: "account_username", message: "That username is already in use." };
    }

    let pid;
    do {
      pid = crypto.randomBytes(12).toString("hex");
    } while ((store.players && store.players.has(pid)) || linkedAccount(pid));
    const account = {
      email, emailKey: key, pid, passwordHash: passwordHashValue,
      profile: P.normalizeStored({ version: 1, species: 0, bolts: BONUS_BOLTS }),
      ...details, verifiedAt: Date.now(), rewardGranted: true, sessions: [], createdAt: Date.now(),
      websiteRegistrationPending: true,
    };
    store.accounts.set(key, account);
    const sessionClient = {};
    const ttl = remember ? SESSION_TTL : SESSION_ONLY_TTL;
    const token = makeSession(sessionClient, account, key, ttl);
    if (!await store.flush()) {
      sessionIndex.delete(crypto.createHash("sha256").update(token).digest("hex"));
      store.dropAccount(key);
      return { ok: false, code: "account_storage", message: "Your account could not be saved. Please try again." };
    }
    return { ok: true, email, token, expiresAt: sessionClient.accountExpiresAt };
  }

  async function login(c, m) {
    if (!canUseAccount(c)) return;
    if (c.account) return error(c, "account_signed_in", "You are already signed in.");
    const result = await authenticate(m.email, m.password, {
      secure: c.secure, ip: c.ip, client: c, profileValue: m.profile,
    });
    if (!result.ok) return error(c, result.code, result.message);
    send(c, {
      t: "account", event: "signed_in", email: result.email, token: result.token,
      profile: result.profile, profile_revision: result.profileRevision,
      admin: Boolean(c.accountAdmin),
    });
  }

  async function sync(c, m) {
    const account = c.account ? store.accounts.get(c.account) : null;
    if (!account || account.pid !== c.pid) return error(c, "account_required", "Sign in to sync your profile.");
    if (!Number.isSafeInteger(m.sync_id) || m.sync_id < 0) {
      return error(c, "account_profile", "The saved profile could not be synced.");
    }
    if (!limited(`sync:${c.account}:${c.ip}`, 2, 1000)) {
      return error(c, "account_sync_rate", "Profile sync is busy. Please wait a moment.");
    }
    const profile = cleanProfile(m.profile);
    if (!profile) return error(c, "account_profile", "The saved profile could not be synced.");
    const profileRevision = getProfileRevision(account);
    const submittedRevision = Number.isSafeInteger(m.profile_revision) && m.profile_revision >= 0
      ? m.profile_revision : 0;
    if (submittedRevision !== profileRevision) {
      send(c, {
        t: "account", event: "profile_admin_updated",
        profile: legacyProfile(account), profile_revision: profileRevision,
      });
      return error(c, "account_sync_revision", "The server profile changed. The latest profile is being restored.");
    }
    // Older game: merge, and never let blank or missing fields wipe saved ones.
    const incoming = P.fromLegacy(profile);
    if (P.isEmptyProfile(P.normalizeStored(profile)) && !P.isEmptyProfile(account.profile)) {
      send(c, { t: "account", event: "profile_saved", sync_id: m.sync_id });
      send(c, {
        t: "account", event: "profile_admin_updated",
        profile: legacyProfile(account), profile_revision: profileRevision,
      });
      return;
    }
    const before = walletSnapshot(account);
    const previousUpdatedAt = account.profileUpdatedAt;
    // Bolts and passes belong to the server: a 1.14 game's total becomes spending
    // (a drop) or capped earning (a rise).
    const legacyAfter = economy.legacyTotals(account, profile.bolts, profile.vend_passes);
    if (incoming && incoming.wallet) { delete incoming.wallet.bolts; delete incoming.wallet.vending_passes; }
    account.profile = P.mergeProfile(account.profile, incoming, { keepBlank: true });
    account.profile.progress.updated_at = Date.now();
    account.profileUpdatedAt = Date.now();
    store.touchAccount(account);
    if (!await store.flush()) {
      restoreWallet(account, before);
      if (previousUpdatedAt === undefined) delete account.profileUpdatedAt;
      else account.profileUpdatedAt = previousUpdatedAt;
      store.touchAccount(account);
      return error(c, "account_storage", "The server could not save your profile. It will retry.");
    }
    send(c, { t: "account", event: "profile_saved", sync_id: m.sync_id });
    if (legacyAfter.bolts !== Math.trunc(Number(profile.bolts) || 0)) {
      // Tell the 1.14 game the real total (its earning was capped).
      send(c, { t: "account", event: "profile_admin_updated", profile: legacyProfile(account), profile_revision: profileRevision });
    }
  }

  // ------------------------------------------------------------ economy --
  // Everything that changes bolts or vending passes (see economy.js). Each change
  // is saved before the answer goes out; if saving fails it's undone.

  function walletSnapshot(account) {
    return structuredClone({
      profile: account.profile, ledger: account.ledger, claims: account.claims,
      unverified: account.unverified, spins: account.spins,
      bonusSlots: account.bonusSlots, matchDay: account.matchDay, supporter: account.supporter,
      bought: account.bought, crates: account.crates, crateOwed: account.crateOwed,
    });
  }

  function restoreWallet(account, snap) {
    for (const [k, v] of Object.entries(snap)) {
      if (v === undefined) delete account[k];
      else account[k] = v;
    }
  }

  // Runs fn(account), saves, and on success tells every game signed in to this
  // account the new wallet. Returns fn's result, or {ok:false, why:"storage"}.
  async function economyChange(account, key, fn, reason = "") {
    const snap = walletSnapshot(account);
    const result = fn(account);
    store.touchAccount(account);
    if (!await store.flush()) {
      restoreWallet(account, snap);
      store.touchAccount(account);
      return { ok: false, why: "storage" };
    }
    pushWallet(key, account, reason);
    return result;
  }

  function pushWallet(key, account, reason = "") {
    const msg = { t: "wallet", reason, ...economy.wallet(account),
      owned_wardrobe: account.profile.wardrobe.owned_wardrobe.slice() };
    for (const client of clients.values()) {
      if (client.account === key && speaksProfile2(client)) send(client, msg);
    }
  }

  function walletAccount(c, what) {
    const account = signedInAccount(c);
    if (!account) {
      error(c, "account_required", `Sign in to ${what}.`);
      return null;
    }
    if (!limited(`economy:${c.account}:${c.ip}`, 12, 2000)) {
      error(c, "economy_rate", "That was quick! Try again in a moment.");
      return null;
    }
    return account;
  }

  async function walletGet(c) {
    const account = walletAccount(c, "see your wallet");
    if (!account) return;
    send(c, { t: "wallet", reason: "get", ...economy.wallet(account), owned_wardrobe: account.profile.wardrobe.owned_wardrobe.slice() });
  }

  async function wardrobeBuy(c, m) {
    const account = walletAccount(c, "buy Wardrobe items");
    if (!account) return;
    const r = await economyChange(account, c.account, (a) => economy.wardrobeBuy(a, String(m.id || "")), "wardrobe");
    send(c, { t: "wardrobe_bought", req: Number.isSafeInteger(m.req) ? m.req : 0, ...r });
  }

  // The Mystery Crate: its price and this account's odds, then opening one.
  function crateInfo(c) {
    const account = walletAccount(c, "open Mystery Crates");
    if (account) send(c, { t: "crate", ...economy.crateInfo(account) });
  }

  async function crateOpen(c, m) {
    const account = walletAccount(c, "open Mystery Crates");
    if (!account) return;
    const r = await economyChange(account, c.account, (a) => economy.crateOpen(a, m.price), "loot_box");
    send(c, { t: "crate_opened", req: Number.isSafeInteger(m.req) ? m.req : 0, ...r });
  }

  // Admin accounts only: it shows email addresses.
  function adminCrates(c) {
    if (!c.admin || !c.accountAdmin) return error(c, "admin", "Not allowed.");
    send(c, { t: "admin_crates", crates: economy.crateLog(store.accounts.values()) });
  }

  async function machineSpin(c, m) {
    const account = walletAccount(c, "use the machines");
    if (!account) return;
    const machine = String(m.machine || "");
    const r = await economyChange(account, c.account,
      (a) => economy.machineStart(a, machine, { bet: m.bet, item: m.item, pass: m.pass === true }), machine);
    send(c, { t: "machine", step: "start", req: Number.isSafeInteger(m.req) ? m.req : 0, machine, ...r });
  }

  async function machineFinish(c, m) {
    const account = walletAccount(c, "use the machines");
    if (!account) return;
    const r = await economyChange(account, c.account,
      (a) => economy.machineFinish(a, String(m.spin_id || ""), { target: m.target, hit: m.hit === true }), "machine");
    send(c, { t: "machine", step: "finish", req: Number.isSafeInteger(m.req) ? m.req : 0, spin_id: String(m.spin_id || ""), ...r });
  }

  // Local transactions from the game (bot matches, Pet Room, bolt tokens ...).
  async function walletSync(c, m) {
    const account = walletAccount(c, "sync your bolts");
    if (!account) return;
    const r = await economyChange(account, c.account, (a) => economy.localSync(a, m.txs), "sync");
    send(c, { t: "wallet_synced", ...r });
  }

  async function challengeClaim(c, m) {
    const account = walletAccount(c, "collect challenge bolts");
    if (!account) return;
    const claim = { kind: String(m.kind || ""), date: String(m.date || ""), id: String(m.id || "") };
    const r = await economyChange(account, c.account, (a) => economy.challengeClaim(a, claim), "challenge");
    send(c, { t: "challenge_claimed", ...claim, ...r });
  }

  // Lobby: a finished online match pays everyone signed in (once per match).
  async function matchReward(c, { matchId, won }) {
    const account = signedInAccount(c);
    if (!account) return null;
    const r = await economyChange(account, c.account, (a) => economy.matchReward(a, { matchId, won }), "match");
    if (r.ok) send(c, { t: "match_bolts", ...economy.wallet(account), reward: r.reward, won: Boolean(won) });
    return r;
  }

  // codes.js: a gift code redeemed while signed in pays into the account.
  async function creditCode(c, reward, codeId) {
    const account = signedInAccount(c);
    if (!account) return null;
    const r = await economyChange(account, c.account, (a) => economy.creditCode(a, reward, codeId), "gift_code");
    return r.ok ? r : null;
  }

  // codes.js: a Supporter Pack code.
  async function creditSupporter(c, reward, codeId) {
    const account = signedInAccount(c);
    return account ? grantSupporter(account, reward, codeId) : { ok: false, why: "account" };
  }

  // The Supporter Pack, from a code or a purchase (payments.js). Once per account
  // (account.supporter = when). Everything up to the save runs at once, so two can't both pay.
  async function grantSupporter(account, reward, id) {
    if (account.supporter) return { ok: false, why: "supporter" };
    if (!P.liveWardrobeItem(reward.hat)) return { ok: false, why: "hat" };
    return economyChange(account, account.emailKey, (a) => {
      a.supporter = Date.now();
      return economy.creditCode(a, reward, id, "supporter_pack", true);      // paid for: bought bolts
    }, "gift_code");
  }

  // A bolt bundle from payments.js: once per order.
  function grantBundle(account, bolts, reference) {
    return economyChange(account, account.emailKey,
      (a) => economy.apply(a, bolts, "bolt_bundle", { claimId: `pay:${reference}`, bought: true }), "bolt_bundle");
  }

  // inbox.js: an accepted gift message. Same reward code as a typed gift code.
  function creditGift(account, reward, giftId) {
    return economyChange(account, account.emailKey, (a) => economy.creditCode(a, reward, giftId), "gift_code");
  }

  // social.js: Pack gifts and rewards.
  function accountKeyByPid(pid) {
    for (const [key, account] of store.accounts) if (account.pid === pid) return key;
    return "";
  }
  const wallet = {
    pay(c, bolts, toTag) {
      const account = signedInAccount(c);
      if (!account) return null;
      const r = economy.giftSend(account, bolts, toTag);
      if (r.ok) { store.touchAccount(account); pushWallet(c.account, account, "gift"); }
      return r;
    },
    receive(pid, bolts, fromTag, reason = "gift") {
      const key = accountKeyByPid(pid);
      const account = key ? store.accounts.get(key) : null;
      if (!account || !account.verifiedAt) return false;
      const r = reason === "gift" ? economy.giftReceive(account, bolts, fromTag)
        : economy.apply(account, bolts, reason);
      if (!r.ok) return false;
      store.touchAccount(account);
      pushWallet(key, account, reason);
      return true;
    },
  };

  async function logout(c) {
    const key = c.account;
    const account = key ? store.accounts.get(key) : null;
    if (account && c.accountToken) {
      const hash = crypto.createHash("sha256").update(c.accountToken).digest("hex");
      account.sessions = (account.sessions || []).filter((session) => session.hash !== hash);
      sessionIndex.delete(hash);
      store.touchAccount(account);
      if (!await store.flush()) return error(c, "account_storage", "Sign out could not be saved. Please try again.");
    }
    c.account = null;
    c.accountToken = "";
    c.pid = c.localPid || c.pid;
    clearAccountAdmin(c);
    send(c, { t: "account", event: "signed_out" });
  }

  function adminUserView(account, includeProfile = false) {
    const profile = legacyProfile(account);     // the admin page edits the flat layout
    const view = {
      email: account.email,
      username: String(account.username || ""),
      pid: account.pid,
      active: Boolean(account.verifiedAt),
      activatedAt: Number(account.verifiedAt) || 0,
      suspendedAt: Number(account.suspendedAt) || 0,
      createdAt: Number(account.createdAt) || 0,
      profileUpdatedAt: Number(account.profileUpdatedAt) || 0,
      profileRevision: getProfileRevision(account),
      rewardGranted: Boolean(account.rewardGranted),
      sessionCount: Array.isArray(account.sessions) ? account.sessions.length : 0,
      bolts: Number(profile.bolts) || 0,
      species: Number(profile.species) || 0,
      admin: isConfigAdmin(account) || account.admin === true,
      adminFromConfig: isConfigAdmin(account),
    };
    if (includeProfile) {
      view.profile = profile;
      view.firstName = String(account.firstName || "");
      view.surname = String(account.surname || "");
      view.country = String(account.country || "");
      view.age = Number.isSafeInteger(account.age) ? account.age : null;
      view.dateOfBirth = String(account.dateOfBirth || "");
    }
    return view;
  }

  function requireAdmin(c) {
    if (c.admin) return true;
    error(c, "admin", "Not allowed.");
    return false;
  }

  function accountForAdmin(c, emailValue) {
    if (!requireAdmin(c)) return null;
    const email = normalizeEmail(emailValue);
    if (!email) {
      error(c, "admin_user_input", "Enter a valid account email address.");
      return null;
    }
    const key = emailKey(email);
    const account = store.accounts.get(key);
    if (!account) {
      error(c, "admin_user_missing", "That user account was not found.");
      return null;
    }
    return { key, account };
  }

  function signOutAccountClients(key) {
    for (const client of clients.values()) {
      if (client.account !== key) continue;
      client.account = null;
      client.accountToken = "";
      client.accountExpiresAt = 0;
      client.pid = client.localPid || client.pid;
      clearAccountAdmin(client);
      send(client, { t: "account", event: "signed_out" });
    }
  }

  function revokeAccountSessions(account) {
    for (const session of account.sessions || []) sessionIndex.delete(session.hash);
    account.sessions = [];
  }

  async function adminUserList(c, m) {
    if (!requireAdmin(c)) return;
    const query = typeof m.query === "string" ? m.query.trim().toLowerCase().slice(0, 128) : "";
    const matches = [...store.accounts.values()]
      .filter((account) => !query
        || String(account.email || "").toLowerCase().includes(query)
        || String(account.username || "").toLowerCase().includes(query)
        || String(account.pid || "").toLowerCase().includes(query))
      .sort((a, b) => String(a.email || "").localeCompare(String(b.email || "")));
    const total = matches.length;
    const lastPage = Math.max(0, Math.ceil(total / ADMIN_USER_PAGE_SIZE) - 1);
    const page = Math.min(Number.isSafeInteger(m.page) ? Math.max(0, m.page) : 0, lastPage);
    const users = matches.slice(page * ADMIN_USER_PAGE_SIZE, (page + 1) * ADMIN_USER_PAGE_SIZE)
      .map((account) => adminUserView(account));
    send(c, { t: "admin_users", action: "list", query, page, page_size: ADMIN_USER_PAGE_SIZE, total, users });
  }

  function adminUserGet(c, m) {
    const found = accountForAdmin(c, m.email);
    if (!found) return;
    send(c, { t: "admin_users", action: "detail", user: adminUserView(found.account, true) });
  }

  async function adminUserUpdate(c, m) {
    const found = accountForAdmin(c, m.email);
    if (!found) return;
    const profile = cleanProfile(m.profile);
    if (!profile) return error(c, "admin_user_profile", "That profile is invalid.");
    const previousProfile = found.account.profile;
    const previousUpdatedAt = found.account.profileUpdatedAt;
    const previousRevision = found.account.profileRevision;
    // Fields the admin page doesn't show (name, nickname) stay as they are.
    const previousAdminLog = found.account.adminLog;
    const profileBefore = structuredClone(P.normalizeStored(found.account.profile));
    const walletBefore = economy.wallet(found.account);
    found.account.profile = P.mergeProfile(found.account.profile, P.fromLegacy(profile));
    auditAdmin(found.account, c, profileChanges(profileBefore, found.account.profile), "JSON edit");
    const walletAfter = economy.wallet(found.account);
    economy.record(found.account, "admin_edit", walletAfter.bolts - walletBefore.bolts, walletAfter.vending_passes - walletBefore.vending_passes);
    found.account.profile.progress.updated_at = Date.now();
    found.account.profileUpdatedAt = Date.now();
    found.account.profileRevision = getProfileRevision(found.account) + 1;
    store.touchAccount(found.account);
    if (!await store.flush()) {
      found.account.profile = previousProfile;
      if (previousUpdatedAt === undefined) delete found.account.profileUpdatedAt;
      else found.account.profileUpdatedAt = previousUpdatedAt;
      if (previousRevision === undefined) delete found.account.profileRevision;
      else found.account.profileRevision = previousRevision;
      if (previousAdminLog === undefined) delete found.account.adminLog;
      else found.account.adminLog = previousAdminLog;
      store.touchAccount(found.account);
      return error(c, "admin_user_storage", "The profile could not be saved. Please try again.");
    }
    pushAdminProfile(found.key, found.account);
    log(`admin ${c.tag} updated profile for player ${found.account.pid}`);
    send(c, { t: "admin_users", action: "updated", user: adminUserView(found.account, true) });
  }

  // ---------------------------------------------- admin profile editor --
  // website/admin/profiles.html edits one player's identity, wallet, special
  // items, Wardrobe and badges here. Every change is checked like a game save,
  // bolts and passes go through the wallet ledger ("admin_edit"), and each edit
  // is written to the account's admin log (who, when, what changed, note).

  // The profile as a game gets it. A player who never picked a name (blank, or
  // the game's automatic PetNN) is shown under their account username.
  function profileForGame(account) {
    const p = account.profile;
    const id = p && p.identity ? p.identity : null;
    const name = id && typeof id.display_name === "string" ? id.display_name : "";
    if (id && (name === "" || /^Pet\d{2}$/.test(name))) {
      const username = cleanTag(typeof account.username === "string" ? account.username : "");
      if (username) return { ...p, identity: { ...id, display_name: username } };
    }
    return p;
  }

  // Tell every game signed in to this account that the server profile changed.
  function pushAdminProfile(key, account) {
    for (const client of clients.values()) {
      if (client.account !== key) continue;
      if (speaksProfile2(client)) {
        send(client, {
          t: "profile", reason: "admin", profile: profileForGame(account),
          profile_revision: account.profileRevision, is_new: false,
        });
      } else {
        send(client, {
          t: "account", event: "profile_admin_updated",
          profile: legacyProfile(account), profile_revision: account.profileRevision,
        });
      }
    }
  }

  // What an edit changed, as [{field, from, to}] (at most ADMIN_LOG_CHANGES).
  function profileChanges(before, after) {
    const out = [];
    const add = (field, from, to) => { if (from !== to) out.push({ field, from, to }); };
    for (const k of ["display_name", "selected_pet", "pet_nickname"]) add(`identity.${k}`, before.identity[k], after.identity[k]);
    for (const k of ["bolts", "vending_passes", "bonus_challenge_expiry"]) add(`wallet.${k}`, before.wallet[k], after.wallet[k]);
    for (const id of P.SPECIAL_IDS) add(`items.${id}`, before.items.special_items[id] || 0, after.items.special_items[id] || 0);
    add("items.equipped", before.items.equipped_special, after.items.equipped_special);
    const ownedBefore = new Set(before.wardrobe.owned_wardrobe), ownedAfter = new Set(after.wardrobe.owned_wardrobe);
    for (const id of new Set([...ownedBefore, ...ownedAfter])) add(`wardrobe.${id}`, ownedBefore.has(id), ownedAfter.has(id));
    for (const slot of P.SLOTS) add(`outfit.${slot}`, before.wardrobe.equipped_outfit[slot], after.wardrobe.equipped_outfit[slot]);
    const bb = before.progress.badges, ab = after.progress.badges;
    for (const id of new Set([...Object.keys(bb), ...Object.keys(ab)])) add(`badge.${id}`, bb[id] ?? null, ab[id] ?? null);
    if (JSON.stringify(before.progress.lifetime_stats) !== JSON.stringify(after.progress.lifetime_stats)) add("lifetime_stats", "old", "edited");
    if (JSON.stringify(before.extra) !== JSON.stringify(after.extra)) add("extra", "old", "edited");
    return out.slice(0, ADMIN_LOG_CHANGES);
  }

  function auditAdmin(account, c, changes, note = "") {
    if (!changes.length) return;
    const entry = {
      at: Date.now(), by: String(c.tag || "admin").slice(0, 120), by_pid: String(c.pid || ""),
      note: String(note || "").slice(0, ADMIN_NOTE_MAX), changes,
    };
    account.adminLog = (Array.isArray(account.adminLog) ? account.adminLog : []).concat([entry]).slice(-ADMIN_LOG_MAX);
  }

  function accountByPid(pid) {
    for (const [key, account] of store.accounts) if (account.pid === pid) return { key, account };
    return null;
  }

  const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  const wholeIn = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;

  // m: {pid, revision, note?, changes: {identity?, wallet?, special_items?, equipped_special?,
  //     owned_wardrobe?, equipped_outfit?, badges?}}. Lists and maps are sent whole,
  //     except special_items, which only needs the counts that change.
  async function adminProfileEdit(c, m) {
    if (!requireAdmin(c)) return;
    const pid = typeof m.pid === "string" ? m.pid.toLowerCase() : "";
    if (!/^[a-f0-9]{24}$/.test(pid)) return error(c, "admin_profile_input", "Choose a player first.");
    const found = accountByPid(pid);
    if (!found) return error(c, "admin_profile_missing", "This player has no account, so there's no server profile to edit.");
    const { key, account } = found;
    const revision = getProfileRevision(account);
    if (m.revision !== revision) {
      return error(c, "admin_profile_stale", "This profile changed since you opened it (the player may have just played). Reload it and make your changes again.");
    }
    const ch = m.changes;
    if (!isPlainObject(ch)) return error(c, "admin_profile_input", "Nothing to change.");
    const current = P.normalizeStored(account.profile);
    const partial = { version: P.PROFILE_VERSION };
    const bad = (text) => error(c, "admin_profile_input", text);

    if (ch.identity !== undefined) {
      if (!isPlainObject(ch.identity)) return bad("The pet details are invalid.");
      const id = {};
      if (ch.identity.display_name !== undefined) {
        const name = ch.identity.display_name;
        // The game uses it as the player's tag, so it must pass the tag rules
        // (a refused tag would stop the game connecting).
        if (typeof name !== "string" || (name !== "" && cleanTag(name) !== name)) {
          return bad("Display names are 3-14 letters, numbers, spaces, _ or - (and must be friendly).");
        }
        id.display_name = name;
      }
      if (ch.identity.pet_nickname !== undefined) {
        if (typeof ch.identity.pet_nickname !== "string" || ch.identity.pet_nickname.length > 16) return bad("Pet nicknames are 16 characters at most.");
        id.pet_nickname = ch.identity.pet_nickname;
      }
      if (ch.identity.selected_pet !== undefined) {
        if (!wholeIn(ch.identity.selected_pet, 0, 15)) return bad("Choose one of the 16 pets.");
        id.selected_pet = ch.identity.selected_pet;
      }
      partial.identity = id;
    }
    if (ch.wallet !== undefined) {
      if (!isPlainObject(ch.wallet)) return bad("The wallet is invalid.");
      const w = {};
      if (ch.wallet.bolts !== undefined) {
        if (!wholeIn(ch.wallet.bolts, 0, P.MAX_BOLTS)) return bad(`Bolts must be a whole number from 0 to ${P.MAX_BOLTS.toLocaleString("en")}.`);
        w.bolts = ch.wallet.bolts;
      }
      if (ch.wallet.vending_passes !== undefined) {
        if (!wholeIn(ch.wallet.vending_passes, 0, 99)) return bad("Vending passes must be a whole number from 0 to 99.");
        w.vending_passes = ch.wallet.vending_passes;
      }
      partial.wallet = w;
    }
    if (ch.special_items !== undefined || ch.equipped_special !== undefined) {
      const items = {};
      if (ch.special_items !== undefined) {
        if (!isPlainObject(ch.special_items)) return bad("The special items are invalid.");
        const counts = { ...current.items.special_items };
        for (const [id, n] of Object.entries(ch.special_items)) {
          if (!P.SPECIAL_IDS.includes(id)) return bad(`"${String(id).slice(0, 32)}" isn't a special item.`);
          if (!wholeIn(n, 0, P.MAX_ITEM)) return bad(`Special items go from 0 to ${P.MAX_ITEM} of each.`);
          counts[id] = n;
        }
        items.special_items = counts;
      }
      if (ch.equipped_special !== undefined) {
        if (ch.equipped_special !== "" && !P.SPECIAL_IDS.includes(ch.equipped_special)) return bad("That equipped item isn't a special item.");
        items.equipped_special = ch.equipped_special;
      }
      partial.items = items;
    }
    if (ch.owned_wardrobe !== undefined || ch.equipped_outfit !== undefined) {
      const ward = {};
      if (ch.owned_wardrobe !== undefined) {
        if (!Array.isArray(ch.owned_wardrobe) || ch.owned_wardrobe.length > 400) return bad("The Wardrobe list is invalid.");
        const unknown = ch.owned_wardrobe.find((id) => !P.wardrobeSlot(id));
        if (unknown !== undefined) return bad(`"${String(unknown).slice(0, 32)}" isn't a Wardrobe item.`);
        ward.owned_wardrobe = ch.owned_wardrobe;
      }
      if (ch.equipped_outfit !== undefined) {
        if (!isPlainObject(ch.equipped_outfit)) return bad("The outfit is invalid.");
        for (const [slot, id] of Object.entries(ch.equipped_outfit)) {
          if (!P.SLOTS.includes(slot) || (id !== "" && P.wardrobeSlot(id) !== slot)) return bad(`That ${String(slot).slice(0, 16)} doesn't fit that slot.`);
        }
        ward.equipped_outfit = ch.equipped_outfit;
      }
      partial.wardrobe = ward;
    }
    if (ch.badges !== undefined) {
      if (!isPlainObject(ch.badges) || Object.keys(ch.badges).length > 200) return bad("The badges are invalid.");
      for (const [id, date] of Object.entries(ch.badges)) {
        if (!/^[a-z0-9_-]{1,32}$/.test(id)) return bad(`"${String(id).slice(0, 32)}" isn't a badge id.`);
        if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return bad("Badge dates look like 2026-12-05.");
      }
      partial.progress = { badges: ch.badges };
    }
    const report = { dropped: [] };
    const clean = P.cleanIncoming(partial, report);
    if (!clean || report.dropped.length) return bad("Some of those changes aren't valid.");

    const note = typeof m.note === "string" ? m.note.replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, ADMIN_NOTE_MAX) : "";
    const snap = walletSnapshot(account);
    const previous = { updatedAt: account.profileUpdatedAt, revision: account.profileRevision, adminLog: account.adminLog };
    const walletBefore = economy.wallet(account);
    const after = P.mergeProfile(account.profile, clean);
    const changes = profileChanges(current, after);
    if (!changes.length) return send(c, { t: "admin_profile", action: "unchanged", pid, revision });
    account.profile = after;
    const walletAfter = economy.wallet(account);
    economy.record(account, "admin_edit", walletAfter.bolts - walletBefore.bolts, walletAfter.vending_passes - walletBefore.vending_passes);
    auditAdmin(account, c, changes, note);
    account.profile.progress.updated_at = Date.now();
    account.profileUpdatedAt = Date.now();
    account.profileRevision = revision + 1;
    store.touchAccount(account);
    if (!await store.flush()) {
      restoreWallet(account, snap);
      for (const [k, v] of [["profileUpdatedAt", previous.updatedAt], ["profileRevision", previous.revision], ["adminLog", previous.adminLog]]) {
        if (v === undefined) delete account[k]; else account[k] = v;
      }
      store.touchAccount(account);
      return error(c, "admin_profile_storage", "The profile could not be saved. Nothing was changed. Please try again.");
    }
    pushAdminProfile(key, account);
    pushWallet(key, account, "admin");
    log(`admin ${c.tag} edited profile ${pid}: ${changes.map((x) => x.field).join(", ").slice(0, 300)}${note ? ` (note: ${note})` : ""}`);
    send(c, { t: "admin_profile", action: "updated", pid, revision: account.profileRevision, changes });
  }

  async function adminUserSuspend(c, m) {
    const found = accountForAdmin(c, m.email);
    if (!found) return;
    if (typeof m.suspended !== "boolean") {
      return error(c, "admin_user_input", "Choose whether to suspend this account.");
    }
    if (m.suspended && c.account === found.key) {
      return error(c, "admin_user_self", "You cannot suspend your own account.");
    }
    const account = found.account;
    const previousSuspendedAt = account.suspendedAt;
    const previousSessions = Array.isArray(account.sessions) ? account.sessions.slice() : [];
    if (m.suspended) {
      account.suspendedAt = Date.now();
      account.sessions = [];
    } else {
      delete account.suspendedAt;
    }
    store.touchAccount(account);
    if (!await store.flush()) {
      if (previousSuspendedAt === undefined) delete account.suspendedAt;
      else account.suspendedAt = previousSuspendedAt;
      account.sessions = previousSessions;
      store.touchAccount(account);
      return error(c, "admin_user_storage", "The account status could not be saved. Please try again.");
    }
    if (m.suspended) {
      for (const session of previousSessions) sessionIndex.delete(session.hash);
      signOutAccountClients(found.key);
    }
    log(`admin ${c.tag} ${m.suspended ? "suspended" : "restored"} player ${account.pid}`);
    send(c, { t: "admin_users", action: "status", user: adminUserView(account, true) });
  }

  async function adminUserSetAdmin(c, m) {
    const found = accountForAdmin(c, m.email);
    if (!found) return;
    if (typeof m.admin !== "boolean") {
      return error(c, "admin_user_input", "Choose whether this account should be an administrator.");
    }
    const account = found.account;
    if (!m.admin && c.account === found.key) {
      return error(c, "admin_user_self", "You cannot remove your own administrator rights.");
    }
    if (!m.admin && isConfigAdmin(account)) {
      return error(c, "admin_user_config",
        "This administrator is set in the server's ADMIN_ACCOUNT_IDS setting. Remove the ID there to take the rights away.");
    }
    if (m.admin && !account.verifiedAt) {
      return error(c, "admin_user_inactive", "Only active accounts can be made administrators.");
    }
    const previous = account.admin;
    if (m.admin) account.admin = true;
    else delete account.admin;
    store.touchAccount(account);
    if (!await store.flush()) {
      if (previous === undefined) delete account.admin;
      else account.admin = previous;
      store.touchAccount(account);
      return error(c, "admin_user_storage", "The administrator change could not be saved. Please try again.");
    }
    for (const client of clients.values()) {
      if (client.account !== found.key) continue;
      const now = applyAccountAdmin(client, account);
      send(client, { t: "account", event: "admin_changed", admin: now });
    }
    log(`admin ${c.tag} ${m.admin ? "made" : "removed"} administrator ${account.pid}`);
    send(c, { t: "admin_users", action: "updated", user: adminUserView(account, true) });
  }

  async function adminUserDelete(c, m) {
    const found = accountForAdmin(c, m.email);
    if (!found) return;
    if (c.account === found.key) return error(c, "admin_user_self", "You cannot delete your own account.");
    const account = found.account;
    store.dropAccount(found.key);
    if (!await store.flush()) {
      store.accounts.set(found.key, account);
      store.touchAccount(account);
      return error(c, "admin_user_storage", "The account could not be deleted. Please try again.");
    }
    store.dropInbox(found.key);
    revokeAccountSessions(account);
    signOutAccountClients(found.key);
    log(`admin ${c.tag} deleted account for player ${account.pid}`);
    send(c, { t: "admin_users", action: "deleted", email: account.email, pid: account.pid });
  }

  // ----------------------------------------------- profile version 2 (1.15+) --

  function speaksProfile2(c) {
    return Array.isArray(c.caps) && c.caps.includes("profile2");
  }

  function signedInAccount(c) {
    const account = c.account ? store.accounts.get(c.account) : null;
    return account && account.pid === c.pid && !account.suspendedAt ? account : null;
  }

  function sendProfile(c, account, reason) {
    send(c, {
      t: "profile", reason, profile: profileForGame(account),
      profile_revision: getProfileRevision(account), is_new: P.isEmptyProfile(account.profile),
      bought: economy.wallet(account).bought,
    });
  }

  // The whole saved profile. is_new = nothing saved yet: the game uploads its own once.
  function profileGet(c) {
    const account = signedInAccount(c);
    if (!account) return error(c, "account_required", "Sign in to load your profile.");
    if (!limited(`profile_get:${c.account}:${c.ip}`, 10, 10 * 1000)) {
      return error(c, "profile_rate", "Profile loading is busy. Please wait a moment.");
    }
    sendProfile(c, account, "get");
  }

  // Saves the sections the game sent. Missing fields keep their saved values;
  // bolts are clamped to 0+, item counts to 0-5, unknown item/wardrobe ids dropped.
  async function profileSave(c, m) {
    const account = signedInAccount(c);
    if (!account) return error(c, "account_required", "Sign in to save your profile.");
    const saveId = Number.isSafeInteger(m.save_id) && m.save_id >= 0 ? m.save_id : 0;
    if (!limited(`profile_save:${c.account}:${c.ip}`, 4, 1000)) {
      return error(c, "profile_rate", "Profile saving is busy. It will retry.");
    }
    const report = { dropped: [] };
    const incoming = P.cleanIncoming(m.profile, report);
    if (!incoming) return error(c, "profile_invalid", "Your profile could not be saved: the data was not valid.");
    // Bolts, vending passes and owned Wardrobe items only change through the
    // economy messages (wallet_sync, wardrobe_buy, machine_spin ...), never a save.
    if (incoming.wallet) { delete incoming.wallet.bolts; delete incoming.wallet.vending_passes; }
    if (incoming.wardrobe) delete incoming.wardrobe.owned_wardrobe;
    const revision = getProfileRevision(account);
    const sent = Number.isSafeInteger(m.profile_revision) && m.profile_revision >= 0 ? m.profile_revision : -1;
    if (sent !== revision) {
      // Changed on the server since this game loaded it (an admin edit): server wins.
      sendProfile(c, account, "revision");
      return error(c, "profile_revision", "Your profile changed on the server. The latest one is being loaded.");
    }
    const merged = P.mergeProfile(account.profile, incoming);
    // A blank profile never replaces a real one (a fresh install signing in).
    if (!P.hasProgress(P.mergeProfile(P.emptyProfile(), incoming)) && P.hasProgress(account.profile)) {
      sendProfile(c, account, "kept");
      return send(c, { t: "profile_saved", save_id: saveId, profile_revision: revision, kept: true });
    }
    merged.progress.updated_at = Date.now();
    const previous = account.profile;
    const previousUpdatedAt = account.profileUpdatedAt;
    const previousOwed = account.crateOwed;
    const putBack = economy.keepCrateDecor(account, incoming, merged);
    account.profile = merged;
    account.profileUpdatedAt = merged.progress.updated_at;
    store.touchAccount(account);
    if (!await store.flush()) {
      account.profile = previous;
      account.crateOwed = previousOwed;
      if (previousUpdatedAt === undefined) delete account.profileUpdatedAt;
      else account.profileUpdatedAt = previousUpdatedAt;
      store.touchAccount(account);
      return error(c, "profile_storage", "The server could not save your profile. It will retry.");
    }
    send(c, {
      t: "profile_saved", save_id: saveId, profile_revision: revision,
      updated_at: merged.progress.updated_at, dropped: report.dropped.slice(0, 20),
    });
    if (putBack) sendProfile(c, account, "crate");       // the game missed a crate prize
  }

  const handlers = {
    profile_get: profileGet,
    profile_save: profileSave,
    wallet_get: walletGet,
    wallet_sync: walletSync,
    wardrobe_buy: wardrobeBuy,
    crate_info: crateInfo,
    crate_open: crateOpen,
    admin_crates: adminCrates,
    machine_spin: machineSpin,
    machine_finish: machineFinish,
    challenge_claim: challengeClaim,
    account_register: register,
    account_login: login,
    account_sync: sync,
    account_logout: logout,
    admin_user_list: adminUserList,
    admin_user_get: adminUserGet,
    admin_user_update: adminUserUpdate,
    admin_user_suspend: adminUserSuspend,
    admin_user_set_admin: adminUserSetAdmin,
    admin_user_delete: adminUserDelete,
    admin_profile_edit: adminProfileEdit,
  };

  return {
    handlers, restoreSession, authenticate, accountForSession, revokeSession,
    requestPasswordReset, resetPassword, registerWebsite,
    economy, wallet, matchReward, creditCode, creditSupporter, grantSupporter, grantBundle, creditGift, signedInAccount, isAdminAccount,
  };
}

module.exports = { createAccounts, parseAdminIds, cleanProfile, normalizeEmail, hashPassword, verifyPassword, BONUS_BOLTS };
