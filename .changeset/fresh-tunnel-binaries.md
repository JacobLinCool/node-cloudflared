---
"cloudflared": minor
---

Extend `install` with minimum-version enforcement and opt-in periodic updates. Set `CLOUDFLARED_UPDATE_INTERVAL` to check for updates to the package-managed binary when the CLI starts. The CLI continues to run existing binaries directly by default and honors `CLOUDFLARED_BIN` overrides. Failed optional updates keep the working binary.
