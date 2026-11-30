import fs from "node:fs";
import https from "node:https";
import { spawn } from "node:child_process";
import { bin, install } from "./lib.js";
import { CLOUDFLARED_VERSION } from "./constants.js";

export async function main(): Promise<number> {
    const args = process.argv.slice(2);

    if (args[0] === "bin") {
        if (!args[1]) {
            console.log(bin);
            return 0;
        }
        if (args[1] === "remove") {
            fs.unlinkSync(bin);
            console.log("Removed cloudflared");
            return 0;
        }
        if (args[1] === "install") {
            const version = args[2] || CLOUDFLARED_VERSION;
            if (version !== "latest") {
                console.log(`Installing cloudflared ${version}`);
                console.log(await install(bin, version));
            } else {
                console.log("Installing latest version of cloudflared");
                await install(bin, version);
            }
            return 0;
        }
        if (args[1] === "list") {
            https.get(
                {
                    hostname: "api.github.com",
                    path: "/repos/cloudflare/cloudflared/releases",
                    headers: {
                        "user-agent": "node-cloudflared",
                    },
                },
                (res) => {
                    let data = "";
                    res.on("data", (chunk) => {
                        data += chunk;
                    });
                    res.on("end", () => {
                        const releases = JSON.parse(data);
                        for (const release of releases) {
                            console.log(
                                `${release.tag_name.padEnd(10)} (${release.published_at}) [${
                                    release.html_url
                                }]`,
                            );
                        }
                    });
                },
            );
            return 0;
        }
        if (args[1] === "help" || args[1] === "--help" || args[1] === "-h") {
            console.log(`cloudflared bin                    : Prints the path to the binary`);
            console.log(`cloudflared bin remove             : Removes the binary`);
            console.log(`cloudflared bin install [version]  : Installs the binary`);
            console.log(`cloudflared bin list               : Lists 30 latest releases`);
            console.log(`cloudflared bin help               : Prints this help message`);
            console.log(`Examples:`);
            console.log(
                `cloudflared bin install            : Installs the latest version of cloudflared`,
            );
            console.log(`cloudflared bin install 2023.4.1   : Installs cloudflared 2023.4.1`);
            console.log(
                `You can find releases at https://github.com/cloudflare/cloudflared/releases`,
            );
            return 0;
        }
    }

    const interval = process.env.CLOUDFLARED_BIN
        ? undefined
        : process.env.CLOUDFLARED_UPDATE_INTERVAL;
    const checkInterval = interval === undefined ? undefined : Number(interval);
    if (checkInterval !== undefined && (!Number.isFinite(checkInterval) || checkInterval <= 0)) {
        throw new Error(
            "CLOUDFLARED_UPDATE_INTERVAL must be a finite, positive number in milliseconds",
        );
    }

    const missing = !fs.existsSync(bin);
    if (missing || checkInterval !== undefined) {
        const installed =
            checkInterval === undefined
                ? await install(bin)
                : await install(bin, { checkInterval });
        if (missing) console.log("Installed cloudflared to " + installed);
    }

    const sub = spawn(bin, args, { stdio: "inherit" });

    const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGQUIT"];
    const handlers = signals.map((signal) => {
        const forward = () => {
            sub.kill(signal);
        };
        process.on(signal, forward);
        return { signal, forward };
    });

    try {
        return await new Promise<number>((resolve, reject) => {
            sub.once("error", reject);
            sub.once("exit", (code) => resolve(code ?? 1));
        });
    } finally {
        for (const { signal, forward } of handlers) process.off(signal, forward);
    }
}
