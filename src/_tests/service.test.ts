import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
