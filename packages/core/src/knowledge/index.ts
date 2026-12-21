export { type ActionOutcome, describeEffect, effectsOf } from "./effects.js";
export { KNOWN_MAX_BYTES, type KnownSection, type LiveView, buildKnown } from "./known.js";
export {
	HIDDEN_SECRET,
	Taint,
	chromeLabel,
	chromeTitle,
	isContentContainerRole,
	isControlRole,
	isSecureElement,
	markSecretContents,
	safeMenuPath,
	withoutSecret,
	withoutSecrets,
} from "./privacy.js";
export { type LearnableStep, generalizeStep, parseControlName } from "./routes.js";
export {
	type ActedStep,
	AppKnowledge,
	type AppKnowledgeOptions,
	type KnowledgeApp,
	type KnownTarget,
	learningEnabled,
} from "./session.js";
export {
	type CachedSpot,
	MAX_SPOTS_PER_APP,
	MAX_SPOT_APPS,
	type RelativeRect,
	type ResolvedSpot,
	SPOT_CACHE_SCHEMA,
	SPOT_CACHE_TTL_ENV,
	SPOT_CACHE_TTL_MS,
	SPOT_MISS_EVICT_THRESHOLD,
	SpotCache,
	type SpotCacheOptions,
	type SpotCacheStats,
	type SpotQuery,
	resolveSpotCacheTtlMs,
	spotKey,
} from "./spot-cache.js";
export { type KnowledgeListing, KnowledgeStore, type KnowledgeStoreOptions } from "./store.js";
export { type SeenControl, locateControl } from "./tree.js";
export {
	type AppKnowledgeRecord,
	type KnownControl,
	type KnownMenu,
	type KnownRoute,
	type KnownWindowKind,
	type RouteStep,
	TEXT_SLOT,
} from "./types.js";
