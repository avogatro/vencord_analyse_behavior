/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./styles.css";

import { ApplicationCommandInputType, ApplicationCommandOptionType, findOption, sendBotMessage } from "@api/Commands";
import { NavContextMenuPatchCallback } from "@api/ContextMenu";
import { definePluginSettings } from "@api/Settings";
import { Button } from "@components/Button";
import { Heading } from "@components/Heading";
import { Paragraph } from "@components/Paragraph";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import type { Channel, User } from "@vencord/discord-types";
import { ChannelType } from "@vencord/discord-types/enums";
import { ChannelStore, GuildStore, Menu, React, SelectedChannelStore, SelectedGuildStore, showToast, TextArea, TextInput, UserStore, useState } from "@webpack/common";

import { DEFAULT_ANALYSIS_SKILL, DEFAULT_CHANNEL_ANALYSIS_SKILL } from "./defaultSkill";
import { fetchChannelMessages, fetchUserDiscussion } from "./fetcher";
import { buildChannelTranscript, buildTranscript } from "./formatter";
import { AnalysisSession, createAnalysisController, openAnalysisModal } from "./ResultModal";

const Native = VencordNative.pluginHelpers.AnalyseBehavior as PluginNative<typeof import("./native")>;

const MAX_HISTORY = 5;
const analysisHistory: AnalysisSession[] = [];
let sessionCounter = 1;

const NON_TEXT_CONTAINER_TYPES = new Set<number>([
    ChannelType.GUILD_CATEGORY,
    ChannelType.GUILD_DIRECTORY,
    ChannelType.GUILD_FORUM,
    ChannelType.GUILD_MEDIA
]);

interface OpenAICompatConfig {
    baseUrl: string;
    apiKey: string;
    model: string;
}

const DEFAULT_OPENAI_COMPAT: OpenAICompatConfig = {
    baseUrl: "http://localhost:1234/v1",
    apiKey: "",
    model: "local-model"
};

const OPENAI_COMPAT_PRESETS: Array<{ label: string; baseUrl: string; model: string }> = [
    { label: "LM Studio", baseUrl: "http://localhost:1234/v1", model: "local-model" },
    { label: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-6.2-sol" },
    { label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
    { label: "Kimi (Global)", baseUrl: "https://api.moonshot.ai/v1", model: "kimi-k3.1-pro" },
    { label: "Kimi (CN)", baseUrl: "https://api.moonshot.cn/v1", model: "kimi-k3.1-pro" },
    { label: "MiniMax", baseUrl: "https://api.minimax.io/v1", model: "MiniMax-M4" }
];

export const settings = definePluginSettings({
    provider: {
        type: OptionType.SELECT,
        description: "LLM provider used to analyze discussions",
        options: [
            { label: "Gemini API", value: "gemini", default: true },
            { label: "Ollama (Local)", value: "ollama" },
            { label: "Claude (Anthropic)", value: "claude" },
            { label: "OpenAI-Compatible (LM Studio / OpenAI / DeepSeek / Kimi / MiniMax)", value: "openai-compat" }
        ]
    },
    geminiApiKey: {
        type: OptionType.STRING,
        description: "Google Gemini API key",
        default: ""
    },
    geminiModel: {
        type: OptionType.STRING,
        description: "Gemini model name (e.g., gemini-3.5-flash-lite, gemini-3.8-flash, gemini-4-hydrogen)",
        default: "gemini-3.8-flash"
    },
    geminiFallbackModel: {
        type: OptionType.STRING,
        description: "Fallback Gemini model if primary hits 503/429 after retries (leave blank to disable)",
        default: "gemini-3.5-flash-lite"
    },
    ollamaUrl: {
        type: OptionType.STRING,
        description: "Ollama base URL",
        default: "http://localhost:11434"
    },
    ollamaModel: {
        type: OptionType.STRING,
        description: "Ollama model name (e.g., gemma4:latest, qwen3.6:35b-a3b)",
        default: "gemma4:latest"
    },
    ollamaNumCtx: {
        type: OptionType.NUMBER,
        description: "Ollama context window size (num_ctx). Keep >= 16384 for 100-250 messages.",
        default: 32768
    },
    claudeApiKey: {
        type: OptionType.STRING,
        description: "Anthropic Claude API key",
        default: ""
    },
    claudeModel: {
        type: OptionType.STRING,
        description: "Claude model ID (e.g., claude-sonnet-5-5, claude-opus-5-5, claude-haiku-5-5)",
        default: "claude-sonnet-5-5"
    },
    claudeBaseUrl: {
        type: OptionType.STRING,
        description: "Claude API base URL (leave default unless using a proxy)",
        default: "https://api.anthropic.com"
    },
    openaiCompat: {
        type: OptionType.COMPONENT,
        default: DEFAULT_OPENAI_COMPAT,
        component: ({ setValue }) => <OpenAICompatEditor setValue={setValue} />
    },
    anonymizeUsernames: {
        type: OptionType.BOOLEAN,
        description: "Replace usernames with TargetUser / User_1 before sending to the LLM",
        default: false
    },
    customFocus: {
        type: OptionType.STRING,
        description: "Optional extra focus/rules appended to both analysis skills (e.g., 'Watch for sealioning or rule-lawyering')",
        default: ""
    },
    analysisSkillPrompt: {
        type: OptionType.COMPONENT,
        default: DEFAULT_ANALYSIS_SKILL,
        component: ({ setValue }) => (
            <SkillPromptEditor
                title="User Analysis Skill (/analysebehavior)"
                description="Defines how a single user's behavior is analyzed. Leave blank to use the built-in default automatically."
                settingKey="analysisSkillPrompt"
                defaultPrompt={DEFAULT_ANALYSIS_SKILL}
                setValue={setValue}
            />
        )
    },
    channelSkillPrompt: {
        type: OptionType.COMPONENT,
        default: DEFAULT_CHANNEL_ANALYSIS_SKILL,
        component: ({ setValue }) => (
            <SkillPromptEditor
                title="Channel Analysis Skill (/analysechannel)"
                description="Defines how multi-participant channel/thread discussions are analyzed. Leave blank to use the built-in default automatically."
                settingKey="channelSkillPrompt"
                defaultPrompt={DEFAULT_CHANNEL_ANALYSIS_SKILL}
                setValue={setValue}
            />
        )
    }
}, {
    geminiApiKey: { hidden() { return this.store.provider !== "gemini"; } },
    geminiModel: { hidden() { return this.store.provider !== "gemini"; } },
    geminiFallbackModel: { hidden() { return this.store.provider !== "gemini"; } },
    ollamaUrl: { hidden() { return this.store.provider !== "ollama"; } },
    ollamaModel: { hidden() { return this.store.provider !== "ollama"; } },
    ollamaNumCtx: { hidden() { return this.store.provider !== "ollama"; } },
    claudeApiKey: { hidden() { return this.store.provider !== "claude"; } },
    claudeModel: { hidden() { return this.store.provider !== "claude"; } },
    claudeBaseUrl: { hidden() { return this.store.provider !== "claude"; } },
    openaiCompat: { hidden() { return this.store.provider !== "openai-compat"; } }
});

function OpenAICompatEditor({ setValue }: { setValue: (val: OpenAICompatConfig) => void }) {
    const stored = settings.store.openaiCompat ?? DEFAULT_OPENAI_COMPAT;
    const [config, setConfig] = useState<OpenAICompatConfig>({
        baseUrl: stored.baseUrl ?? DEFAULT_OPENAI_COMPAT.baseUrl,
        apiKey: stored.apiKey ?? "",
        model: stored.model ?? DEFAULT_OPENAI_COMPAT.model
    });

    const updateConfig = (patch: Partial<OpenAICompatConfig>) => {
        const next = { ...config, ...patch };
        setConfig(next);
        setValue(next);
    };

    return (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div>
                <Heading tag="h5" style={{ marginBottom: 4 }}>
                    OpenAI-Compatible Provider Presets
                </Heading>
                <Paragraph style={{ marginBottom: 8, opacity: 0.8 }}>
                    Click a preset to fill its Base URL and default Model, or enter any OpenAI-compatible endpoint below. (LM Studio needs no API key.)
                </Paragraph>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                    {OPENAI_COMPAT_PRESETS.map(preset => (
                        <Button
                            key={preset.label}
                            size="xs"
                            variant={config.baseUrl === preset.baseUrl ? "primary" : "secondary"}
                            onClick={() => updateConfig({ baseUrl: preset.baseUrl, model: preset.model })}
                        >
                            {preset.label}
                        </Button>
                    ))}
                </div>
            </div>

            <div>
                <Heading tag="h5" style={{ marginBottom: 4 }}>Base URL</Heading>
                <TextInput
                    value={config.baseUrl}
                    placeholder="https://api.openai.com/v1"
                    onChange={baseUrl => updateConfig({ baseUrl })}
                />
            </div>

            <div>
                <Heading tag="h5" style={{ marginBottom: 4 }}>API Key (Optional for LM Studio)</Heading>
                <TextInput
                    type="password"
                    value={config.apiKey}
                    placeholder="sk-... (leave blank for local LM Studio)"
                    onChange={apiKey => updateConfig({ apiKey })}
                />
            </div>

            <div>
                <Heading tag="h5" style={{ marginBottom: 4 }}>Model Name</Heading>
                <TextInput
                    value={config.model}
                    placeholder="e.g., deepseek-chat, kimi-k3.1-pro, MiniMax-M4, gpt-6.2-sol"
                    onChange={model => updateConfig({ model })}
                />
            </div>
        </div>
    );
}

function SkillPromptEditor({
    title,
    description,
    settingKey,
    defaultPrompt,
    setValue
}: {
    title: string;
    description: string;
    settingKey: "analysisSkillPrompt" | "channelSkillPrompt";
    defaultPrompt: string;
    setValue: (val: any) => void;
}) {
    const initial = settings.store[settingKey];
    const [draft, setDraft] = useState<string>(initial ?? defaultPrompt);

    const handleChange = (val: string) => {
        setDraft(val);
        setValue(val);
    };

    const handleReset = () => {
        setDraft(defaultPrompt);
        setValue(defaultPrompt);
        showToast({ text: `${title} reset to built-in default!`, variant: "success" });
    };

    return (
        <div>
            <Heading tag="h5" style={{ marginBottom: 4 }}>
                {title}
            </Heading>
            <Paragraph style={{ marginBottom: 8, opacity: 0.8 }}>
                {description}
            </Paragraph>
            <TextArea
                value={draft}
                placeholder="Leave blank to use built-in default skill, or click Reset to Default below..."
                rows={10}
                onChange={handleChange}
            />
            <div style={{ marginTop: 8, display: "flex", gap: 8 }}>
                <Button size="small" variant="secondary" onClick={handleReset}>
                    Reset to Built-in Default
                </Button>
            </div>
        </div>
    );
}

async function runAnalysisSession(options: {
    label: string;
    title: string;
    getBaseSkill: () => string;
    fetchAndFormat: (onProgress: (msg: string) => void) => Promise<{ transcript: string; messageCount: number; emptyError?: string }>;
}) {
    const { label, title, getBaseSkill, fetchAndFormat } = options;

    const controller = createAnalysisController();
    let cachedTranscript = "";
    let cachedMsgCount = 0;
    let isRunning = false;

    const runLlmAnalysis = async (transcript: string, fetchedCount: number) => {
        isRunning = true;
        try {
            const provider = settings.store.provider || "gemini";
            const providerLabel = provider === "ollama"
                ? "Ollama"
                : provider === "claude"
                    ? "Claude"
                    : provider === "openai-compat"
                        ? (settings.store.openaiCompat?.model || "OpenAI-Compatible")
                        : "Gemini";

            controller.update({
                status: "loading",
                error: undefined,
                progress: `Analyzing ${fetchedCount} messages with ${providerLabel}...`,
                transcript
            });

            const baseSkill = getBaseSkill();
            const extraFocus = settings.store.customFocus?.trim();
            const systemPrompt = extraFocus
                ? `${baseSkill}\n\n### Additional User Focus\n${extraFocus}`
                : baseSkill;

            const result = provider === "ollama"
                ? await Native.analyzeWithOllama(
                    settings.store.ollamaUrl,
                    settings.store.ollamaModel,
                    settings.store.ollamaNumCtx,
                    systemPrompt,
                    transcript
                )
                : provider === "claude"
                    ? await Native.analyzeWithClaude(
                        settings.store.claudeBaseUrl,
                        settings.store.claudeApiKey,
                        settings.store.claudeModel,
                        systemPrompt,
                        transcript
                    )
                    : provider === "openai-compat"
                        ? await Native.analyzeWithOpenAICompat(
                            settings.store.openaiCompat?.baseUrl ?? DEFAULT_OPENAI_COMPAT.baseUrl,
                            settings.store.openaiCompat?.apiKey ?? "",
                            settings.store.openaiCompat?.model ?? DEFAULT_OPENAI_COMPAT.model,
                            systemPrompt,
                            transcript
                        )
                        : await Native.analyzeWithGemini(
                            settings.store.geminiApiKey,
                            settings.store.geminiModel,
                            settings.store.geminiFallbackModel,
                            systemPrompt,
                            transcript
                        );

            if (!result.ok) {
                controller.update({
                    status: "error",
                    transcript,
                    error: result.error || "LLM analysis failed."
                });
                if (!controller.isModalOpen()) {
                    showToast({ text: "Analysis failed — run /lastanalysis to view or resend.", variant: "critical" });
                }
                return;
            }

            controller.update({
                status: "done",
                report: result.text,
                usedModel: result.usedModel,
                transcript
            });
            if (!controller.isModalOpen()) {
                showToast({ text: "Analysis ready — run /lastanalysis to view.", variant: "success" });
            }
        } catch (err: any) {
            controller.update({
                status: "error",
                transcript,
                error: err?.message ? `${err.message}` : String(err)
            });
            if (!controller.isModalOpen()) {
                showToast({ text: "Analysis failed — run /lastanalysis to view or resend.", variant: "critical" });
            }
        } finally {
            isRunning = false;
        }
    };

    const runFullPipeline = async () => {
        isRunning = true;
        controller.update({
            status: "loading",
            error: undefined,
            progress: "Fetching messages from Discord..."
        });

        try {
            const { transcript, messageCount, emptyError } = await fetchAndFormat(progress =>
                controller.update({ progress })
            );

            if (messageCount === 0 || !transcript) {
                isRunning = false;
                controller.update({
                    status: "error",
                    error: emptyError || "No messages found."
                });
                return;
            }

            cachedMsgCount = messageCount;
            cachedTranscript = transcript;
            await runLlmAnalysis(cachedTranscript, cachedMsgCount);
        } catch (err: any) {
            isRunning = false;
            controller.update({
                status: "error",
                error: err?.message ? `${err.message}` : String(err)
            });
        }
    };

    const handleResend = () => {
        if (isRunning) return;
        if (cachedTranscript) {
            void runLlmAnalysis(cachedTranscript, cachedMsgCount);
        } else {
            void runFullPipeline();
        }
    };

    const sessionId = `ab-${sessionCounter++}`;
    const session: AnalysisSession = {
        id: sessionId,
        label,
        title,
        subscribe: controller.subscribe,
        onResend: handleResend
    };

    analysisHistory.unshift(session);
    if (analysisHistory.length > MAX_HISTORY) {
        analysisHistory.length = MAX_HISTORY;
    }

    openAnalysisModal([...analysisHistory], sessionId);
    await runFullPipeline();
}

async function startUserAnalysis(params: {
    userId: string;
    msgCount: number;
    skip: number;
    scope: "server" | "channel";
    includeReplies: boolean;
    guildId?: string;
    channelId: string;
    channelName?: string;
}) {
    const { userId, msgCount, skip, scope, includeReplies, guildId, channelId, channelName } = params;

    const targetUser = UserStore.getUser(userId);
    const targetDisplayName = targetUser
        ? (targetUser.globalName ? `${targetUser.globalName} (@${targetUser.username})` : `@${targetUser.username}`)
        : userId;
    const shortName = targetUser?.globalName || targetUser?.username || userId.slice(0, 8);

    const guildName = guildId ? (GuildStore.getGuild(guildId)?.name ?? "Server") : "Direct Message";
    const resolvedChannelName = channelName || ChannelStore.getChannel(channelId)?.name || channelId;
    const scopeLabel = !guildId
        ? "Direct Message"
        : scope === "server"
            ? `Server: ${guildName}`
            : `Channel: #${resolvedChannelName} (${guildName})`;

    await runAnalysisSession({
        label: `@${shortName} (${msgCount}${skip > 0 ? `, +${skip}` : ""})`,
        title: `Behavior Analysis — ${targetDisplayName}`,
        getBaseSkill: () => settings.store.analysisSkillPrompt?.trim() || DEFAULT_ANALYSIS_SKILL,
        fetchAndFormat: async onProgress => {
            const discussion = await fetchUserDiscussion({
                guildId,
                channelId,
                userId,
                msgCount,
                skip,
                scope,
                includeReplies,
                onProgress
            });

            if (discussion.targetMessages.length === 0) {
                return {
                    transcript: "",
                    messageCount: 0,
                    emptyError: skip > 0
                        ? `No messages found for ${targetDisplayName} in ${scopeLabel} after skipping ${skip} messages.`
                        : `No messages found for ${targetDisplayName} in ${scopeLabel}.`
                };
            }

            const transcript = buildTranscript({
                targetUserId: userId,
                targetDisplayName,
                scopeLabel,
                skip,
                discussion,
                anonymize: settings.store.anonymizeUsernames
            });

            return { transcript, messageCount: discussion.targetMessages.length };
        }
    });
}

async function startChannelAnalysis(params: {
    channelId: string;
    msgCount: number;
    skip: number;
}) {
    const { channelId, msgCount, skip } = params;
    const channelObj = ChannelStore.getChannel(channelId);
    const guildName = channelObj?.guild_id ? GuildStore.getGuild(channelObj.guild_id)?.name : undefined;
    const shortChannel = channelObj?.name ? `#${channelObj.name}` : `ch:${channelId.slice(-6)}`;
    const channelLabel = guildName ? `${shortChannel} (${guildName})` : shortChannel;

    await runAnalysisSession({
        label: `${shortChannel.slice(0, 18)} (${msgCount}${skip > 0 ? `, +${skip}` : ""})`,
        title: `Channel Analysis — ${channelLabel}`,
        getBaseSkill: () => settings.store.channelSkillPrompt?.trim() || DEFAULT_CHANNEL_ANALYSIS_SKILL,
        fetchAndFormat: async onProgress => {
            if (channelObj && NON_TEXT_CONTAINER_TYPES.has(channelObj.type)) {
                return {
                    transcript: "",
                    messageCount: 0,
                    emptyError: `${shortChannel} is a Forum/Media/Category container without direct messages. Open or select a specific post/thread or text channel.`
                };
            }

            const slice = await fetchChannelMessages({
                channelId,
                msgCount,
                skip,
                onProgress
            });

            if (slice.messages.length === 0) {
                return {
                    transcript: "",
                    messageCount: 0,
                    emptyError: skip > 0
                        ? `No messages found in ${channelLabel} after skipping ${skip} messages (total available: ${slice.totalFetchedBeforeSlice}).`
                        : `No messages found in ${channelLabel}.`
                };
            }

            const transcript = buildChannelTranscript({
                channelLabel,
                skip,
                messages: slice.messages,
                anonymize: settings.store.anonymizeUsernames
            });

            return { transcript, messageCount: slice.messages.length };
        }
    });
}

interface UserContextProps {
    channel?: Channel;
    guildId?: string;
    user?: User;
}

const userContextMenuPatch: NavContextMenuPatchCallback = (children, { user, channel, guildId }: UserContextProps) => {
    if (!user) return;

    const resolvedChannelId = channel?.id ?? SelectedChannelStore.getChannelId();
    if (!resolvedChannelId) return;

    const resolvedGuildId = guildId ?? channel?.guild_id ?? SelectedGuildStore.getGuildId() ?? undefined;
    const resolvedChannelName = channel?.name ?? ChannelStore.getChannel(resolvedChannelId)?.name;

    children.push(
        <Menu.MenuItem
            id="vc-analyse-behavior"
            label="Analyse Behavior"
        >
            <Menu.MenuItem
                id="vc-ab-server-100"
                label={resolvedGuildId ? "Whole Server (Last 100)" : "This DM (Last 100)"}
                action={() => void startUserAnalysis({
                    userId: user.id,
                    msgCount: 100,
                    skip: 0,
                    scope: "server",
                    includeReplies: true,
                    guildId: resolvedGuildId,
                    channelId: resolvedChannelId,
                    channelName: resolvedChannelName
                })}
            />
            {resolvedGuildId && (
                <Menu.MenuItem
                    id="vc-ab-channel-100"
                    label="Current Channel (Last 100)"
                    action={() => void startUserAnalysis({
                        userId: user.id,
                        msgCount: 100,
                        skip: 0,
                        scope: "channel",
                        includeReplies: true,
                        guildId: resolvedGuildId,
                        channelId: resolvedChannelId,
                        channelName: resolvedChannelName
                    })}
                />
            )}
            <Menu.MenuItem
                id="vc-ab-server-250"
                label={resolvedGuildId ? "Whole Server (Last 250)" : "This DM (Last 250)"}
                action={() => void startUserAnalysis({
                    userId: user.id,
                    msgCount: 250,
                    skip: 0,
                    scope: "server",
                    includeReplies: true,
                    guildId: resolvedGuildId,
                    channelId: resolvedChannelId,
                    channelName: resolvedChannelName
                })}
            />
        </Menu.MenuItem>
    );
};

interface ChannelContextProps {
    channel?: Channel;
}

const channelContextMenuPatch: NavContextMenuPatchCallback = (children, { channel }: ChannelContextProps) => {
    if (!channel || NON_TEXT_CONTAINER_TYPES.has(channel.type)) return;

    children.push(
        <Menu.MenuItem
            id="vc-analyse-channel"
            label="Analyse Channel"
        >
            <Menu.MenuItem
                id="vc-ac-250"
                label="Last 250 Messages"
                action={() => void startChannelAnalysis({
                    channelId: channel.id,
                    msgCount: 250,
                    skip: 0
                })}
            />
            <Menu.MenuItem
                id="vc-ac-100"
                label="Last 100 Messages"
                action={() => void startChannelAnalysis({
                    channelId: channel.id,
                    msgCount: 100,
                    skip: 0
                })}
            />
            <Menu.MenuItem
                id="vc-ac-250-skip250"
                label="Older 250 (Skip 250)"
                action={() => void startChannelAnalysis({
                    channelId: channel.id,
                    msgCount: 250,
                    skip: 250
                })}
            />
        </Menu.MenuItem>
    );
};

export default definePlugin({
    name: "AnalyseBehavior",
    description: "Analyze a user's messages or an entire channel/thread for bad-faith debate tactics using Gemini or Ollama.",
    authors: [{ name: "LocalUser", id: 0n }],
    settings,

    contextMenus: {
        "user-context": userContextMenuPatch,
        "channel-context": channelContextMenuPatch,
        "thread-context": channelContextMenuPatch,
        "gdm-context": channelContextMenuPatch
    },

    commands: [
        {
            name: "analysebehavior",
            description: "Analyze a user's recent messages and replies for bad-faith behavior (local only)",
            inputType: ApplicationCommandInputType.BUILT_IN,
            options: [
                {
                    name: "user",
                    description: "The user whose messages you want to analyze",
                    type: ApplicationCommandOptionType.USER,
                    required: true
                },
                {
                    name: "msgcount",
                    description: "Number of target user messages to fetch (default: 100, max: 250)",
                    type: ApplicationCommandOptionType.INTEGER,
                    required: false
                },
                {
                    name: "skip",
                    description: "Skip the most recent X messages from this user (default: 0, max: 9975)",
                    type: ApplicationCommandOptionType.INTEGER,
                    required: false
                },
                {
                    name: "scope",
                    description: "Search across the whole server or only this channel (default: server)",
                    type: ApplicationCommandOptionType.STRING,
                    required: false,
                    choices: [
                        { name: "Whole Server", value: "server", label: "Whole Server" },
                        { name: "Current Channel", value: "channel", label: "Current Channel" }
                    ]
                },
                {
                    name: "includereplies",
                    description: "Include replies and surrounding channel context (default: true)",
                    type: ApplicationCommandOptionType.BOOLEAN,
                    required: false
                }
            ],

            async execute(args, ctx) {
                const userId = findOption<string>(args, "user");
                if (!userId) {
                    sendBotMessage(ctx.channel.id, { content: "Please select a valid user." });
                    return;
                }

                const rawCount = findOption<number>(args, "msgcount") ?? 100;
                const msgCount = Math.min(250, Math.max(1, Math.floor(rawCount)));
                const rawSkip = findOption<number>(args, "skip") ?? 0;
                const skip = Math.min(9975, Math.max(0, Math.floor(rawSkip)));
                const scope = (findOption<string>(args, "scope") ?? "server") as "server" | "channel";
                const includeReplies = findOption<boolean>(args, "includereplies") ?? true;

                await startUserAnalysis({
                    userId,
                    msgCount,
                    skip,
                    scope,
                    includeReplies,
                    guildId: ctx.guild?.id,
                    channelId: ctx.channel.id,
                    channelName: ctx.channel.name
                });
            }
        },
        {
            name: "analysechannel",
            description: "Analyze all participants in a channel or thread (default: last 250 messages)",
            inputType: ApplicationCommandInputType.BUILT_IN,
            options: [
                {
                    name: "channel",
                    description: "Channel or thread to analyze (defaults to current channel)",
                    type: ApplicationCommandOptionType.CHANNEL,
                    required: false
                },
                {
                    name: "channelid",
                    description: "Optional raw channel/thread ID (overrides channel picker)",
                    type: ApplicationCommandOptionType.STRING,
                    required: false
                },
                {
                    name: "skip",
                    description: "Skip the most recent X messages in the channel (default: 0, max: 5000)",
                    type: ApplicationCommandOptionType.INTEGER,
                    required: false
                },
                {
                    name: "msgcount",
                    description: "Number of messages to analyze (default: 250, max: 250)",
                    type: ApplicationCommandOptionType.INTEGER,
                    required: false
                }
            ],

            async execute(args, ctx) {
                const rawChannelId = findOption<string>(args, "channelid")?.trim();
                const pickedChannelId = findOption<string>(args, "channel");
                const targetChannelId = rawChannelId || pickedChannelId || ctx.channel.id;

                if (!/^\d{17,20}$/.test(targetChannelId)) {
                    sendBotMessage(ctx.channel.id, { content: "Invalid channel ID. Provide a numeric Discord channel/thread ID or use the channel picker." });
                    return;
                }

                const rawCount = findOption<number>(args, "msgcount") ?? 250;
                const msgCount = Math.min(250, Math.max(1, Math.floor(rawCount)));
                const rawSkip = findOption<number>(args, "skip") ?? 0;
                const skip = Math.min(5000, Math.max(0, Math.floor(rawSkip)));

                await startChannelAnalysis({
                    channelId: targetChannelId,
                    msgCount,
                    skip
                });
            }
        },
        {
            name: "lastanalysis",
            description: "Reopen recent analysis results (up to last 5 runs)",
            inputType: ApplicationCommandInputType.BUILT_IN,
            execute(_args, ctx) {
                if (analysisHistory.length === 0) {
                    sendBotMessage(ctx.channel.id, {
                        content: "No previous analysis in this session yet. Run `/analysebehavior`, `/analysechannel`, or right-click a user/channel first."
                    });
                    return;
                }
                openAnalysisModal([...analysisHistory], analysisHistory[0].id);
            }
        }
    ]
});
