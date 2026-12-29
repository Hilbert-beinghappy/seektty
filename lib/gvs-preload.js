import { createRequire, registerHooks } from "node:module";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const target = "0.4.0-rc.1";
const nativePrefix = "node-addon-require-builtin-";
const linkedSeektty = /\/v11\/links\/@\/seektty\/[^/]+\/[^/]+\/node_modules\/seektty\//iu;
const generated = /^@deepseek-ai\/(dsh-web|dsh-file-reference)\/0\.4\.0-rc\.1\/[^/]+\/node_modules\/@deepseek-ai\/\1\/lib\/typert\.(?:host|remote-client)\.js$/u;
const option = "--import=" + import.meta.url;
const options = process.env.NODE_OPTIONS;
if (options?.split(/\s+/u).includes(option)) {
	const remaining = options.startsWith(option) ? options.slice(option.length).trimStart() : options.replace(" " + option, "");
	if (remaining) process.env.NODE_OPTIONS = remaining;
	else delete process.env.NODE_OPTIONS;
}
function linkedProfileURL(href) {
	if (process.platform !== "win32" || !href.startsWith("file:") || !linkedSeektty.test(href)) return href;
	const url = new URL(href);
	if (!linkedSeektty.test(url.pathname)) return href;
	try {
		const actual = pathToFileURL(realpathSync.native(url));
		if (!linkedSeektty.test(actual.pathname)) return href;
		url.pathname = actual.pathname;
		return url.href;
	} catch {
		return href;
	}
}
function install(entry) {
	let cli;
	try {
		cli = realpathSync.native(entry);
	} catch {
		return;
	}
	const url = pathToFileURL(cli).href;
	const index = url.lastIndexOf("/v11/links/");
	if (index === -1 || !url.endsWith("/node_modules/@deepseek-ai/dsh/lib/bin.js")) return;
	const root = url.slice(0, index + 11);
	const host = JSON.parse(readFileSync(join(dirname(cli), "../package.json"), "utf8"));
	if (host.name !== "@deepseek-ai/dsh" || host.version !== target) return;
	function nativeBinding(specifier, parentURL) {
		const owner = createRequire(cli).resolve("node-addon-require-builtin/package.json");
		const fromOwner = createRequire(owner);
		const loader = fromOwner.resolve("node-addon-native-custom-loader");
		if (parentURL !== pathToFileURL(realpathSync.native(loader)).href) return;
		const pkg = JSON.parse(readFileSync(owner, "utf8"));
		if (pkg.name !== "node-addon-require-builtin" || pkg.version !== "0.1.10" || pkg.optionalDependencies?.[specifier] !== pkg.version) return;
		return fromOwner.resolve(specifier);
	}
	registerHooks({ resolve(specifier, context, nextResolve) {
		let parent = context.parentURL;
		if (specifier !== "zod" && !specifier.startsWith(nativePrefix) || !parent?.startsWith("file:")) {
			const result = nextResolve(specifier, context);
			const url$1 = linkedProfileURL(result.url);
			return url$1 === result.url ? result : {
				...result,
				url: url$1
			};
		}
		try {
			return nextResolve(specifier, context);
		} catch (error) {
			const code = error.code;
			if (code !== "MODULE_NOT_FOUND" && code !== "ERR_MODULE_NOT_FOUND") throw error;
			if (process.platform === "win32") {
				if (parent.includes("?") || parent.includes("#")) throw error;
				try {
					parent = pathToFileURL(realpathSync.native(new URL(parent))).href;
				} catch {
					throw error;
				}
			}
			if (!parent.startsWith(root)) throw error;
			if (specifier === "zod" && generated.test(parent.slice(root.length))) {
				const protocol = nextResolve("@deepseek-ai/dsh-typert-protocol/remote-info", context);
				return nextResolve(specifier, {
					...context,
					parentURL: protocol.url
				});
			}
			if (specifier.startsWith(nativePrefix) && parent.endsWith("/node-addon-native-custom-loader/lib/index.js")) {
				const binding = nativeBinding(specifier, parent);
				if (binding) return nextResolve(binding, context);
			}
			throw error;
		}
	} });
}
if (process.argv[1]) install(process.argv[1]);

export {  };