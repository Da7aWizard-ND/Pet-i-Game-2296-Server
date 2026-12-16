"use strict";
// Server-backed player profile, version 2 (sectioned).
//
//   identity  display_name, selected_pet, pet_nickname, favourites {pet, mode, map}
//   wallet    bolts, vending_passes, bonus_challenge_expiry
//   items     special_items {id: 0-5} (all 28 ids), equipped_special
//   wardrobe  owned_wardrobe [ids], equipped_outfit {hat, glasses, collar, back}
//   progress  badges {id: date}, lifetime_stats {...}, updated_at
//   extra     the rest of the game's progress (records, challenges, outfits per pet ...)
//
// Older games (1.14.x) still speak the flat "version 1" profile: toLegacy() and
// fromLegacy() convert between the two, so one stored profile serves both.

const PROFILE_VERSION = 2;
const MAX_BYTES = 32 * 1024;
const MAX_BOLTS = 1_000_000_000;
const MAX_PASSES = 99;
const MAX_ITEM = 5;            // SpecialItems.MAX_PER_KIND in the game
const SPECIES_COUNT = 16;      // PetArt.Species

// scripts/special_items.gd ITEMS (28)
const SPECIAL_IDS = Object.freeze([
  "tennis", "laser", "spring", "wheel", "screws", "chess", "carrot", "dust", "sock", "bag",
  "pebble", "mic", "tunnel", "car", "bell", "castle", "holo", "fog", "collar", "blink",
  "soldout", "sinkey", "flare", "trolley", "drone", "magnet", "can", "shield",
]);
const SPECIAL_SET = new Set(SPECIAL_IDS);

// scripts/wardrobe.gd ITEMS: id -> slot
const WARDROBE = Object.freeze({
  party: "hat", antenna: "hat", bow: "hat", chef: "hat", tophat: "hat", headphones: "hat",
  propeller: "hat", halo: "hat", cap: "hat", cowboy: "hat", pirate: "hat", wizard: "hat",
  viking: "hat", crown: "hat",
  specs: "glasses", hearts: "glasses", stars: "glasses", visor: "glasses", aviators: "glasses",
  catseye: "glasses", flower: "glasses", pixel: "glasses", prism: "glasses", bolt: "glasses",
  racer: "glasses",
  bowtie: "collar", bandana: "collar", spikes: "collar", chain: "collar",
  backpack: "back", cape: "back", wings: "back", jetpack: "back",
  bellcollar: "collar", necktie: "collar", bonetag: "collar", scarf: "collar", lei: "collar", pearls: "collar", ruff: "collar", ledcollar: "collar", choker: "collar", medal: "collar", pawpack: "back", bunnypack: "back", bonebag: "back", shellpack: "back", rucksack: "back", fishpack: "back", chestpack: "back", cyberpack: "back", batterypack: "back", rocketpack: "back", locket: "collar", giftpack: "back", nerdspecs: "glasses", pixelshades: "glasses", hypno: "glasses", nightvision: "glasses", santa: "hat",
});
const WARDROBE_IDS = Object.freeze(Object.keys(WARDROBE));

// Live Wardrobe items from the Live Asset Studio (catalog.js sets this at start-up):
// id -> {slot, price, buyable} for published and retired items, else null.
let liveWardrobe = null;
function setLiveWardrobe(fn) { liveWardrobe = typeof fn === "function" ? fn : null; }
function liveWardrobeItem(id) { return liveWardrobe && typeof id === "string" ? liveWardrobe(id) : null; }
function wardrobeSlot(id) {
  if (typeof id !== "string") return "";
  if (has(WARDROBE, id)) return WARDROBE[id];
  const live = liveWardrobeItem(id);
  return live ? live.slot : "";
}
const SLOTS = Object.freeze(["hat", "glasses", "collar", "back"]);

// Version-1 keys that have no section of their own: kept whole in `extra`.
const EXTRA_KEYS = Object.freeze([
  "record", "daily", "bonus", "guide_done", "ctf_guide_done", "outfits", "specials_seen", "special_daily",
  "pet_room", "pet_care", "nanny", "care_own",
]);
// Nanny Bot batteries: id -> price in bolts (RoomCatalog.CELLS in the game)
const NANNY_CELLS = Object.freeze({ button: 30, scrap: 50, power: 125, turbo: 225, mega: 400, nova: 700 });
const ROOM_MAX_COPIES = 9;     // RoomCatalog.MAX_COPIES in the game
const PET_MAX = 3;             // PetCare.MAX_PETS
const PET_NAME_MAX = 16;       // MatchSettings.PET_NAME_MAX

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function int(v, min, max) {
  if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
  return Math.min(max, Math.max(min, Math.trunc(v)));
}

function text(v, max) {
  if (typeof v !== "string") return undefined;
  // no control characters or angle brackets (shown on the website and in the game)
  return v.replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, max);
}

function key(v) {
  return typeof v === "string" && /^[a-z0-9_-]{1,32}$/.test(v) ? v : undefined;
}

// JSON-safe copy with limits (numbers finite, short strings, small objects).
function bounded(value, depth = 0, budget = { n: 0 }) {
  if (++budget.n > 3000 || depth > 8) throw new Error("profile_complex");
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("profile_number");
    return value;
  }
  if (typeof value === "string") return value.slice(0, 256);
  if (Array.isArray(value)) return value.slice(0, 256).map((x) => bounded(x, depth + 1, budget));
  if (!isObj(value)) throw new Error("profile_value");
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (!/^[a-zA-Z0-9_:-]{1,64}$/.test(k) || k === "__proto__" || k === "constructor" || k === "prototype") continue;
    out[k] = bounded(v, depth + 1, budget);
  }
  return out;
}

function emptyProfile() {
  const special_items = {};
  for (const id of SPECIAL_IDS) special_items[id] = 0;
  return {
    version: PROFILE_VERSION,
    identity: { display_name: "", selected_pet: 0, pet_nickname: "", favourites: { pet: "", mode: "", map: "" } },
    wallet: { bolts: 0, vending_passes: 0, bonus_challenge_expiry: 0 },
    items: { special_items, equipped_special: "" },
    wardrobe: { owned_wardrobe: [], equipped_outfit: { hat: "", glasses: "", collar: "", back: "" } },
    progress: { badges: {}, lifetime_stats: {}, updated_at: 0 },
    extra: {},
  };
}

// ---------------------------------------------------------------- cleaning --
// clean*() return only the fields that were sent AND are usable. A field that
// is missing, null or the wrong type is left out, so it never replaces a saved one.

function cleanIdentity(v) {
  if (!isObj(v)) return undefined;
  const out = {};
  const name = text(v.display_name, 24);
  if (name !== undefined) out.display_name = name;
  const pet = int(v.selected_pet, 0, SPECIES_COUNT - 1);
  if (pet !== undefined) out.selected_pet = pet;
  const nick = text(v.pet_nickname, 16);
  if (nick !== undefined) out.pet_nickname = nick;
  if (isObj(v.favourites)) {
    const fav = {};
    for (const k of ["pet", "mode", "map"]) {
      const raw = typeof v.favourites[k] === "number" ? String(Math.trunc(v.favourites[k])) : v.favourites[k];
      const f = raw === "" ? "" : key(raw);
      if (f !== undefined) fav[k] = f;
    }
    if (Object.keys(fav).length) out.favourites = fav;
  }
  return out;
}

function cleanWallet(v) {
  if (!isObj(v)) return undefined;
  const out = {};
  const bolts = int(v.bolts, 0, MAX_BOLTS);          // negatives become 0
  if (bolts !== undefined) out.bolts = bolts;
  const passes = int(v.vending_passes, 0, MAX_PASSES);
  if (passes !== undefined) out.vending_passes = passes;
  const exp = int(v.bonus_challenge_expiry, 0, 4_102_444_800);  // unix seconds, before 2100
  if (exp !== undefined) out.bonus_challenge_expiry = exp;
  return out;
}

function cleanItems(v, report) {
  if (!isObj(v)) return undefined;
  const out = {};
  if (isObj(v.special_items)) {
    const items = {};
    for (const id of SPECIAL_IDS) items[id] = 0;
    for (const [id, n] of Object.entries(v.special_items)) {
      if (!SPECIAL_SET.has(id)) { report.dropped.push(`special_items.${String(id).slice(0, 32)}`); continue; }
      const c = int(n, 0, MAX_ITEM);
      if (c === undefined) { report.dropped.push(`special_items.${id}`); continue; }
      items[id] = c;
    }
    out.special_items = items;
  }
  if (typeof v.equipped_special === "string") {
    if (v.equipped_special === "" || SPECIAL_SET.has(v.equipped_special)) out.equipped_special = v.equipped_special;
    else report.dropped.push("equipped_special");
  }
  return out;
}

function cleanWardrobe(v, report) {
  if (!isObj(v)) return undefined;
  const out = {};
  if (Array.isArray(v.owned_wardrobe)) {
    const owned = [];
    for (const id of v.owned_wardrobe) {
      if (wardrobeSlot(id)) { if (!owned.includes(id)) owned.push(id); }
      else report.dropped.push(`owned_wardrobe.${String(id).slice(0, 32)}`);
    }
    out.owned_wardrobe = owned;
  }
  if (isObj(v.equipped_outfit)) {
    const fit = {};
    for (const slot of SLOTS) {
      const id = v.equipped_outfit[slot];
      if (id === undefined || id === null) continue;
      if (id === "" || wardrobeSlot(id) === slot) fit[slot] = id;
      else report.dropped.push(`equipped_outfit.${slot}`);
    }
    out.equipped_outfit = fit;
  }
  return out;
}

function cleanProgress(v) {
  if (!isObj(v)) return undefined;
  const out = {};
  if (isObj(v.badges)) {
    const badges = {};
    for (const [id, date] of Object.entries(v.badges).slice(0, 200)) {
      const k = key(id);
      const d = text(typeof date === "number" ? String(date) : date, 32);
      if (k && d !== undefined) badges[k] = d;
    }
    out.badges = badges;
  }
  if (isObj(v.lifetime_stats)) out.lifetime_stats = bounded(v.lifetime_stats);
  return out;
}

// Pet Room decor: {items: {id: copies}, placed: {spot: id}}. Ids are checked
// by the game (RoomCatalog), so new items need no server change; here only the shape.
function cleanPetRoom(v) {
  if (!isObj(v)) return undefined;
  const items = {}, placed = {};
  if (isObj(v.items)) {
    for (const [id, n] of Object.entries(v.items).slice(0, 64)) {
      const c = int(n, 0, ROOM_MAX_COPIES);
      if (key(id) && c > 0) items[id] = c;
    }
  }
  if (isObj(v.placed)) {
    for (const [spot, id] of Object.entries(v.placed).slice(0, 32)) {
      if (key(spot) && key(id) && items[id] > 0) placed[spot] = id;
    }
  }
  return { items, placed };
}

// Pet Care pets: {pets: [{species, name, needs...}], active, updated}. Up to 3
// pets with unique, non-empty names; needs 0-100. None at all = not sent, so
// a bad save can never wipe the account's pets.
function cleanPetCare(v) {
  if (!isObj(v) || !Array.isArray(v.pets)) return undefined;
  const num = (x, max, d) => (typeof x === "number" && Number.isFinite(x) ? Math.min(max, Math.max(0, x)) : d);
  const pets = [], names = new Set();
  for (const p of v.pets.slice(0, PET_MAX)) {
    if (!isObj(p)) continue;
    const species = int(p.species, 0, SPECIES_COUNT - 1);
    const name = text(p.name, PET_NAME_MAX);
    if (species === undefined || !name || names.has(name.toLowerCase())) continue;
    names.add(name.toLowerCase());
    const q = { species, name };
    for (const n of ["hunger", "fun", "energy", "hygiene", "charge"]) q[n] = num(p[n], 100, 100);
    q.bond = num(p.bond, 1000, 0);
    q.low_for = num(p.low_for, 86400, 0);
    q.poop_t = num(p.poop_t, 21600, 0);
    q.pee_t = num(p.pee_t, 10800, 0);
    for (const b of ["asleep", "charging", "glitch"]) q[b] = p[b] === true;
    q.adopted = typeof p.adopted === "string" && /^\d{4}-\d{2}-\d{2}$/.test(p.adopted) ? p.adopted : "";
    pets.push(q);
  }
  if (!pets.length) return undefined;
  return { pets, active: int(v.active, 0, pets.length - 1) ?? 0, updated: int(v.updated, 0, 2 ** 32) ?? 0 };
}

// A list of ids, each once.
function keys(v, max) {
  return Array.isArray(v) ? [...new Set(v.slice(0, max).filter((x) => key(x)))] : [];
}

// The Nanny Bot (Pet Care): {owned, cells: {type: spares}, on: fitted type or "", left: charge 0-100,
// auto: fits the next spare by itself, looks: colours and hats owned, colour and hat: worn ("" = none)}.
function cleanNanny(v) {
  if (!isObj(v)) return undefined;
  const cells = {};
  if (isObj(v.cells)) {
    for (const [id, n] of Object.entries(v.cells).slice(0, 16)) {
      const c = int(n, 0, ROOM_MAX_COPIES);
      if (key(id) && c > 0) cells[id] = c;
    }
  }
  const left = typeof v.left === "number" && Number.isFinite(v.left) ? Math.min(100, Math.max(0, v.left)) : 0;
  const on = left > 0 ? key(v.on) || "" : "";
  const looks = keys(v.looks, 40);
  const worn = (id) => (looks.includes(id) ? id : "");
  return { owned: v.owned === true, cells, on, left: on ? left : 0, auto: v.auto === true, looks, colour: worn(v.colour), hat: worn(v.hat) };
}

// Pet Care toys and room themes owned, and the theme in use.
function cleanCareOwn(v) {
  if (!isObj(v)) return undefined;
  const themes = keys(v.themes, 40);
  return { toys: keys(v.toys, 64), themes, theme: themes.includes(v.theme) ? v.theme : "" };
}

function cleanExtra(v) {
  if (!isObj(v)) return undefined;
  const out = {};
  for (const k of EXTRA_KEYS) {
    if (!has(v, k) || v[k] === null || v[k] === undefined) continue;
    const c = k === "pet_room" ? cleanPetRoom(v[k]) : k === "pet_care" ? cleanPetCare(v[k])
      : k === "nanny" ? cleanNanny(v[k]) : k === "care_own" ? cleanCareOwn(v[k]) : bounded(v[k]);
    if (c !== undefined) out[k] = c;
  }
  return out;
}

// A partial, validated version-2 profile from the game, or null if it isn't one.
// report.dropped lists anything refused (unknown ids, bad counts).
function cleanIncoming(value, report = { dropped: [] }) {
  if (!isObj(value) || value.version !== PROFILE_VERSION) return null;
  try {
    const out = { version: PROFILE_VERSION };
    const sections = {
      identity: cleanIdentity(value.identity),
      wallet: cleanWallet(value.wallet),
      items: cleanItems(value.items, report),
      wardrobe: cleanWardrobe(value.wardrobe, report),
      progress: cleanProgress(value.progress),
      extra: cleanExtra(value.extra),
    };
    for (const [k, s] of Object.entries(sections)) if (s && Object.keys(s).length) out[k] = s;
    if (Buffer.byteLength(JSON.stringify(out), "utf8") > MAX_BYTES) return null;
    return out;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ merging --

function isBlank(v, zeroIsBlank = false) {
  if (v === "" || v === null || v === undefined) return true;
  if (zeroIsBlank && v === 0) return true;
  if (zeroIsBlank && isObj(v)) return Object.values(v).every((x) => isBlank(x, true));
  if (Array.isArray(v)) return v.length === 0;
  if (isObj(v)) return Object.values(v).every(isBlank) || Object.keys(v).length === 0;
  return false;
}

// Nothing a player could lose: no bolts, items, wardrobe, badges or matches.
function isEmptyProfile(p) {
  if (!isObj(p)) return true;
  const w = p.wallet || {}, it = p.items || {}, wr = p.wardrobe || {}, pr = p.progress || {};
  const items = Object.values(it.special_items || {}).some((n) => n > 0);
  return !(w.bolts > 0) && !(w.vending_passes > 0) && !items
    && !(wr.owned_wardrobe || []).length && isBlank(pr.badges) && isBlank(pr.lifetime_stats);
}

// Progress a blank save could wipe: items, wardrobe, badges or match stats.
function hasProgress(p) {
  if (!isObj(p)) return false;
  const it = p.items || {}, wr = p.wardrobe || {}, pr = p.progress || {};
  return Object.values(it.special_items || {}).some((n) => n > 0) || (wr.owned_wardrobe || []).length > 0
    || !isBlank(pr.badges) || !isBlank(pr.lifetime_stats);
}

// Copies the fields present in `partial` onto a copy of `base`.
// keepBlank: an empty string/list/object (or all-zero item counts) never
// replaces a saved non-empty value: used for older games' syncs.
function mergeProfile(base, partial, { keepBlank = false } = {}) {
  const out = structuredClone(normalizeStored(base));
  if (!partial) return out;
  for (const section of ["identity", "wallet", "items", "wardrobe", "progress", "extra"]) {
    const src = partial[section];
    if (!isObj(src)) continue;
    for (const [field, value] of Object.entries(src)) {
      if (value === undefined) continue;
      const old = out[section][field];
      const counts = field === "special_items";    // all-zero counts = nothing sent
      if (keepBlank && isBlank(value, counts) && !isBlank(old, counts)) continue;
      if (isObj(value) && isObj(old) && field !== "special_items" && field !== "badges"
          && field !== "lifetime_stats" && section !== "extra") {
        out[section][field] = { ...old, ...value };     // favourites, equipped_outfit: per key
      } else {
        out[section][field] = structuredClone(value);
      }
    }
  }
  // An equipped special item needs at least one in the inventory.
  const eq = out.items.equipped_special;
  if (eq && !(out.items.special_items[eq] > 0)) out.items.equipped_special = "";
  // Only wear what you own.
  for (const slot of SLOTS) {
    const id = out.wardrobe.equipped_outfit[slot];
    if (id && !out.wardrobe.owned_wardrobe.includes(id)) out.wardrobe.equipped_outfit[slot] = "";
  }
  return out;
}

// --------------------------------------------------------- version 1 <-> 2 --

function maxExpiry(bonus) {
  const slots = isObj(bonus) && Array.isArray(bonus.slots) ? bonus.slots : [];
  let best = 0;
  for (const s of slots) if (typeof s === "number" && Number.isFinite(s) && s > best) best = Math.trunc(s);
  return best;
}

function favouriteOf(lifetime, k) {
  const d = isObj(lifetime) && isObj(lifetime[k]) ? lifetime[k] : {};
  let best = "", n = 0;
  for (const [id, c] of Object.entries(d)) if (typeof c === "number" && c > n) { n = c; best = id; }
  return best;
}

// Flat version-1 profile (from an older game or an old saved account) -> partial v2.
function fromLegacy(v1) {
  if (!isObj(v1)) return null;
  const legacy = {
    version: PROFILE_VERSION,
    identity: {
      selected_pet: v1.species,
      favourites: { pet: favouriteOf(v1.lifetime, "pets"), mode: favouriteOf(v1.lifetime, "modes"), map: favouriteOf(v1.lifetime, "maps") },
    },
    wallet: { bolts: v1.bolts, vending_passes: v1.vend_passes, bonus_challenge_expiry: maxExpiry(v1.bonus) },
    items: { special_items: v1.specials, equipped_special: v1.special_equipped },
    wardrobe: { owned_wardrobe: v1.wardrobe_owned, equipped_outfit: v1.outfit },
    progress: { badges: v1.badges, lifetime_stats: v1.lifetime },
    extra: {},
  };
  for (const k of EXTRA_KEYS) if (has(v1, k)) legacy.extra[k] = v1[k];
  return cleanIncoming(legacy);
}

// Version 2 -> the flat version-1 profile older games load.
function toLegacy(p) {
  const v2 = normalizeStored(p);
  const ex = v2.extra || {};
  const specials = {};
  for (const [id, n] of Object.entries(v2.items.special_items)) if (n > 0) specials[id] = n;
  const out = {
    version: 1,
    species: v2.identity.selected_pet,
    bolts: v2.wallet.bolts,
    vend_passes: v2.wallet.vending_passes,
    wardrobe_owned: v2.wardrobe.owned_wardrobe.slice(),
    outfit: { ...v2.wardrobe.equipped_outfit },
    specials,
    special_equipped: v2.items.equipped_special,
    lifetime: structuredClone(v2.progress.lifetime_stats),
    badges: { ...v2.progress.badges },
  };
  for (const k of EXTRA_KEYS) if (has(ex, k)) out[k] = structuredClone(ex[k]);
  return out;
}

// Whatever is stored on an account (v1, v2 or nothing) as a full v2 profile.
function normalizeStored(p) {
  if (isObj(p) && p.version === 1) return mergeProfile(emptyProfile(), fromLegacy(p));
  const base = emptyProfile();
  if (!isObj(p) || p.version !== PROFILE_VERSION) return base;
  const clean = cleanIncoming(p) || {};
  for (const section of Object.keys(base)) {
    if (section === "version" || !isObj(clean[section])) continue;
    for (const [field, value] of Object.entries(clean[section])) {
      base[section][field] = isObj(value) && isObj(base[section][field]) && field !== "special_items"
        && field !== "badges" && field !== "lifetime_stats"
        ? { ...base[section][field], ...value } : value;
    }
  }
  base.progress.updated_at = int(p.progress && p.progress.updated_at, 0, Number.MAX_SAFE_INTEGER) || 0;
  return base;
}

module.exports = {
  PROFILE_VERSION, SPECIAL_IDS, NANNY_CELLS, ROOM_MAX_COPIES, cleanNanny, WARDROBE, WARDROBE_IDS, SLOTS, MAX_ITEM, MAX_BOLTS,
  setLiveWardrobe, liveWardrobeItem, wardrobeSlot,
  emptyProfile, cleanIncoming, mergeProfile, isEmptyProfile, hasProgress, fromLegacy, toLegacy, normalizeStored,
};
