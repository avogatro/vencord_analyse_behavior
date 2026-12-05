/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { IpcMainInvokeEvent } from "electron";
import * as http from "node:http";
import * as https from "node:https";

export interface LlmResult {
    ok: boolean;
    text: string;
    usedModel?: string;
    error?: string;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

async function callGeminiOnce(
    apiKey: string,
    model: string,
    systemPrompt: string,
    userContent: string
): Promise<{ ok: boolean; status: number; text: string; error?: string }> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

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
            return { ok: false, status: res.status, text: "", error: `Gemini API error (${model}, HTTP ${res.status}): ${msg}` };
        }

        const candidate = data?.candidates?.[0];
        const parts = candidate?.content?.parts;
        const text = Array.isArray(parts)
            ? parts.map((p: any) => p?.text ?? "").join("").trim()
            : "";

        if (!text) {
            const reason = candidate?.finishReason || data?.promptFeedback?.blockReason || "Empty response";
            return { ok: false, status: res.status, text: "", error: `Gemini (${model}) returned no text (${reason}).` };
        }

        return { ok: true, status: res.status, text };
    } catch (err) {
        return { ok: false, status: -1, text: "", error: `Gemini request failed (${model}): ${String(err)}` };
    }
}

async function callGeminiWithRetry(
    apiKey: string,
    model: string,
    systemPrompt: string,
    userContent: string,
    maxRetries: number
) {
    let lastRes = await callGeminiOnce(apiKey, model, systemPrompt, userContent);
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        if (lastRes.ok || !RETRYABLE_STATUSES.has(lastRes.status)) {
            return lastRes;
        }
        await sleep(1500 * attempt);
        lastRes = await callGeminiOnce(apiKey, model, systemPrompt, userContent);
    }
    return lastRes;
}

export async function analyzeWithGemini(
    _: IpcMainInvokeEvent,
    apiKey: string,
    model: string,
    fallbackModel: string,
    systemPrompt: string,
    userContent: string
): Promise<LlmResult> {
    const cleanKey = apiKey.trim();
    if (!cleanKey) {
        return { ok: false, text: "", error: "Gemini API key is empty. Set it in AnalyseBehavior plugin settings." };
    }

    const primaryModel = model.trim() || "gemini-3.8-flash";
    const primaryRes = await callGeminiWithRetry(cleanKey, primaryModel, systemPrompt, userContent, 2);

    if (primaryRes.ok) {
        return { ok: true, text: primaryRes.text, usedModel: primaryModel };
    }

    const cleanFallback = fallbackModel.trim();
    if (cleanFallback && cleanFallback !== primaryModel && RETRYABLE_STATUSES.has(primaryRes.status)) {
        const fallbackRes = await callGeminiWithRetry(cleanKey, cleanFallback, systemPrompt, userContent, 1);
        if (fallbackRes.ok) {
            return {
                ok: true,
                text: fallbackRes.text,
                usedModel: `${cleanFallback} (fallback from ${primaryModel})`
            };
        }
        return {
            ok: false,
            text: "",
            error: `${primaryRes.error}\nFallback (${cleanFallback}) also failed: ${fallbackRes.error}`
        };
    }

    return { ok: false, text: "", error: primaryRes.error };
}

function postJsonStream(
    targetUrl: string,
    payload: string,
    timeoutMs: number
): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
        const parsed = new URL(targetUrl);
        const client = parsed.protocol === "https:" ? https : http;

        const req = client.request(
            parsed,
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Content-Length": Buffer.byteLength(payload)
                }
            },
            res => {
                const chunks: Buffer[] = [];
                res.on("data", (chunk: Buffer) => chunks.push(chunk));
                res.on("end", () => {
                    resolve({
                        status: res.statusCode ?? 0,
                        body: Buffer.concat(chunks).toString("utf8")
                    });
                });
                res.on("error", reject);
            }
        );

        req.setTimeout(timeoutMs, () => {
            req.destroy(new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`));
        });
        req.on("error", reject);
        req.write(payload);
        req.end();
    });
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
        // Use node:http/https + stream: true with a 30-min timeout to bypass Node fetch's 5-min headersTimeout
        const payload = JSON.stringify({
            model: cleanModel,
            stream: true,
            options: {
                num_ctx: contextSize,
                temperature: 0.2
            },
            messages: [
                { role: "system", content: systemPrompt },
                { role: "user", content: userContent }
            ]
        });

        const { status, body } = await postJsonStream(`${cleanUrl}/api/chat`, payload, 30 * 60 * 1000);

        if (status < 200 || status >= 300) {
            try {
                const errObj = JSON.parse(body);
                return { ok: false, text: "", error: `Ollama API error (HTTP ${status}): ${errObj?.error || body}` };
            } catch {
                return { ok: false, text: "", error: `Ollama API error (HTTP ${status}): ${body}` };
            }
        }

        let content = "";
        let lastError = "";
        for (const line of body.split("\n")) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
                const chunk = JSON.parse(trimmed) as any;
                if (chunk?.error) lastError = String(chunk.error);
                if (chunk?.message?.content) content += chunk.message.content;
            } catch {
                // Ignore partial/malformed trailing line
            }
        }

        if (lastError && !content.trim()) {
            return { ok: false, text: "", error: `Ollama API error: ${lastError}` };
        }

        const text = content.trim();
        if (!text) {
            return { ok: false, text: "", error: "Ollama returned an empty response." };
        }

        return { ok: true, text, usedModel: cleanModel };
    } catch (err: any) {
        const detail = err?.cause ? `${err} (${err.cause})` : String(err);
        return {
            ok: false,
            text: "",
            error: `Ollama request failed (${cleanUrl}): ${detail}. Is Ollama running?`
        };
    }
}
