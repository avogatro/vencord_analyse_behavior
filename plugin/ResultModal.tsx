/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { Heading } from "@components/Heading";
import { copyWithToast } from "@utils/discord";
import { ModalCloseButton, ModalContent, ModalFooter, ModalHeader, ModalProps, ModalRoot, ModalSize, openModal } from "@utils/modal";
import { Parser, React, useEffect, useState } from "@webpack/common";

export interface AnalysisState {
    status: "loading" | "done" | "error";
    progress: string;
    report: string;
    transcript: string;
    error?: string;
}

type Subscriber = (state: AnalysisState) => void;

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
                if (line.startsWith("# ") || line.startsWith("Target:") || line.startsWith("Scope:") || line.startsWith("Skipped Most Recent:") || line.startsWith("Messages Analyzed:")) {
                    return <div key={idx} className="vc-ab-tx-header">{line}</div>;
                }
                if (line.trimStart().startsWith("↳ Replying to ")) {
                    return <div key={idx} className="vc-ab-tx-reply-to">{line.trimStart()}</div>;
                }
                if (line.trimStart().startsWith("↩ Reply from ")) {
                    return <div key={idx} className="vc-ab-tx-reply-from">{line.trimStart()}</div>;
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
    title,
    subscribe,
    onResend
}: {
    modalProps: ModalProps;
    title: string;
    subscribe: (fn: Subscriber) => () => void;
    onResend?: () => void;
}) {
    const [state, setState] = useState<AnalysisState>({
        status: "loading",
        progress: "Starting analysis...",
        report: "",
        transcript: ""
    });
    const [activeTab, setActiveTab] = useState<"report" | "transcript">("report");

    useEffect(() => subscribe(setState), [subscribe]);

    return (
        <ModalRoot {...modalProps} size={ModalSize.LARGE}>
            <ModalHeader>
                <Heading tag="h2" style={{ margin: 0, flexGrow: 1 }}>
                    {title}
                </Heading>
                <ModalCloseButton onClick={modalProps.onClose} />
            </ModalHeader>

            <ModalContent className="vc-ab-content">
                {state.status === "loading" && (
                    <div className="vc-ab-status">
                        {state.progress}
                    </div>
                )}

                {state.status === "error" && (
                    <>
                        <div className="vc-ab-error">
                            <div>{state.error || "An unknown error occurred."}</div>
                            {onResend && (
                                <div className="vc-ab-error-actions">
                                    <Button size="small" variant="primary" onClick={onResend}>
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
            </ModalContent>

            <ModalFooter>
                <div className="vc-ab-footer">
                    <div className="vc-ab-footer-actions">
                        <Button
                            size="small"
                            variant="primary"
                            disabled={!state.report}
                            onClick={() => copyWithToast(state.report, "Analysis report copied to clipboard!")}
                        >
                            Copy Report
                        </Button>
                        <Button
                            size="small"
                            variant="secondary"
                            disabled={!state.transcript}
                            onClick={() => copyWithToast(state.transcript, "Raw transcript copied to clipboard!")}
                        >
                            Copy Transcript
                        </Button>
                        {onResend && (
                            <Button
                                size="small"
                                variant="secondary"
                                disabled={state.status === "loading"}
                                onClick={onResend}
                            >
                                {state.transcript ? "Resend" : "Retry"}
                            </Button>
                        )}
                    </div>
                    <Button
                        size="small"
                        variant="link"
                        onClick={modalProps.onClose}
                    >
                        Close
                    </Button>
                </div>
            </ModalFooter>
        </ModalRoot>
    );
}

export function openAnalysisModal(
    title: string,
    subscribe: (fn: Subscriber) => () => void,
    onResend?: () => void
) {
    openModal(props => (
        <ErrorBoundary>
            <AnalysisModal modalProps={props} title={title} subscribe={subscribe} onResend={onResend} />
        </ErrorBoundary>
    ));
}
