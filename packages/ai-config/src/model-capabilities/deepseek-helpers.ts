/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

interface DeepSeekModelCapabilities {
	displayName: string;
	family: string;
	maxInputTokens: number;
	maxOutputTokens: number;
	supportsTools: boolean;
	supportsImages: boolean;
	thinkingEffortLevels?: string[];
}

const DEFAULT_CAPABILITIES = {
	family: "deepseek",
	maxInputTokens: 1_000_000,
	maxOutputTokens: 384_000,
	supportsTools: true,
	supportsImages: false,
	thinkingEffortLevels: ["off", "high", "max"],
};

const V4 = { ...DEFAULT_CAPABILITIES, family: "deepseek-v4" };

const CAPABILITY_RULES: [RegExp, DeepSeekModelCapabilities][] = [
	[/^deepseek-v4-pro/, { ...V4, displayName: "DeepSeek V4 Pro" }],
	[/^deepseek-(?:v4-)?flash/, { ...V4, displayName: "DeepSeek V4.1 Flash", supportsImages: true }],
	[/^deepseek-reasoner/, { ...V4, displayName: "DeepSeek Reasoner" }],
	[/^deepseek-chat/, { ...V4, displayName: "DeepSeek Chat" }],
];

export function getDeepSeekModelCapabilities(modelId: string): DeepSeekModelCapabilities {
	for (const [pattern, caps] of CAPABILITY_RULES) {
		if (pattern.test(modelId)) {
			return caps;
		}
	}
	return { ...DEFAULT_CAPABILITIES, displayName: modelId };
}
