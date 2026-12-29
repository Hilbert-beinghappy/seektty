#!/usr/bin/env node
import { d as launcherCopy, f as launcherPrefersEnglish, i as PACKAGE_VERSION, n as HOST_DESCRIBE_VERSION_PLACEHOLDER, o as compareDshVersion, p as versionMessage, r as PACKAGE_NAME, s as defaultPluginSpec, t as DSH_COMPATIBILITY, u as isVersionRequest } from "./dsh-compat-Bvbsc7Vq.js";
import { n as measureStartupSync } from "./startup-trace-C68Md19H.js";
import { a as hostBootEnv, c as pnpmCommand, i as dshPluginCommand, l as withPnpmGvsCompatibility, r as dshPluginArgs } from "./pnpm-compat-DvveNCfr.js";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import crossSpawn from "cross-spawn";

const DSH_DIST_TAGS_URL = "https://registry.npmjs.org/-/package/@deepseek-ai/dsh/dist-tags";
const SEEKTTY_DIST_TAGS_URL = "https://registry.npmjs.org/-/package/seektty/dist-tags";
const DEFAULT_SCAN_TIMEOUT_MS = 3e3;
/** Peer-aligned auto-install floor; a floor above the legacy ceiling permits only the tested pin. */
const AUTO_PERMITTED_DSH_MINIMUM = DSH_COMPATIBILITY.minimum;
/** Peer-aligned auto-install ceiling for the legacy Host line. */
const AUTO_PERMITTED_DSH_LEGACY_MAXIMUM = "0.1.0-rc.8";
/** Exact extra Host pin that auto-update may install. */
const AUTO_PERMITTED_DSH_EXACT = DSH_COMPATIBILITY.tested;
async function fetchJson(fetchImpl, url, timeoutMs) {
	const response = await fetchImpl(url, {
		signal: AbortSignal.timeout(timeoutMs),
		headers: {
			accept: "application/json",
			"user-agent": "seektty-version-scan"
		}
	});
	if (!response.ok) return void 0;
	return await response.json();
}
function cleanVersion(value) {
	if (typeof value !== "string") return void 0;
	const trimmed = value.trim();
	return trimmed === "" ? void 0 : trimmed;
}
/**
* Query the npm `latest` dist-tags for dsh and SeekTTY.
* Each source fails independently and silently; the result never rejects.
* @param fetchImpl - injectable fetch used by tests.
* @param timeoutMs - per-request abort timeout.
*/
async function scanLatestVersions(fetchImpl = fetch, timeoutMs = DEFAULT_SCAN_TIMEOUT_MS) {
	const [dshDistTags, seekttyDistTags] = await Promise.all([fetchJson(fetchImpl, DSH_DIST_TAGS_URL, timeoutMs).catch(() => void 0), fetchJson(fetchImpl, SEEKTTY_DIST_TAGS_URL, timeoutMs).catch(() => void 0)]);
	const dshTags = dshDistTags;
	const seekttyTags = seekttyDistTags;
	return {
		dshLatest: cleanVersion(dshTags?.latest),
		seekttyLatest: cleanVersion(seekttyTags?.latest)
	};
}
const DSH_CLI_VERSION_LINE = /^(?:dsh\s+)?v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?)$/u;
/**
* Parse the official `dsh --version` text. Only accepts a whole line that is
* the version itself (optional `dsh` / `v` prefix). Banner text, paths, the
* host.describe placeholder `0.0.1`, and conflicting versions are rejected
* so the updater treats the Host as unknown instead of guessing. Does not
* read Profile files.
* @param output - combined stdout/stderr from `dsh --version`.
*/
function parseDshCliVersion(output) {
	const found = /* @__PURE__ */ new Set();
	for (const raw of output.split(/\r?\n/u)) {
		const line = raw.trim();
		if (line === "") continue;
		const version = DSH_CLI_VERSION_LINE.exec(line)?.[1];
		if (version === void 0 || version === HOST_DESCRIBE_VERSION_PLACEHOLDER) continue;
		found.add(version);
	}
	if (found.size !== 1) return void 0;
	return found.values().next().value;
}
/**
* True when auto-update may install this exact Host version.
* Matches the optional peer contract: the declared legacy floor through
* rc.8, or the exact current tested pin. Versions in between are excluded.
* @param version - candidate from npm `latest`.
*/
function isAutoPermittedDshVersion(version) {
	if (compareDshVersion(version, AUTO_PERMITTED_DSH_EXACT) === 0) return true;
	const vsMin = compareDshVersion(version, AUTO_PERMITTED_DSH_MINIMUM);
	const vsLegacyMax = compareDshVersion(version, AUTO_PERMITTED_DSH_LEGACY_MAXIMUM);
	return vsMin !== void 0 && vsLegacyMax !== void 0 && vsMin >= 0 && vsLegacyMax <= 0;
}
function seekttyIsNewer(scan, facts) {
	if (scan.seekttyLatest === void 0) return false;
	const order = compareDshVersion(scan.seekttyLatest, facts.seekttyVersion);
	return order !== void 0 && order > 0;
}
function dshIsInstallable(scan, facts) {
	if (facts.dshPinned || scan.dshLatest === void 0 || facts.dshInstalled === void 0) return false;
	if (!isAutoPermittedDshVersion(scan.dshLatest)) return false;
	const order = compareDshVersion(scan.dshLatest, facts.dshInstalled);
	return order !== void 0 && order > 0;
}
function dshIsOutsideAutoRange(scan) {
	return scan.dshLatest !== void 0 && !isAutoPermittedDshVersion(scan.dshLatest);
}
/**
* Keep at most one spec, preferring SeekTTY. Used by both `--update` and auto.
*/
function exclusiveUpdatePlan(plan) {
	if (plan.seekttySpec !== void 0) return {
		dshSpec: void 0,
		seekttySpec: plan.seekttySpec
	};
	return {
		dshSpec: plan.dshSpec,
		seekttySpec: void 0
	};
}
/**
* Decide what one launch/update round should install.
* npm `latest` is discovery only. SeekTTY self-update wins the round and
* excludes dsh. Otherwise dsh installs only when `latest` is in the
* peer-aligned auto range and newer than the actually installed Host.
*/
function updatePlan(scan, facts) {
	if (!facts.seekttyPinned && scan.seekttyLatest !== void 0 && seekttyIsNewer(scan, facts)) return exclusiveUpdatePlan({
		dshSpec: void 0,
		seekttySpec: `seektty@${scan.seekttyLatest}`
	});
	return exclusiveUpdatePlan({
		dshSpec: dshIsInstallable(scan, facts) ? `@deepseek-ai/dsh@${scan.dshLatest}` : void 0,
		seekttySpec: void 0
	});
}
/**
* Human advice lines for the passive post-session check. Empty when both
* sides are current or the scan learned nothing. Future/gap Host versions
* are mentioned but never presented as installable.
* @param english - POSIX-derived language choice.
*/
function updateAdvice(scan, facts, english) {
	const lines = [];
	const installable = updatePlan(scan, facts);
	if (dshIsOutsideAutoRange(scan)) lines.push(launcherCopy(`dsh ${scan.dshLatest} 超出 SeekTTY 当前许可范围，不会安装。`, `dsh ${scan.dshLatest} is outside SeekTTY's permitted range and will not be installed.`, english));
	else if (scan.dshLatest !== void 0 && isAutoPermittedDshVersion(scan.dshLatest) && !facts.dshPinned && facts.dshInstalled === void 0) lines.push(launcherCopy("无法读取已安装的 dsh 版本，本轮不会更新 dsh。", "Could not read the installed dsh version; dsh will not be updated this round.", english));
	else if (installable.dshSpec !== void 0) lines.push(launcherCopy(`dsh 有可安装版本 ${scan.dshLatest}（当前已装 ${facts.dshInstalled}）。`, `An installable dsh ${scan.dshLatest} is available (installed ${facts.dshInstalled}).`, english));
	if (!facts.seekttyPinned && seekttyIsNewer(scan, facts)) lines.push(launcherCopy(`SeekTTY 有新版本 ${scan.seekttyLatest}（当前 ${facts.seekttyVersion}）。`, `A newer SeekTTY ${scan.seekttyLatest} is available (running ${facts.seekttyVersion}).`, english));
	if (installable.dshSpec !== void 0 || installable.seekttySpec !== void 0) lines.push(launcherCopy("运行 deepseek --update 即可更新本轮许可的那一个组件。", "Run deepseek --update to install this round's permitted component.", english));
	return lines;
}

const LEGACY_PACKAGE_NAME = "deepseek-tui";
const DEFAULT_SPEC = defaultPluginSpec(PACKAGE_VERSION);
const DSH_INSTALL_SPEC = `@deepseek-ai/dsh@${DSH_COMPATIBILITY.tested}`;
function resolveProfileDir(name, environment = process.env) {
	if (name === "" || name === "." || name === ".." || name === "node_modules" || name.includes("/") || name.includes("\\")) throw new Error(`dsh: invalid profile name ${JSON.stringify(name)}`);
	const configured = (Object.hasOwn(environment, "DSH_HOME") ? environment.DSH_HOME : process.env.DSH_HOME)?.trim();
	const rawHome = configured === void 0 || configured === "" ? join(homedir(), ".dsh") : configured;
	return join(resolve(rawHome === "~" ? homedir() : rawHome.startsWith("~/") || rawHome.startsWith("~\\") ? join(homedir(), rawHome.slice(2)) : rawHome), "profiles", name);
}
/** True when the launcher should run the update flow instead of booting. */
function isUpdateRequest(args) {
	return args.includes("--update");
}
function isDshCheck(args) {
	const index = args.indexOf("--check-dsh");
	const separator = args.indexOf("--");
	return index !== -1 && (separator === -1 || index < separator);
}
/**
* Resolve the update policy. Default is auto. `SEEKTTY_UPDATE` wins over the
* legacy `SEEKTTY_UPDATE_CHECK=0` off switch.
*/
function updateMode(environment = process.env) {
	const explicit = environment.SEEKTTY_UPDATE?.trim().toLowerCase();
	if (explicit !== void 0 && explicit !== "") {
		if (explicit === "0" || explicit === "off" || explicit === "false" || explicit === "manual") return "off";
		if (explicit === "check" || explicit === "notice") return "check";
		return "auto";
	}
	return environment.SEEKTTY_UPDATE_CHECK?.trim() === "0" ? "off" : "auto";
}
/** True when a plugin spec is a local path, file URL, or link, not a release. */
function isLocalPluginSpec(spec) {
	if (spec === void 0) return false;
	const value = spec.trim();
	if (value === "") return false;
	if (/^(?:file:|link:)/iu.test(value)) return true;
	if (/^(?:git\+|github:|gitlab:|bitbucket:|https?:|npm:)/iu.test(value)) return false;
	return value.startsWith(".") || value.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(value);
}
function installedFacts(environment, profile = "tui") {
	const override = environment.SEEKTTY_SPEC?.trim() || environment.DEEPSEEK_TUI_SPEC?.trim() || "";
	const installedSpec = profileManifest(profile, environment)?.dependencies?.[PACKAGE_NAME];
	const dshPinned = (environment.DSH_BIN?.trim() ?? "") !== "";
	return {
		dshTested: DSH_COMPATIBILITY.tested,
		dshInstalled: dshPinned ? void 0 : internals.readInstalledDshVersion("dsh", environment),
		seekttyVersion: PACKAGE_VERSION,
		dshPinned,
		seekttyPinned: override !== "" || isLocalPluginSpec(installedSpec)
	};
}
function launcherArgs(args, environment = process.env) {
	let profile = "tui";
	const inner = [];
	for (let index = 0; index < args.length; index += 1) {
		const argument = args[index];
		if (argument === "--profile") {
			const value = args[index + 1];
			if (value === void 0 || value.trim() === "") throw new Error(launcherCopy("--profile 需要一个 Profile 名称", "--profile requires a Profile name", launcherPrefersEnglish(environment)));
			profile = value;
			index += 1;
			continue;
		}
		if (argument?.startsWith("--profile=") === true) {
			const value = argument.slice(10);
			if (value === "") throw new Error(launcherCopy("--profile 需要一个 Profile 名称", "--profile requires a Profile name", launcherPrefersEnglish(environment)));
			profile = value;
			continue;
		}
		if (argument !== void 0) inner.push(argument);
	}
	return {
		profile,
		inner
	};
}
function profileManifest(profile, environment = process.env) {
	const manifestPath = join(resolveProfileDir(profile, environment), "package.json");
	if (!existsSync(manifestPath)) return void 0;
	const raw = readFileSync(manifestPath, "utf8");
	try {
		return JSON.parse(raw);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		const english = launcherPrefersEnglish(environment);
		throw new Error([launcherCopy(`无法解析 Profile manifest ${manifestPath}：${detail}`, `Cannot parse Profile manifest ${manifestPath}: ${detail}`, english), launcherCopy("删除该文件后 deepseek 会重新初始化 Profile。", "Delete that file and deepseek will re-initialize the Profile.", english)].join("\n"));
	}
}
function hasDependency(manifest, name) {
	return manifest?.dependencies?.[name] !== void 0;
}
function installed(profile) {
	return hasDependency(profileManifest(profile), PACKAGE_NAME);
}
/** Spawn options that resolve PATHEXT shims on Windows and hide extra consoles. */
const DSH_SPAWN_OPTIONS = {
	stdio: "inherit",
	windowsHide: true
};
/**
* Env for `dsh --version`. Keep a normal subprocess environment so wrappers
* that need HOME or NODE_OPTIONS still work. SeekTTY omits the caller's
* explicit DSH_HOME. Only the explicit --check-dsh command probes DSH_BIN.
*/
function dshVersionProbeEnv(environment) {
	const env = {
		...process.env,
		...environment
	};
	delete env.DSH_HOME;
	return env;
}
/** Replaceable spawn seam used by launcher tests. */
const internals = {
	spawnSync: (command, args, options) => crossSpawn.sync(command, [...args], options),
	readInstalledDshVersion: (command, environment) => {
		try {
			const result = crossSpawn.sync(command, ["--version"], {
				encoding: "utf8",
				windowsHide: true,
				timeout: DEFAULT_SCAN_TIMEOUT_MS,
				env: dshVersionProbeEnv(environment)
			});
			if (result.error != null || result.status !== 0 || result.signal != null) return void 0;
			return parseDshCliVersion(`${result.stdout ?? ""}\n${result.stderr ?? ""}`);
		} catch {
			return;
		}
	}
};
function missingDshMessage(command, english) {
	const installCommand = pnpmCommand([
		"add",
		"--global",
		DSH_INSTALL_SPEC
	]);
	return [
		launcherCopy(`${command} 未安装或不在 PATH 中。`, `${command} is not installed or not on PATH.`, english),
		launcherCopy(`请先安装 DeepSeek Harness：${installCommand}`, `Install DeepSeek Harness: ${installCommand}`, english),
		launcherCopy("或设置 DSH_BIN 指向 dsh 可执行文件后重试。", "Or set DSH_BIN to the dsh executable and retry.", english)
	].join("\n");
}
function classifySpawnError(command, error, english) {
	if (error.code === "ENOENT") return new Error(missingDshMessage(command, english));
	return error;
}
function run(command, args) {
	const options = args[0] === "--profile" ? {
		...DSH_SPAWN_OPTIONS,
		env: hostBootEnv(process.env)
	} : DSH_SPAWN_OPTIONS;
	const result = internals.spawnSync(command, [...args], options);
	const english = launcherPrefersEnglish(process.env);
	if (result.error != null) throw classifySpawnError(command, result.error, english);
	if (result.signal === "SIGINT" || result.signal === "SIGTERM") return 130;
	if (result.signal !== null) throw new Error(launcherCopy(`${command} 被信号 ${result.signal} 终止`, `${command} was terminated by signal ${result.signal}`, english));
	return result.status ?? 1;
}
function checkDsh(args, environment, write, writeError) {
	const english = launcherPrefersEnglish(environment);
	if (args.length !== 1) {
		writeError(launcherCopy("请单独运行 deepseek --check-dsh\n", "Run deepseek --check-dsh on its own.\n", english));
		return 2;
	}
	const expected = DSH_COMPATIBILITY.tested;
	const spec = `${PACKAGE_NAME}@${PACKAGE_VERSION}`;
	const actual = internals.readInstalledDshVersion(environment.DSH_BIN?.trim() || "dsh", environment);
	if (actual === void 0) {
		writeError(launcherCopy(`无法从 dsh --version 识别版本。请检查 PATH 或 DSH_BIN。${spec} 的安装依赖要求 dsh ${expected}。\n`, `Cannot determine the version from dsh --version. Check PATH or DSH_BIN. ${spec} pins dsh peers to ${expected}.\n`, english));
		return 2;
	}
	if (actual !== expected) {
		writeError(launcherCopy(`当前 dsh ${actual} 与 ${spec} 的安装依赖不匹配。请用 DSH_BIN 指向单独安装的 dsh ${expected}。\n`, `dsh ${actual} does not match the peers of ${spec}. Point DSH_BIN to a separate dsh ${expected} installation.\n`, english));
		return 1;
	}
	write(launcherCopy(`dsh ${actual} 与 ${spec} 的安装依赖版本一致。未检查 Profile。\n`, `dsh ${actual} matches the peer versions of ${spec}. Profile not checked.\n`, english));
	return 0;
}
function launch(args, environment = process.env, execute = run, write = (chunk) => {
	process.stdout.write(chunk);
}, writeError = (chunk) => {
	process.stderr.write(chunk);
}) {
	if (isDshCheck(args)) return checkDsh(args, environment, write, writeError);
	if (isVersionRequest(args)) {
		const english = launcherPrefersEnglish(environment);
		write(versionMessage({
			name: PACKAGE_NAME,
			version: PACKAGE_VERSION,
			compatibility: DSH_COMPATIBILITY
		}, english) + launcherCopy(`以上为最低运行版本。安装依赖锁定 dsh ${DSH_COMPATIBILITY.tested}。可运行 deepseek --check-dsh 核对版本。\n`, `The minimum above applies at runtime. Installation pins dsh peers to ${DSH_COMPATIBILITY.tested}. Run deepseek --check-dsh to compare.\n`, english));
		return 0;
	}
	const { profile, inner } = launcherArgs(args, environment);
	const dsh = environment.DSH_BIN?.trim() || "dsh";
	const stderr = writeError;
	let manifest = measureStartupSync("launcher-manifest", () => profileManifest(profile, environment), environment, stderr);
	if (hasDependency(manifest, LEGACY_PACKAGE_NAME)) {
		const status = execute(dsh, dshPluginArgs(profile, ["remove", LEGACY_PACKAGE_NAME]));
		if (status !== 0) return status;
		manifest = measureStartupSync("launcher-manifest", () => profileManifest(profile, environment), environment, stderr);
	}
	if (!hasDependency(manifest, PACKAGE_NAME)) {
		const spec = environment.SEEKTTY_SPEC?.trim() || environment.DEEPSEEK_TUI_SPEC?.trim() || DEFAULT_SPEC;
		const status = measureStartupSync("plugin-add", () => execute(dsh, dshPluginArgs(profile, ["add", spec])), environment, stderr);
		if (status !== 0) return status;
	}
	return execute(dsh, [
		"--profile",
		profile,
		...inner
	]);
}
async function applyUpdatePlan(plan, profile, facts, english, environment, execute, write, options) {
	const exclusive = exclusiveUpdatePlan(plan);
	if (options.announcePinnedDsh && facts.dshPinned) write(launcherCopy("DSH_BIN 已固定 dsh 可执行文件，跳过 dsh 更新。\n", "DSH_BIN pins the dsh executable; skipping the dsh update.\n", english));
	if (exclusive.dshSpec !== void 0) {
		const command = pnpmCommand([
			"add",
			"--global",
			exclusive.dshSpec
		]);
		write(launcherCopy(`更新 dsh：${command}\n`, `Updating dsh: ${command}\n`, english));
		let status;
		try {
			status = execute("pnpm", withPnpmGvsCompatibility([
				"add",
				"--global",
				exclusive.dshSpec
			]));
		} catch {
			write(launcherCopy(`pnpm 不可用。请手动运行：${command}\n`, `pnpm is unavailable. Run manually: ${command}\n`, english));
			return 1;
		}
		if (status !== 0) return status;
	}
	if (exclusive.seekttySpec !== void 0) {
		const dsh = environment.DSH_BIN?.trim() || "dsh";
		const command = dshPluginCommand(profile, ["add", exclusive.seekttySpec]);
		write(launcherCopy(`更新 SeekTTY：${command}\n`, `Updating SeekTTY: ${command}\n`, english));
		const status = execute(dsh, dshPluginArgs(profile, ["add", exclusive.seekttySpec]));
		if (status !== 0) return status;
	} else if (options.announceCurrentSeektty) write(facts.seekttyPinned ? launcherCopy("SeekTTY 已由本地路径、link 或 SEEKTTY_SPEC 固定，跳过 SeekTTY 更新。\n", "SeekTTY is pinned by a local path, link, or SEEKTTY_SPEC; skipping the SeekTTY update.\n", english) : launcherCopy(`SeekTTY 已是最新版本（${PACKAGE_VERSION}）。\n`, `SeekTTY is already the latest version (${PACKAGE_VERSION}).\n`, english));
	return 0;
}
/**
* `deepseek --update`: same permit gate as auto. At most one component.
* Future/gap Hosts are printed and never installed.
*/
async function runUpdate(args, environment = process.env, execute = run, write = (chunk) => {
	process.stdout.write(chunk);
}, scan = scanLatestVersions) {
	const english = launcherPrefersEnglish(environment);
	const { profile } = launcherArgs(args.filter((argument) => argument !== "--update"), environment);
	write(launcherCopy("正在检查 dsh 与 SeekTTY 的最新版本…\n", "Checking the latest dsh and SeekTTY versions…\n", english));
	const facts = installedFacts(environment, profile);
	const result = await scan();
	if (result.dshLatest === void 0 && result.seekttyLatest === void 0) {
		write(launcherCopy("无法访问 npm Registry，请检查网络后重试。\n", "Could not reach the npm Registry. Check the network and retry.\n", english));
		return 1;
	}
	const plan = updatePlan(result, facts);
	if (plan.dshSpec === void 0 && plan.seekttySpec === void 0) {
		const lines = updateAdvice(result, facts, english);
		if (lines.length > 0) write(`${lines.join("\n")}\n`);
	}
	return applyUpdatePlan(plan, profile, facts, english, environment, execute, write, {
		announcePinnedDsh: true,
		announceCurrentSeektty: true
	});
}
/**
* Default launch policy: fetch the npm `latest` dist-tags for official dsh and
* SeekTTY, then apply them. Offline and install failures never block boot.
*/
async function maybeAutoUpdate(args, environment = process.env, execute = run, write = (chunk) => {
	process.stderr.write(chunk);
}, scan = scanLatestVersions) {
	if (updateMode(environment) !== "auto") return;
	if (isDshCheck(args) || isVersionRequest(args) || isUpdateRequest(args)) return;
	try {
		const english = launcherPrefersEnglish(environment);
		const { profile } = launcherArgs(args, environment);
		const facts = installedFacts(environment, profile);
		const plan = updatePlan(await scan(), facts);
		if (plan.dshSpec === void 0 && plan.seekttySpec === void 0) return;
		await applyUpdatePlan(plan, profile, facts, english, environment, execute, write, {
			announcePinnedDsh: false,
			announceCurrentSeektty: false
		});
	} catch {}
}
/**
* Passive post-session check used by `SEEKTTY_UPDATE=check`.
* Network failures are silent.
*/
async function postSessionUpdateNotice(environment = process.env, write = (chunk) => {
	process.stderr.write(chunk);
}, scan = scanLatestVersions) {
	if (updateMode(environment) !== "check") return;
	try {
		const lines = updateAdvice(await scan(), installedFacts(environment), launcherPrefersEnglish(environment));
		if (lines.length > 0) write(`${lines.join("\n")}\n`);
	} catch {}
}
function directInvocation() {
	const entry = process.argv[1];
	if (entry === void 0) return false;
	try {
		return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}
if (directInvocation()) {
	const args = process.argv.slice(2);
	try {
		if (isDshCheck(args)) process.exitCode = launch(args);
		else if (isUpdateRequest(args)) process.exitCode = await runUpdate(args);
		else {
			await maybeAutoUpdate(args);
			process.exitCode = launch(args);
			if (!isVersionRequest(args) && process.stderr.isTTY === true) await postSessionUpdateNotice();
		}
	} catch (error) {
		process.stderr.write(`deepseek: ${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	}
}

export { DSH_SPAWN_OPTIONS, dshVersionProbeEnv, installed, internals, isLocalPluginSpec, isUpdateRequest, launch, launcherArgs, maybeAutoUpdate, postSessionUpdateNotice, run, runUpdate, updateMode };