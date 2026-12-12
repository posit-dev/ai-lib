/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2025-2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

/**
 * OpenAI model display names.
 *
 * `OPENAI_MODEL_NAMES` is a curated table (ID -> human-readable name),
 * maintained manually based on https://platform.openai.com/docs/models.
 * `getOpenAIModelName` also derives names for GPT-6 and later IDs that the
 * table doesn't list, so a new GPT-6.x release needs no edit here.
 */
export const OPENAI_MODEL_NAMES: Record<string, string> = {
	// GPT-5 series
	"gpt-5": "GPT-5",
	"gpt-5-chat-latest": "GPT-5 Chat Latest",
	"gpt-5.1": "GPT-5.1",
	"gpt-5.2": "GPT-5.2",
	"gpt-5.3-chat-latest": "GPT-5.3 Chat Latest",
	"gpt-5.3-codex": "GPT-5.3 Codex",
	"gpt-5.4": "GPT-5.4",
	"gpt-5.4-mini": "GPT-5.4 Mini",
	"gpt-5.4-nano": "GPT-5.4 Nano",
	"gpt-5.4-pro": "GPT-5.4 Pro",
	"gpt-5.5": "GPT-5.5",
	"gpt-5.6-sol": "GPT-5.6 Sol",
	"gpt-5.6-terra": "GPT-5.6 Terra",
	"gpt-5.6-luna": "GPT-5.6 Luna",
	"gpt-5-mini": "GPT-5 Mini",
	"gpt-5-nano": "GPT-5 Nano",
	"gpt-5-pro": "GPT-5 Pro",
	"gpt-5-codex": "GPT-5 Codex",
	"gpt-5-search-api": "GPT-5 Search API",

	"gpt-5.1-chat-latest": "GPT-5.1 Chat Latest",
	"gpt-5.1-codex": "GPT-5.1 Codex",
	"gpt-5.1-codex-mini": "GPT-5.1 Codex Mini",
	"gpt-5.1-codex-max": "GPT-5.1 Codex Max",

	"gpt-5.2-chat-latest": "GPT-5.2 Chat Latest",
	"gpt-5.2-codex": "GPT-5.2 Codex",
	"gpt-5.2-pro": "GPT-5.2 Pro",

	// GPT-4.1 Series (April 2025)
	"gpt-4.1": "GPT-4.1",
	"gpt-4.1-mini": "GPT-4.1 Mini",
	"gpt-4.1-nano": "GPT-4.1 Nano",
	"gpt-4.5-preview": "GPT-4.5 Preview",

	// GPT-4o series
	"gpt-4o": "GPT-4o",
	"gpt-4o-mini": "GPT-4o Mini",
	"gpt-4o-search-preview": "GPT-4o Search Preview",
	"gpt-4o-mini-search-preview": "GPT-4o Mini Search Preview",
	"gpt-4o-audio-preview": "GPT-4o Audio Preview",
	"gpt-4o-mini-audio-preview": "GPT-4o Mini Audio Preview",
	"gpt-4o-realtime-preview": "GPT-4o Realtime Preview",
	"gpt-4o-mini-realtime-preview": "GPT-4o Mini Realtime Preview",
	"gpt-4o-transcribe": "GPT-4o Transcribe",
	"gpt-4o-transcribe-diarize": "GPT-4o Transcribe Diarize",
	"gpt-4o-mini-transcribe": "GPT-4o Mini Transcribe",
	"gpt-4o-mini-tts": "GPT-4o Mini TTS",

	// o-series (reasoning models)
	o1: "o1",
	"o1-pro": "o1 Pro",
	"o1-preview": "o1 Preview",
	"o1-mini": "o1 Mini",
	o3: "o3",
	"o3-mini": "o3 Mini",
	"o3-pro": "o3 Pro",
	"o3-deep-research": "o3 Deep Research",
	"o4-mini": "o4 Mini",
	"o4-mini-deep-research": "o4 Mini Deep Research",

	// Legacy (for backward compatibility)
	"gpt-4": "GPT-4",
	"gpt-4-turbo": "GPT-4 Turbo",
	"gpt-4-turbo-preview": "GPT-4 Turbo Preview",
	"gpt-3.5-turbo": "GPT-3.5 Turbo",
};

const MONTH_NAMES = [
	"Jan",
	"Feb",
	"Mar",
	"Apr",
	"May",
	"Jun",
	"Jul",
	"Aug",
	"Sep",
	"Oct",
	"Nov",
	"Dec",
];

function formatSnapshotDate(year: string, month: string, day: string): string {
	const monthName = MONTH_NAMES[Number(month) - 1];
	const dayNumber = Number(day);
	return `${monthName} ${dayNumber}, ${year}`;
}

const DATED_SNAPSHOT = /-(\d{4})-(\d{2})-(\d{2})$/;
// GPT-<major>[.<minor>] followed by one or more `-word` parts, e.g. gpt-6.3-sol.
const DERIVABLE_ID = /^gpt-(\d+)(?:\.(\d+))?((?:-[a-z0-9]+)+)$/;
const FIRST_DERIVED_MAJOR = 6;

function deriveGptName(modelId: string): string | undefined {
	const match = modelId.match(DERIVABLE_ID);
	if (!match || Number(match[1]) < FIRST_DERIVED_MAJOR) return undefined;
	const [, major, minor, words] = match;
	const version = minor === undefined ? major : `${major}.${minor}`;
	const title = words
		.split("-")
		.filter((word) => word !== "")
		.map((word) => word[0].toUpperCase() + word.slice(1))
		.join(" ");
	return `GPT-${version} ${title}`;
}

function getUndatedOpenAIModelName(modelId: string): string | undefined {
	return OPENAI_MODEL_NAMES[modelId] ?? deriveGptName(modelId);
}

/**
 * Get display name for an OpenAI model: the curated name, a dated snapshot of
 * a nameable base ("<base name> (Mon D, YYYY)"), a name derived from a GPT-6+
 * ID ("gpt-6.3-sol" -> "GPT-6.3 Sol"), or else the ID itself.
 */
export function getOpenAIModelName(modelId: string): string {
	const name = OPENAI_MODEL_NAMES[modelId];
	if (name) {
		return name;
	}

	const snapshotMatch = modelId.match(DATED_SNAPSHOT);
	if (snapshotMatch) {
		const [snapshotSuffix, year, month, day] = snapshotMatch;
		const baseName = getUndatedOpenAIModelName(modelId.slice(0, -snapshotSuffix.length));
		// A snapshot whose base can't be named stays raw; deriving it would
		// title-case the date as words.
		return baseName === undefined
			? modelId
			: `${baseName} (${formatSnapshotDate(year, month, day)})`;
	}

	return deriveGptName(modelId) ?? modelId;
}
