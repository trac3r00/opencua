export async function resolve(specifier, context, nextResolve) {
	const relativeJs = (specifier.startsWith("./") || specifier.startsWith("../")) && specifier.endsWith(".js");
	if (!relativeJs) return nextResolve(specifier, context);
	try {
		return await nextResolve(specifier, context);
	} catch (error) {
		if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
		return nextResolve(`${specifier.slice(0, -3)}.ts`, context);
	}
}
