/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./styles.css";

import { ApplicationCommandInputType, ApplicationCommandOptionType, findOption, sendBotMessage } from "@api/Commands";
import { definePluginSettings } from "@api/Settings";
import { Button } from "@components/Button";
import { Heading } from "@components/Heading";
import { Paragraph } from "@components/Paragraph";
import definePlugin, { OptionType, PluginNative, PluginSettingComponentProps } from "@utils/types";
import { GuildStore, React, showToast, TextArea, UserStore, useState } from "@webpack/common";

import { DEFAULT_ANALYSIS_SKILL } from "./defaultSkill";
import { fetchUserDiscussion } from "./fetcher";
import { buildTranscript } from "./formatter";
import { createAnalysisController, openAnalysisModal } from "./ResultModal";

const Native = VencordNative.pluginHelpers.AnalyseBehavior as PluginNative<typeof import("./native")>;

let lastAnalysis: {
    title: string;
    subscribe: ReturnType<typeof createAnalysisController>["subscribe"];
    onResend: () => void;
} | null = null;

export const settings = definePluginSettings({
    provider: {
        type: OptionType.SELECT,
        description: "LLM provider used to analyze discussions",
        options: [
            { label: "Gemini API", value: "gemini", default: true },
            { label: "Ollama (Local)", value: "ollama" }
        ]
    },
    geminiApiKey: {
        type: OptionType.STRING,
        description: "Google Gemini API key (used when Provider is Gemini API)",
        default: ""
    },
    geminiModel: {
        type: OptionType.STRING,
        description: "Gemini model name (e.g., gemini-3.5-flash-lite, gemini-3.8-flash, gemini-4-hydrogen)",
        default: "gemini-3.8-flash"
    },
    ollamaUrl: {
        type: OptionType.STRING,
        description: "Ollama base URL (used when Provider is Ollama)",
        default: "http://localhost:11434"
    },
    ollamaModel: {
        type: OptionType.STRING,
        description: "Ollama model name (e.g., gemma4:latest, qwen3.5:9b)",
        default: "gemma4:latest"
    },
    ollamaNumCtx: {
        type: OptionType.NUMBER,
        description: "Ollama context window size (num_ctx). Keep >= 16384 for 100 messages.",
        default: 32768
    },
    anonymizeUsernames: {
        type: OptionType.BOOLEAN,
        description: "Replace usernames with TargetUser / OtherUser_1 before sending to the LLM",
        default: false
    },
    customFocus: {
        type: OptionType.STRING,
        description: "Optional extra focus/rules appended to the analysis skill (e.g., 'Watch for sealioning or rule-lawyering')",
        default: ""
    },
    analysisSkillPrompt: {
        type: OptionType.COMPONENT,
        default: DEFAULT_ANALYSIS_SKILL,
        component: SkillPromptEditor
    }
});

function SkillPromptEditor({ setValue }: PluginSettingComponentProps) {
    const initial = settings.store.analysisSkillPrompt;
    const [draft, setDraft] = useState<string>(initial ?? DEFAULT_ANALYSIS_SKILL);

    const handleChange = (val: string) => {
        setDraft(val);
        setValue(val);
    };

    const handleReset = () => {
        setDraft(DEFAULT_ANALYSIS_SKILL);
        setValue(DEFAULT_ANALYSIS_SKILL);
        showToast("Analysis skill prompt reset to built-in default!");
    };

    return (
        <div>
            <Heading tag="h5" style={{ marginBottom: 4 }}>
                Analysis Skill (System Prompt)
            </Heading>
            <Paragraph style={{ marginBottom: 8, opacity: 0.8 }}>
                Defines how bad-faith behavior is analyzed. If left empty, the built-in default skill is used automatically at runtime.
            </Paragraph>
            <TextArea
                value={draft}
                placeholder="Leave blank to use built-in default skill, or click Reset to Default below..."
                rows={12}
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

export default definePlugin({
    name: "AnalyseBehavior",
    description: "Analyze a user's recent Discord messages and replies for bad-faith debate tactics using Gemini or Ollama.",
    authors: [{ name: "LocalUser", id: 0n }],
    settings,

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
                    description: "Include messages they replied to and replies from others (default: true)",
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

                const targetUser = UserStore.getUser(userId);
                const targetDisplayName = targetUser
                    ? (targetUser.globalName ? `${targetUser.globalName} (@${targetUser.username})` : `@${targetUser.username}`)
                    : userId;

                const guildId = ctx.guild?.id;
                const guildName = guildId ? (GuildStore.getGuild(guildId)?.name ?? "Server") : "Direct Message";
                const scopeLabel = !guildId
                    ? "Direct Message"
                    : scope === "server"
                        ? `Server: ${guildName}`
                        : `Channel: #${ctx.channel.name} (${guildName})`;

                const controller = createAnalysisController();
                let cachedTranscript = "";
                let cachedMsgCount = 0;
                let isRunning = false;

                const runLlmAnalysis = async (transcript: string, fetchedCount: number) => {
                    isRunning = true;
                    try {
                        const provider = settings.store.provider || "gemini";
                        controller.update({
                            status: "loading",
                            error: undefined,
                            progress: `Analyzing ${fetchedCount} messages with ${provider === "ollama" ? "Ollama" : "Gemini"}...`,
                            transcript
                        });

                        const baseSkill = settings.store.analysisSkillPrompt?.trim() || DEFAULT_ANALYSIS_SKILL;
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
                            : await Native.analyzeWithGemini(
                                settings.store.geminiApiKey,
                                settings.store.geminiModel,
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
                                showToast("Behaviour analysis failed — run /lastanalysis to view or resend.");
                            }
                            return;
                        }

                        controller.update({
                            status: "done",
                            report: result.text,
                            transcript
                        });
                        if (!controller.isModalOpen()) {
                            showToast("Behaviour analysis ready — run /lastanalysis to view.");
                        }
                    } catch (err: any) {
                        controller.update({
                            status: "error",
                            transcript,
                            error: err?.message ? `${err.message}` : String(err)
                        });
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
                        const discussion = await fetchUserDiscussion({
                            guildId,
                            channelId: ctx.channel.id,
                            userId,
                            msgCount,
                            skip,
                            scope,
                            includeReplies,
                            onProgress: progress => controller.update({ progress })
                        });

                        if (discussion.targetMessages.length === 0) {
                            isRunning = false;
                            controller.update({
                                status: "error",
                                error: skip > 0
                                    ? `No messages found for ${targetDisplayName} in ${scopeLabel} after skipping ${skip} messages.`
                                    : `No messages found for ${targetDisplayName} in ${scopeLabel}.`
                            });
                            return;
                        }

                        cachedMsgCount = discussion.targetMessages.length;
                        cachedTranscript = buildTranscript({
                            targetUserId: userId,
                            targetDisplayName,
                            scopeLabel,
                            skip,
                            discussion,
                            anonymize: settings.store.anonymizeUsernames
                        });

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

                const modalTitle = `Behavior Analysis — ${targetDisplayName}`;
                lastAnalysis = {
                    title: modalTitle,
                    subscribe: controller.subscribe,
                    onResend: handleResend
                };

                openAnalysisModal(
                    modalTitle,
                    controller.subscribe,
                    handleResend
                );

                await runFullPipeline();
            }
        },
        {
            name: "lastanalysis",
            description: "Reopen the most recent /analysebehavior result or in-progress modal",
            inputType: ApplicationCommandInputType.BUILT_IN,
            execute(_args, ctx) {
                if (!lastAnalysis) {
                    sendBotMessage(ctx.channel.id, {
                        content: "No previous analysis in this session yet. Run `/analysebehavior` first."
                    });
                    return;
                }
                openAnalysisModal(lastAnalysis.title, lastAnalysis.subscribe, lastAnalysis.onResend);
            }
        }
    ]
});
