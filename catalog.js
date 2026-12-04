"use strict";
// Live Asset Studio catalog (website /admin/studio.html) and the game's delta sync.
//
// An item is one PNG plus settings for one category (wardrobe, prop, floor or
// special item, reward, badge, Pack patch, shop poster). Admins save drafts,
// approve them (players get them) and retire them. Items are never deleted
// once published, so players who own or wear one keep it working.
//
// Saved in the store (MySQL ipet_kv or the data file):
//   lc:<id>        the item record
//   lp:<sha256>    a PNG as base64 (immutable: a changed picture is a new sha)
//   meta.catalog_rev   the catalog revision (starts at 1, +1 per approve / retire)
//
// A record keeps the live version and a pending draft side by side, like maps.js:
//   { id, category, status: "draft" | "published" | "retired", updated_rev,
//     live: {name, sha256, width, height, config} | null,   (what players get)
//     draft: {name, sha256, width, height, config} | null,  (pending edits)
//     past: [sha256…]  (recent live pictures, kept so caches never 404),
//     created, updated, updatedBy }
// status "draft" means never approved; a published or retired item can also
// have a pending draft (an edit) that players don't see until it's approved.

const crypto = require("crypto");
const { decodeImage } = require("./sprites");

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const SHA_PATTERN = /^[a-f0-9]{64}$/;
const NAME_PATTERN = /^[^\u0000-\u001f\u007f<>]{1,40}$/;
const PET_PATTERN = /^[a-z_]{2,20}$/;
const MAX_PNG_BYTES = 250 * 1024;
const MAX_SIDE = 1024;
const MAX_ITEMS = 300;
const KEEP_PAST = 3;

const CATEGORIES = Object.freeze(["wardrobe", "prop", "floor_item", "special_item", "reward", "badge", "pack_patch", "poster"]);
const SLOTS = Object.freeze(["collar", "hat", "glasses", "back"]);
const ANCHORS = Object.freeze(["eye", "neck", "back", "crown"]);
const LAYERS = Object.freeze(["floor", "overhead"]);
const BEHAVIOURS = Object.freeze(["speed_boost", "trip", "stun", "shield", "magnet"]);
const RARITIES = Object.freeze(["common", "rare", "ultra"]);
const UNLOCKS = Object.freeze(["shop", "code_only", "badge_frame"]);

// Ids already used by the game's built-in Wardrobe and special items
// (scripts/wardrobe.gd, scripts/special_items.gd), so a live item never shadows one.
const RESERVED = new Set([
  ...Object.keys(require("./economy").WARDROBE_PRICES), ...Object.keys(require("./economy").RARITY),
]);

class CatalogError extends Error {}
const bad = (what) => { throw new CatalogError(what); };
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function num(v, what, min, max, fallback) {
  if (v === undefined || v === null) {
    if (fallback !== undefined) return fallback;
    bad(`${what} is missing.`);
  }
  const n = Number(v);
  if (typeof v === "boolean" || !Number.isFinite(n) || n < min || n > max) bad(`${what} must be a number from ${min} to ${max}.`);
  return Math.round(n * 1000) / 1000;
}

function int(v, what, min, max, fallback) {
  const n = num(v, what, min, max, fallback);
  if (!Number.isInteger(n)) bad(`${what} must be a whole number.`);
  return n;
}

function oneOf(v, what, list, fallback) {
  if ((v === undefined || v === null || v === "") && fallback !== undefined) return fallback;
  if (!list.includes(v)) bad(`${what} must be one of: ${list.join(", ")}.`);
  return v;
}

function bool(v, what, fallback = false) {
  if (v === undefined || v === null) return fallback;
  if (typeof v !== "boolean") bad(`${what} must be true or false.`);
  return v;
}

function fitPoint(v, what) {
  if (!isObj(v)) bad(`${what} must be {x, y, scale}.`);
  return { x: num(v.x, `${what} x`, -200, 200, 0), y: num(v.y, `${what} y`, -200, 200, 0),
    scale: num(v.scale, `${what} scale`, 0.1, 5, 1) };
}

function cleanReward(v) {
  const r = isObj(v) ? v : {};
  return { unlock_type: oneOf(r.unlock_type, "Unlock type", UNLOCKS, "shop"), wrap_gold_medal: bool(r.wrap_gold_medal, "Gold medal wrap") };
}

// Only the settings that belong to the category are kept.
function cleanConfig(category, raw) {
  const c = isObj(raw) ? raw : {};
  if (category === "wardrobe") {
    const fit = isObj(c.fit) ? c.fit : {};
    const out = {
      slot: oneOf(c.slot, "Slot", SLOTS),
      price_bolts: int(c.price_bolts, "Price", 0, 100000, 0),
      fit: { default: fitPoint(fit.default ?? {}, "Fit") },
      anchor: oneOf(c.anchor, "Anchor", ANCHORS, ""),
      behind: bool(c.behind, "Drawn behind the pet"),
      reward: cleanReward(c.reward),
    };
    if (out.slot === "hat" && out.anchor && out.anchor !== "crown") bad("Hats hang from the crown.");
    if (fit.pets !== undefined) {
      if (!isObj(fit.pets) || Object.keys(fit.pets).length > 30) bad("Per-pet fits must be a list of at most 30 pets.");
      out.fit.pets = {};
      for (const [pet, p] of Object.entries(fit.pets)) {
        if (!PET_PATTERN.test(pet)) bad(`"${pet.slice(0, 20)}" is not a pet name.`);
        out.fit.pets[pet] = fitPoint(p, `Fit for ${pet}`);
      }
    }
    return out;
  }
  if (category === "prop") {
    const p = isObj(c.prop) ? c.prop : {};
    return { prop: { solid: bool(p.solid, "Solid"), hiding_spot: bool(p.hiding_spot, "Hiding spot"),
      layer: oneOf(p.layer, "Layer", LAYERS, "floor"), scale: num(p.scale, "Prop scale", 0.1, 5, 1) } };
  }
  if (category === "floor_item" || category === "special_item") {
    const it = isObj(c.item) ? c.item : {};
    return { item: { behavior_template: oneOf(it.behavior_template, "Behaviour", BEHAVIOURS),
      rarity: oneOf(it.rarity, "Rarity", RARITIES, "common"), duration: num(it.duration, "Duration", 0.5, 60, 5),
      spawn_weight: int(it.spawn_weight, "Spawn weight", 0, 100, 10) } };
  }
  // reward, badge, pack_patch, poster
  return { price_bolts: int(c.price_bolts, "Price", 0, 100000, 0), reward: cleanReward(c.reward) };
}

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function createCatalog({ store, log = () => {} }) {
  const revision = () => Math.max(1, Number(store.meta.catalog_rev) || 1);

  // What players get: the spec's item shape, from the live version.
  function publicItem(rec) {
    if (!rec || !rec.live) return null;
    const l = rec.live;
    return { id: rec.id, category: rec.category, status: rec.status, updated_rev: rec.updated_rev,
      name: l.name, sha256: l.sha256, width: l.width, height: l.height, config: structuredClone(l.config) };
  }

  function adminItem(rec) {
    return { id: rec.id, category: rec.category, status: rec.status, updated_rev: rec.updated_rev || 0,
      live: rec.live ? structuredClone(rec.live) : null, draft: rec.draft ? structuredClone(rec.draft) : null,
      pending: Boolean(rec.draft), created: rec.created, updated: rec.updated, updatedBy: rec.updatedBy };
  }

  function referenced() {
    const keep = new Set();
    for (const rec of store.catalog.values()) {
      if (rec.live) keep.add(rec.live.sha256);
      if (rec.draft) keep.add(rec.draft.sha256);
      for (const s of rec.past || []) keep.add(s);
    }
    return keep;
  }

  // Pictures no item uses any more (discarded or replaced drafts).
  function sweepPngs() {
    const keep = referenced();
    for (const sha of [...store.catalogPng.keys()]) if (!keep.has(sha)) store.dropCatalogPng(sha);
  }

  // Saves, or puts everything back if the save fails.
  async function commit(changes, metaBefore) {
    const before = changes.map(([id]) => [id, store.catalog.get(id)]);
    for (const [id, rec] of changes) {
      store.catalog.set(id, rec);
      store.touchCatalog(rec);
    }
    if (metaBefore !== undefined) store.touchMeta();
    if (await store.flush()) return true;
    for (const [id, old] of before) {
      if (old) store.catalog.set(id, old);
      else store.catalog.delete(id);
      store.touchCatalog({ id });
    }
    if (metaBefore !== undefined) {
      store.meta.catalog_rev = metaBefore;
      store.touchMeta();
    }
    return false;
  }

  function bump(rec) {
    const before = store.meta.catalog_rev;
    store.meta.catalog_rev = revision() + 1;
    rec.updated_rev = store.meta.catalog_rev;
    return before;
  }

  return {
    revision,

    list: () => ({ revision: revision(), items: [...store.catalog.values()].map(adminItem)
      .sort((a, b) => (b.updated || 0) - (a.updated || 0)) }),

    get: (id) => (store.catalog.has(id) ? adminItem(store.catalog.get(id)) : null),

    // body: { id, category, name, config, image? (PNG data URL; leave out to keep the picture) }
    async saveDraft(body, who) {
      try {
        if (!isObj(body)) bad("Send the item as JSON.");
        const id = typeof body.id === "string" ? body.id.trim() : "";
        if (!ID_PATTERN.test(id)) bad("The id can only use a-z, 0-9, _ and - (1-40, starting with a letter or digit).");
        if (RESERVED.has(id)) bad(`"${id}" is already a built-in item. Pick another id.`);
        const old = store.catalog.get(id) || null;
        if (!old && store.catalog.size >= MAX_ITEMS) bad(`There can be at most ${MAX_ITEMS} items.`);
        const category = oneOf(body.category, "Category", CATEGORIES);
        if (old && old.live && old.category !== category) bad("A published item can't change category.");
        const name = typeof body.name === "string" ? body.name.trim() : "";
        if (!NAME_PATTERN.test(name)) bad("The name must be 1-40 characters, without < or >.");
        const config = cleanConfig(category, body.config);
        if (old && old.live && category === "wardrobe" && old.live.config.slot !== config.slot) {
          bad("A published Wardrobe item can't change slot (players may be wearing it).");
        }

        let picture = null;
        if (body.image !== undefined && body.image !== null) {
          const decoded = decodeImage(body.image);
          if (!decoded.ok) bad(decoded.message);
          if (decoded.bytes.length > MAX_PNG_BYTES) bad("The picture is too big (250 KB at most). Trim or resize it.");
          if (decoded.width > MAX_SIDE || decoded.height > MAX_SIDE) bad(`The picture must be at most ${MAX_SIDE} × ${MAX_SIDE} pixels.`);
          picture = { sha256: sha256(decoded.bytes), width: decoded.width, height: decoded.height, bytes: decoded.bytes };
        } else {
          const base = (old && (old.draft || old.live)) || null;
          if (!base) bad("A new item needs a picture.");
          picture = { sha256: base.sha256, width: base.width, height: base.height };
        }

        const now = Date.now();
        const rec = old ? structuredClone(old) : { id, status: "draft", updated_rev: 0, live: null, past: [], created: now };
        rec.category = category;
        rec.draft = { name, sha256: picture.sha256, width: picture.width, height: picture.height, config };
        rec.updated = now;
        rec.updatedBy = who;
        const newPng = picture.bytes && !store.catalogPng.has(picture.sha256);
        if (newPng) {
          store.catalogPng.set(picture.sha256, picture.bytes.toString("base64"));
          store.touchCatalogPng(picture.sha256);
        }
        if (!await commit([[id, rec]])) {
          if (newPng) store.dropCatalogPng(picture.sha256);
          return { ok: false, status: 503, message: "Couldn't save. Please try again." };
        }
        sweepPngs();
        log(`catalog: ${who} saved draft ${id}`);
        return { ok: true, item: adminItem(rec) };
      } catch (e) {
        if (e instanceof CatalogError) return { ok: false, status: 400, message: e.message };
        throw e;
      }
    },

    // draft -> published (or a retired item back to published). Players get it.
    async approve(id, who) {
      const old = store.catalog.get(id);
      if (!old) return { ok: false, status: 404, message: "That item doesn't exist." };
      if (!old.draft && old.status === "published") return { ok: false, status: 400, message: "Nothing new to approve." };
      if (!old.draft && !old.live) return { ok: false, status: 400, message: "Nothing to approve." };
      const rec = structuredClone(old);
      if (rec.draft) {
        if (rec.live && rec.live.sha256 !== rec.draft.sha256) {
          rec.past = [rec.live.sha256, ...(rec.past || []).filter((s) => s !== rec.live.sha256)].slice(0, KEEP_PAST);
        }
        rec.live = rec.draft;
        rec.draft = null;
      }
      rec.status = "published";
      rec.updated = Date.now();
      rec.updatedBy = who;
      const metaBefore = bump(rec);
      if (!await commit([[id, rec]], metaBefore)) return { ok: false, status: 503, message: "Couldn't save. Please try again." };
      sweepPngs();
      log(`catalog: ${who} approved ${id} (rev ${rec.updated_rev})`);
      return { ok: true, item: adminItem(rec), revision: revision() };
    },

    // Soft delete: gone from the shop, still works for owners.
    async retire(id, who) {
      const old = store.catalog.get(id);
      if (!old) return { ok: false, status: 404, message: "That item doesn't exist." };
      if (old.status !== "published") return { ok: false, status: 400, message: "Only a published item can be retired." };
      const rec = structuredClone(old);
      rec.status = "retired";
      rec.updated = Date.now();
      rec.updatedBy = who;
      const metaBefore = bump(rec);
      if (!await commit([[id, rec]], metaBefore)) return { ok: false, status: 503, message: "Couldn't save. Please try again." };
      log(`catalog: ${who} retired ${id} (rev ${rec.updated_rev})`);
      return { ok: true, item: adminItem(rec), revision: revision() };
    },

    // Throws away a pending draft. An item that was never approved is removed.
    async discard(id, who) {
      const old = store.catalog.get(id);
      if (!old || !old.draft) return { ok: false, status: 404, message: "There's no draft to discard." };
      if (!old.live) {
        store.dropCatalog(id);
        if (!await store.flush()) {
          store.catalog.set(id, old);
          store.touchCatalog(old);
          return { ok: false, status: 503, message: "Couldn't save. Please try again." };
        }
        sweepPngs();
        log(`catalog: ${who} discarded new item ${id}`);
        return { ok: true, item: null };
      }
      const rec = structuredClone(old);
      rec.draft = null;
      rec.updated = Date.now();
      rec.updatedBy = who;
      if (!await commit([[id, rec]])) return { ok: false, status: 503, message: "Couldn't save. Please try again." };
      sweepPngs();
      log(`catalog: ${who} discarded the draft of ${id}`);
      return { ok: true, item: adminItem(rec) };
    },

    // What changed for a game that has revision `since`.
    // since > revision means the server lost its catalog (or the game talked to
    // another server): everything is sent with full: true so the game starts over.
    delta(since) {
      const rev = revision();
      const s = Number.isInteger(since) && since >= 0 ? since : 0;
      if (s === rev) return { revision: rev, upserted: [], retired: [] };
      const full = s > rev;
      const upserted = [];
      const retired = [];
      for (const rec of store.catalog.values()) {
        if (!rec.live || (!full && !(rec.updated_rev > s))) continue;
        if (rec.status === "published") upserted.push(publicItem(rec));
        else if (rec.status === "retired") retired.push(rec.id);
      }
      upserted.sort((a, b) => a.updated_rev - b.updated_rev);
      return full ? { revision: rev, full: true, upserted, retired } : { revision: rev, upserted, retired };
    },

    // One published or retired item (multiplayer fallback); drafts stay hidden.
    item(id) {
      const rec = typeof id === "string" && ID_PATTERN.test(id) ? store.catalog.get(id) : null;
      return rec && (rec.status === "published" || rec.status === "retired") ? publicItem(rec) : null;
    },

    // PNG bytes by sha. Public: only pictures players can get (live or past live).
    png(sha, { admin = false } = {}) {
      if (!SHA_PATTERN.test(sha || "")) return null;
      if (!admin) {
        let ok = false;
        for (const rec of store.catalog.values()) {
          if (rec.status === "draft") continue;
          if ((rec.live && rec.live.sha256 === sha) || (rec.past || []).includes(sha)) { ok = true; break; }
        }
        if (!ok) return null;
      }
      const b64 = store.catalogPng.get(sha);
      return b64 ? Buffer.from(b64, "base64") : null;
    },

    // For economy.js / profile.js: a live Wardrobe item, or null.
    // owned: published or retired (owners keep it); buyable: published, for sale in the shop.
    wardrobe(id) {
      const rec = typeof id === "string" ? store.catalog.get(id) : null;
      if (!rec || !rec.live || rec.category !== "wardrobe" || rec.status === "draft") return null;
      const cfg = rec.live.config;
      return { slot: cfg.slot, price: cfg.price_bolts,
        buyable: rec.status === "published" && cfg.price_bolts > 0 && cfg.reward.unlock_type === "shop" };
    },

    // For maps.js: props the map editor can place.
    props: () => [...store.catalog.values()].filter((r) => r.category === "prop" && r.live && r.status !== "draft")
      .map((r) => ({ id: r.id, name: r.live.name, sha256: r.live.sha256, width: r.live.width, height: r.live.height,
        status: r.status, ...r.live.config.prop })),
  };
}

module.exports = { createCatalog, CATEGORIES, ID_PATTERN, SHA_PATTERN, MAX_PNG_BYTES, CatalogError, cleanConfig };
