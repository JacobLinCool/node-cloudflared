---
"cloudflared": minor
---

Breaking change for consumers relying on `postinstall`. Installing the npm package no longer builds JavaScript or downloads the native executable. The CLI still downloads a missing executable on first use.

Before creating a tunnel or installing a service from the library, call `await install(bin, {})` or provide an executable with `CLOUDFLARED_BIN` or `use(path)`. Provision the executable during setup for offline or read-only runtimes. Run `pnpm build` in a source checkout before using the package.
