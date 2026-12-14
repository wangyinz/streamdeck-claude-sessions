import { readFileSync, writeFileSync } from "node:fs";
import { zipSync } from "fflate";

// Explicit allowlist: a linked dev bundle can contain local logs and build artifacts.
const id = "com.salikov.claude-sessions";
const files = [
	"manifest.json", "Claude Sessions.streamDeckProfile", "bin/plugin.js", "bin/package.json",
	"ui/session.html", "ui/inspector.js", "windows/scan.ps1", "windows/FileOwners.cs", "windows/scan-wsl.py",
	"imgs/actions/session/icon.svg", "imgs/actions/session/key.png", "imgs/actions/session/key@2x.png",
	"imgs/plugin/category-icon.svg", "imgs/plugin/icon.png", "imgs/plugin/icon@2x.png",
];
const entries = files.map(name => {
	const path = `${id}.sdPlugin/${name}`;
	return [path, readFileSync(path)];
});
entries.push([`${id}.sdPlugin/LICENSE`, readFileSync("LICENSE")]);
writeFileSync(`${id}.streamDeckPlugin`, zipSync(Object.fromEntries(entries)));
console.log(`Packaged ${id}.streamDeckPlugin`);
