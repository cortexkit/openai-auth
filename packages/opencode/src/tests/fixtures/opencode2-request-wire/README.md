# OpenCode 2 request wire fixtures

These are the exact UTF-8 bytes emitted by `rewriteCodexFrame` and
`rewriteCodexHttpRequest` on main at `c3cf21b0b426d1c8a84530b97ecb8c6ba73d1529`,
captured on Linux with Bun 1.3.14. The `.wire` files have no trailing newline.

The inputs, fixed runtime and session IDs are in
`../../opencode2-request-wire.test.ts`. Each transport starts fresh for the
`full` → `chained` and `numbers` → `reordered` sequences. To reproduce the
capture, copy the test into a scratch checkout of that revision and replace
its byte assertion with a write of `actual` to the named `.wire` file. Run it
from `packages/opencode` with the pinned Bun and frozen dependencies. Do not
regenerate these expectations from the implementation under test.
