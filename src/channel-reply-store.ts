import type { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';

export type ChannelReplyScope = { tenant: string; operator: string; chat: string };
export type ChannelReplyDraft = { group: string; source: string; text: string };
export type ChannelReply = ChannelReplyDraft & {
  id: string; revision: string; expires: number; preview: string | null;
  status: 'pending' | 'sending' | 'accepted' | 'sent' | 'stale' | 'not_sent'; reply: string | null; digest: string;
};

export function replyDigest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export class ChannelReplyStore {
  constructor(private db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS channel_replies (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, "group" TEXT NOT NULL, source TEXT NOT NULL,
        revision TEXT NOT NULL, digest TEXT NOT NULL, text TEXT NOT NULL, expires INTEGER NOT NULL,
        delivery TEXT UNIQUE NOT NULL, preview TEXT UNIQUE, status TEXT NOT NULL DEFAULT 'pending', reply TEXT
      );
      CREATE INDEX IF NOT EXISTS channel_reply_intentions ON channel_replies(scope,"group",source,digest);
      CREATE UNIQUE INDEX IF NOT EXISTS channel_reply_dispatch ON channel_replies(scope,"group",source,digest)
        WHERE status IN ('sending','accepted','sent');
      CREATE TABLE IF NOT EXISTS channel_reply_confirmations (
        scope TEXT NOT NULL, event TEXT NOT NULL, draft TEXT NOT NULL REFERENCES channel_replies(id),
        preview TEXT NOT NULL, PRIMARY KEY(scope,event)
      );
    `);
  }

  private scope({ tenant, operator, chat }: ChannelReplyScope): string {
    return JSON.stringify([tenant, operator, chat]);
  }

  get(scope: ChannelReplyScope, id: string): ChannelReply | undefined {
    return this.db.prepare('SELECT * FROM channel_replies WHERE scope=? AND id=?')
      .get(this.scope(scope), id) as ChannelReply | undefined;
  }

  stage(scope: ChannelReplyScope, draft: ChannelReplyDraft, revision: string, expires: number, now: number) {
    const digest = replyDigest(draft.text);
    const old = this.db.prepare(`SELECT id, status FROM channel_replies WHERE scope=? AND "group"=? AND source=? AND digest=?
      AND (status IN ('sending','accepted','sent') OR (status='pending' AND revision=? AND expires>?))
      ORDER BY expires DESC LIMIT 1`).get(this.scope(scope), draft.group, draft.source, digest, revision, now) as
      { id: string; status: ChannelReply['status'] } | undefined;
    if (old) return { ...old, delivery: undefined };
    const id = randomUUID(), delivery = randomUUID();
    this.db.prepare(`INSERT INTO channel_replies (id,scope,"group",source,revision,digest,text,expires,delivery)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(id, this.scope(scope), draft.group, draft.source, revision, digest, draft.text, expires, delivery);
    return { id, status: 'pending' as const, delivery };
  }

  isPreview(delivery: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM channel_replies WHERE delivery=?').get(delivery));
  }

  bindPreview(delivery: string, message?: string): void {
    if (!message || !this.db.prepare(`UPDATE channel_replies SET preview=? WHERE delivery=? AND (preview IS NULL OR preview=?)`)
      .run(message, delivery, message).changes) throw new Error('Reply preview delivery identity unavailable');
  }

  expirePreviews(now: number): void {
    this.db.prepare("DELETE FROM outbox WHERE id IN (SELECT delivery FROM channel_replies WHERE expires<=? OR status<>'pending')").run(now);
    this.db.prepare("UPDATE channel_replies SET text='' WHERE status='pending' AND expires<=? AND text<>''").run(now);
  }

  invalidatePreview(delivery: string): void {
    this.db.prepare("UPDATE channel_replies SET status='stale',text='' WHERE delivery=? AND status='pending'").run(delivery);
  }

  competing(scope: ChannelReplyScope, draft: ChannelReply): ChannelReply | undefined {
    return this.db.prepare(`SELECT * FROM channel_replies WHERE scope=? AND "group"=? AND source=? AND digest=?
      AND status IN ('sending','accepted','sent')`).get(this.scope(scope), draft.group, draft.source, draft.digest) as ChannelReply | undefined;
  }

  retainConfirmation(scope: ChannelReplyScope, event: string, draft: string, preview: string): void {
    this.db.prepare('INSERT INTO channel_reply_confirmations VALUES (?,?,?,?)').run(this.scope(scope), event, draft, preview);
  }

  clearConfirmation(scope: ChannelReplyScope, event: string): void {
    this.db.prepare('DELETE FROM channel_reply_confirmations WHERE scope=? AND event=?').run(this.scope(scope), event);
  }

  interruptedConfirmations(scope: ChannelReplyScope): { event: string; draft: string }[] {
    return this.db.prepare('SELECT event,draft FROM channel_reply_confirmations WHERE scope=?').all(this.scope(scope)) as
      { event: string; draft: string }[];
  }

  claim(scope: ChannelReplyScope, id: string, preview: string, now: number): boolean {
    const claimed = Boolean(this.db.prepare(`UPDATE channel_replies SET status='sending',text='' WHERE id=? AND scope=? AND preview=?
      AND status='pending' AND expires>?
      AND NOT EXISTS (SELECT 1 FROM channel_replies AS existing WHERE existing.scope=channel_replies.scope
        AND existing."group"=channel_replies."group" AND existing.source=channel_replies.source
        AND existing.digest=channel_replies.digest AND existing.status IN ('sending','accepted','sent'))`).run(id, this.scope(scope), preview, now).changes);
    if (claimed) this.db.prepare(`UPDATE channel_replies SET status='stale',text='' WHERE status='pending'
      AND (scope,"group",source,digest)=(SELECT scope,"group",source,digest FROM channel_replies WHERE id=?)`).run(id);
    return claimed;
  }

  stale(scope: ChannelReplyScope, id: string): void {
    this.db.prepare("UPDATE channel_replies SET status='stale',text='' WHERE scope=? AND id=? AND status='pending'")
      .run(this.scope(scope), id);
  }

  notSent(scope: ChannelReplyScope, id: string): void {
    this.db.prepare("UPDATE channel_replies SET status='not_sent' WHERE scope=? AND id=? AND status='sending'").run(this.scope(scope), id);
  }

  accepted(scope: ChannelReplyScope, id: string, reply: string): void {
    this.db.prepare("UPDATE channel_replies SET status='accepted',reply=? WHERE scope=? AND id=? AND status='sending'")
      .run(reply, this.scope(scope), id);
  }

  sent(scope: ChannelReplyScope, id: string, reply: string): void {
    this.db.prepare("UPDATE channel_replies SET status='sent' WHERE scope=? AND id=? AND reply=? AND status='accepted'")
      .run(this.scope(scope), id, reply);
  }
}
