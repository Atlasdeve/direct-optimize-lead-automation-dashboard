import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { prisma } from "@/lib/prisma";
import { createAppNotification } from "@/lib/appNotifications";
import { toLead } from "@/lib/dbStore";
import { draftAiReply } from "@/lib/providers";
import { classifyReply } from "@/lib/replyClassifier";

const DEFAULT_LOOKBACK_DAYS = 14;
// Inbox replies are normally short. Keep the sync lightweight even if a lead
// sends a very large attachment, and never re-download raw source for a
// message that has already been stored.
const MAX_REPLY_SOURCE_BYTES = 128 * 1024;
const MAX_NEW_REPLIES_PER_SYNC = 25;

type InboxMessageMetadata = {
  uid: number;
  providerId: string;
  fromEmail: string;
  subject: string | null;
  receivedAt: Date;
};

function imapConfigured() {
  return Boolean(process.env.IMAP_HOST && process.env.IMAP_USER && process.env.IMAP_PASS);
}

function createImapClient() {
  const port = Number(process.env.IMAP_PORT || 993);
  return new ImapFlow({
    host: process.env.IMAP_HOST ?? "",
    port,
    secure: port === 993,
    auth: {
      user: process.env.IMAP_USER ?? "",
      pass: process.env.IMAP_PASS ?? ""
    },
    logger: false
  });
}

function normalizeEmail(email?: string | false) {
  return typeof email === "string" ? email.trim().toLowerCase() : "";
}

async function closeClient(client: ImapFlow) {
  try {
    client.close();
  } catch {
    // Ignore cleanup failures after a connection error.
  }
}

export async function verifyImapConnection() {
  if (!imapConfigured()) {
    return { ok: false, reason: "IMAP_HOST, IMAP_USER, or IMAP_PASS is missing" };
  }
  const client = createImapClient();
  try {
    await client.connect();
    await client.mailboxOpen("INBOX", { readOnly: true });
    await client.logout();
    return { ok: true, reason: "IMAP connection verified" };
  } catch (error) {
    await closeClient(client);
    return {
      ok: false,
      reason: error instanceof Error ? error.message : "IMAP verification failed"
    };
  }
}

export async function syncInboxReplies() {
  if (!imapConfigured()) {
    return {
      ok: false,
      scanned: 0,
      matched: 0,
      stored: 0,
      drafted: 0,
      reason: "IMAP is not configured"
    };
  }

  const client = createImapClient();
  let scanned = 0;
  let matched = 0;
  let stored = 0;
  let drafted = 0;

  try {
    await client.connect();
    await client.mailboxOpen("INBOX", { readOnly: true });

    const since = new Date(Date.now() - DEFAULT_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
    const uids = await client.search({ since }, { uid: true });
    if (!uids || uids.length === 0) {
      await client.logout();
      return { ok: true, scanned, matched, stored, drafted, reason: "Inbox sync complete" };
    }

    // First read only lightweight message metadata. The previous version asked
    // IMAP for the complete raw source for every message in the 14-day window
    // on every scheduled run, which could repeatedly download attachments.
    const metadata: InboxMessageMetadata[] = [];
    for await (const message of client.fetch(uids, {
      uid: true,
      envelope: true,
      internalDate: true
    }, { uid: true })) {
      scanned += 1;
      const fromAddress = normalizeEmail(message.envelope?.from?.[0]?.address);
      if (!fromAddress) continue;

      metadata.push({
        uid: message.uid,
        providerId: `imap:${message.uid}`,
        fromEmail: fromAddress,
        subject: message.envelope?.subject ?? null,
        receivedAt: message.internalDate instanceof Date ? message.internalDate : new Date(message.internalDate ?? Date.now())
      });
    }

    const providerIds = metadata.map((message) => message.providerId);
    const existingReplies = providerIds.length
      ? await prisma.inboxReply.findMany({
        where: { providerId: { in: providerIds } },
        select: { providerId: true }
      })
      : [];
    const storedProviderIds = new Set(existingReplies.flatMap((reply) => reply.providerId ? [reply.providerId] : []));

    const unknownMessages = metadata.filter((message) => !storedProviderIds.has(message.providerId));
    const senderEmails = [...new Set(unknownMessages.map((message) => message.fromEmail))];
    const leads = senderEmails.length
      ? await prisma.lead.findMany({
        where: { email: { in: senderEmails, mode: "insensitive" } }
      })
      : [];
    const leadsByEmail = new Map<string, typeof leads[number]>();
    for (const lead of leads) {
      const email = normalizeEmail(lead.email ?? undefined);
      if (email && !leadsByEmail.has(email)) leadsByEmail.set(email, lead);
    }

    const messagesToDownload = unknownMessages
      .map((message) => ({ message, lead: leadsByEmail.get(message.fromEmail) }))
      .filter((candidate): candidate is { message: InboxMessageMetadata; lead: typeof leads[number] } => Boolean(candidate.lead))
      .slice(0, MAX_NEW_REPLIES_PER_SYNC);
    matched = messagesToDownload.length;

    if (messagesToDownload.length === 0) {
      await client.logout();
      return { ok: true, scanned, matched, stored, drafted, reason: "Inbox sync complete" };
    }

    const messagesByUid = new Map(messagesToDownload.map((candidate) => [candidate.message.uid, candidate]));
    for await (const message of client.fetch(messagesToDownload.map((candidate) => candidate.message.uid), {
      uid: true,
      source: { maxLength: MAX_REPLY_SOURCE_BYTES }
    }, { uid: true })) {
      const candidate = messagesByUid.get(message.uid);
      if (!candidate) continue;

      const { lead, message: metadataMessage } = candidate;
      const providerId = metadataMessage.providerId;

      // A manual sync, cron request, and worker can overlap. Recheck just
      // before storing so only one copy of a reply is added.
      const existing = await prisma.inboxReply.findFirst({ where: { providerId } });
      if (existing) continue;

      let parsed: Awaited<ReturnType<typeof simpleParser>> | null = null;
      try {
        parsed = message.source ? await simpleParser(message.source) : null;
      } catch {
        // Keep the reply record even if a malformed or truncated MIME message
        // cannot be parsed. Its subject and sender are still useful to review.
      }
      const body = (parsed?.text || parsed?.html || "").toString().trim();
      const reply = await prisma.inboxReply.create({
        data: {
          leadId: lead.id,
          fromEmail: metadataMessage.fromEmail,
          subject: parsed?.subject ?? metadataMessage.subject,
          body: body.slice(0, 20000),
          providerId,
          receivedAt: metadataMessage.receivedAt
        }
      });
      stored += 1;
      const classification = classifyReply(reply.subject ?? "", body);

      await prisma.lead.update({
        where: { id: lead.id },
        data: {
          replied: true,
          outreachStatus: classification === "bounce" ? "Failed" : "Replied",
          unsubscribed: classification === "unsubscribe" ? true : undefined,
          doNotContact: classification === "unsubscribe" || classification === "bounce" ? true : undefined,
          nextFollowUpAt: null
        }
      });

      await createAppNotification({
        leadId: lead.id,
        type: "reply",
        title: "Email reply received",
        message: `${lead.companyName} replied from ${metadataMessage.fromEmail}. Classification: ${classification.replaceAll("_", " ")}.`,
        actionUrl: `/leads/${lead.id}`
      });

      await prisma.outreachLog.create({
        data: {
          leadId: lead.id,
          channel: "email",
          action: "reply_classified",
          status: classification,
          message: `Reply classified as ${classification.replaceAll("_", " ")}.`
        }
      });

      try {
        const draft = await draftAiReply(toLead(lead), body);
        if (draft) {
          await prisma.aiReplyDraft.create({
            data: {
              leadId: lead.id,
              replyId: reply.id,
              draft,
              status: "needs_review"
            }
          });
          drafted += 1;
        }
      } catch (error) {
        await prisma.outreachLog.create({
          data: {
            leadId: lead.id,
            channel: "system",
            action: "ai_reply_draft",
            status: "failed",
            message: error instanceof Error ? `Reply stored, but AI drafting failed: ${error.message}` : "Reply stored, but AI drafting failed."
          }
        });
      }
    }

    await client.logout();
    return { ok: true, scanned, matched, stored, drafted, reason: "Inbox sync complete" };
  } catch (error) {
    await closeClient(client);
    return {
      ok: false,
      scanned,
      matched,
      stored,
      drafted,
      reason: error instanceof Error ? error.message : "Inbox sync failed"
    };
  }
}
