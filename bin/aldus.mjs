#!/usr/bin/env node
import { existsSync } from "node:fs";
import * as nodeModule from "node:module";
import process from "node:process";
import { fileURLToPath } from "node:url";

async function loadCli() {
  const distUrl = new URL("../dist/index.js", import.meta.url);
  if (existsSync(fileURLToPath(distUrl))) {
    return import(distUrl.href);
  }

  const srcDirUrl = new URL("../src/", import.meta.url).href;
  const srcUrl = new URL("../src/index.ts", import.meta.url);

  // Zero-dependency Node >= 22.15 hook to resolve TypeScript NodeNext `.js` relative specifiers to `.ts`.
  if (typeof nodeModule.registerHooks === "function") {
    nodeModule.registerHooks({
      resolve(specifier, context, nextResolve) {
        if (
          specifier.startsWith(".") &&
          specifier.endsWith(".js") &&
          context.parentURL?.startsWith(srcDirUrl)
        ) {
          const tsSpecifier = `${specifier.slice(0, -3)}.ts`;
          try {
            return nextResolve(tsSpecifier, context);
          } catch {
            // Fall through to default resolution.
          }
        }
        return nextResolve(specifier, context);
      },
    });
    return import(srcUrl.href);
  }

  // Fallback for Node 20–22.14 when running unbuilt from source with tsx available.
  try {
    const tsx = await import("tsx/esm/api");
    tsx.register();
    return await import(srcUrl.href);
  } catch {
    throw new Error(
      "Could not load @askaldus/cli without its built dist/. Run `pnpm --filter @askaldus/cli build`, or use Node 22.15 or later.",
    );
  }
}

try {
  const mod = await loadCli();
  const exitCode = await mod.runCli(process.argv.slice(2));
  process.exitCode = typeof exitCode === "number" ? exitCode : 0;
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`aldus: ${message}\n`);
  process.exitCode = 1;
}
