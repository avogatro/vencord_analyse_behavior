/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { ChannelStore, UserStore } from "@webpack/common";

import { FetchedDiscussion, RawDiscordMessage, RawDiscordUser } from "./fetcher";

function formatTimestamp(iso: string): string {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

function createFormatContext(anonymize: boolean, targetUserId?: string) {
    const userAliasMap = new Map<string, string>();
    let otherCounter = 1;

    const getAuthorName = (user?: RawDiscordUser | null): string => {
        if (!user) return "UnknownUser";
        if (!anonymize) {
            return user.global_name ? `${user.global_name} (@${user.username})` : `@${user.username}`;
        }
        if (targetUserId && user.id === targetUserId) return "TargetUser";
        let alias = userAliasMap.get(user.id);
        if (!alias) {
            alias = targetUserId ? `OtherUser_${otherCounter++}` : `User_${otherCounter++}`;
            userAliasMap.set(user.id, alias);
        }
        return alias;
    };

    const getMentionLabel = (mentionedId: string): string => {
        const cached = UserStore.getUser(mentionedId);
        if (anonymize) {
            if (targetUserId && mentionedId === targetUserId) return "@TargetUser";
            let alias = userAliasMap.get(mentionedId);
            if (!alias) {
                alias = targetUserId ? `OtherUser_${otherCounter++}` : `User_${otherCounter++}`;
                userAliasMap.set(mentionedId, alias);
            }
            return `@${alias}`;
        }
        if (cached) {
            return cached.globalName ? `@${cached.globalName}` : `@${cached.username}`;
        }
        return `@user:${mentionedId}`;
    };

    const resolveMentions = (text: string): string =>
        text.replace(/<@!?(\d{17,20})>/g, (_, id: string) => getMentionLabel(id));

    const formatMessageBody = (msg: RawDiscordMessage): string => {
        const parts: string[] = [];
        const rawText = msg.content?.trim();
        if (rawText) parts.push(resolveMentions(rawText));

        if (msg.edited_timestamp) {
            parts.push("[Edited]");
        }
        if (msg.attachments && msg.attachments.length > 0) {
            const names = msg.attachments.map(a => a.filename || a.content_type || "file").join(", ");
            parts.push(`[Attachment: ${names}]`);
        }
        if (msg.embeds && msg.embeds.length > 0 && !rawText) {
            const first = msg.embeds[0];
            parts.push(`[Embed: ${first.title || first.url || "link/media"}]`);
        }

        return parts.length > 0 ? parts.join(" ") : "[Empty / Non-text message]";
    };

    return { getAuthorName, formatMessageBody, getAliasCount: () => userAliasMap.size };
}

export function buildTranscript(options: {
    targetUserId: string;
    targetDisplayName: string;
    scopeLabel: string;
    skip?: number;
    discussion: FetchedDiscussion;
    anonymize: boolean;
}): string {
    const { targetUserId, targetDisplayName, scopeLabel, skip = 0, discussion, anonymize } = options;
    const { getAuthorName, formatMessageBody } = createFormatContext(anonymize, targetUserId);

    // Sort oldest -> newest so the LLM reads the discussion chronologically
    const sorted = [...discussion.targetMessages].sort((a, b) =>
        a.timestamp.localeCompare(b.timestamp)
    );

    const lines: string[] = [
        `# Discord Discussion Transcript`,
        `Target: ${anonymize ? "TargetUser" : targetDisplayName}`,
        `Scope: ${scopeLabel}`,
        ...(skip > 0 ? [`Skipped Most Recent: ${skip} messages`] : []),
        `Messages Analyzed: ${sorted.length}`,
        `---`
    ];

    for (const msg of sorted) {
        const channelName = ChannelStore.getChannel(msg.channel_id)?.name;
        const channelTag = channelName ? `#${channelName}` : `channel:${msg.channel_id}`;
        const time = formatTimestamp(msg.timestamp);
        const author = getAuthorName(msg.author);

        const parentMsg = msg.referenced_message
            ?? (msg.message_reference?.message_id
                ? discussion.resolvedParents.get(msg.message_reference.message_id)
                : undefined);

        if (parentMsg) {
            const parentAuthor = getAuthorName(parentMsg.author);
            const parentBody = formatMessageBody(parentMsg).slice(0, 450);
            lines.push(`  ↳ Replying to ${parentAuthor} [${formatTimestamp(parentMsg.timestamp)}]: "${parentBody}"`);
        } else if (msg.message_reference?.message_id) {
            lines.push(`  ↳ Replying to [deleted or inaccessible message ${msg.message_reference.message_id}]`);
        } else {
            const prevMsg = discussion.precedingContext?.get(msg.id);
            if (prevMsg) {
                const prevAuthor = getAuthorName(prevMsg.author);
                const prevBody = formatMessageBody(prevMsg).slice(0, 350);
                lines.push(`  ↑ Preceding msg from ${prevAuthor} [${formatTimestamp(prevMsg.timestamp)}]: "${prevBody}"`);
            }
        }

        lines.push(`[${time}] [${channelTag}] ${author}: ${formatMessageBody(msg)}`);

        const incomingReplies = discussion.repliesFromOthers.get(msg.id);
        if (incomingReplies && incomingReplies.length > 0) {
            const sortedReplies = [...incomingReplies].sort((a, b) =>
                a.timestamp.localeCompare(b.timestamp)
            );
            for (const reply of sortedReplies) {
                const replier = getAuthorName(reply.author);
                lines.push(`  ↩ Reply from ${replier} [${formatTimestamp(reply.timestamp)}]: "${formatMessageBody(reply)}"`);
            }
        }

        const nextMsg = discussion.followingContext?.get(msg.id);
        if (nextMsg) {
            const nextAuthor = getAuthorName(nextMsg.author);
            lines.push(`  ↓ Next msg from ${nextAuthor} [${formatTimestamp(nextMsg.timestamp)}]: "${formatMessageBody(nextMsg).slice(0, 350)}"`);
        }

        lines.push("");
    }

    return lines.join("\n");
}

export function buildChannelTranscript(options: {
    channelLabel: string;
    skip?: number;
    messages: RawDiscordMessage[];
    anonymize: boolean;
}): string {
    const { channelLabel, skip = 0, messages, anonymize } = options;
    const { getAuthorName, formatMessageBody } = createFormatContext(anonymize);

    const sorted = [...messages].sort((a, b) =>
        a.timestamp.localeCompare(b.timestamp)
    );

    const participantIds = new Set<string>();
    for (const msg of sorted) {
        if (msg.author?.id) participantIds.add(msg.author.id);
    }

    const lines: string[] = [
        `# Discord Channel Discussion Transcript`,
        `Channel: ${channelLabel}`,
        ...(skip > 0 ? [`Skipped Most Recent: ${skip} messages`] : []),
        `Messages Analyzed: ${sorted.length}`,
        `Participants: ${participantIds.size}`,
        `---`
    ];

    for (const msg of sorted) {
        const time = formatTimestamp(msg.timestamp);
        const author = getAuthorName(msg.author);

        if (msg.referenced_message) {
            const parentAuthor = getAuthorName(msg.referenced_message.author);
            const parentBody = formatMessageBody(msg.referenced_message).slice(0, 350);
            lines.push(`  ↳ Replying to ${parentAuthor} [${formatTimestamp(msg.referenced_message.timestamp)}]: "${parentBody}"`);
        } else if (msg.message_reference?.message_id) {
            lines.push(`  ↳ Replying to [deleted or inaccessible message ${msg.message_reference.message_id}]`);
        }

        lines.push(`[${time}] ${author}: ${formatMessageBody(msg)}`);
        lines.push("");
    }

    return lines.join("\n");
}
