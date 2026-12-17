import type { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';

export type ChannelReplyScope = { tenant: string; operator: string; chat: string };
export type ChannelReplyDraft = { group: string; source: string; text: string };
export type ChannelReply = ChannelReplyDraft & {
  id: string; revision: string; expires: number; preview: string | null;
  status: 'pending' | 'sending' | 'accepted' | 'sent' | 'stale'; reply: string | null; digest: string;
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
    this.db.prepare('DELETE FROM outbox WHERE id IN (SELECT delivery FROM channel_replies WHERE expires<=?)').run(now);
    this.db.prepare("UPDATE channel_replies SET text='' WHERE status='pending' AND expires<=? AND text<>''").run(now);
  }

  claim(scope: ChannelReplyScope, id: string, preview: string, now: number): boolean {
    return Boolean(this.db.prepare(`UPDATE channel_replies SET status='sending',text='' WHERE id=? AND scope=? AND preview=?
      AND status='pending' AND expires>?`).run(id, this.scope(scope), preview, now).changes);
  }

  stale(scope: ChannelReplyScope, id: string): void {
    this.db.prepare("UPDATE channel_replies SET status='stale',text='' WHERE scope=? AND id=? AND status='pending'")
      .run(this.scope(scope), id);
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
