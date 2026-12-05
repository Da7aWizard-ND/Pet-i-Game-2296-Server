"use strict";
// Looking at players' profiles.
//
//   publicView(pid)   what any player may see (Player Profile pop-up in the game):
//                     pet, outfit, rank, Pack, badges, stats. No bolts, passes,
//                     items, email or tokens.
//   adminList(q, page), adminDetail(pid)
//                     the admin Profile Viewer (website/admin/profiles.html).
//
// A player is a game identity (store.players, pid); an account (store.accounts)
// may be linked to it by the same pid and holds the saved profile.

const P = require("./profile");

const PAGE_SIZE = 50;
const PID_PATTERN = /^[a-f0-9]{24}$/;

function numbersOnly(stats) {
  const out = {};
  if (!stats || typeof stats !== "object") return out;
  for (const [k, v] of Object.entries(stats)) {
    if (typeof v === "number" && Number.isFinite(v)) out[k] = Math.round(v);
  }
  return out;
}

function createProfileViews({ store, social, adminIds = new Set() }) {
  // The account linked to a game identity (a short scan: accounts are few).
  function accountByPid(pid) {
    for (const account of store.accounts.values()) {
      if (account.pid === pid) return account;
    }
    return null;
  }

  function publicView(pid) {
    if (typeof pid !== "string" || !PID_PATTERN.test(pid)) return null;
    const info = social ? social.publicInfo(pid) : null;
    const account = accountByPid(pid);
    if (!info && !account) return null;
    const prof = account ? P.normalizeStored(account.profile) : null;
    const outfit = prof ? { ...prof.wardrobe.equipped_outfit }
      : { hat: info && info.hat ? info.hat : "", glasses: "", collar: "", back: "" };
    return {
      pid,
      tag: (info && info.tag) || (account && account.username) || "Player",
      registered: Boolean(account && account.verifiedAt),
      pet: prof ? prof.identity.selected_pet : info ? info.species : 0,
      nickname: prof ? prof.identity.pet_nickname : "",
      outfit,
      favourites: prof ? { ...prof.identity.favourites } : { pet: "", mode: "", map: "" },
      rank: info ? info.rank : 0,
      rank_name: info ? info.rank_name : "",
      season_pp: info ? info.season_pp : 0,
      week_pp: info ? info.week_pp : 0,
      pack: info ? info.pack : null,
      badges: prof ? { ...prof.progress.badges } : {},
      wardrobe_count: prof ? prof.wardrobe.owned_wardrobe.length : 0,
      stats: {
        ...numbersOnly(prof ? prof.progress.lifetime_stats : null),
        online_matches: info ? info.online_matches : 0,
        total_pp: info ? info.total_pp : 0,
      },
    };
  }

  // ------------------------------------------------------------ admin --

  function rowFor(pid) {
    const player = store.players.get(pid) || null;
    const account = accountByPid(pid);
    const prof = account ? P.normalizeStored(account.profile) : null;
    return {
      pid,
      tag: player ? player.tag || "" : "",
      username: account ? String(account.username || "") : "",
      email: account ? account.email : "",
      registered: Boolean(account),
      bolts: prof ? prof.wallet.bolts : null,
      pet: prof ? prof.identity.selected_pet : player ? player.species || 0 : 0,
      seen: player ? player.seen || 0 : 0,
      updated: account ? Number(account.profileUpdatedAt) || 0 : 0,
    };
  }

  // Search by tag, username, email or player id (any part, any case).
  function adminList(query = "", page = 0) {
    const q = String(query || "").trim().toLowerCase().slice(0, 80);
    const pids = new Set(store.players.keys());
    for (const account of store.accounts.values()) {
      if (typeof account.pid === "string" && account.pid) pids.add(account.pid);
    }
    let rows = [...pids].map(rowFor);
    if (q) {
      rows = rows.filter((r) => [r.tag, r.username, r.email, r.pid]
        .some((v) => String(v || "").toLowerCase().includes(q)));
    }
    rows.sort((a, b) => Math.max(b.seen, b.updated) - Math.max(a.seen, a.updated) || a.pid.localeCompare(b.pid));
    const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
    const p = Math.min(Math.max(0, Math.trunc(Number(page) || 0)), pages - 1);
    return { total: rows.length, page: p, pages, rows: rows.slice(p * PAGE_SIZE, (p + 1) * PAGE_SIZE) };
  }

  // Everything about one player, for admins. Never the password hash or session tokens.
  function adminDetail(pid) {
    if (typeof pid !== "string" || !PID_PATTERN.test(pid)) return null;
    const player = store.players.get(pid) || null;
    const account = accountByPid(pid);
    if (!player && !account) return null;
    const info = social ? social.publicInfo(pid) : null;
    return {
      pid,
      account: account ? {
        email: account.email,
        username: String(account.username || ""),
        first_name: String(account.firstName || ""),
        surname: String(account.surname || ""),
        country: String(account.country || ""),
        created_at: Number(account.createdAt) || 0,
        activated_at: Number(account.verifiedAt) || 0,
        suspended_at: Number(account.suspendedAt) || 0,
        admin: account.admin === true || adminIds.has(String(pid).toLowerCase()),
        profile_revision: Number(account.profileRevision) || 0,
        profile_updated_at: Number(account.profileUpdatedAt) || 0,
        sessions: Array.isArray(account.sessions) ? account.sessions.length : 0,
      } : null,
      profile: account ? P.normalizeStored(account.profile) : null,
      // The last 20 wallet changes (economy.js), newest first.
      ledger: account && Array.isArray(account.ledger) ? account.ledger.slice().reverse() : [],
      // Admin edits (accounts.js adminProfileEdit / admin_user_update), newest first.
      admin_log: account && Array.isArray(account.adminLog) ? account.adminLog.slice().reverse() : [],
      unverified_today: account && account.unverified && account.unverified.day === new Date().toISOString().slice(0, 10)
        ? Number(account.unverified.bolts) || 0 : 0,
      online: info ? {
        tag: info.tag, species: info.species, hat: info.hat, seen: info.seen,
        rank: info.rank, rank_name: info.rank_name, week_pp: info.week_pp, season_pp: info.season_pp,
        total_pp: info.total_pp, matches: info.online_matches, pack: info.pack,
      } : null,
      public: publicView(pid),
    };
  }

  return { publicView, adminList, adminDetail, accountByPid };
}

module.exports = { createProfileViews, PID_PATTERN, PAGE_SIZE };
