"use strict";
// Sprite sheets for the admin sprite editor (website /admin/sprites.html).
//
// A sheet is one PNG picture plus named frame boxes on it, optionally grouped
// into animations. Only admin accounts can read or change sheets (the HTTP
// routes in lobby_server.js check that). Pictures are checked to be real PNGs
// and stay small, because they are kept in the same store as player records.

const MAX_IMAGE_BYTES = 2 * 1024 * 1024;   // decoded PNG
const MAX_IMAGE_SIDE = 4096;
const MAX_FRAMES = 1000;
const MAX_SHEETS = 200;
const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const NAME_PATTERN = /^[A-Za-z0-9 _.-]{1,40}$/;
const ANIM_PATTERN = /^[A-Za-z0-9_-]{0,30}$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function fail(message) {
  return { ok: false, message };
}

// Reads the size from a PNG's IHDR chunk; null if it isn't a PNG.
function pngSize(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 33) return null;
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  if (bytes.toString("latin1", 12, 16) !== "IHDR") return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

// "data:image/png;base64,...." or plain base64 -> checked PNG bytes.
function decodeImage(value) {
  if (typeof value !== "string") return fail("The picture must be a PNG file.");
  const base64 = value.startsWith("data:") ? value.replace(/^data:image\/png;base64,/, "") : value;
  if (base64 === value && value.startsWith("data:")) return fail("The picture must be a PNG file.");
  if (base64.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) {
    return fail("The picture is too big (2 MB at most) or damaged.");
  }
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length > MAX_IMAGE_BYTES) return fail("The picture is too big (2 MB at most).");
  const size = pngSize(bytes);
  if (!size) return fail("The picture must be a PNG file.");
  if (size.width < 1 || size.height < 1 || size.width > MAX_IMAGE_SIDE || size.height > MAX_IMAGE_SIDE) {
    return fail(`The picture must be at most ${MAX_IMAGE_SIDE} × ${MAX_IMAGE_SIDE} pixels.`);
  }
  return { ok: true, bytes, ...size };
}

function cleanFrames(value, width, height) {
  if (!Array.isArray(value)) return fail("Frames must be a list.");
  if (value.length > MAX_FRAMES) return fail(`A sheet can have at most ${MAX_FRAMES} frames.`);
  const names = new Set();
  const frames = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") return fail("A frame is not valid.");
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    if (!NAME_PATTERN.test(name)) {
      return fail(`Frame name "${String(raw.name).slice(0, 40)}" can only use letters, digits, spaces, _ . - (1-40).`);
    }
    if (names.has(name.toLowerCase())) return fail(`Two frames are called "${name}".`);
    names.add(name.toLowerCase());
    const anim = typeof raw.anim === "string" ? raw.anim.trim() : "";
    if (!ANIM_PATTERN.test(anim)) return fail(`Animation name "${anim.slice(0, 30)}" can only use letters, digits, _ and -.`);
    const box = {};
    for (const key of ["x", "y", "w", "h"]) {
      const n = raw[key];
      if (!Number.isInteger(n) || n < 0 || n > MAX_IMAGE_SIDE) return fail(`Frame "${name}" has a bad ${key}.`);
      box[key] = n;
    }
    if (box.w < 1 || box.h < 1) return fail(`Frame "${name}" must be at least 1 × 1.`);
    if (box.x + box.w > width || box.y + box.h > height) return fail(`Frame "${name}" goes past the edge of the picture.`);
    frames.push({ name, anim, ...box });
  }
  return { ok: true, frames };
}

function createSprites({ store, log = () => {} }) {
  function summary(sheet) {
    return {
      id: sheet.id, name: sheet.name, width: sheet.width, height: sheet.height,
      frames: sheet.frames.length, hasImage: Boolean(sheet.image),
      updated: sheet.updated, updatedBy: sheet.updatedBy,
    };
  }

  function list() {
    return [...store.sprites.values()].map(summary).sort((a, b) => a.name.localeCompare(b.name));
  }

  function get(id) {
    const sheet = store.sprites.get(id);
    if (!sheet) return null;
    const { image, ...rest } = sheet;
    return { ...rest, hasImage: Boolean(image) };
  }

  function image(id) {
    const sheet = store.sprites.get(id);
    return sheet && sheet.image ? Buffer.from(sheet.image, "base64") : null;
  }

  // body: { name, frames, fps?, texture_path?, image? (PNG data URL; leave out to keep the old one) }
  async function save(id, body, who) {
    if (!ID_PATTERN.test(String(id))) return fail("Sheet ids use a-z, 0-9, _ and - (start with a letter or digit).");
    const old = store.sprites.get(id);
    if (!old && store.sprites.size >= MAX_SHEETS) return fail(`There can be at most ${MAX_SHEETS} sheets.`);
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!NAME_PATTERN.test(name)) return fail("The sheet name can only use letters, digits, spaces, _ . - (1-40).");
    let picture = old && old.image ? { base64: old.image, width: old.width, height: old.height } : null;
    if (body.image !== undefined && body.image !== null) {
      const decoded = decodeImage(body.image);
      if (!decoded.ok) return decoded;
      picture = { base64: decoded.bytes.toString("base64"), width: decoded.width, height: decoded.height };
    }
    if (!picture) return fail("Choose a PNG picture for this sheet first.");
    const frames = cleanFrames(body.frames, picture.width, picture.height);
    if (!frames.ok) return frames;
    const fps = body.fps === undefined ? (old ? old.fps : 8) : body.fps;
    if (!Number.isInteger(fps) || fps < 1 || fps > 60) return fail("Speed must be 1-60 frames a second.");
    const texturePath = typeof body.texture_path === "string" ? body.texture_path.trim() : (old ? old.texturePath : "");
    if (texturePath && (!/^res:\/\/[A-Za-z0-9 _./-]{1,200}\.png$/.test(texturePath) || texturePath.includes(".."))) {
      return fail("The Godot picture path must look like res://assets/sprites/name.png.");
    }
    const sheet = {
      id, name, width: picture.width, height: picture.height, image: picture.base64,
      frames: frames.frames, fps, texturePath,
      created: old ? old.created : Date.now(), updated: Date.now(), updatedBy: String(who || "").slice(0, 200),
    };
    store.sprites.set(id, sheet);
    store.touchSprite(sheet);
    if (!await store.flush()) {
      if (old) store.sprites.set(id, old);
      else store.sprites.delete(id);
      store.touchSprite({ id });
      return fail("The sheet could not be saved. Please try again.");
    }
    log(`sprites: ${who} saved sheet "${id}" (${sheet.frames.length} frames)`);
    return { ok: true, sheet: get(id) };
  }

  async function remove(id, who) {
    const old = store.sprites.get(id);
    if (!old) return fail("That sheet doesn't exist.");
    store.dropSprite(id);
    if (!await store.flush()) {
      store.sprites.set(id, old);
      store.touchSprite(old);
      return fail("The sheet could not be deleted. Please try again.");
    }
    log(`sprites: ${who} deleted sheet "${id}"`);
    return { ok: true };
  }

  return { list, get, image, save, remove };
}

module.exports = { createSprites, decodeImage, pngSize, ID_PATTERN, MAX_IMAGE_BYTES };
