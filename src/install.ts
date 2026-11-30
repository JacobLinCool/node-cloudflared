import { execFile, execSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import { hostname } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pipeline } from "node:stream";
import { promisify } from "node:util";
import { CLOUDFLARED_VERSION, RELEASE_BASE } from "./constants";
import { UnsupportedError } from "./error";

const exec = promisify(execFile);
const VERSION_TIMEOUT = 5_000;
const LOCK_TIMEOUT = 6_000;
const LOCK_HOST = hostname();

export interface InstallOptions {
    /** Always upgrade binaries older than this version, regardless of the check interval. */
    minimumVersion?: string;
    /** Enable periodic updates to the newest version by specifying the period in milliseconds. */
    checkInterval?: number;
}

const LINUX_URL: Partial<Record<typeof process.arch, string>> = {
    arm64: "cloudflared-linux-arm64",
    arm: "cloudflared-linux-arm",
    x64: "cloudflared-linux-amd64",
    ia32: "cloudflared-linux-386",
};

const MACOS_URL: Partial<Record<typeof process.arch, string>> = {
    arm64: "cloudflared-darwin-arm64.tgz",
    x64: "cloudflared-darwin-amd64.tgz",
};

const WINDOWS_URL: Partial<Record<typeof process.arch, string>> = {
    x64: "cloudflared-windows-amd64.exe",
    ia32: "cloudflared-windows-386.exe",
};

function resolve_base(version: string): string {
    if (version === "latest") {
        return `${RELEASE_BASE}latest/download/`;
    }
    return `${RELEASE_BASE}download/${version}/`;
}

/**
 * Install cloudflared to the given path.
 * Pass a version string (or omit it) to always download.
 * Pass options to install only when missing, below the minimum, or to periodically reinstall an updated version.
 * Optional refresh failures keep the installed binary; required installations throw.
 * @param to The path to the binary to install.
 * @param version A version to download, or options for conditional installation.
 * @returns The path to the installed binary.
 */
export async function install(
    to: string,
    version: string | InstallOptions = CLOUDFLARED_VERSION,
): Promise<string> {
    if (typeof version === "string") {
        return installExact(to, version, platformDownload());
    }

    const { minimumVersion, checkInterval } = version;
    if (checkInterval !== undefined && (!Number.isFinite(checkInterval) || checkInterval <= 0)) {
        throw new Error("checkInterval must be a finite, positive number");
    }
    const pinned = CLOUDFLARED_VERSION !== "latest" ? CLOUDFLARED_VERSION : undefined;
    if (minimumVersion !== undefined) validateVersion(minimumVersion);
    if (pinned) {
        validateVersion(pinned);
        if (minimumVersion && compareVersions(pinned, minimumVersion) < 0) {
            throw new Error("CLOUDFLARED_VERSION is older than minimumVersion");
        }
    }

    const target = path.resolve(to);
    const current = await binaryVersion(target).catch(() => undefined);
    const required =
        !current ||
        (pinned !== undefined && current !== pinned) ||
        (minimumVersion !== undefined && compareVersions(current, minimumVersion) < 0);
    try {
        if (!required && (pinned || checkInterval === undefined)) return to;

        const download = platformDownload();
        const destination = prepareDestination(target, download);
        if (
            !required &&
            checkInterval !== undefined &&
            Date.now() - lastCheckTime(destination) < checkInterval
        )
            return to;
        // Record attempts too, so offline users do not retry a refresh on every invocation.
        fs.writeFileSync(`${destination}.last-check`, "");
        await withDownloadedBinary(destination, pinned || "latest", download, async (candidate) => {
            const downloaded = await binaryVersion(candidate);
            if (
                (pinned && downloaded !== pinned) ||
                (minimumVersion && compareVersions(downloaded, minimumVersion) < 0)
            ) {
                throw new Error(
                    `Downloaded cloudflared ${downloaded} does not meet the requested version`,
                );
            }
            await withInstallLock(destination, candidate, async () => {
                // Another installer can finish while this candidate is downloading.
                const installed = await binaryVersion(destination).catch(() => undefined);
                if (
                    installed &&
                    (pinned
                        ? downloaded === installed
                        : compareVersions(downloaded, installed) <= 0)
                ) {
                    return;
                }
                fs.renameSync(candidate, destination);
            });
        });
    } catch (error) {
        if (required) throw error;
        if (process.env.VERBOSE) console.warn("Could not refresh cloudflared:", error);
    }
    return to;
}

function lastCheckTime(target: string): number {
    try {
        return fs.statSync(`${target}.last-check`).mtimeMs;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return fs.statSync(target).mtimeMs;
    }
}

type PlatformDownload = (file: string, version: string) => Promise<void>;

function platformDownload(): PlatformDownload {
    if (process.platform === "linux") {
        return downloadLinux;
    } else if (process.platform === "darwin") {
        return downloadMacOS;
    } else if (process.platform === "win32") {
        return downloadWindows;
    } else {
        throw new UnsupportedError("Unsupported platform: " + process.platform);
    }
}

function prepareDestination(to: string, download: PlatformDownload): string {
    const directory = path.dirname(to);
    fs.mkdirSync(directory, { recursive: true });
    let destination = path.join(fs.realpathSync(directory), path.basename(to));
    if (download === downloadMacOS) return destination;

    // Linux and Windows historically wrote downloads through a symlink to its target.
    const visited = new Set<string>();
    for (;;) {
        let link: fs.Stats;
        try {
            link = fs.lstatSync(destination);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return destination;
            throw error;
        }
        if (!link.isSymbolicLink()) return destination;
        if (visited.has(destination)) throw new Error(`Symlink loop at ${destination}`);
        visited.add(destination);
        const target = path.resolve(path.dirname(destination), fs.readlinkSync(destination));
        destination = path.join(fs.realpathSync(path.dirname(target)), path.basename(target));
    }
}

async function installExact(
    to: string,
    version: string,
    download: PlatformDownload,
): Promise<string> {
    const destination = prepareDestination(to, download);
    await withDownloadedBinary(destination, version, download, async (candidate) => {
        await withInstallLock(destination, candidate, () => fs.renameSync(candidate, destination));
    });
    return to;
}

async function withDownloadedBinary(
    destination: string,
    version: string,
    download: PlatformDownload,
    useCandidate: (candidate: string) => Promise<void>,
): Promise<void> {
    const directory = fs.mkdtempSync(path.join(path.dirname(destination), ".cloudflared-"));
    const candidate = path.join(
        directory,
        download === downloadWindows ? "cloudflared.exe" : "cloudflared",
    );
    try {
        await download(candidate, version);
        await useCandidate(candidate);
    } finally {
        cleanUp(() => fs.rmSync(directory, { recursive: true, force: true }));
    }
}

async function withInstallLock(
    destination: string,
    candidate: string,
    commit: () => void | Promise<void>,
): Promise<void> {
    const lock = `${destination}.install-lock`;
    const pending = path.join(path.dirname(candidate), "install-lock");
    const owner = `owner-${process.pid}-${randomBytes(16).toString("hex")}`;
    fs.mkdirSync(pending);
    fs.writeFileSync(path.join(pending, owner), LOCK_HOST);

    const deadline = performance.now() + LOCK_TIMEOUT;
    for (;;) {
        try {
            // Publish the directory and its owner together. A nonempty lock cannot be replaced.
            fs.renameSync(pending, lock);
            break;
        } catch (error) {
            const { code } = error as NodeJS.ErrnoException;
            const occupiedOnWindows =
                process.platform === "win32" &&
                (code === "EPERM" || code === "EACCES") &&
                fs.existsSync(lock);
            if (code !== "EEXIST" && code !== "ENOTEMPTY" && !occupiedOnWindows) throw error;
        }
        const recovered = recoverAbandonedLock(lock);
        if (performance.now() >= deadline) {
            throw new Error(
                `Timed out acquiring ${lock}. Remove it only after confirming no installer is running.`,
            );
        }
        if (!recovered) await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
    try {
        await commit();
    } finally {
        cleanUp(() => removeLockOwner(lock, owner));
    }
}

function recoverAbandonedLock(lock: string): boolean {
    let owner: string;
    let pid: number;
    try {
        if (!fs.lstatSync(lock).isDirectory()) return false;
        const entries = fs.readdirSync(lock);
        if (!entries.length) return removeEmptyLock(lock);
        if (entries.length !== 1) return false;
        [owner] = entries;
        const match = /^owner-([1-9]\d*)-[a-f0-9]{32}$/.exec(owner);
        if (!match || !fs.lstatSync(path.join(lock, owner)).isFile()) return false;
        if (fs.readFileSync(path.join(lock, owner), "utf8") !== LOCK_HOST) return false;
        pid = Number(match[1]);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
        throw error;
    }
    try {
        process.kill(pid, 0);
        return false;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false;
    }
    return removeLockOwner(lock, owner);
}

function removeLockOwner(lock: string, owner: string): boolean {
    try {
        // A reaper may only remove the exact owner it inspected, never a successor's marker.
        fs.unlinkSync(path.join(lock, owner));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
    }
    return removeEmptyLock(lock);
}

function removeEmptyLock(lock: string): boolean {
    try {
        fs.rmdirSync(lock);
        return true;
    } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        if (code === "ENOENT") return true;
        if (code === "ENOTEMPTY" || code === "EEXIST") return false;
        throw error;
    }
}

function cleanUp(remove: () => void): void {
    try {
        remove();
    } catch (error) {
        if (process.env.VERBOSE)
            console.warn("Could not clean up cloudflared installation:", error);
    }
}

export async function install_linux(to: string, version = CLOUDFLARED_VERSION): Promise<string> {
    return installExact(to, version, downloadLinux);
}

async function downloadLinux(to: string, version: string): Promise<void> {
    const file = LINUX_URL[process.arch];

    if (file === undefined) {
        throw new UnsupportedError("Unsupported architecture: " + process.arch);
    }

    await download(resolve_base(version) + file, to);
    fs.chmodSync(to, "755");
}

export async function install_macos(to: string, version = CLOUDFLARED_VERSION): Promise<string> {
    return installExact(to, version, downloadMacOS);
}

async function downloadMacOS(to: string, version: string): Promise<void> {
    let arch = process.arch;
    if (version !== "latest" && compareVersions(version, "2024.8.2") < 0) {
        // arm64 is only supported starting from 2024.8.2
        arch = "x64";
    }
    const file = MACOS_URL[arch];

    if (file === undefined) {
        throw new UnsupportedError("Unsupported architecture: " + arch);
    }

    await download(resolve_base(version) + file, `${to}.tgz`);
    if (process.env.VERBOSE) console.log(`Extracting to ${to}`);
    execSync(`tar -xzf ${path.basename(`${to}.tgz`)}`, { cwd: path.dirname(to) });
    fs.unlinkSync(`${to}.tgz`);
}
export async function install_windows(to: string, version = CLOUDFLARED_VERSION): Promise<string> {
    return installExact(to, version, downloadWindows);
}

async function downloadWindows(to: string, version: string): Promise<void> {
    const file = WINDOWS_URL[process.arch];

    if (file === undefined) {
        throw new UnsupportedError("Unsupported architecture: " + process.arch);
    }

    await download(resolve_base(version) + file, to);
}

function download(url: string, to: string, redirect = 0): Promise<string> {
    if (process.env.VERBOSE) {
        console.log(redirect === 0 ? `Downloading ${url} to ${to}` : `Redirecting to ${url}`);
    }

    if (!fs.existsSync(path.dirname(to))) {
        fs.mkdirSync(path.dirname(to), { recursive: true });
    }

    return new Promise<string>((resolve, reject) => {
        const request = https.get(url, (res) => {
            const redirect_code: unknown[] = [301, 302, 303, 307, 308];
            if (redirect_code.includes(res.statusCode) && res.headers.location !== undefined) {
                request.destroy();
                const redirection = res.headers.location;
                resolve(download(redirection, to, redirect + 1));
                return;
            }

            if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
                const file = fs.createWriteStream(to);

                pipeline(res, file, (err) => {
                    if (err) {
                        fs.unlink(to, () => reject(err));
                    } else {
                        resolve(to);
                    }
                });
            } else {
                request.destroy();
                reject(new Error(`HTTP response with status code: ${res.statusCode}`));
            }
        });

        request.on("error", (err) => {
            reject(err);
        });
        request.setTimeout(30_000, () =>
            request.destroy(new Error("cloudflared download timed out")),
        );

        request.end();
    });
}

async function binaryVersion(file: string): Promise<string> {
    const { stdout } = await exec(file, ["--version"], {
        timeout: VERSION_TIMEOUT,
        killSignal: "SIGKILL",
        windowsHide: true,
    });
    const match = /^cloudflared version (\d+\.\d+\.\d+)(?:\s|$)/.exec(stdout);
    if (!match) throw new Error(`Cannot read cloudflared version from ${file}`);
    return match[1];
}

function validateVersion(version: string): void {
    if (!/^\d+\.\d+\.\d+$/.test(version)) {
        throw new Error(`Invalid cloudflared version: ${version}`);
    }
}

function compareVersions(left: string, right: string): number {
    validateVersion(left);
    validateVersion(right);
    const a = left.split(".").map(Number);
    const b = right.split(".").map(Number);
    return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}
