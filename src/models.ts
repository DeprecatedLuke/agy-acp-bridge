/**
 * Dynamic model discovery for omp's `antigravity-cli` provider via `agy acp`.
 * Probes the account's live ACP session config options (models and per-model
 * thought levels), merges curated specs from omp's bundled catalog, and removes
 * the temporary probe session on exit.
 */
import * as path from "node:path";
import { getModels, type Model } from "@oh-my-pi/pi-ai";
import { agyGeminiDir, resolveAgyBinary } from "@oh-my-pi/pi-ai/providers/antigravity-cli/binary";
import { deleteConversation } from "@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store";
import {
	agyCredentialEnv,
	agyCredentialKey,
	parseAgyApiKey,
	stageAgyCredentials,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/credentials";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import { discoverAuthStorage, type ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import { ClientSideConnection, ndJsonStream, type SessionConfigOption } from "@oh-my-pi/pi-utils/acp";
import type { Subprocess } from "bun";
import { AGENT_NAME, writeAgentDefinition } from "./host";

export const ANTIGRAVITY_CLI_BASE_URL = "https://antigravity.google";

// Stay below omp's 15s RUNTIME_DYNAMIC_MODEL_FETCH_TIMEOUT_MS so cleanup always completes.
const DISCOVERY_TIMEOUT_MS = 12_000;
const CLOSE_TIMEOUT_MS = 1_000;

const VALID_EFFORTS: readonly Effort[] = ["minimal", "low", "medium", "high", "xhigh", "max"];
const VALID_EFFORT_SET = new Set<string>(VALID_EFFORTS);
const EFFORT_SUFFIX = /^(.+)-(minimal|low|medium|high|xhigh|max)$/;
const NAME_EFFORT_SUFFIX = /\s*\((?:Minimal|Low|Medium|High|XHigh|Max)\)\s*$/i;

/** One live model entry reported by agy ACP. */
export interface DiscoveredAgyModel {
	id: string;
	name: string;
	/** Supported thought levels; empty means the model exposes no thought_level; undefined means unknown. */
	efforts?: string[];
	defaultEffort?: string;
}

/** Discover the account's live agy model roster; throws on failure so omp keeps cached/bundled models and retries. */
export async function fetchAntigravityCliModels(apiKey: string): Promise<ProviderModelConfig[]> {
	const structuredApiKey = await resolveStructuredApiKey(apiKey);
	const account = agyCredentialKey(structuredApiKey);
	const geminiDir = path.join(agyGeminiDir(), account);
	let child: Subprocess<"pipe", "pipe", "ignore"> | undefined;
	let sessionId: string | undefined;
	try {
		const binary = await resolveAgyBinary();
		await stageAgyCredentials(structuredApiKey, geminiDir);
		await writeAgentDefinition(geminiDir);
		const spawned = Bun.spawn(
			[binary, "acp", "--agent", AGENT_NAME, "--gemini-dir", geminiDir, "--dangerously-skip-permissions"],
			{
				cwd: process.cwd(),
				stdin: "pipe",
				stdout: "pipe",
				stderr: "ignore",
				env: { ...Bun.env, ...agyCredentialEnv(), AGY_CLI_DISABLE_AUTO_UPDATE: "1" },
			},
		);
		child = spawned;
		const input = new WritableStream<Uint8Array>({
			write: async chunk => {
				spawned.stdin.write(chunk);
				await spawned.stdin.flush();
			},
			close: async () => {
				await spawned.stdin.end();
			},
		});
		const connection = new ClientSideConnection(
			() => ({
				requestPermission: () => ({ outcome: { outcome: "cancelled" } }),
				sessionUpdate: () => undefined,
			}),
			ndJsonStream(input, spawned.stdout),
		);
		const discovered = await withDeadline(
			(async () => {
				await connection.initialize({
					protocolVersion: 1,
					clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
					clientInfo: { name: "t3code", title: "T3 Code", version: "1" },
				});
				const created = await connection.newSession({ cwd: process.cwd(), mcpServers: [] });
				sessionId = created.sessionId;
				const entries = await inspectConfigRoster(connection, created.sessionId, created.configOptions);
				await withDeadline(
					connection.closeSession({ sessionId: created.sessionId }).catch(() => undefined),
					CLOSE_TIMEOUT_MS,
					"closeSession timed out",
				).catch(() => undefined);
				return entries;
			})(),
			DISCOVERY_TIMEOUT_MS,
			"Antigravity CLI model discovery timed out",
		);
		if (discovered.length === 0) throw new Error("Antigravity CLI reported no available models");
		return buildAntigravityCliModels(discovered, getModels("antigravity-cli"));
	} finally {
		if (child) {
			try {
				child.kill("SIGKILL");
			} catch {
				// Process already exited.
			}
			await child.exited.catch(() => undefined);
		}
		if (sessionId) {
			await deleteConversation(geminiDir, sessionId).catch(() => undefined);
		}
	}
}

async function resolveStructuredApiKey(apiKey: string): Promise<string> {
	if (!apiKey) throw new Error("Antigravity CLI requires sign-in. Run /login antigravity-cli.");
	try {
		parseAgyApiKey(apiKey);
		return apiKey;
	} catch {
		// fetchDynamicModels receives the raw OAuth access token; resolve the full structured credential from auth storage.
	}
	const auth = await discoverAuthStorage();
	try {
		const structured = await auth.getApiKey("antigravity-cli");
		if (!structured) throw new Error("Antigravity CLI requires sign-in. Run /login antigravity-cli.");
		parseAgyApiKey(structured);
		return structured;
	} finally {
		await auth.close();
	}
}

type RosterConnection = Pick<ClientSideConnection, "setSessionConfigOption">;

/** Read available models and per-model thought levels from ACP session configOptions. */
export async function inspectConfigRoster(
	connection: RosterConnection,
	sessionId: string,
	initialConfigOptions: SessionConfigOption[] | null | undefined,
): Promise<DiscoveredAgyModel[]> {
	const modelOption = initialConfigOptions?.find(option => option.id === "model");
	if (modelOption?.type !== "select" || modelOption.options.length === 0) return [];
	const initialThought = readThoughtConfig(initialConfigOptions);
	const hasSeparateThoughtLevel = initialThought !== undefined;

	// If agy advertises effort-suffixed ids without a separate thought_level, collapse variants without extra RPCs.
	if (!hasSeparateThoughtLevel && looksEffortSuffixed(modelOption.options)) {
		return collapseEffortSuffixedOptions(modelOption.options);
	}

	const entries: DiscoveredAgyModel[] = [];
	for (const choice of modelOption.options) {
		const name = choice.name?.trim() || choice.value;
		if (choice.value === modelOption.currentValue) {
			entries.push({
				id: choice.value,
				name,
				efforts: initialThought?.efforts ?? [],
				defaultEffort: initialThought?.defaultEffort,
			});
			continue;
		}
		try {
			const response = await connection.setSessionConfigOption({
				sessionId,
				configId: "model",
				value: choice.value,
			});
			const thought = readThoughtConfig(response.configOptions);
			entries.push({
				id: choice.value,
				name,
				efforts: thought ? thought.efforts : response.configOptions ? [] : undefined,
				defaultEffort: thought?.defaultEffort,
			});
		} catch {
			entries.push({ id: choice.value, name });
		}
	}
	return entries;
}

/** Merge live discovered agy models with omp's bundled reference metadata. */
export function buildAntigravityCliModels(
	discovered: readonly DiscoveredAgyModel[],
	bundled: readonly Model[],
): ProviderModelConfig[] {
	const bundledById = new Map(bundled.filter(model => !model.kind || model.kind === "chat").map(m => [m.id, m]));
	const seen = new Set<string>();
	const models: ProviderModelConfig[] = [];
	for (const entry of discovered) {
		if (!entry.id || seen.has(entry.id)) continue;
		seen.add(entry.id);
		const ref = bundledById.get(entry.id);
		const normalizedEfforts = entry.efforts
			? VALID_EFFORTS.filter(level => entry.efforts?.includes(level))
			: undefined;
		const hasExplicitEfforts = normalizedEfforts !== undefined;
		const reasoning = hasExplicitEfforts ? normalizedEfforts.length > 0 : (ref?.reasoning ?? false);
		const thinking = buildThinkingSpec(entry.id, normalizedEfforts, entry.defaultEffort, ref);
		models.push({
			id: entry.id,
			name: ref?.name ?? (entry.name || entry.id),
			api: "antigravity-acp",
			reasoning,
			...(thinking ? { thinking } : {}),
			input: ref?.input ? [...ref.input] : ["text", "image"],
			cost: ref?.cost ? { ...ref.cost } : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: ref?.contextWindow ?? inferContextWindow(entry.id),
			maxTokens: ref?.maxTokens ?? inferMaxTokens(entry.id),
		} as ProviderModelConfig);
	}
	return models;
}

function buildThinkingSpec(
	id: string,
	efforts: readonly Effort[] | undefined,
	defaultEffort: string | undefined,
	ref: Model | undefined,
): Model["thinking"] {
	if (efforts !== undefined) {
		if (efforts.length === 0) return undefined;
		const validDefault =
			(defaultEffort && efforts.includes(defaultEffort as Effort) ? (defaultEffort as Effort) : undefined) ??
			(ref?.thinking?.defaultLevel && efforts.includes(ref.thinking.defaultLevel)
				? ref.thinking.defaultLevel
				: undefined) ??
			(efforts.includes("medium") ? "medium" : efforts[0]);
		const refThinking = ref?.thinking;
		const isGemini = id.startsWith("gemini-");
		const isClaude = id.startsWith("claude-");
		return {
			mode: "effort",
			efforts: [...efforts],
			...(validDefault ? { defaultLevel: validDefault } : {}),
			...(refThinking?.requiresEffort ?? isGemini ? { requiresEffort: true } : {}),
			...(refThinking?.prefixBinding ?? isClaude ? { prefixBinding: true } : {}),
		};
	}
	return ref?.thinking;
}

function readThoughtConfig(
	options: SessionConfigOption[] | null | undefined,
): { efforts: string[]; defaultEffort?: string } | undefined {
	const option = options?.find(candidate => candidate.id === "thought_level");
	if (option?.type !== "select") return undefined;
	return {
		efforts: option.options.map(choice => choice.value),
		defaultEffort: option.currentValue,
	};
}

function looksEffortSuffixed(options: readonly { value: string; name?: string | null }[]): boolean {
	const counts = new Map<string, number>();
	for (const option of options) {
		const match = EFFORT_SUFFIX.exec(option.value);
		if (!match?.[1]) continue;
		const next = (counts.get(match[1]) ?? 0) + 1;
		if (next >= 2) return true;
		counts.set(match[1], next);
	}
	return false;
}

/** Collapse effort-suffixed rosters (e.g. `gemini-4-neon-high`, `gemini-4-neon-low`) into base models. */
export function collapseEffortSuffixedOptions(
	options: readonly { value: string; name?: string | null }[],
): DiscoveredAgyModel[] {
	const baseCounts = new Map<string, number>();
	for (const option of options) {
		const match = EFFORT_SUFFIX.exec(option.value);
		if (match?.[1]) baseCounts.set(match[1], (baseCounts.get(match[1]) ?? 0) + 1);
	}
	const grouped = new Map<string, DiscoveredAgyModel>();
	for (const option of options) {
		const match = EFFORT_SUFFIX.exec(option.value);
		const baseId = match?.[1];
		const level = match?.[2];
		if (baseId && level && VALID_EFFORT_SET.has(level) && (baseCounts.get(baseId) ?? 0) >= 2) {
			const existing = grouped.get(baseId);
			if (existing) {
				if (!existing.efforts?.includes(level)) existing.efforts?.push(level);
			} else {
				const rawName = option.name?.trim() || baseId;
				grouped.set(baseId, {
					id: baseId,
					name: rawName.replace(NAME_EFFORT_SUFFIX, "").trim() || baseId,
					efforts: [level],
					defaultEffort: level,
				});
			}
			continue;
		}
		if (!grouped.has(option.value)) {
			grouped.set(option.value, {
				id: option.value,
				name: option.name?.trim() || option.value,
				efforts: [],
			});
		}
	}
	return [...grouped.values()];
}

function inferContextWindow(id: string): number {
	if (id.startsWith("gemini-")) return 1_048_576;
	if (id.startsWith("claude-")) return 1_000_000;
	return 200_000;
}

function inferMaxTokens(id: string): number {
	if (id.startsWith("claude-")) return 128_000;
	return 65_536;
}

async function withDeadline<T>(operation: Promise<T>, ms: number, message: string): Promise<T> {
	const timeout = Promise.withResolvers<never>();
	const timer = setTimeout(() => timeout.reject(new Error(message)), ms);
	try {
		return await Promise.race([operation, timeout.promise]);
	} finally {
		clearTimeout(timer);
	}
}
