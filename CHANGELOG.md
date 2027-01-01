# Changelog

## Unreleased

### Permission dialogs and raised windows are targets

An agent can read and answer macOS's own requests (Local Network, Accessibility, Screen Recording, Microphone, Location)
and system alerts: observe the dialog with `app` set to its `owner` in `systemPrompts` and its `window_id`, then press
its button. Agents are told to allow only a grant you asked for. A password window can be read and cancelled, and typing into it is refused: the
password stays yours. The command "opencua password set" keeps your Mac password in your login keychain, and an agent can
then have it entered with "enter_saved_password" once you approve that window with Touch ID. Without Touch ID you type it.

Windows an app raises above its normal ones, such as a tool palette or a modal alert, are listed by `list_windows`, can
be observed and clicked, and take a click on a `screen` target. Before, they were left out, so a click there was refused.

macOS 27 can draw an alert as a glass shell on screen with a separate content window reported off screen.
When OpenCUA finds a matching pair, it treats them as one window.

### The agent's cursor goes where it clicks

The drawn cursor now travels to the menu bar, the Dock and system panels before it works them, and leaves afterwards. The
first click of a session waits for the cursor's process to start, up to 0.7 s, instead of landing before the cursor shows.
A move is also no longer dropped when the overlay cannot say where the cursor is.

### Faster actions

The check before each action looks up its one app directly instead of listing every running app, which took about 90 ms
on a busy Mac. The drawn cursor travels in 67 ms instead of 160 ms.

Pressing a button in one app no longer holds up work in the others: a native button keeps its press for about 100 ms, and
that wait now happens beside the server's other work. Listing the windows around each action asks each app only for what
can have changed. On one busy Mac, three clicks in each of four apps at once took about 2 s instead of 5 s or more.

Windows of one app now work side by side too: in `run_script`, handles made with `apple.app(name, { window })` keep their
own observations, so `Promise.all` over them works, and only the moment of input waits its turn. Three clicks in each of
four windows took 2 s instead of 4.2 s. Setting a field no longer waits 150 ms after the write; the wait happens only if
input follows at once.

### Drawing

A drag with `waypoints` and no duration gives each point its own display frame, so it goes through its points: it used to
miss corners by up to 65 points, and long lines came out bowed. An app too busy to keep up can still merge two points. It
also works in a window other windows cover. If the app takes the stroke for a drag and drop, it is cancelled before the
drop, which would land on the window on top. `app.drag` in `run_script` now takes `waypoints` and `mouseButton`; it
dropped them silently before.

### macOS 27 permission lists

`opencua doctor` and `opencua permissions grant` name the Accessibility list as your macOS shows it: Device Control and
Data Access on macOS 27, System & App Protection Override from 27.3, where the guide also explains Choose Apps.

### A look no longer holds a window for ten minutes

A session that only observed a window gives way to another session after 30 idle seconds, or sooner
when `OPENCUA_WINDOW_CLAIM_IDLE_MS` is shorter. A session that sent it input or opened it keeps it
for the full idle limit, as before.

### macOS accessibility verification

`verify_state` and the `expect` checks in `run_steps` and `click_target` now distinguish an
unavailable accessibility value or label (`null`) from a confirmed empty string (`""`).
An empty-string check no longer passes when the app does not expose that attribute.
The `actual` evidence reports `value null` or `label null` in that case.

If a field must be empty, keep the empty-string check and verify the result through another
observable control when the app returns `null`. If you only need to know whether the control
exists, use `exists: true` without a value or label check.
