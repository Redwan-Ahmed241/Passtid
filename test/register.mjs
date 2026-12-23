// Lets `node --test` load the app's own modules: resolves "@/…" and imports written without an extension.
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const SRC = new URL("../src/", import.meta.url);

registerHooks({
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
