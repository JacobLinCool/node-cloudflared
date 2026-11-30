import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

const npm = process.env.npm_execpath;
assert.equal(path.basename(npm ?? ""), "npm-cli.js", "Run this test with npm run test:package");
const download = process.argv.includes("--download");
const fixtureVersion = process.platform === "win32" ? process.version : "cloudflared test fixture";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cloudflared-package-"));
const installed = path.join(directory, "node_modules", "cloudflared");
const env = {
    ...process.env,
    CLOUDFLARED_BIN: "",
    CLOUDFLARED_VERSION: process.env.CLOUDFLARED_VERSION || "2026.7.3",
};
delete env.CLOUDFLARED_UPDATE_INTERVAL;
delete env.VERBOSE;
let installedMode;

function runNode(args, cwd, childEnv = env) {
    return execFileSync(process.execPath, args, {
        cwd,
        env: childEnv,
        encoding: "utf8",
        timeout: 120_000,
    });
}

function assertVersion(output) {
    if (download) {
        const version = /^cloudflared version (\d+\.\d+\.\d+)(?:\s|$)/m.exec(output)?.[1];
        assert.ok(version, output);
        if (env.CLOUDFLARED_VERSION !== "latest") {
            assert.equal(version, env.CLOUDFLARED_VERSION);
        }
    } else {
        assert.equal(output.trim(), fixtureVersion);
    }
}

try {
    runNode([npm, "pack", "--ignore-scripts", "--pack-destination", directory]);
    const tarballs = fs.readdirSync(directory).filter((name) => name.endsWith(".tgz"));
    assert.equal(tarballs.length, 1, "Expected one packed tarball");
    const tarball = path.join(directory, tarballs[0]);
    fs.writeFileSync(path.join(directory, "package.json"), JSON.stringify({ private: true }));
    runNode(
        [npm, "install", "--ignore-scripts", "--offline", "--no-audit", "--no-fund", tarball],
        directory,
    );

    const manifest = JSON.parse(fs.readFileSync(path.join(installed, "package.json"), "utf8"));
    assert.equal(manifest.scripts.postinstall, undefined);
    fs.accessSync(path.join(installed, manifest.types));

    const cli = [npm, "exec", "--offline", "--", "cloudflared"];
    const executable = runNode([...cli, "bin"], directory).trim();
    assert.equal(
        fs.existsSync(executable),
        false,
        "The install should leave the executable absent",
    );
    const runtimeEnv = { ...env };
    if (!download) {
        // Windows needs a native executable. A shell script also works on POSIX.
        const fixture = path.join(
            directory,
            process.platform === "win32" ? "fixture.exe" : "fixture",
        );
        if (process.platform === "win32") {
            fs.copyFileSync(process.execPath, fixture);
        } else {
            fs.writeFileSync(fixture, `#!/bin/sh\nprintf '%s\\n' '${fixtureVersion}'\n`, {
                mode: 0o755,
            });
        }
        runtimeEnv.CLOUDFLARED_BIN = fixture;
        if (process.platform !== "win32") {
            installedMode = fs.statSync(installed).mode & 0o777;
            fs.chmodSync(installed, 0o555);
        }
    }

    assertVersion(runNode([...cli, "--version"], directory, runtimeEnv));
    if (download) {
        fs.accessSync(executable);
        runNode([...cli, "bin", "remove"], directory);
        assert.equal(fs.existsSync(executable), false);
    }

    const libraryOutput = runNode(
        [
            "--input-type=module",
            "--eval",
            `
                import assert from "node:assert/strict";
                import { once } from "node:events";
                import { accessSync } from "node:fs";
                import { bin, install, Tunnel } from "cloudflared";

                ${download ? "await install(bin, {});" : ""}
                accessSync(bin);

                const tunnel = new Tunnel(["--version"]);
                let stdout = "";
                tunnel.on("stdout", (data) => { stdout += data; });
                const [exitCode] = await once(tunnel.process, "close");
                assert.equal(exitCode, 0);
                process.stdout.write(stdout);
            `,
        ],
        directory,
        runtimeEnv,
    );
    assertVersion(libraryOutput);
    assert.equal(fs.existsSync(executable), download);

    process.stdout.write(
        "Packed CLI and library ran the executable with install scripts disabled.\n",
    );
} finally {
    if (installedMode !== undefined) fs.chmodSync(installed, installedMode);
    fs.rmSync(directory, { recursive: true, force: true });
}
