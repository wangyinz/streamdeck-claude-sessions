import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

export const directory = mkdtempSync(join(tmpdir(), "streamdeck-tests-"));
process.on("exit", () => rmSync(directory, { recursive: true, force: true }));
for (const name of ["sessions", "codex", "scanner", "windows", "wsl", "tiles", "approvals", "mcp", "questions"]) {
	const source = readFileSync(new URL(`../src/${name}.ts`, import.meta.url), "utf8");
	const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } });
	writeFileSync(join(directory, `${name}.mjs`), outputText.replace(/from "\.\/(sessions|codex|windows|wsl|approvals|mcp|questions)"/g, 'from "./$1.mjs"'));
}
export const sessions = await import(pathToFileURL(join(directory, "sessions.mjs")));
export const codex = await import(pathToFileURL(join(directory, "codex.mjs")));

export const windows = await import(pathToFileURL(join(directory, "windows.mjs")));
export const tiles = await import(pathToFileURL(join(directory, "tiles.mjs")));
export const questions = await import(pathToFileURL(join(directory, "questions.mjs")));
export const mcp = await import(pathToFileURL(join(directory, "mcp.mjs")));
export const approvals = await import(pathToFileURL(join(directory, "approvals.mjs")));
export const scanner = await import(pathToFileURL(join(directory, "scanner.mjs")));

export const wsl = await import(pathToFileURL(join(directory, "wsl.mjs")));
