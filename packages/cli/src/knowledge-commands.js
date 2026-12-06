// Node's type-stripping runner does not remap emitted `.js` specifiers to TypeScript source.
// This source-only bridge keeps `node --experimental-strip-types src/cli.ts` runnable;
// package builds emit `dist/knowledge-commands.js` directly from `knowledge-commands.ts`.
export * from "./knowledge-commands.ts";
