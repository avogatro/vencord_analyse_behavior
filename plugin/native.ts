/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { IpcMainInvokeEvent } from "electron";

export interface LlmResult {
    ok: boolean;
    text: string;
    error?: string;
}

export async function analyzeWithGemini(
    _: IpcMainInvokeEvent,
    apiKey: string,
    model: string,
    systemPrompt: string,
    userContent: string
): Promise<LlmResult> {
    if (!apiKey.trim()) {
        return { ok: false, text: "", error: "Gemini API key is empty. Set it in AnalyseBehavior plugin settings." };
    }

    const cleanModel = model.trim() || "gemini-3.8-flash";
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent?key=${encodeURIComponent(apiKey.trim())}`;

    try {
        const res = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                systemInstruction: {
                    parts: [{ text: systemPrompt }]
                },
                contents: [
                    {
                        role: "user",
                        parts: [{ text: userContent }]
                    }
                ],
                generationConfig: {
                    temperature: 0.2
                }
            })
        });

        const data = await res.json() as any;

        if (!res.ok) {
            const msg = data?.error?.message || `HTTP ${res.status}`;
            return { ok: false, text: "", error: `Gemini API error: ${msg}` };
        }

        const candidate = data?.candidates?.[0];
        const parts = candidate?.content?.parts;
        const text = Array.isArray(parts)
            ? parts.map((p: any) => p?.text ?? "").join("").trim()
            : "";

        if (!text) {
            const reason = candidate?.finishReason || data?.promptFeedback?.blockReason || "Empty response";
            return { ok: false, text: "", error: `Gemini returned no text (${reason}).` };
        }

        return { ok: true, text };
    } catch (err) {
        return { ok: false, text: "", error: `Gemini request failed: ${String(err)}` };
    }
}

export async function analyzeWithOllama(
    _: IpcMainInvokeEvent,
    baseUrl: string,
    model: string,
    numCtx: number,
    systemPrompt: string,
    userContent: string
): Promise<LlmResult> {
    const cleanUrl = (baseUrl.trim() || "http://localhost:11434").replace(/\/+$/, "");
    const cleanModel = model.trim() || "gemma4:latest";
    const contextSize = Number.isFinite(numCtx) && numCtx >= 2048 ? Math.floor(numCtx) : 32768;

    try {
        const res = await fetch(`${cleanUrl}/api/chat`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                model: cleanModel,
                stream: false,
                options: {
                    num_ctx: contextSize,
                    temperature: 0.2
                },
                messages: [
                    { role: "system", content: systemPrompt },
                    { role: "user", content: userContent }
                ]
            })
        });

        const data = await res.json() as any;

        if (!res.ok) {
            const msg = data?.error || `HTTP ${res.status}`;
            return { ok: false, text: "", error: `Ollama API error: ${msg}` };
        }

        const text = data?.message?.content?.trim() || "";
        if (!text) {
            return { ok: false, text: "", error: "Ollama returned an empty response." };
        }

        return { ok: true, text };
    } catch (err) {
        return {
            ok: false,
            text: "",
            error: `Ollama request failed (${cleanUrl}): ${String(err)}. Is Ollama running?`
        };
    }
}
