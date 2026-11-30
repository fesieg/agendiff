// pidiff as a pi directory extension: /pidiff starts the pidiff review server
// for the current repo (or a path argument) and tells you the URL; /pidiff-stop
// stops it.
//
// This is a thin wrapper: the app it launches is the package this directory sits
// inside (see pidiffBinPath below), so there is no second copy of the server to
// keep in sync. The server runs as a child process, so a crash or hang in the
// review UI cannot take the pi session with it.
//
// Multi-session aware: before spawning, it scans the pidiff port range for a
// server already reviewing the same repo and reuses it instead of starting a
// duplicate. Only servers THIS session spawned are killed automatically on
// shutdown; /pidiff-stop explicitly stops a repo's server even if another
// session owns it. A hard cap (MAX_SERVERS) bounds concurrent servers across
// all sessions.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// import.meta.dirname is native-ESM only; jiti may evaluate this module through a
// CJS/Babel path where it is undefined.
const HERE = import.meta.dirname ?? dirname(fileURLToPath(import.meta.url));

// PIDIFF_BIN is a development convenience, but whatever it points at becomes the
// program pi executes, so it must stay inside the pidiff package (the directory
// two levels up).
export function pidiffBinPath(override = process.env.PIDIFF_BIN, here = HERE): string {
	const root = resolve(here, "..", "..");
	const fallback = join(root, "bin", "pidiff.js");
	if (!override) return fallback;
	const resolved = resolve(override);
	return resolved === fallback || resolved.startsWith(root + sep) ? resolved : fallback;
}

const PIDIFF_BIN = pidiffBinPath();
export const PORTS = Array.from({ length: 10 }, (_, i) => 4711 + i);
const MAX_SERVERS = 9; // hard limit on concurrent pidiff servers

type Owned = { child: ChildProcess; url: string; repo: string };

// Probe candidate ports for running pidiff servers.
function healthChecks(ports: number[] = PORTS) {
	return ports.map(async (port) => {
		const res = await fetch(`http://localhost:${port}/healthz`, {
			signal: AbortSignal.timeout(700),
		});
		if (!res.ok) return null;
		const data = (await res.json()) as { app?: string; repoRoot?: string };
		if (data.app !== "pidiff") return null;
		return { url: `http://localhost:${port}`, repoRoot: data.repoRoot };
	});
}

// Find a running pidiff server whose repoRoot matches.
export async function findServerFor(
	repo: string,
	ports: number[] = PORTS
): Promise<string | null> {
	return findServerOther(repo, null, ports);
}

// Same, but ignoring one server (the one this session just started).
async function findServerOther(
	repo: string,
	ignoreUrl: string | null,
	ports: number[] = PORTS
): Promise<string | null> {
	const results = await Promise.allSettled(healthChecks(ports));
	for (const r of results) {
		if (
			r.status === "fulfilled" &&
			r.value &&
			r.value.repoRoot === repo &&
			r.value.url !== ignoreUrl
		) {
			return r.value.url;
		}
	}
	return null;
}

// How many pidiff servers are up right now, any repo.
async function countServers(ports: number[] = PORTS): Promise<number> {
	const results = await Promise.allSettled(healthChecks(ports));
	return results.filter((r) => r.status === "fulfilled" && r.value).length;
}

// Preferred way to find listeners: lsof (macOS and Linux, and it can see other
// users' sockets when privileged). Minimal Linux images (the node:* CI image,
// for one) ship no lsof, so fall back to reading /proc directly.
function listeningInodes(port: string): Set<string> {
	const wanted = Number(port);
	const inodes = new Set<string>();
	for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
		let content: string;
		try {
			content = readFileSync(table, "utf8");
		} catch {
			continue; // not Linux, or /proc not mounted
		}
		for (const line of content.split("\n").slice(1)) {
			const cols = line.trim().split(/\s+/);
			// st === "0A" is LISTEN; cols[1] is the local address as HEX_IP:HEX_PORT.
			if (cols.length < 10 || cols[3] !== "0A") continue;
			if (parseInt(cols[1].split(":")[1], 16) === wanted) inodes.add(cols[9]);
		}
	}
	return inodes;
}

function pidsHolding(inodes: Set<string>): string[] {
	if (inodes.size === 0) return [];
	const pids = new Set<string>();
	let entries: string[];
	try {
		entries = readdirSync("/proc");
	} catch {
		return [];
	}
	for (const pid of entries) {
		if (!/^\d+$/.test(pid)) continue;
		let fds: string[];
		try {
			fds = readdirSync(`/proc/${pid}/fd`);
		} catch {
			continue; // exited, or not ours to inspect
		}
		for (const fd of fds) {
			try {
				const target = readlinkSync(`/proc/${pid}/fd/${fd}`);
				const match = /^socket:\[(\d+)\]$/.exec(target);
				if (match && inodes.has(match[1])) {
					pids.add(pid);
					break;
				}
			} catch {
				// fd closed between readdir and readlink
			}
		}
	}
	return [...pids];
}

// Kill the process listening on a port. Only listeners count: `lsof -i:<port>`
// also lists every client with an established connection, and a pidiff client
// must not be killed for using the port.
export function killByPort(url: string): boolean {
	const port = new URL(url).port;
	let pids: string[] = [];
	try {
		const out = execFileSync("lsof", ["-t", `-iTCP:${port}`, "-sTCP:LISTEN"], {
			encoding: "utf8",
		})
			.split("\n")
			.filter(Boolean);
		// busybox lsof ignores the flags and dumps every open file instead of a pid
		// list, so only trust output that is entirely numeric pids.
		if (out.length > 0 && out.every((line) => /^\d+$/.test(line.trim()))) {
			pids = out;
		}
	} catch {
		// No lsof (or it failed): fall through to the /proc scan below.
	}
	if (pids.length === 0) {
		// No usable lsof output: derive the listeners from /proc instead.
		pids = pidsHolding(listeningInodes(port));
	}
	let killed = 0;
	for (const pid of pids) {
		try {
			process.kill(Number(pid.trim()), "SIGTERM");
			killed += 1;
		} catch {
			// another user's process, or it exited between lsof and kill
		}
	}
	return killed > 0;
}

export default function (pi: ExtensionAPI) {
	let owned: Owned | null = null;

	function stopOwned(): boolean {
		if (!owned) return false;
		owned.child.removeAllListeners("exit");
		owned.child.kill("SIGTERM");
		owned = null;
		return true;
	}

	pi.registerCommand("pidiff", {
		description: "Launch the pidiff review UI for this repo (optional arg: repo path)",
		handler: async (args, ctx) => {
			if (owned) {
				ctx.ui.notify(`pidiff already running at ${owned.url}`, "info");
				return;
			}
			if (!existsSync(PIDIFF_BIN)) {
				ctx.ui.notify(
					`pidiff entry not found at ${PIDIFF_BIN} — set PIDIFF_BIN to override`,
					"error"
				);
				return;
			}
			const repo = resolve(args?.trim() || process.cwd());

			// Reuse a server another session (or a manual run) already started.
			const existing = await findServerFor(repo);
			if (existing) {
				ctx.ui.notify(
					`pidiff already reviewing this repo at ${existing} (started elsewhere) — reusing it`,
					"info"
				);
				return;
			}

			// Hard limit on concurrent servers across all sessions.
			const running = await countServers();
			if (running >= MAX_SERVERS) {
				ctx.ui.notify(
					`Hard limit reached: ${running} pidiff servers already running (max ${MAX_SERVERS}). Stop one with /pidiff-stop first.`,
					"error"
				);
				return;
			}

			const child = spawn(process.execPath, [PIDIFF_BIN, repo, "--no-open"], {
				stdio: ["ignore", "pipe", "pipe"],
			});
			let announced = false;
			const onData = (buf: Buffer) => {
				const match = String(buf).match(/http:\/\/localhost:\d+/);
				if (match && !announced) {
					announced = true;
					owned = { child, url: match[0], repo };
					ctx.ui.notify(`pidiff review UI: ${match[0]}`, "info");
					// Two sessions can race the same repo before either server is healthy.
					// If a peer won, drop ours rather than leaving a duplicate.
					void findServerOther(repo, match[0]).then((other) => {
						if (!other || owned?.child !== child) return;
						stopOwned();
						ctx.ui.notify(`pidiff already reviewing this repo at ${other} — reusing it`, "info");
					});
				}
			};
			child.stdout?.on("data", onData);
			child.stderr?.on("data", onData);
			child.on("error", (err) => {
				ctx.ui.notify(`pidiff failed to spawn: ${err.message}`, "error");
			});
			child.on("exit", (code) => {
				const wasOurs = owned?.child === child;
				if (wasOurs) owned = null;
				if (announced && code !== 0) {
					ctx.ui.notify(
						`pidiff server exited unexpectedly (code ${code}) — /pidiff to restart`,
						"error"
					);
				} else if (!announced && code !== 0) {
					ctx.ui.notify(`pidiff failed to start (exit ${code})`, "error");
				}
			});
		},
	});

	pi.registerCommand("pidiff-stop", {
		description:
			"Stop the pidiff review server for this repo (kills even one started by another session)",
		handler: async (_args, ctx) => {
			if (owned) {
				stopOwned();
				ctx.ui.notify("pidiff stopped", "info");
				return;
			}
			// Re-resolve immediately before killing. Anything remembered from an
			// earlier /pidiff could be stale: that server may have exited and an
			// unrelated process may now hold the port.
			const repo = resolve(process.cwd());
			const url = await findServerFor(repo);
			if (url && killByPort(url)) {
				ctx.ui.notify(`pidiff stopped (was started by another session)`, "info");
			} else {
				ctx.ui.notify("pidiff is not running for this repo", "info");
			}
		},
	});

	pi.on("session_shutdown", async () => {
		stopOwned(); // borrowed servers outlive this session
	});
}
