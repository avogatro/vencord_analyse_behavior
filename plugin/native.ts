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
const STREAM_TIMEOUT_MS = 30 * 60 * 1000;

function postJsonStream(
    targetUrl: string,
    payload: string,
    timeoutMs: number,
    extraHeaders: Record<string, string> = {}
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
                    "Content-Length": String(Buffer.byteLength(payload)),
                    ...extraHeaders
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

function extractApiError(status: number, body: string, providerLabel: string): string {
    try {
        const parsed = JSON.parse(body);
        const msg = parsed?.error?.message || parsed?.error || parsed?.message || body;
        return `${providerLabel} API error (HTTP ${status}): ${typeof msg === "string" ? msg : JSON.stringify(msg)}`;
    } catch {
        return `${providerLabel} API error (HTTP ${status}): ${body.slice(0, 500)}`;
    }
}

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

        const { status, body } = await postJsonStream(`${cleanUrl}/api/chat`, payload, STREAM_TIMEOUT_MS);

        if (status < 200 || status >= 300) {
            return { ok: false, text: "", error: extractApiError(status, body, "Ollama") };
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

export async function analyzeWithOpenAICompat(
    _: IpcMainInvokeEvent,
    baseUrl: string,
    apiKey: string,
    model: string,
    systemPrompt: string,
    userContent: string
): Promise<LlmResult> {
    const cleanBase = (baseUrl.trim() || "http://localhost:1234/v1").replace(/\/+$/, "");
    const cleanModel = model.trim();
    if (!cleanModel) {
        return { ok: false, text: "", error: "Model name is empty for OpenAI-Compatible provider." };
    }

    const endpoint = cleanBase.endsWith("/chat/completions")
        ? cleanBase
        : `${cleanBase}/chat/completions`;

    const headers: Record<string, string> = {};
    if (apiKey.trim()) {
        headers.Authorization = `Bearer ${apiKey.trim()}`;
    }

    try {
        const payload = JSON.stringify({
            model: cleanModel,
            stream: true,
            temperature: 0.2,
            messages: [
                { role: "system", content: systemPrompt },
                { role: "user", content: userContent }
            ]
        });

        const { status, body } = await postJsonStream(endpoint, payload, STREAM_TIMEOUT_MS, headers);

        if (status < 200 || status >= 300) {
            return { ok: false, text: "", error: extractApiError(status, body, "OpenAI-Compatible") };
        }

        // Parse SSE stream (data: {...})
        let content = "";
        let streamError = "";
        let sawSse = false;

        for (const rawLine of body.split("\n")) {
            const line = rawLine.trim();
            if (!line.startsWith("data:")) continue;
            sawSse = true;
            const jsonStr = line.slice(5).trim();
            if (!jsonStr || jsonStr === "[DONE]") continue;

            try {
                const chunk = JSON.parse(jsonStr) as any;
                if (chunk?.error?.message) streamError = String(chunk.error.message);
                const delta = chunk?.choices?.[0]?.delta?.content;
                if (typeof delta === "string") {
                    content += delta;
                } else if (Array.isArray(delta)) {
                    content += delta.map((p: any) => p?.text ?? "").join("");
                }
            } catch {
                // Ignore non-JSON SSE line
            }
        }

        // Fallback if endpoint returned a single non-streamed JSON object
        if (!sawSse && body.trim().startsWith("{")) {
            try {
                const parsed = JSON.parse(body) as any;
                if (parsed?.error?.message) streamError = String(parsed.error.message);
                const msgContent = parsed?.choices?.[0]?.message?.content;
                if (typeof msgContent === "string") {
                    content = msgContent;
                } else if (Array.isArray(msgContent)) {
                    content = msgContent.map((p: any) => p?.text ?? "").join("");
                }
            } catch {
                // Ignore
            }
        }

        if (streamError && !content.trim()) {
            return { ok: false, text: "", error: `OpenAI-Compatible error: ${streamError}` };
        }

        const text = content.trim();
        if (!text) {
            return { ok: false, text: "", error: `Endpoint (${endpoint}) returned an empty response.` };
        }

        return { ok: true, text, usedModel: cleanModel };
    } catch (err: any) {
        const detail = err?.cause ? `${err} (${err.cause})` : String(err);
        return {
            ok: false,
            text: "",
            error: `OpenAI-Compatible request failed (${endpoint}): ${detail}`
        };
    }
}

export async function analyzeWithClaude(
    _: IpcMainInvokeEvent,
    baseUrl: string,
    apiKey: string,
    model: string,
    systemPrompt: string,
    userContent: string
): Promise<LlmResult> {
    const cleanKey = apiKey.trim();
    if (!cleanKey) {
        return { ok: false, text: "", error: "Claude API key is empty. Set it in AnalyseBehavior plugin settings." };
    }

    const cleanBase = (baseUrl.trim() || "https://api.anthropic.com").replace(/\/+$/, "");
    const endpoint = cleanBase.endsWith("/messages")
        ? cleanBase
        : cleanBase.endsWith("/v1")
            ? `${cleanBase}/messages`
            : `${cleanBase}/v1/messages`;
    const cleanModel = model.trim() || "claude-sonnet-5-5";

    try {
        const payload = JSON.stringify({
            model: cleanModel,
            max_tokens: 8192,
            temperature: 0.2,
            stream: true,
            system: systemPrompt,
            messages: [
                { role: "user", content: userContent }
            ]
        });

        const { status, body } = await postJsonStream(endpoint, payload, STREAM_TIMEOUT_MS, {
            "x-api-key": cleanKey,
            "anthropic-version": "2023-06-01"
        });

        if (status < 200 || status >= 300) {
            return { ok: false, text: "", error: extractApiError(status, body, "Claude") };
        }

        let content = "";
        let streamError = "";
        let sawSse = false;

        for (const rawLine of body.split("\n")) {
            const line = rawLine.trim();
            if (!line.startsWith("data:")) continue;
            sawSse = true;
            const jsonStr = line.slice(5).trim();
            if (!jsonStr || jsonStr === "[DONE]") continue;

            try {
                const evt = JSON.parse(jsonStr) as any;
                if (evt?.type === "error" || evt?.error) {
                    streamError = String(evt?.error?.message || evt?.error || "Unknown stream error");
                }
                if (evt?.type === "content_block_delta" && evt?.delta?.type === "text_delta" && evt?.delta?.text) {
                    content += evt.delta.text;
                }
            } catch {
                // Ignore
            }
        }

        // Fallback for non-streamed JSON response
        if (!sawSse && body.trim().startsWith("{")) {
            try {
                const parsed = JSON.parse(body) as any;
                if (parsed?.error?.message) streamError = String(parsed.error.message);
                if (Array.isArray(parsed?.content)) {
                    content = parsed.content
                        .filter((b: any) => b?.type === "text" && b?.text)
                        .map((b: any) => b.text)
                        .join("");
                }
            } catch {
                // Ignore
            }
        }

        if (streamError && !content.trim()) {
            return { ok: false, text: "", error: `Claude error: ${streamError}` };
        }

        const text = content.trim();
        if (!text) {
            return { ok: false, text: "", error: "Claude returned an empty response." };
        }

        return { ok: true, text, usedModel: cleanModel };
    } catch (err: any) {
        const detail = err?.cause ? `${err} (${err.cause})` : String(err);
        return {
            ok: false,
            text: "",
            error: `Claude request failed (${endpoint}): ${detail}`
        };
    }
}
