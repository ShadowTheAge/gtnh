// Lists multiblock crafters per recipe type from a data.bin and compares them with src/machines.ts entries.
// Usage: npx tsc && node tools/list-machines.mjs [data.bin] [--json out.json]
// Uses the compiled app code from dist/ (repository.js, machines.js).
import fs from "node:fs";
import zlib from "node:zlib";
globalThis.window ??= globalThis;
const { Repository, Item } = await import("../dist/repository.js");
const file = process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : "data/data.bin";
const buf = zlib.gunzipSync(fs.readFileSync(file));
const repo = Repository.load(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
const src = fs.readFileSync(new URL("../src/machines.ts", import.meta.url), "utf8");
const defined = new Set([...src.matchAll(/machines\["([^"]+)"\]\s*=/g)].map(m => m[1]));
const crafters = new Map(); // name -> {id, types:Set, tooltip}
for (let i = 0; i < repo.recipeTypes.length; i++) {
    const type = repo.GetObject(repo.recipeTypes[i], (await import("../dist/repository.js")).RecipeType);
    for (const m of type.multiblocks) {
        if (!crafters.has(m.name)) crafters.set(m.name, { id: m.id, types: new Set(), tooltip: m.tooltip });
        crafters.get(m.name).types.add(type.name);
    }
}
const missing = [...crafters].filter(([n]) => !defined.has(n));
const unused = [...defined].filter(n => !crafters.has(n));
console.log(`Multiblock crafters in data: ${crafters.size}, machines.ts entries: ${defined.size}`);
console.log(`\nMultiblocks WITHOUT a machines.ts entry (${missing.length}) -> calculated as singleblock:`);
for (const [n, c] of missing.sort()) console.log(`  ${n}  [${[...c.types].join(", ")}]`);
console.log(`\nmachines.ts entries with NO matching crafter in data (${unused.length}) -> renamed/removed?:`);
for (const n of unused.sort()) console.log(`  ${n}`);
const jsonIx = process.argv.indexOf("--json");
if (jsonIx > 0) fs.writeFileSync(process.argv[jsonIx + 1], JSON.stringify(Object.fromEntries([...crafters].map(([n, c]) => [n, { id: c.id, types: [...c.types], tooltip: c.tooltip, hasEntry: defined.has(n) }])), null, 1));
