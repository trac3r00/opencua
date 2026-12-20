# Changelog

## Unreleased

### macOS accessibility verification

`verify_state` and the `expect` checks in `run_steps` and `click_target` now distinguish an
unavailable accessibility value or label (`null`) from a confirmed empty string (`""`).
An empty-string check no longer passes when the app does not expose that attribute.
The `actual` evidence reports `value null` or `label null` in that case.

If a field must be empty, keep the empty-string check and verify the result through another
observable control when the app returns `null`. If you only need to know whether the control
exists, use `exists: true` without a value or label check.
