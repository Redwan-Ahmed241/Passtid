// Lets `node --test` load the app's own modules: resolves "@/…" and imports written without an extension.
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const SRC = new URL("../src/", import.meta.url);
const TESTS = new URL("./", import.meta.url);

registerHooks({
  // Node's own TypeScript support differs between versions (26 cannot run parameter properties), so compile here.
  load(url, context, next) {
    if (!url.endsWith(".ts") || !(url.startsWith(SRC.href) || url.startsWith(TESTS.href))) return next(url, context);
    const file = fileURLToPath(url);
    const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
      fileName: file,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
  resolve(specifier, context, next) {
    const base = specifier.startsWith("@/")
      ? new URL(specifier.slice(2), SRC)
      : /^\.\.?\//.test(specifier) && context.parentURL?.startsWith(SRC.href)
        ? new URL(specifier, context.parentURL)
        : null;
    if (base) {
      const file = fileURLToPath(base);
      for (const path of [file, `${file}.ts`, `${file}/index.ts`]) {
        if (/\.ts$/.test(path) && existsSync(path)) return next(pathToFileURL(path).href, context);
      }
    }
    return next(specifier, context);
  },
});
