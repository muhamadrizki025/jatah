// Bundles the dashboard into web/dist (static files, deployable to GitHub Pages or any static host).
import { build } from "esbuild";
import { mkdirSync, copyFileSync, existsSync } from "node:fs";
const out = "web/dist";
mkdirSync(`${out}/deployments`, { recursive: true });
mkdirSync(`${out}/evidence`, { recursive: true });
await build({ entryPoints: ["web/app.js"], bundle: true, minify: true, format: "esm", target: "es2022", outfile: `${out}/app.js`, legalComments: "none" });
for (const f of ["index.html", "style.css"]) copyFileSync(`web/${f}`, `${out}/${f}`);
if (existsSync("docs/architecture.svg")) copyFileSync("docs/architecture.svg", `${out}/architecture.svg`);
for (const n of ["aevum", ...(process.env.INCLUDE_FORK ? ["fork"] : [])]) {
  if (existsSync(`deployments/${n}.json`)) copyFileSync(`deployments/${n}.json`, `${out}/deployments/${n}.json`);
}
if (existsSync("evidence/aevum.json")) copyFileSync("evidence/aevum.json", `${out}/evidence/aevum.json`);
console.log("built", out);
