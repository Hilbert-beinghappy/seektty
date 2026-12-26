import { createRequire, registerHooks } from "node:module";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const target = "0.3.0-rc.5";
const nativePrefix = "node-addon-require-builtin-";
const generated = /^@deepseek-ai\/(dsh-web|dsh-file-reference)\/0\.3\.0-rc\.5\/[^/]+\/node_modules\/@deepseek-ai\/\1\/lib\/typert\.(?:host|remote-client)\.js$/u;
const option = "--import=" + import.meta.url;
const options = process.env.NODE_OPTIONS;
if (options?.split(/\s+/u).includes(option)) {
	const remaining = options.startsWith(option) ? options.slice(option.length).trimStart() : options.replace(" " + option, "");
	if (remaining) process.env.NODE_OPTIONS = remaining;
	else delete process.env.NODE_OPTIONS;
}
function install(entry) {
	let cli;
	try {
		cli = realpathSync(entry);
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
		if (parentURL !== pathToFileURL(fromOwner.resolve("node-addon-native-custom-loader")).href) return;
		const pkg = JSON.parse(readFileSync(owner, "utf8"));
		if (pkg.name !== "node-addon-require-builtin" || pkg.version !== "0.1.10" || pkg.optionalDependencies?.[specifier] !== pkg.version) return;
		return fromOwner.resolve(specifier);
	}
	registerHooks({ resolve(specifier, context, nextResolve) {
		const parent = context.parentURL;
		if (!parent?.startsWith(root) || specifier !== "zod" && !specifier.startsWith(nativePrefix)) return nextResolve(specifier, context);
		try {
			return nextResolve(specifier, context);
		} catch (error) {
			const code = error.code;
			if (code !== "MODULE_NOT_FOUND" && code !== "ERR_MODULE_NOT_FOUND") throw error;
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