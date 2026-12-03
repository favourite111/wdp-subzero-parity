import { proto } from '../../WAProto/index.js';
import type { WAMessage } from '../Types/index.js';
import type { WAMediaUploadFunction } from '../Types/Message.js';
import type { ILogger } from '../Utils/logger.js';
export type GroupHistoryDeps = {
    relayMessage: (jid: string, message: proto.IMessage, opts: {
        messageId: string;
    }) => Promise<unknown>;
    waUploadToServer: WAMediaUploadFunction;
    userJid?: string;
    logger?: ILogger;
};
export type SendGroupHistoryOptions = {
    /** Timestamp (seconds) of the oldest message in the bundle. Defaults to the oldest message's own timestamp. */
    oldestMessageTimestamp?: number;
    /** Upload timeout in ms. */
    mediaUploadTimeoutMs?: number;
};
export type SendGroupHistoryResult = {
    bundle: WAMessage;
    notice: WAMessage;
    messageCount: number;
};
/**
 * Share a group's recent message history with new members — the native
 * `messageHistoryBundle` flow WhatsApp's own client uses when an admin adds
 * someone (last 25–100 messages, E2EE).
 *
 * Builds the encrypted bundle file (Ft1 protobuf of the given messages),
 * uploads it as group-history media, sends the `messageHistoryBundle` message
 * into the group, then the `messageHistoryNotice` record. The receivers'
 * clients download, decrypt and import the bundle.
 *
 * NOTE: a standalone `messageHistoryNotice` without the bundle is dropped
 * by the server — the bundle file is the actual history.
 */
export declare const sendGroupHistory: (jid: string, receivers: string[], messages: proto.IWebMessageInfo[], deps: GroupHistoryDeps, options?: SendGroupHistoryOptions) => Promise<SendGroupHistoryResult>;
//# sourceMappingURL=groupHistory.d.ts.map