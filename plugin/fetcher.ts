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
    precedingContext: Map<string, RawDiscordMessage>;
    followingContext: Map<string, RawDiscordMessage>;
}

const PAGE_SIZE = 25;
const PAGE_DELAY_MS = 600;
const CONTEXT_FETCH_DELAY_MS = 350;
const MAX_PARENT_FETCHES = 40;
const MAX_PRECEDING_FETCHES = 25;
const PRECEDING_WINDOW_MS = 20 * 60 * 1000; // 20 minutes
const FOLLOWING_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const BURST_GAP_MS = 3 * 60 * 1000; // 3 minutes between consecutive target messages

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

function convertStoreMessage(storeMsg: any, fallbackChannelId: string): RawDiscordMessage {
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
        channel_id: storeMsg.channel_id ?? fallbackChannelId,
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

function fromMessageStore(channelId: string, messageId: string): RawDiscordMessage | null {
    const storeMsg = MessageStore.getMessage(channelId, messageId) as any;
    if (!storeMsg) return null;
    return convertStoreMessage(storeMsg, channelId);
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
    const precedingContext = new Map<string, RawDiscordMessage>();
    const followingContext = new Map<string, RawDiscordMessage>();

    if (includeReplies && targetMessages.length > 0) {
        // Per-channel cache of contiguous messages to resolve reply-to, preceding, and following context
        const channelCache = new Map<string, Map<string, RawDiscordMessage>>();
        const contiguousCoveredIds = new Set<string>();
        const nextCoveredIds = new Set<string>();

        const addToChannelCache = (chId: string, msgs: RawDiscordMessage[], markContiguous: boolean) => {
            let map = channelCache.get(chId);
            if (!map) {
                map = new Map();
                channelCache.set(chId, map);
            }
            for (const m of msgs) {
                if (m?.id && !map.has(m.id)) {
                    map.set(m.id, m);
                }
            }
            if (markContiguous && msgs.length > 1) {
                // Sort oldest -> newest; track known predecessors (1..n-1) and known successors (0..n-2)
                const ordered = [...msgs].sort((a, b) => {
                    const diff = BigInt(a.id) - BigInt(b.id);
                    return diff < 0n ? -1 : diff > 0n ? 1 : 0;
                });
                for (let i = 1; i < ordered.length; i++) {
                    contiguousCoveredIds.add(ordered[i].id);
                }
                for (let i = 0; i < ordered.length - 1; i++) {
                    nextCoveredIds.add(ordered[i].id);
                }
            }
        };

        // Seed channel cache from MessageStore for all channels in targetMessages (0 API calls)
        const targetChannels = new Set(targetMessages.map(m => m.channel_id));
        for (const chId of targetChannels) {
            const storeArray = (MessageStore.getMessages(chId) as any)?._array;
            if (Array.isArray(storeArray) && storeArray.length > 0) {
                const converted = storeArray.map((m: any) => convertStoreMessage(m, chId));
                addToChannelCache(chId, converted, true);
            }
        }

        // Index target messages by ID for fast self-reply lookup
        const targetById = new Map<string, RawDiscordMessage>();
        for (const msg of targetMessages) {
            targetById.set(msg.id, msg);
            addToChannelCache(msg.channel_id, [msg], false);
            if (msg.referenced_message) {
                resolvedParents.set(msg.referenced_message.id, msg.referenced_message);
                addToChannelCache(msg.referenced_message.channel_id, [msg.referenced_message], false);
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

        // Sort by channel and message ID so nearby replies share the same 25-message window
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
            await sleep(CONTEXT_FETCH_DELAY_MS);

            try {
                const aroundList = await restGetWithRetry(`/channels/${refCh}/messages`, {
                    around: refId,
                    limit: 25
                });
                if (Array.isArray(aroundList)) {
                    const msgs = aroundList as RawDiscordMessage[];
                    addToChannelCache(refCh, msgs, true);
                    for (const m of msgs) {
                        if (m?.id && !resolvedParents.has(m.id)) {
                            resolvedParents.set(m.id, m);
                        }
                    }
                }
            } catch {
                // Message was genuinely deleted or inaccessible (403/404); skip gracefully
            }
        }

        // 2b. Resolve immediately-preceding channel message for non-reply messages (when not in a same-user burst)
        const chronoTargets = [...targetMessages].sort((a, b) => {
            const diff = BigInt(a.id) - BigInt(b.id);
            return diff < 0n ? -1 : diff > 0n ? 1 : 0;
        });

        const lastTargetTimeByChannel = new Map<string, number>();
        const precedingCandidates: RawDiscordMessage[] = [];

        for (const msg of chronoTargets) {
            const msgMs = Date.parse(msg.timestamp) || 0;
            const prevTargetMs = lastTargetTimeByChannel.get(msg.channel_id);
            lastTargetTimeByChannel.set(msg.channel_id, msgMs);

            if (msg.message_reference?.message_id || msg.referenced_message) {
                continue;
            }
            if (prevTargetMs !== undefined && msgMs - prevTargetMs <= BURST_GAP_MS) {
                continue;
            }
            precedingCandidates.push(msg);
        }

        // Fetch most recent uncovered bursts first so recent debates always get context
        const toFetchPreceding = [...precedingCandidates].reverse();
        let precedingApiCalls = 0;

        for (let i = 0; i < toFetchPreceding.length; i++) {
            const msg = toFetchPreceding[i];
            if (contiguousCoveredIds.has(msg.id)) continue;
            if (precedingApiCalls >= MAX_PRECEDING_FETCHES) break;

            precedingApiCalls++;
            onProgress?.(`Fetching preceding channel context (${precedingApiCalls}/${Math.min(toFetchPreceding.length, MAX_PRECEDING_FETCHES)})...`);
            await sleep(CONTEXT_FETCH_DELAY_MS);

            try {
                const aroundList = await restGetWithRetry(`/channels/${msg.channel_id}/messages`, {
                    around: msg.id,
                    limit: 25
                });
                if (Array.isArray(aroundList)) {
                    const msgs = aroundList as RawDiscordMessage[];
                    addToChannelCache(msg.channel_id, msgs, true);
                    for (const m of msgs) {
                        if (m?.id && !resolvedParents.has(m.id)) {
                            resolvedParents.set(m.id, m);
                        }
                    }
                }
            } catch {
                // Skip inaccessible channels gracefully
            }
        }

        // Match each candidate to its immediate preceding message from another user within 20 minutes
        for (const msg of precedingCandidates) {
            if (!contiguousCoveredIds.has(msg.id)) continue;
            const chMap = channelCache.get(msg.channel_id);
            if (!chMap) continue;

            const msgIdBig = BigInt(msg.id);
            const msgMs = Date.parse(msg.timestamp) || 0;
            let bestPrev: RawDiscordMessage | null = null;
            let bestPrevIdBig = -1n;

            for (const candidate of chMap.values()) {
                const candIdBig = BigInt(candidate.id);
                if (candIdBig < msgIdBig && candIdBig > bestPrevIdBig) {
                    bestPrevIdBig = candIdBig;
                    bestPrev = candidate;
                }
            }

            if (bestPrev && bestPrev.author?.id !== userId) {
                const prevMs = Date.parse(bestPrev.timestamp) || 0;
                if (msgMs >= prevMs && msgMs - prevMs <= PRECEDING_WINDOW_MS) {
                    precedingContext.set(msg.id, bestPrev);
                }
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

        // 4. Reuse cached channel windows (0 extra API calls) to attach immediate non-reply follow-up messages
        const targetIndexByChannel = new Map<string, RawDiscordMessage[]>();
        for (const msg of chronoTargets) {
            const list = targetIndexByChannel.get(msg.channel_id) ?? [];
            list.push(msg);
            targetIndexByChannel.set(msg.channel_id, list);
        }

        for (const chMsgs of targetIndexByChannel.values()) {
            for (let idx = 0; idx < chMsgs.length; idx++) {
                const msg = chMsgs[idx];
                if (!nextCoveredIds.has(msg.id)) continue;

                // Only check the last message of a quick burst so we don't attach mid-burst noise
                const nextTarget = chMsgs[idx + 1];
                const msgMs = Date.parse(msg.timestamp) || 0;
                if (nextTarget) {
                    const nextTargetMs = Date.parse(nextTarget.timestamp) || 0;
                    if (nextTargetMs - msgMs <= BURST_GAP_MS) continue;
                }

                const chMap = channelCache.get(msg.channel_id);
                if (!chMap) continue;

                const msgIdBig = BigInt(msg.id);
                let bestNext: RawDiscordMessage | null = null;
                let bestNextIdBig = -1n;

                for (const candidate of chMap.values()) {
                    const candIdBig = BigInt(candidate.id);
                    if (candIdBig > msgIdBig && (bestNextIdBig === -1n || candIdBig < bestNextIdBig)) {
                        bestNextIdBig = candIdBig;
                        bestNext = candidate;
                    }
                }

                if (!bestNext || bestNext.author?.id === userId) continue;

                // Skip if this message is already included as an explicit Reply from Others
                const existingReplies = repliesFromOthers.get(msg.id);
                if (existingReplies?.some(r => r.id === bestNext!.id)) continue;

                const nextMs = Date.parse(bestNext.timestamp) || 0;
                if (nextMs >= msgMs && nextMs - msgMs <= FOLLOWING_WINDOW_MS) {
                    followingContext.set(msg.id, bestNext);
                }
            }
        }
    }

    return { targetMessages, repliesFromOthers, resolvedParents, precedingContext, followingContext };
}

export interface FetchedChannelSlice {
    messages: RawDiscordMessage[];
    totalFetchedBeforeSlice: number;
}

export async function fetchChannelMessages(options: {
    channelId: string;
    msgCount: number;
    skip?: number;
    onProgress?: (status: string) => void;
}): Promise<FetchedChannelSlice> {
    const { channelId, msgCount, skip = 0, onProgress } = options;
    const cleanSkip = Math.max(0, Math.floor(skip));
    const cleanCount = Math.min(250, Math.max(1, Math.floor(msgCount)));
    const targetTotal = cleanSkip + cleanCount;

    const collected: RawDiscordMessage[] = [];
    const seenIds = new Set<string>();
    let beforeId: string | undefined;

    while (collected.length < targetTotal) {
        onProgress?.(`Fetching channel messages (${Math.min(collected.length, targetTotal)}/${targetTotal})...`);

        const query: Record<string, string | number> = { limit: 100 };
        if (beforeId) query.before = beforeId;

        const batch = await restGetWithRetry(`/channels/${channelId}/messages`, query);
        if (!Array.isArray(batch) || batch.length === 0) break;

        for (const msg of batch as RawDiscordMessage[]) {
            if (msg?.id && !seenIds.has(msg.id)) {
                seenIds.add(msg.id);
                collected.push(msg);
            }
        }

        const oldestInBatch = (batch as RawDiscordMessage[])[batch.length - 1];
        if (!oldestInBatch?.id || oldestInBatch.id === beforeId || batch.length < 100) {
            break;
        }
        beforeId = oldestInBatch.id;

        if (collected.length < targetTotal) {
            await sleep(CONTEXT_FETCH_DELAY_MS);
        }
    }

    return {
        messages: collected.slice(cleanSkip, cleanSkip + cleanCount),
        totalFetchedBeforeSlice: collected.length
    };
}
