# Desktop control

A user clicks, types, and captures an app on a Mac or Windows desktop. Those commands post input or read the screen.

## Sub-features

- `click` delivers a click to a named app.
- `type` delivers text to a named app.
- `screenshot` captures the screen or a window.

## How to get to it (user POV)

- Run `opencua click`, `opencua type`, or `opencua screenshot` with an app target.

## Driving it with the OpenCUA CLI

Preconditions:

- The host is macOS 15 or later, or Windows, with the helper and permissions doctor reports as ready.
- The user asked for the desktop action.

- **Unverified here.** This Linux host cannot load the native input path. Do not run these commands. Record the path as unverified.

## Gotchas

- `--help` listing `click` is not proof that a click was delivered.
- A test must not post input to the desktop of the machine running the test.
