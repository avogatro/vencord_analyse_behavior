/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { MessageStore, RestAPI } from "@webpack/common";

export interface RawDiscordUser {
    id: string;
    username: string;
    global_name?: string | null;
}

export interface RawDiscordAttachment {
    filename?: string;
    content_type?: string;
}

export interface RawDiscordEmbed {
    title?: string;
    url?: string;
    description?: string;
}

export interface RawDiscordMessage {
    id: string;
    channel_id: string;
    author: RawDiscordUser;
    content: string;
    timestamp: string;
    edited_timestamp?: string | null;
    attachments?: RawDiscordAttachment[];
    embeds?: RawDiscordEmbed[];
    message_reference?: {
        message_id?: string;
        channel_id?: string;
        guild_id?: string;
    };
    referenced_message?: RawDiscordMessage | null;
    hit?: boolean;
}

export interface FetchedDiscussion {
    targetMessages: RawDiscordMessage[];
    repliesFromOthers: Map<string, RawDiscordMessage[]>;
    resolvedParents: Map<string, RawDiscordMessage>;
}

const PAGE_SIZE = 25;
const PAGE_DELAY_MS = 600;
const PARENT_FETCH_DELAY_MS = 350;
const MAX_PARENT_FETCHES = 40;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function restGetWithRetry(
    url: string,
    query: Record<string, string | number>,
    maxRetries = 3
): Promise<any> {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            const res = await RestAPI.get({ url, query });
            // Discord returns 202 while search index is warming up
            if (res.status === 202) {
                const retryAfterSec = Number(res.body?.retry_after ?? 2);
                await sleep(Math.max(retryAfterSec * 1000, 1500));
                continue;
            }
            return res.body;
        } catch (err: any) {
            if (err?.status === 429 && attempt < maxRetries) {
                const retryAfterSec = Number(err?.body?.retry_after ?? 2);
                await sleep(Math.max(retryAfterSec * 1000, 1500));
                continue;
            }
            throw err;
        }
    }
    throw new Error("Discord API request timed out after retries.");
}

function extractHits(searchBody: any): RawDiscordMessage[] {
    const groups = searchBody?.messages;
    if (!Array.isArray(groups)) return [];

    const hits: RawDiscordMessage[] = [];
    for (const group of groups) {
        if (Array.isArray(group)) {
            const hit = group.find((m: RawDiscordMessage) => m?.hit) ?? group[0];
            if (hit) hits.push(hit);
        } else if (group && typeof group === "object") {
            hits.push(group);
        }
    }
    return hits;
}

function fromMessageStore(channelId: string, messageId: string): RawDiscordMessage | null {
    const storeMsg = MessageStore.getMessage(channelId, messageId) as any;
    if (!storeMsg) return null;

    const ts = typeof storeMsg.timestamp === "string"
        ? storeMsg.timestamp
        : storeMsg.timestamp?.toISOString?.() ?? new Date().toISOString();

    const editedTs = storeMsg.editedTimestamp
        ? (typeof storeMsg.editedTimestamp === "string"
            ? storeMsg.editedTimestamp
            : storeMsg.editedTimestamp?.toISOString?.() ?? null)
        : null;

    return {
        id: storeMsg.id,
        channel_id: storeMsg.channel_id ?? channelId,
        author: {
            id: storeMsg.author?.id ?? "unknown",
            username: storeMsg.author?.username ?? "UnknownUser",
            global_name: storeMsg.author?.globalName ?? storeMsg.author?.global_name ?? null
        },
        content: storeMsg.content ?? "",
        timestamp: ts,
        edited_timestamp: editedTs,
        attachments: storeMsg.attachments,
        embeds: storeMsg.embeds
    };
}

export async function fetchUserDiscussion(options: {
    guildId?: string;
    channelId: string;
    userId: string;
    msgCount: number;
    skip?: number;
    scope: "server" | "channel";
    includeReplies: boolean;
    onProgress?: (status: string) => void;
}): Promise<FetchedDiscussion> {
    const { guildId, channelId, userId, msgCount, skip = 0, scope, includeReplies, onProgress } = options;

    const searchUrl = guildId
        ? `/guilds/${guildId}/messages/search`
        : `/channels/${channelId}/messages/search`;

    const baseQuery: Record<string, string | number> = {};
    if (guildId && scope === "channel") {
        baseQuery.channel_id = channelId;
    }

    // 1. Fetch target user's messages
    const targetMessages: RawDiscordMessage[] = [];
    const seenIds = new Set<string>();
    let offset = Math.min(9975, Math.max(0, Math.floor(skip)));

    while (targetMessages.length < msgCount && offset <= 9975) {
        onProgress?.(`Fetching user messages (${targetMessages.length}/${msgCount}, offset ${offset})...`);

        const body = await restGetWithRetry(searchUrl, {
            ...baseQuery,
            author_id: userId,
            offset
        });

        const hits = extractHits(body);
        if (hits.length === 0) break;

        for (const msg of hits) {
            if (!seenIds.has(msg.id)) {
                seenIds.add(msg.id);
                targetMessages.push(msg);
                if (targetMessages.length >= msgCount) break;
            }
        }

        if (hits.length < PAGE_SIZE) break;
        offset += PAGE_SIZE;

        if (targetMessages.length < msgCount) {
            await sleep(PAGE_DELAY_MS);
        }
    }

    const repliesFromOthers = new Map<string, RawDiscordMessage[]>();
    const resolvedParents = new Map<string, RawDiscordMessage>();

    if (includeReplies && targetMessages.length > 0) {
        // Index target messages by ID for fast self-reply lookup
        const targetById = new Map<string, RawDiscordMessage>();
        for (const msg of targetMessages) {
            targetById.set(msg.id, msg);
            if (msg.referenced_message) {
                resolvedParents.set(msg.referenced_message.id, msg.referenced_message);
            }
        }

        // 2. Resolve missing reply-to parent messages (search API often omits referenced_message)
        const missingParents: Array<{ channelId: string; messageId: string }> = [];
        const queuedParentIds = new Set<string>();

        for (const msg of targetMessages) {
            const refId = msg.message_reference?.message_id;
            const refChannelId = msg.message_reference?.channel_id ?? msg.channel_id;
            if (!refId || msg.referenced_message || resolvedParents.has(refId) || queuedParentIds.has(refId)) {
                continue;
            }

            const fromTarget = targetById.get(refId);
            if (fromTarget) {
                resolvedParents.set(refId, fromTarget);
                continue;
            }

            const cached = fromMessageStore(refChannelId, refId);
            if (cached) {
                resolvedParents.set(refId, cached);
                continue;
            }

            queuedParentIds.add(refId);
            missingParents.push({ channelId: refChannelId, messageId: refId });
        }

        // Sort by channel and message ID so nearby replies share the same 100-message window
        missingParents.sort((a, b) => {
            if (a.channelId !== b.channelId) return a.channelId.localeCompare(b.channelId);
            const diff = BigInt(a.messageId) - BigInt(b.messageId);
            return diff < 0n ? -1 : diff > 0n ? 1 : 0;
        });

        let parentApiCalls = 0;
        for (let i = 0; i < missingParents.length; i++) {
            const { channelId: refCh, messageId: refId } = missingParents[i];
            if (resolvedParents.has(refId)) continue;
            if (parentApiCalls >= MAX_PARENT_FETCHES) break;

            parentApiCalls++;
            onProgress?.(`Resolving replied-to context (${i + 1}/${missingParents.length}, request ${parentApiCalls})...`);
            await sleep(PARENT_FETCH_DELAY_MS);

            try {
                const aroundList = await restGetWithRetry(`/channels/${refCh}/messages`, {
                    around: refId,
                    limit: 25
                });
                if (Array.isArray(aroundList)) {
                    // Cache all 25 surrounding messages so nearby replies need 0 extra requests
                    for (const m of aroundList as RawDiscordMessage[]) {
                        if (m?.id && !resolvedParents.has(m.id)) {
                            resolvedParents.set(m.id, m);
                        }
                    }
                }
            } catch {
                // Message was genuinely deleted or inaccessible (403/404); skip gracefully
            }
        }

        // 3. Fetch replies *to* the target user's messages within the target time window
        let oldestId = BigInt(targetMessages[0].id);
        let newestId = oldestId;
        let oldestTimestamp = targetMessages[0].timestamp;

        for (const m of targetMessages) {
            const idBig = BigInt(m.id);
            if (idBig < oldestId) oldestId = idBig;
            if (idBig > newestId) newestId = idBig;
            if (m.timestamp < oldestTimestamp) oldestTimestamp = m.timestamp;
        }

        const replyQueryBase: Record<string, string | number> = {
            ...baseQuery,
            replied_to_user_id: userId,
            min_id: oldestId.toString()
        };

        // When skipping recent messages, bound max_id to ~7 days after the window's newest message
        if (skip > 0) {
            const sevenDaysSnowflakeOffset = BigInt(7 * 86400 * 1000) << 22n;
            const DISCORD_EPOCH = 1420070400000n;
            const nowSnowflake = (BigInt(Date.now()) - DISCORD_EPOCH) << 22n;
            const maxReplyId = newestId + sevenDaysSnowflakeOffset;
            if (maxReplyId < nowSnowflake) {
                replyQueryBase.max_id = maxReplyId.toString();
            }
        }

        const maxReplyPages = Math.min(6, Math.max(2, Math.ceil(msgCount / PAGE_SIZE) + 1));
        let replyOffset = 0;

        for (let page = 0; page < maxReplyPages; page++) {
            onProgress?.(`Fetching replies to user (page ${page + 1}/${maxReplyPages})...`);
            await sleep(PAGE_DELAY_MS);

            const body = await restGetWithRetry(searchUrl, {
                ...replyQueryBase,
                offset: replyOffset
            });

            const hits = extractHits(body);
            if (hits.length === 0) break;

            let reachedOlderThanWindow = false;
            for (const reply of hits) {
                const parentId = reply.message_reference?.message_id;
                if (parentId && targetById.has(parentId)) {
                    const list = repliesFromOthers.get(parentId) ?? [];
                    list.push(reply);
                    repliesFromOthers.set(parentId, list);
                }
                if (reply.timestamp < oldestTimestamp) {
                    reachedOlderThanWindow = true;
                }
            }

            if (hits.length < PAGE_SIZE || reachedOlderThanWindow) break;
            replyOffset += PAGE_SIZE;
        }
    }

    return { targetMessages, repliesFromOthers, resolvedParents };
}
