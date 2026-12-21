// Validates recipe-id remapping between two data.bin files (format v7).
// Usage: node export/validate-remap.mjs [--explain] <old data.bin> <new data.bin> [sheet files or folders: *.gtnh / sheets JSON]
//
// For every recipe in the OLD file it checks that its id resolves in the NEW file
// (directly or via the new file's remap table) and classifies the match:
//   same-id     id unchanged (recipe content identical)
//   exact       remapped, same type + same goods + same amounts
//   amounts     remapped, same type + same goods, different amounts
//   same-inputs remapped, same type + same consumed inputs, outputs changed (unique-match fallback)
//   same-outputs remapped, same type + same outputs, inputs changed (unique-match fallback)
//   type-renamed remapped to the same recipe under a renamed recipe type
//   suspicious  remapped, but goods differ in a way none of the matchers allows (should never happen)
//   missing     cannot be resolved (sheets using it will lose the recipe)
// The old file's own remaps (ids from even older versions) are checked the same way.
// Sheets: every recipeId used in the given sheets is resolved against NEW.
// --explain: for sheet references lost in NEW, print the old recipe and the closest NEW recipe of the same type.
// Sheets: every recipeId used in the given sheets is resolved against NEW.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

function load(file) {
    const buf = zlib.gunzipSync(fs.readFileSync(file));
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    const e = new Int32Array(ab), b = new Uint8Array(ab), td = new TextDecoder();
    if (e[0] !== 7) throw new Error(`${file}: data version ${e[0]}, expected 7`);
    const str = (ptr) => { const t = e[ptr]; if (t < 0) return null; const n = e[t]; return td.decode(b.subarray((t + 1) * 4, (t + 1) * 4 + n)); };
    const slice = (ptr) => { const t = e[ptr]; return e.subarray(t + 1, t + 1 + e[t]); };
    const recipes = new Map(); // id -> pos
    for (const r of slice(5)) recipes.set(str(r + 4), r);
    const remaps = new Map(); // fromId -> recipe pos
    for (const m of slice(7)) remaps.set(str(m), e[m + 1]);
    // Recipe layout: [indexBits x4][id][io ref][type ref][gtInfo ref]; RecipeType starts with its name ref.
    const typeName = (r) => str(e[r + 6]);
    return { file, e, str, slice, recipes, remaps, typeName, io: (r) => { const io = slice(r + 5); const g = []; for (let i = 0; i < io.length; i += 5) g.push([io[i], str(io[i + 1] + 4), io[i + 3]]); return g; } };
}

const argv = process.argv.slice(2);
const explain = argv.includes("--explain");
const [oldFile, newFile, ...sheetArgs] = argv.filter(a => a !== "--explain");
if (!oldFile || !newFile) { console.error("usage: node validate-remap.mjs <old data.bin> <new data.bin> [sheets...]"); process.exit(2); }
const O = load(oldFile), N = load(newFile);

const resolve = (id) => N.recipes.get(id) ?? N.remaps.get(id);
const key = (g, withAmt) => g.filter(x => x[0] >= 3 || x[2] > 0).map(x => withAmt ? `${x[0]}|${x[1]}|${x[2]}` : `${x[0]}|${x[1]}`).sort().join(",");

function classify(oldPos, id) {
    if (N.recipes.has(id)) return "same-id";
    const np = N.remaps.get(id);
    if (np === undefined) return "missing";
    const og = O.io(oldPos), ng = N.io(np);
    if (O.typeName(oldPos) !== N.typeName(np))
        return key(og, false) === key(ng, false) ? `type-renamed (${O.typeName(oldPos)} -> ${N.typeName(np)})` : "suspicious";
    if (key(og, true) === key(ng, true)) return "exact";
    if (key(og, false) === key(ng, false)) return "amounts";
    const side = (g, out) => key(g.filter(x => (x[0] >= 3) === out), false);
    if (side(og, false) === side(ng, false) && side(og, false) !== "") return "same-inputs";
    if (side(og, true) === side(ng, true) && side(og, true) !== "") return "same-outputs";
    return "suspicious";
}

const stats = {}, byType = {}, samples = {};
const bump = (k, t, id) => { stats[k] = (stats[k] || 0) + 1; if (k !== "same-id" && k !== "exact") { (byType[k] ??= {})[t] = (byType[k][t] || 0) + 1; (samples[k] ??= []).length < 8 && samples[k].push(`${t} ${id}`); } };
for (const [id, pos] of O.recipes) bump(classify(pos, id), O.typeName(pos), id);

let oldRemapOk = 0, oldRemapLost = 0;
for (const [id] of O.remaps) (resolve(id) !== undefined ? oldRemapOk++ : oldRemapLost++);

console.log(`OLD ${O.recipes.size} recipes, ${O.remaps.size} remaps | NEW ${N.recipes.size} recipes, ${N.remaps.size} remaps`);
console.log("Old recipes ->", stats);
console.log(`Old file's remaps still resolvable: ${oldRemapOk}, lost: ${oldRemapLost}`);
for (const k of Object.keys(byType)) {
    const top = Object.entries(byType[k]).sort((a, b) => b[1] - a[1]).slice(0, 15);
    console.log(`\n${k} by recipe type:`, Object.fromEntries(top));
    console.log(`${k} samples:`, samples[k]);
}

// --explain: show an old recipe that is lost in NEW next to the closest NEW recipe of the same type
let newByType = null;
const fmt = g => g.filter(x => x[0] >= 3 || x[2] > 0).map(x => `${x[0] >= 3 ? "out" : "in"}:${x[1]}x${x[2]}`).join(" ");
function explainMissing(sheet, id) {
    if (!newByType) { newByType = new Map(); for (const [, pos] of N.recipes) { const t = N.typeName(pos); if (!newByType.has(t)) newByType.set(t, []); newByType.get(t).push(pos); } }
    const op = O.recipes.get(id) ?? O.remaps.get(id), t = O.typeName(op), og = O.io(op);
    const oset = new Set(og.filter(x => x[0] >= 3 || x[2] > 0).map(x => `${x[0] >= 3 ? 1 : 0}|${x[1]}`));
    let best = null, bestScore = -1;
    for (const np of newByType.get(t) ?? []) {
        const ng = N.io(np); const nset = new Set(ng.filter(x => x[0] >= 3 || x[2] > 0).map(x => `${x[0] >= 3 ? 1 : 0}|${x[1]}`));
        let inter = 0; for (const k of oset) if (nset.has(k)) inter++;
        const score = inter / (oset.size + nset.size - inter);
        if (score > bestScore) { bestScore = score; best = np; }
    }
    console.log(`\n[${sheet}] ${t} ${id}\n  OLD: ${fmt(og)}`);
    console.log(best ? `  NEW best (jaccard ${bestScore.toFixed(2)}): ${fmt(N.io(best))}` : "  NEW: no recipes of this type");
}

// Sheets
function* sheetObjects(p) {
    const st = fs.statSync(p);
    if (st.isDirectory()) { for (const f of fs.readdirSync(p)) yield* sheetObjects(path.join(p, f)); return; }
    const j = JSON.parse(fs.readFileSync(p, "utf8"));
    if (j && j.rootGroup) yield [path.basename(p), j];
    else for (const [name, page] of Object.entries(j)) if (page && page.rootGroup) yield [name, page];
}
function recipeIds(obj, out = []) {
    if (Array.isArray(obj)) obj.forEach(x => recipeIds(x, out));
    else if (obj && typeof obj === "object") for (const [k, v] of Object.entries(obj)) k === "recipeId" && typeof v === "string" ? out.push(v) : recipeIds(v, out);
    return out;
}
if (sheetArgs.length) {
    let sheets = 0, clean = 0, total = 0, missingTotal = 0, newlyMissing = 0, newlyBrokenSheets = 0;
    const bad = [];
    for (const a of sheetArgs) for (const [name, page] of sheetObjects(a)) {
        const ids = recipeIds(page); sheets++; total += ids.length;
        const missing = ids.filter(id => resolve(id) === undefined);
        const changedOld = ids.filter(id => !O.recipes.has(id) && !O.remaps.has(id)).length; // already broken before this update
        missingTotal += missing.length;
        if (explain) for (const id of missing.filter(id => O.recipes.has(id) || O.remaps.has(id))) explainMissing(name, id);
        const fresh = missing.filter(id => O.recipes.has(id) || O.remaps.has(id)).length; // resolvable in OLD, lost in NEW
        newlyMissing += fresh; if (fresh) newlyBrokenSheets++;
        if (missing.length === 0) clean++; else bad.push(`${name}: ${missing.length}/${ids.length} missing (${changedOld} were already unresolvable in OLD)`);
    }
    console.log(`\nSheets: ${sheets}, fully resolvable in NEW: ${clean}, recipe refs: ${total}, unresolvable refs: ${missingTotal}`);
    console.log(`NEWLY broken by this update: ${newlyMissing} refs in ${newlyBrokenSheets} sheets`);
    bad.slice(0, 40).forEach(x => console.log("  " + x));
}
