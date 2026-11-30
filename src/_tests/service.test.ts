import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { expect, it, vi } from "vitest";
import { bin, service, use } from "../lib.js";

it.skipIf(process.platform === "win32").each([
    { action: "install", installed: false },
    { action: "uninstall", installed: true },
] as const)(
    "explains how to provision a missing executable on service $action",
    ({ action, installed }) => {
        const original = bin;
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cloudflared-service-test-"));
        const missing = path.join(directory, "cloudflared");
        const exists = vi.spyOn(fs, "existsSync").mockReturnValue(installed);
        try {
            use(missing);
            expect(() => service[action]()).toThrow(
                `cloudflared executable was not found at ${missing}. Install it with install(bin, {}) or configure CLOUDFLARED_BIN.`,
            );
        } finally {
            exists.mockRestore();
            use(original);
            fs.rmSync(directory, { recursive: true });
        }
    },
);

it.skipIf(process.platform === "win32")(
    "keeps the tunnel token out of service launch errors",
    () => {
        const token = "dummy-tunnel-token";
        const original = bin;
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cloudflared-service-test-"));
        const nonExecutable = path.join(directory, "cloudflared");
        const exists = vi.spyOn(fs, "existsSync").mockReturnValue(false);
        try {
            fs.writeFileSync(nonExecutable, "", { mode: 0o600 });
            use(nonExecutable);
            assert.throws(
                () => service.install(token),
                (error: unknown) => {
                    expect(inspect(error, { showHidden: true })).not.toContain(token);
                    expect(error).toHaveProperty(
                        "message",
                        `service install failed: spawnSync ${nonExecutable} EACCES`,
                    );
                    return true;
                },
            );
        } finally {
            exists.mockRestore();
            use(original);
            fs.rmSync(directory, { recursive: true });
        }
    },
);
