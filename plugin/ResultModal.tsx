/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { Heading } from "@components/Heading";
import { copyWithToast } from "@utils/discord";
import { saveFile } from "@utils/web";
import type { RenderModalProps } from "@vencord/discord-types";
import { Modal, openModal, Parser, React, showToast, useEffect, useState } from "@webpack/common";

export interface AnalysisState {
    status: "loading" | "done" | "error";
    progress: string;
    report: string;
    transcript: string;
    usedModel?: string;
    error?: string;
}

type Subscriber = (state: AnalysisState) => void;

export interface AnalysisSession {
    id: string;
    label: string;
    title: string;
    subscribe: (fn: Subscriber) => () => void;
    onResend: () => void;
}

export function createAnalysisController() {
    let state: AnalysisState = {
        status: "loading",
        progress: "Starting analysis...",
        report: "",
        transcript: ""
    };

    const subscribers = new Set<Subscriber>();
    let modalOpenCount = 0;

    const update = (patch: Partial<AnalysisState>) => {
        state = { ...state, ...patch };
        for (const fn of subscribers) fn(state);
    };

    const subscribe = (fn: Subscriber) => {
        subscribers.add(fn);
        modalOpenCount++;
        fn(state);
        return () => {
            subscribers.delete(fn);
            modalOpenCount = Math.max(0, modalOpenCount - 1);
        };
    };

    const isModalOpen = () => modalOpenCount > 0;

    return { update, subscribe, isModalOpen };
}

function sanitizeFileSlug(text: string): string {
    return text
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 48) || "report";
}

function renderTranscriptLines(transcript: string) {
    const lines = transcript.split("\n");
    return (
        <div className="vc-ab-transcript-box">
            {lines.map((line, idx) => {
                if (!line.trim()) {
                    return <div key={idx} className="vc-ab-tx-spacer" />;
                }
                if (line.trim() === "---") {
                    return <hr key={idx} className="vc-ab-tx-divider" />;
                }
                if (line.startsWith("# ") || line.startsWith("Target:") || line.startsWith("Scope:") || line.startsWith("Channel:") || line.startsWith("Participants:") || line.startsWith("Skipped Most Recent:") || line.startsWith("Messages Analyzed:")) {
                    return <div key={idx} className="vc-ab-tx-header">{line}</div>;
                }
                if (line.trimStart().startsWith("↳ Replying to ")) {
                    return <div key={idx} className="vc-ab-tx-reply-to">{line.trimStart()}</div>;
                }
                if (line.trimStart().startsWith("↑ Preceding msg from ")) {
                    return <div key={idx} className="vc-ab-tx-preceding">{line.trimStart()}</div>;
                }
                if (line.trimStart().startsWith("↩ Reply from ")) {
                    return <div key={idx} className="vc-ab-tx-reply-from">{line.trimStart()}</div>;
                }
                if (line.trimStart().startsWith("↓ Next msg from ")) {
                    return <div key={idx} className="vc-ab-tx-following">{line.trimStart()}</div>;
                }

                // Highlight [timestamp] [channel] prefix slightly softer than the message body
                const match = line.match(/^(\[[^\]]+\]\s+\[[^\]]+\]\s+)(.*)$/);
                if (match) {
                    return (
                        <div key={idx} className="vc-ab-tx-line">
                            <span className="vc-ab-tx-meta">{match[1]}</span>
                            <span>{match[2]}</span>
                        </div>
                    );
                }

                return <div key={idx} className="vc-ab-tx-line">{line}</div>;
            })}
        </div>
    );
}

function AnalysisModal({
    modalProps,
    sessions,
    initialSessionId
}: {
    modalProps: RenderModalProps;
    sessions: AnalysisSession[];
    initialSessionId: string;
}) {
    const [selectedId, setSelectedId] = useState<string>(initialSessionId);
    const activeSession = sessions.find(s => s.id === selectedId) ?? sessions[0];

    const [state, setState] = useState<AnalysisState>({
        status: "loading",
        progress: "Starting analysis...",
        report: "",
        transcript: ""
    });
    const [activeTab, setActiveTab] = useState<"report" | "transcript">("report");

    useEffect(() => {
        if (!activeSession) return;
        return activeSession.subscribe(setState);
    }, [activeSession?.id]);

    const handleSaveMarkdown = () => {
        if (!activeSession) return;
        const body = state.report
            ? `# ${activeSession.title}\n${state.usedModel ? `*Model: ${state.usedModel}*\n` : ""}\n${state.report}\n`
            : state.transcript;
        if (!body) return;

        const dateTag = new Date().toISOString().slice(0, 10);
        const filename = `behaviour-${sanitizeFileSlug(activeSession.label)}-${dateTag}.md`;
        saveFile(new File([body], filename, { type: "text/markdown;charset=utf-8" }));
        showToast({ text: `Saved ${filename}`, variant: "success" });
    };

    const actions = [
        {
            text: "Close",
            variant: "secondary" as const,
            onClick: modalProps.onClose
        },
        ...(activeSession?.onResend ? [{
            text: state.transcript ? "Resend" : "Retry",
            variant: "secondary" as const,
            disabled: state.status === "loading",
            onClick: activeSession.onResend
        }] : []),
        {
            text: "Save .md",
            variant: "secondary" as const,
            disabled: !state.report && !state.transcript,
            onClick: handleSaveMarkdown
        },
        {
            text: "Copy Transcript",
            variant: "secondary" as const,
            disabled: !state.transcript,
            onClick: () => copyWithToast(state.transcript, "Raw transcript copied to clipboard!")
        },
        {
            text: "Copy Report",
            variant: "primary" as const,
            disabled: !state.report,
            onClick: () => copyWithToast(state.report, "Analysis report copied to clipboard!")
        }
    ];

    return (
        <Modal
            {...modalProps}
            title={activeSession?.title ?? "Behavior Analysis"}
            subtitle={state.usedModel ? `Model: ${state.usedModel}` : undefined}
            size="lg"
            actions={actions}
        >
            <div className="vc-ab-content">
                {sessions.length > 1 && (
                    <div className="vc-ab-history-bar">
                        <span className="vc-ab-history-label">History:</span>
                        {sessions.map(session => (
                            <Button
                                key={session.id}
                                size="xs"
                                variant={session.id === activeSession?.id ? "primary" : "secondary"}
                                onClick={() => setSelectedId(session.id)}
                            >
                                {session.label}
                            </Button>
                        ))}
                    </div>
                )}

                {state.status === "loading" && (
                    <div className="vc-ab-status">
                        {state.progress}
                    </div>
                )}

                {state.status === "error" && (
                    <>
                        <div className="vc-ab-error">
                            <div>{state.error || "An unknown error occurred."}</div>
                            {activeSession?.onResend && (
                                <div className="vc-ab-error-actions">
                                    <Button size="small" variant="primary" onClick={activeSession.onResend}>
                                        {state.transcript ? "Resend to LLM" : "Retry Fetch"}
                                    </Button>
                                </div>
                            )}
                        </div>
                        {state.transcript && (
                            <div style={{ marginTop: 12 }}>
                                <div className="vc-ab-tabs">
                                    <Heading tag="h5" style={{ margin: 0 }}>
                                        Fetched Transcript (Ready to Resend)
                                    </Heading>
                                </div>
                                {renderTranscriptLines(state.transcript)}
                            </div>
                        )}
                    </>
                )}

                {state.status === "done" && (
                    <>
                        <div className="vc-ab-tabs">
                            <Button
                                size="small"
                                variant={activeTab === "report" ? "primary" : "secondary"}
                                onClick={() => setActiveTab("report")}
                            >
                                Analysis Report
                            </Button>
                            <Button
                                size="small"
                                variant={activeTab === "transcript" ? "primary" : "secondary"}
                                onClick={() => setActiveTab("transcript")}
                            >
                                Raw Transcript
                            </Button>
                        </div>

                        {activeTab === "report" ? (
                            <div className="vc-ab-report-card">
                                {Parser.parse(state.report, false)}
                            </div>
                        ) : (
                            renderTranscriptLines(state.transcript)
                        )}
                    </>
                )}
            </div>
        </Modal>
    );
}

export function openAnalysisModal(sessions: AnalysisSession[], initialSessionId: string) {
    openModal(props => (
        <ErrorBoundary>
            <AnalysisModal modalProps={props} sessions={sessions} initialSessionId={initialSessionId} />
        </ErrorBoundary>
    ));
}
