// Node's type-stripping runner does not remap emitted `.js` specifiers to TypeScript source.
// This source-only bridge keeps `node --experimental-strip-types src/cli.ts` runnable;
// package builds emit `dist/windows-host-computer.js` directly from `windows-host-computer.ts`.
export * from "./windows-host-computer.ts";
