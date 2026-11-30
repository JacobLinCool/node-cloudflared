import { ChildProcess, execFileSync } from "node:child_process";
import fs from "node:fs";
import { Tunnel, bin, install, service } from "../lib.js";
import { describe, it, expect, beforeAll } from "vitest";

process.env.VERBOSE = "1";

describe("install", { timeout: 60_000 }, () => {
    it("should install binary", async () => {
        if (fs.existsSync(bin)) {
            fs.unlinkSync(bin);
        }
        expect(fs.existsSync(bin)).toBe(false);

        await install(bin);
        expect(fs.existsSync(bin)).toBe(true);
        expect(execFileSync(bin, ["--version"], { encoding: "utf8" })).toMatch(
            /^cloudflared version \d+\.\d+\.\d+/,
        );
    });
});

describe("tunnel", { timeout: 60_000 }, () => {
    it(
        "should create a tunnel",
        {
            retry: {
                count: 2,
                delay: 10_000 + Math.floor(Math.random() * 5_000),
                condition: /^Quick Tunnel provisioning (failed|timed out)/,
            },
        },
        async () => {
            const tunnel = new Tunnel(["tunnel", "--url", "localhost:8080", "--no-autoupdate"]);
            let advertisedUrl: string | undefined;
            let stderr = "";
            let timer: ReturnType<typeof setTimeout> | undefined;

            tunnel.on("stderr", (data) => {
                stderr = (stderr + data).slice(-4_000);
            });
            const url = new Promise<string>((resolve) => {
                tunnel.once("url", (value) => {
                    advertisedUrl = value;
                    resolve(value);
                });
            });
            const connected = new Promise<void>((resolve) => {
                tunnel.once("connected", () => resolve());
            });
            const failed = new Promise<never>((_, reject) => {
                tunnel.once("error", reject);
                tunnel.process.once("close", (code, signal) => {
                    const upstreamFailure = !advertisedUrl && /\b429\b|invalid uuid/i.test(stderr);
                    const summary = upstreamFailure
                        ? "Quick Tunnel provisioning failed"
                        : "cloudflared exited before the Quick Tunnel connected";
                    reject(new Error(`${summary} (${signal ?? code})\n${stderr}`));
                });
                timer = setTimeout(() => {
                    const phase = advertisedUrl ? "connection" : "provisioning";
                    reject(new Error(`Quick Tunnel ${phase} timed out\n${stderr}`));
                }, 45_000);
            });

            try {
                const [result] = await Promise.race([Promise.all([url, connected]), failed]);
                expect(result).toMatch(/https?:\/\/[^\s]+/);
                expect(tunnel.process).toBeInstanceOf(ChildProcess);
            } finally {
                clearTimeout(timer);
                tunnel.stop();
            }
        },
    );
});

describe("service", { timeout: 60_000 }, () => {
    const TOKEN = process.env.TUNNEL_TOKEN;
    const should_run =
        TOKEN &&
        ["darwin", "linux"].includes(process.platform) &&
        !(process.platform === "linux" && process.getuid?.() !== 0);
    if (should_run) {
        beforeAll(() => {
            if (service.exists()) {
                service.uninstall();
            }
        });
    }

    it("should work", async (ctx) => {
        if (!should_run) {
            ctx.skip();
        }
        expect(service.exists()).toBe(false);
        service.install(TOKEN);

        await new Promise((r) => setTimeout(r, 15_000));

        expect(service.exists()).toBe(true);
        const current = service.current();
        expect(current.tunnelID.length).toBeGreaterThan(0);
        expect(current.connectorID.length).toBeGreaterThan(0);
        expect(current.connections.length).toBeGreaterThan(0);
        expect(current.metrics.length).toBeGreaterThan(0);
        expect(current.config.ingress?.length).toBeGreaterThan(0);

        service.uninstall();
    });
});
