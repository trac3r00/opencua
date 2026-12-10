# @opencua/sdk

High-level TypeScript SDK for native macOS computer-use automation with OpenCUA.

## Features

- **Lazy native loading:** importing `@opencua/sdk` does not load macOS FFI bindings (`koffi`) until a live `MacOSHostComputer` is requested. Inject a custom `ComputerInterface` for fast, desktop-free tests.
- **Scoped app sessions:** `client.app("Notes")` resolves by name, bundle ID, `.app` filename, partial name, or PID and runs every mutating action inside `withTargetedApp` with observation-currency checks.
- **Indexed observations:** `Observation` builds a lazy `ObservationIndex` (O(1) `byId`/`byRole`/exact-label lookups + packed 24-bit ASCII trigram inverted indices) matching `@opencua/core`'s `matchElements` semantics bit-for-bit.
- **Stop-switch safety:** pass a `StopSwitch` (or custom `StopStatusSource`) so every mutating action throws `SdkError("USER_STOPPED")` while reads keep working.
- **Reactive waits, batches, and parallel lanes:** `session.waitFor()`, `session.run(steps)` with `expect` checks, and `client.parallel(lanes)` backed by `HandsCoordinator` + `withCursorIdentity`.

## Quickstart

```ts
import { createOpenCUA, StopSwitch } from "@opencua/sdk";

const cua = createOpenCUA({
	delivery: "background",
	stopSwitch: new StopSwitch(),
});

try {
	const notes = await cua.app("Notes");
	const obs = await notes.observe();

	const saveBtn = obs.find({ role: "button", label: "Save" });
	if (saveBtn) {
		await notes.click(saveBtn.element.id);
	}

	const batch = await notes.run([
		{ kind: "type", text: "Hello from @opencua/sdk" },
		{ kind: "press", chord: "cmd+s", expect: { absent: { label: "Unsaved" } } },
	]);
} finally {
	await cua.close();
}
```

## Parallel multi-app lanes

```ts
const result = await cua.parallel([
	{
		id: "notes",
		app: "Notes",
		hand: "left",
		cursorLabel: "writer",
		run: async (session) => {
			await session.observe();
			await session.type("Drafting...");
		},
	},
	{
		id: "safari",
		app: "Safari",
		hand: "right",
		cursorLabel: "researcher",
		run: async (session) => {
			const state = await session.observe();
			return state.byRole("link").length;
		},
	},
]);
```

## Testing without touching the desktop

```ts
import { createOpenCUA } from "@opencua/sdk";

const cua = createOpenCUA({ computer: fakeComputer });
const session = await cua.app("Notes");
const obs = await session.observe();
```
