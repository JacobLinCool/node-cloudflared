import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { Tunnel } from "../tunnel.js";

vi.mock("node:child_process", () => ({
    spawn: () =>
        Object.assign(new EventEmitter(), {
            stdout: new PassThrough(),
            stderr: new PassThrough(),
        }),
}));

describe("Quick Tunnel URL detection", () => {
    const failure =
        'failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": dial tcp: lookup api.trycloudflare.com: no such host';
    const url = "https://api-example-123.trycloudflare.com";

    it("keeps a one-time listener waiting for the advertised URL after an API error", () => {
        const tunnel = Tunnel.quick("http://localhost:8080");
        const onUrl = vi.fn();
        tunnel.once("url", onUrl);

        tunnel.emit("stderr", failure);
        expect(onUrl).not.toHaveBeenCalled();

        tunnel.emit("stderr", `|  ${url}  |`);
        expect(onUrl).toHaveBeenCalledWith(url);
    });

    it("finds the advertised URL after an API error in the same chunk", () => {
        const tunnel = Tunnel.quick("http://localhost:8080");
        const onUrl = vi.fn();
        tunnel.on("url", onUrl);

        tunnel.emit("stdout", `${failure}\n|  ${url}  |`);
        expect(onUrl).toHaveBeenCalledExactlyOnceWith(url);
    });
});
