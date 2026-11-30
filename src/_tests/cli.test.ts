import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../index.js";

const mocks = vi.hoisted(() => ({
    bin: "managed-cloudflared",
    exists: vi.fn(),
    install: vi.fn(),
    spawn: vi.fn(),
}));
vi.mock("node:fs", async (original) => ({
    default: { ...(await original<typeof import("node:fs")>()).default, existsSync: mocks.exists },
}));
vi.mock("node:child_process", async (original) => ({
    ...(await original<typeof import("node:child_process")>()),
    spawn: mocks.spawn,
}));
vi.mock("../lib.js", () => ({
    get bin() {
        return mocks.bin;
    },
    install: mocks.install,
}));

const originalArgv = process.argv;
const customBin = "custom-cloudflared";

function mockChild(event: "exit", code: number | null): void;
function mockChild(event: "error", error: Error): void;
function mockChild(event: "exit" | "error", result: number | null | Error): void {
    mocks.spawn.mockImplementation(() => {
        const child = new EventEmitter();
        queueMicrotask(() => child.emit(event, result));
        return child;
    });
}

beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("CLOUDFLARED_BIN", undefined);
    vi.stubEnv("CLOUDFLARED_UPDATE_INTERVAL", undefined);
    vi.stubEnv("CLOUDFLARED_VERSION", undefined);
    process.argv = ["node", "cloudflared", "tunnel", "run"];
    mocks.bin = "managed-cloudflared";
    mocks.exists.mockReturnValue(true);
    mocks.install.mockImplementation(async (path: string) => path);
    mockChild("exit", 0);
});

afterEach(() => {
    process.argv = originalArgv;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

describe("cloudflared CLI", () => {
    it("launches the existing managed binary directly with an environment pin and no update interval", async () => {
        vi.stubEnv("CLOUDFLARED_VERSION", "2026.7.3");
        mockChild("exit", 23);

        await expect(main()).resolves.toBe(23);

        expect(mocks.install).not.toHaveBeenCalled();
        expect(mocks.spawn).toHaveBeenCalledExactlyOnceWith(mocks.bin, ["tunnel", "run"], {
            stdio: "inherit",
        });
    });

    it("only calls the conditional installer for an opted-in managed binary", async () => {
        vi.stubEnv("CLOUDFLARED_UPDATE_INTERVAL", "1000");

        await expect(main()).resolves.toBe(0);

        expect(mocks.install).toHaveBeenCalledExactlyOnceWith(mocks.bin, { checkInterval: 1000 });
        expect(mocks.install).toHaveBeenCalledBefore(mocks.spawn);
    });

    it("launches an existing custom binary directly even with update settings", async () => {
        mocks.bin = customBin;
        vi.stubEnv("CLOUDFLARED_BIN", customBin);
        vi.stubEnv("CLOUDFLARED_VERSION", "2026.7.3");
        vi.stubEnv("CLOUDFLARED_UPDATE_INTERVAL", "1000");

        await expect(main()).resolves.toBe(0);

        expect(mocks.install).not.toHaveBeenCalled();
        expect(mocks.spawn).toHaveBeenCalledExactlyOnceWith(customBin, ["tunnel", "run"], {
            stdio: "inherit",
        });
    });

    it.each([false, true])(
        "automatically installs a missing binary (custom=%s)",
        async (custom) => {
            const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
            if (custom) {
                mocks.bin = customBin;
                vi.stubEnv("CLOUDFLARED_BIN", customBin);
                vi.stubEnv("CLOUDFLARED_UPDATE_INTERVAL", "1000");
            }
            mocks.exists.mockReturnValue(false);

            await expect(main()).resolves.toBe(0);

            expect(mocks.install).toHaveBeenCalledExactlyOnceWith(mocks.bin);
            expect(mocks.install).toHaveBeenCalledBefore(mocks.spawn);
            expect(log).toHaveBeenCalledWith(`Installed cloudflared to ${mocks.bin}`);
        },
    );

    it("rejects an invalid update interval with a configuration error before launch", async () => {
        vi.stubEnv("CLOUDFLARED_UPDATE_INTERVAL", "-1");

        await expect(main()).rejects.toThrow("CLOUDFLARED_UPDATE_INTERVAL");

        expect(mocks.install).not.toHaveBeenCalled();
        expect(mocks.spawn).not.toHaveBeenCalled();
    });

    it("reports an install failure without launching the binary", async () => {
        mocks.exists.mockReturnValue(false);
        mocks.install.mockRejectedValue(new Error("download failed"));

        await expect(main()).rejects.toThrow("download failed");

        expect(mocks.spawn).not.toHaveBeenCalled();
    });

    it("reports an asynchronous spawn failure", async () => {
        mockChild("error", new Error("spawn failed"));

        await expect(main()).rejects.toThrow("spawn failed");
    });

    it("keeps explicit binary installation separate from periodic updates", async () => {
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        vi.stubEnv("CLOUDFLARED_UPDATE_INTERVAL", "-1");
        process.argv = ["node", "cloudflared", "bin", "install", "2026.7.3"];

        await expect(main()).resolves.toBe(0);

        expect(mocks.install).toHaveBeenCalledExactlyOnceWith(mocks.bin, "2026.7.3");
        expect(mocks.spawn).not.toHaveBeenCalled();
    });
});
