// Builds one review file per multiblock crafter: plain-text tooltip from the data, the current src/machines.ts entry,
// and the GT5-Unofficial source file of the controller. Input for the machine-stat review (by a person or an agent).
// Usage: npx tsc && node tools/machine-dossier.mjs <data.bin> <GT5-Unofficial checkout> <out dir> [GregTech.lang]
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";

globalThis.window ??= globalThis;
const { Repository, RecipeType } = await import("../dist/repository.js");
const [dataFile, gtDir, outDir, langFile] = process.argv.slice(2);
if (!dataFile || !gtDir || !outDir) { console.error("usage: node tools/machine-dossier.mjs <data.bin> <GT5-Unofficial dir> <out dir> [GregTech.lang]"); process.exit(2); }

const buf = zlib.gunzipSync(fs.readFileSync(dataFile));
const repo = Repository.load(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));

// machines.ts entries: name -> source text of the statement (handles `machines["a"] = machines["b"] = {...};`)
const machinesSrc = fs.readFileSync(new URL("../src/machines.ts", import.meta.url), "utf8");
const entries = new Map();
{
    // A statement starts at column 0 with `machines[` and continues while lines are indented or close brackets.
    const lines = machinesSrc.split("\n");
    for (let i = 0; i < lines.length; i++) {
        if (!lines[i].startsWith("machines[")) continue;
        let j = i + 1;
        while (j < lines.length && /^[\s})\]]/.test(lines[j]) && lines[j].trim() !== "") j++;
        const text = lines.slice(i, j).join("\n");
        for (const n of lines[i].matchAll(/machines\["([^"]+)"\]\s*=/g)) entries.set(n[1], text);
    }
}

// display name -> lang key from GregTech.lang (the game's runtime names) and en_US.lang in the source
const langKeys = new Map();
for (const f of [langFile, path.join(gtDir, "src/main/resources/assets/gregtech/lang/en_US.lang"), path.join(gtDir, "src/main/resources/assets/miscutils/lang/en_US.lang")]) {
    if (!f || !fs.existsSync(f)) continue;
    for (const line of fs.readFileSync(f, "utf8").split("\n")) {
        const m = line.trim().replace(/^S:/, "").match(/^gt\.blockmachines\.(.+?)\.name=(.+)$/);
        if (m && !langKeys.has(m[2].trim())) langKeys.set(m[2].trim(), m[1]);
    }
}
const grep = (pattern) => { try { return execFileSync("grep", ["-rnF", "--include=*.java", pattern, path.join(gtDir, "src/main/java")], { encoding: "utf8", maxBuffer: 1 << 26 }); } catch { return ""; } };
function findClass(name) {
    for (const needle of [`"${langKeys.get(name) ?? "\u0000"}"`, `"${name}"`]) {
        for (const hit of grep(needle).split("\n").filter(Boolean)) {
            const [file, lineNo] = hit.split(":");
            const lines = fs.readFileSync(file, "utf8").split("\n");
            for (let k = Number(lineNo) - 1; k >= Math.max(0, Number(lineNo) - 6); k--) {
                const m = lines[k].match(/new\s+([A-Z]\w+)\s*\(/);
                if (m) {
                    const cls = execFileSync("find", [path.join(gtDir, "src/main/java"), "-name", `${m[1]}.java`], { encoding: "utf8" }).trim().split("\n")[0];
                    if (cls) return cls;
                }
            }
        }
    }
    return null;
}

const plain = (html) => (html ?? []).join("\n").replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const crafters = new Map();
for (let i = 0; i < repo.recipeTypes.length; i++) {
    const type = repo.GetObject(repo.recipeTypes[i], RecipeType);
    for (const m of type.multiblocks) {
        if (!crafters.has(m.name)) crafters.set(m.name, { item: m, types: new Set() });
        crafters.get(m.name).types.add(type.name);
    }
}

fs.mkdirSync(outDir, { recursive: true });
const index = [];
for (const [name, c] of [...crafters].sort()) {
    const tooltip = plain(Array.isArray(c.item.tooltip) ? c.item.tooltip : [c.item.tooltip]);
    const cls = findClass(name);
    const entry = entries.get(name) ?? null;
    const file = name.replace(/[^A-Za-z0-9._-]+/g, "_") + ".md";
    let md = `# ${name}\n\nItem: \`${c.item.id}\`\nRecipe types: ${[...c.types].join(", ")}\n\n## Tooltip (in-game, 2.9.3)\n\n\`\`\`\n${tooltip}\n\`\`\`\n\n`;
    md += `## machines.ts entry\n\n${entry ? "```ts\n" + entry + "\n```" : "_none (calculated as a single block)_"}\n\n`;
    md += `## GT source\n\n${cls ? "`" + path.relative(gtDir, cls) + "`" : "_not found_"}\n`;
    fs.writeFileSync(path.join(outDir, file), md);
    index.push({ name, file, hasEntry: !!entry, source: cls ? path.relative(gtDir, cls) : null, types: [...c.types] });
}
fs.writeFileSync(path.join(outDir, "index.json"), JSON.stringify(index, null, 1));
console.log(`${index.length} dossiers, ${index.filter(x => x.hasEntry).length} with machines.ts entry, ${index.filter(x => x.source).length} with GT source found`);
