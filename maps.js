"use strict";
// Live maps for the admin map editor (website /admin/maps.html).
//
// A map is the JSON the game's MapData builds a level from (format 1). Admins
// save drafts and publish them; the game downloads published maps from
// GET /maps and GET /maps/<id>.json and plays them without a game release.
// Every map is checked and rebuilt field by field here, so only known keys,
// sane numbers and allowed names ever reach players.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const FORMAT = 1;
const BUILTIN = ["megastore", "vet", "warehouse", "garden", "dogpark", "funhouse", "military"];
const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const MAX_MAPS = 60;
const MAX_SIDE = 6000;
const SLACK = 200;            // things may sit a little outside the map edge
const TEMPLATE_DIR = path.join(__dirname, "map_templates");

const CATALOG = {
  themes: ["vet", "warehouse", "garden"],
  textures: ["floor_aqua", "floor_aviary", "floor_checker", "floor_clinic", "floor_entrance", "floor_marble",
    "floor_plumbing", "floor_reptile", "floor_salon", "floor_sand", "floor_shop", "floor_turf", "floor_vents", "floor_wood"],
  paints: ["beds", "cross", "deck", "guide", "hazard", "lamp", "lanes", "rows"],
  // Prop.Kind order in scripts/prop.gd
  kinds: ["SHELF", "COUNTER", "BOXES", "TABLE", "BED", "TUBE", "MACHINE", "FLUFF", "TANK", "FOUNTAIN", "PLANTER",
    "CARRIER", "DRYER", "POD", "DECOR"],
  decor: ["cat_tree", "trolley", "cage_stand", "mop_bucket", "sale_sign", "leash_rack", "bin", "rug", "hanging_plant"],
  skins: ["arcade", "army_crates", "clown_car", "kennel", "kit_rack", "target"],
  looks: ["FLAP", "UNDER", "PIPE"],
  music: BUILTIN,
};
const LIMITS = {
  props: 400, gaps: 40, vents: 40, teleports: 20, belts: 20, bots: 4, shutters: 4, deliveries: 4, decks: 4,
  floods: 4, rooms: 60, walls: 600, doors: 300, poly_walls: 600, door_polys: 300, posters: 60, windows: 40,
};
const TEXT_PATTERN = /^[^\u0000-\u001f\u007f<>]*$/;
const MULTILINE_PATTERN = /^[^\u0000-\u0009\u000b-\u001f\u007f<>]*$/;   // also allows line breaks
const NODE_NAME = /^[A-Za-z0-9_-]{1,40}$/;
const LIVE_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;   // a Live Asset Studio prop (catalog.js)

class MapError extends Error {}
const bad = (where, what) => { throw new MapError(`${where}: ${what}`); };

function makeChecks(size) {
  const maxX = size[0] + SLACK;
  const maxY = size[1] + SLACK;
  const num = (v, where, lo, hi) => {
    if (typeof v !== "number" || !Number.isFinite(v) || v < lo || v > hi) bad(where, `must be a number from ${lo} to ${hi}`);
    return Math.round(v * 1000) / 1000;
  };
  const int = (v, where, lo, hi) => {
    if (!Number.isInteger(v) || v < lo || v > hi) bad(where, `must be a whole number from ${lo} to ${hi}`);
    return v;
  };
  const point = (v, where) => {
    if (!Array.isArray(v) || v.length !== 2) bad(where, "must be [x, y]");
    return [num(v[0], `${where} x`, -SLACK, maxX), num(v[1], `${where} y`, -SLACK, maxY)];
  };
  const vec = (v, where, lo, hi) => {
    if (!Array.isArray(v) || v.length !== 2) bad(where, "must be [a, b]");
    return [num(v[0], where, lo, hi), num(v[1], where, lo, hi)];
  };
  const rect = (v, where) => {
    if (!Array.isArray(v) || v.length !== 4) bad(where, "must be [x, y, w, h]");
    return [num(v[0], `${where} x`, -SLACK, maxX), num(v[1], `${where} y`, -SLACK, maxY),
      num(v[2], `${where} w`, 0, MAX_SIDE), num(v[3], `${where} h`, 0, MAX_SIDE)];
  };
  const colour = (v, where) => {
    if (typeof v !== "string" || !/^#[0-9a-fA-F]{8}$/.test(v)) bad(where, "must be a colour like #33ffe0ff");
    return v.toLowerCase();
  };
  const text = (v, where, max, { optional = true, lines = false } = {}) => {
    if (v === undefined || v === null) {
      if (!optional) bad(where, "is missing");
      return "";
    }
    if (typeof v !== "string" || v.length > max || !(lines ? MULTILINE_PATTERN : TEXT_PATTERN).test(v)) {
      bad(where, `must be text of at most ${max} characters (no < or >)`);
    }
    return v;
  };
  const oneOf = (v, where, allowed, { blank = false } = {}) => {
    if (blank && (v === "" || v === undefined || v === null)) return "";
    if (!allowed.includes(v)) bad(where, `must be one of ${allowed.join(", ")}`);
    return v;
  };
  const bool = (v, where) => {
    if (v === undefined) return false;
    if (typeof v !== "boolean") bad(where, "must be true or false");
    return v;
  };
  const list = (v, where, key) => {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) bad(where, "must be a list");
    if (v.length > LIMITS[key]) bad(where, `can have at most ${LIMITS[key]}`);
    return v;
  };
  const obj = (v, where, { optional = false } = {}) => {
    if ((v === undefined || v === null) && optional) return null;
    if (!v || typeof v !== "object" || Array.isArray(v)) bad(where, "must be an object");
    return v;
  };
  const points = (v, where, max, min = 0) => {
    if (!Array.isArray(v) || v.length > max || v.length < min) bad(where, `must be a list of ${min}-${max} points`);
    return v.map((p, i) => point(p, `${where} point ${i + 1}`));
  };
  return { num, int, point, vec, rect, colour, text, oneOf, bool, list, obj, points };
}

// Checks a map and returns a clean copy with only the known fields.
function cleanMap(input, idFromUrl) {
  if (!input || typeof input !== "object" || Array.isArray(input)) bad("map", "must be an object");
  if (input.format !== FORMAT) bad("format", `must be ${FORMAT}`);
  const id = idFromUrl;
  if (!ID_PATTERN.test(id)) bad("id", "uses a-z, 0-9, _ and - (start with a letter or digit)");
  if (BUILTIN.includes(id)) bad("id", "is one of the built-in maps; pick another id");
  if (!Array.isArray(input.size) || input.size.length !== 2) bad("size", "must be [width, height]");
  const size = [input.size[0], input.size[1]];
  for (const [i, n] of size.entries()) {
    if (!Number.isInteger(n) || n < 640 || n > MAX_SIDE) bad("size", `${i ? "height" : "width"} must be 640-${MAX_SIDE}`);
  }
  const c = makeChecks(size);
  const out = { format: FORMAT, id };
  out.name = c.text(input.name, "name", 24, { optional: false }).trim();
  if (!out.name) bad("name", "is missing");
  out.blurb = c.text(input.blurb, "blurb", 120);
  out.business = c.text(input.business, "business", 60);
  out.music = c.oneOf(input.music, "music", CATALOG.music);
  out.size = size;

  const b = c.obj(input.backdrop, "backdrop");
  out.backdrop = {
    theme: c.oneOf(b.theme, "backdrop theme", CATALOG.themes),
    store_sign: c.text(b.store_sign, "store sign", 40),
    sign_colour: c.colour(b.sign_colour ?? "#ff3fb4ff", "sign colour"),
    door_text: c.text(b.door_text, "door text", 60),
    rooms: c.list(b.rooms, "rooms", "rooms").map((r, i) => {
      const where = `room ${i + 1}`;
      c.obj(r, where);
      const room = {
        name: c.text(r.name, `${where} name`, 40), rect: c.rect(r.rect, `${where} rect`),
        tex: c.oneOf(r.tex, `${where} floor`, CATALOG.textures),
        tint: c.colour(r.tint ?? "#ffffffff", `${where} tint`), neon: c.colour(r.neon ?? "#33ffe0ff", `${where} neon`),
        sign: c.text(r.sign, `${where} sign`, 40),
        paint: String(r.paint ?? "").split(",").filter(Boolean).map((p) => c.oneOf(p, `${where} floor paint`, CATALOG.paints)).join(","),
      };
      if (r.poly !== undefined) room.poly = c.points(r.poly, `${where} outline`, 64, 3);
      if (r.label !== undefined) room.label = c.point(r.label, `${where} label`);
      return room;
    }),
    walls: c.list(b.walls, "walls", "walls").map((w, i) => c.rect(w, `wall ${i + 1}`)),
    doors: c.list(b.doors, "doors", "doors").map((w, i) => c.rect(w, `door ${i + 1}`)),
    poly_walls: c.list(b.poly_walls, "angled walls", "poly_walls").map((q, i) => c.points(q, `angled wall ${i + 1}`, 16, 3)),
    door_polys: c.list(b.door_polys, "angled doors", "door_polys").map((q, i) => c.points(q, `angled door ${i + 1}`, 16, 3)),
    windows: c.list(b.windows, "windows", "windows").map((x, i) => c.num(x, `window ${i + 1}`, -SLACK, size[0] + SLACK)),
    posters: c.list(b.posters, "posters", "posters").map((p, i) => {
      c.obj(p, `poster ${i + 1}`);
      return { rect: c.rect(p.rect, `poster ${i + 1}`), text: c.text(p.text, `poster ${i + 1} text`, 60, { lines: true }),
        colour: c.colour(p.colour ?? "#ffffffff", `poster ${i + 1} colour`) };
    }),
  };

  const sb = c.obj(input.sin_bin, "Sin Bin");
  out.sin_bin = { pos: c.point(sb.pos, "Sin Bin"), size: c.vec(sb.size ?? [200, 140], "Sin Bin size", 80, 600) };
  const rp = c.obj(input.rescue_pad, "rescue pad");
  out.rescue_pad = { pos: c.point(rp.pos, "rescue pad"), radius: c.num(rp.radius ?? 34, "rescue pad radius", 16, 120) };
  const mk = c.obj(input.markers, "markers");
  out.markers = { hider_spawn: c.point(mk.hider_spawn, "hider start"), catcher_spawn: c.point(mk.catcher_spawn, "Catcher start") };
  for (const key of ["claw", "vend", "arcade", "slots"]) {
    if (mk[key] !== undefined && mk[key] !== null) out.markers[key] = c.point(mk[key], `${key} machine spot`);
  }
  for (const key of ["hider_spawn", "catcher_spawn"]) {
    const [x, y] = out.markers[key];
    if (x < 0 || y < 0 || x > size[0] || y > size[1]) bad(key === "hider_spawn" ? "hider start" : "Catcher start", "must be inside the map");
  }
  const ctf = c.obj(input.ctf, "CTF bases", { optional: true });
  if (ctf) out.ctf = { red: c.point(ctf.red, "red base"), blue: c.point(ctf.blue, "blue base") };

  out.props = c.list(input.props, "props", "props").map((p, i) => {
    const where = `prop ${i + 1}`;
    c.obj(p, where);
    if (p.live !== undefined && p.live !== "" && (typeof p.live !== "string" || !LIVE_ID.test(p.live))) bad(`${where} live prop`, "is not a prop id");
    if (p.name !== undefined && !NODE_NAME.test(p.name)) bad(`${where} name`, "uses letters, digits, _ and - (1-40)");
    const kind = c.int(p.kind, `${where} kind`, 0, CATALOG.kinds.length - 1);
    return {
      pos: c.point(p.pos, where), kind, size: c.vec(p.size ?? [100, 60], `${where} size`, 4, 2000),
      height: c.num(p.height ?? 60, `${where} height`, 0, 600), accent: c.colour(p.accent ?? "#ff3fb4ff", `${where} colour`),
      variation: c.int(p.variation ?? 0, `${where} variation`, 0, 99), label: c.text(p.label, `${where} label`, 24),
      decor: kind === 14 ? c.oneOf(p.decor, `${where} decor`, CATALOG.decor) : c.oneOf(p.decor ?? "cat_tree", `${where} decor`, CATALOG.decor),
      skin: c.oneOf(p.skin, `${where} skin`, CATALOG.skins, { blank: true }),
      squeeze: c.num(p.squeeze ?? 0, `${where} squeeze`, 0, 400),
      name: p.name || `Prop${i + 1}`,
      ...(p.live ? { live: p.live } : {}),   // only when set, so older maps keep the same version
    };
  });
  out.gaps = c.list(input.gaps, "squeeze gaps", "gaps").map((g, i) => {
    c.obj(g, `gap ${i + 1}`);
    return { pos: c.point(g.pos, `gap ${i + 1}`), size: c.vec(g.size ?? [40, 60], `gap ${i + 1} size`, 4, 400),
      look: c.int(g.look ?? 0, `gap ${i + 1} look`, 0, CATALOG.looks.length - 1), accent: c.colour(g.accent ?? "#6cff5aff", `gap ${i + 1} colour`) };
  });
  for (const key of ["vents", "teleports"]) {
    const label = key === "vents" ? "vent" : "teleport pad";
    out[key] = c.list(input[key], `${label}s`, key).map((v, i) => {
      c.obj(v, `${label} ${i + 1}`);
      return { a: c.point(v.a, `${label} ${i + 1} end A`), b: c.point(v.b, `${label} ${i + 1} end B`),
        colour: c.colour(v.colour ?? "#6cff5aff", `${label} ${i + 1} colour`) };
    });
  }
  out.belts = c.list(input.belts, "currents", "belts").map((v, i) => {
    c.obj(v, `current ${i + 1}`);
    return { pos: c.point(v.pos, `current ${i + 1}`), size: c.vec(v.size ?? [300, 70], `current ${i + 1} size`, 4, 3000),
      flow: c.vec(v.flow ?? [-110, 0], `current ${i + 1} flow`, -1000, 1000), conveyor: c.bool(v.conveyor, `current ${i + 1} conveyor`) };
  });
  out.bots = c.list(input.bots, "bots", "bots").map((v, i) => {
    c.obj(v, `bot ${i + 1}`);
    if (v.name !== undefined && !NODE_NAME.test(v.name)) bad(`bot ${i + 1} name`, "uses letters, digits, _ and - (1-40)");
    return { name: v.name || "SweeperBot", route: c.points(v.route, `bot ${i + 1} route`, 40, 2),
      speed: c.num(v.speed ?? 115, `bot ${i + 1} speed`, 0, 400), accent: c.colour(v.accent ?? "#ffe14dff", `bot ${i + 1} colour`) };
  });
  out.shutters = c.list(input.shutters, "shutters", "shutters").map((v, i) => {
    c.obj(v, `shutter ${i + 1}`);
    return { rect: c.rect(v.rect, `shutter ${i + 1}`), close_at: c.num(v.close_at ?? 90, `shutter ${i + 1} time`, 0, 600),
      title: c.text(v.title, `shutter ${i + 1} title`, 30), accent: c.colour(v.accent ?? "#ff3fb4ff", `shutter ${i + 1} colour`) };
  });
  out.deliveries = c.list(input.deliveries, "deliveries", "deliveries").map((v, i) => {
    c.obj(v, `delivery ${i + 1}`);
    if (!Array.isArray(v.kinds) || v.kinds.length > 12) bad(`delivery ${i + 1}`, "kinds must be a list of at most 12");
    const kinds = v.kinds.map((k) => c.int(k, `delivery ${i + 1} kind`, 0, CATALOG.kinds.length - 1));
    const positions = c.points(v.positions, `delivery ${i + 1} spots`, 12);
    if (!Array.isArray(v.sizes) || v.sizes.length !== kinds.length || positions.length !== kinds.length) {
      bad(`delivery ${i + 1}`, "needs one spot and one size per prop");
    }
    return { at: c.num(v.at ?? 90, `delivery ${i + 1} time`, 0, 600), kinds, positions,
      sizes: v.sizes.map((s) => c.vec(s, `delivery ${i + 1} size`, 4, 2000)), title: c.text(v.title, `delivery ${i + 1} title`, 30) };
  });
  out.decks = c.list(input.decks, "decks", "decks").map((v, i) => {
    c.obj(v, `deck ${i + 1}`);
    if (!Array.isArray(v.ramps) || v.ramps.length > 8) bad(`deck ${i + 1}`, "ramps must be a list of at most 8");
    return { rect: c.rect(v.rect, `deck ${i + 1}`), ramps: v.ramps.map((r) => c.rect(r, `deck ${i + 1} ramp`)),
      rail_top: c.bool(v.rail_top, "rail"), rail_right: c.bool(v.rail_right, "rail"), rail_bottom: c.bool(v.rail_bottom, "rail"),
      rail_left: c.bool(v.rail_left, "rail"), title: c.text(v.title, `deck ${i + 1} title`, 30),
      accent: c.colour(v.accent ?? "#ff8c1aff", `deck ${i + 1} colour`) };
  });
  out.floods = c.list(input.floods, "floods", "floods").map((v, i) => {
    c.obj(v, `flood ${i + 1}`);
    return { at: c.num(v.at ?? 75, `flood ${i + 1} time`, 0, 600), points: c.points(v.points, `flood ${i + 1} points`, 100),
      puddle_life: c.num(v.puddle_life ?? 45, `flood ${i + 1} puddle life`, 1, 300),
      spread_every: c.num(v.spread_every ?? 0.35, `flood ${i + 1} spread`, 0.05, 10),
      source: c.point(v.source, `flood ${i + 1} source`), title: c.text(v.title, `flood ${i + 1} title`, 30) };
  });
  return out;
}

function versionOf(map) {
  return crypto.createHash("sha256").update(JSON.stringify(map)).digest("hex").slice(0, 16);
}

function loadTemplates(dir = TEMPLATE_DIR) {
  const out = new Map();
  try {
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith(".json")) continue;
      const map = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
      if (map && BUILTIN.includes(map.id)) out.set(map.id, map);
    }
  } catch {}
  return out;
}

function createMaps({ store, log = () => {}, templateDir = TEMPLATE_DIR, liveProps = () => [] }) {
  // Every live prop a map uses must be an approved (published or retired) Studio prop.
  function missingLiveProp(map) {
    const known = new Set(liveProps().map((p) => p.id));
    const missing = (map.props || []).find((p) => p.live && !known.has(p.live));
    return missing ? `Prop "${missing.name}" uses live prop "${missing.live}", which isn't approved in the Studio.` : "";
  }

  const templates = loadTemplates(templateDir);

  function summary(rec) {
    return {
      id: rec.id, name: (rec.draft && rec.draft.name) || (rec.published && rec.published.name) || rec.id,
      updated: rec.updated, updatedBy: rec.updatedBy,
      published: Boolean(rec.published), publishedAt: rec.publishedAt || 0, version: rec.version || "",
      draftChanged: Boolean(rec.published) && versionOf(rec.draft) !== rec.version,
    };
  }

  return {
    catalog: () => ({ ...CATALOG, builtin: BUILTIN, limits: LIMITS, live_props: liveProps() }),
    templates: () => [...templates.values()].map((m) => ({ id: m.id, name: m.name })),
    template: (id) => templates.get(id) || null,
    list: () => [...store.maps.values()].map(summary).sort((a, b) => a.name.localeCompare(b.name)),
    get: (id) => {
      const rec = store.maps.get(id);
      return rec ? { ...summary(rec), draft: rec.draft } : null;
    },
    isPublished: (id) => Boolean(store.maps.get(id) && store.maps.get(id).published),
    published: () => [...store.maps.values()].filter((r) => r.published)
      .map((r) => ({ id: r.id, name: r.published.name, version: r.version })),
    publishedMap: (id) => {
      const rec = store.maps.get(id);
      return rec && rec.published ? { version: rec.version, map: rec.published } : null;
    },

    async save(id, input, who) {
      let draft;
      try {
        draft = cleanMap(input, id);
      } catch (e) {
        if (e instanceof MapError) return { ok: false, message: e.message };
        throw e;
      }
      const missing = missingLiveProp(draft);
      if (missing) return { ok: false, message: missing };
      const old = store.maps.get(id);
      if (!old && store.maps.size >= MAX_MAPS) return { ok: false, message: `There can be at most ${MAX_MAPS} maps.` };
      const rec = { ...(old || { id, created: Date.now(), published: null, version: "" }), draft,
        updated: Date.now(), updatedBy: String(who || "").slice(0, 200) };
      store.maps.set(id, rec);
      store.touchMap(rec);
      if (!await store.flush()) {
        if (old) store.maps.set(id, old);
        else store.maps.delete(id);
        store.touchMap({ id });
        return { ok: false, message: "The map could not be saved. Please try again." };
      }
      log(`maps: ${who} saved draft "${id}"`);
      return { ok: true, map: summary(rec) };
    },

    async publish(id, who, on = true) {
      const old = store.maps.get(id);
      if (!old) return { ok: false, message: "That map doesn't exist." };
      const missing = on ? missingLiveProp(old.draft) : "";
      if (missing) return { ok: false, status: 400, message: missing };
      const rec = on
        ? { ...old, published: old.draft, version: versionOf(old.draft), publishedAt: Date.now() }
        : { ...old, published: null, version: "", publishedAt: 0 };
      store.maps.set(id, rec);
      store.touchMap(rec);
      if (!await store.flush()) {
        store.maps.set(id, old);
        store.touchMap(old);
        return { ok: false, message: "The map could not be saved. Please try again." };
      }
      log(`maps: ${who} ${on ? `published "${id}" (${rec.version})` : `unpublished "${id}"`}`);
      return { ok: true, map: summary(rec) };
    },

    async remove(id, who) {
      const old = store.maps.get(id);
      if (!old) return { ok: false, message: "That map doesn't exist." };
      store.dropMap(id);
      if (!await store.flush()) {
        store.maps.set(id, old);
        store.touchMap(old);
        return { ok: false, message: "The map could not be deleted. Please try again." };
      }
      log(`maps: ${who} deleted "${id}"`);
      return { ok: true };
    },
  };
}

module.exports = { createMaps, cleanMap, versionOf, MapError, ID_PATTERN, BUILTIN, CATALOG, FORMAT };
