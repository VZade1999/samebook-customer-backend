import { Injectable } from '@nestjs/common';
import { Readable } from 'stream';
import { DriveStorage } from '../features/drive/drive.storage';
import { isBlockedExtension, isInlineSafe, kindOf, normalizeMime, sanitizeName, splitExt } from '../features/drive/drive.rules';
import { ConnectDb, bad, forbidden, notFound } from './connect-db';
import { Actor, MAX_FILE_MB, canManage, canUse, posInt } from './connect.rules';

/** What the browser says about a file it uploaded, when it sends the message. */
export interface IncomingFile {
  key?: unknown;
  name?: unknown;
  mime?: unknown;
  width?: unknown;
  height?: unknown;
}

interface CheckedFile {
  key: string;
  name: string;
  ext: string;
  mime: string;
  size: number;
  sha256: string | null;
  width: number | null;
  height: number | null;
}

const MAX_BYTES = MAX_FILE_MB * 1024 * 1024;
export const CHAT_UPLOAD_PATH = '/connect/uploads';

const dim = (v: unknown): number | null => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n < 100_000 ? n : null;
};

/**
 * Files in chats. They live in the same storage as Drive (database chunks,
 * S3/R2 or local disk, whichever this server uses) with the same key format,
 * so the 25 MB limit and Vercel's small request size work the same way:
 * 1. presign → a key + where to PUT the bytes, 2. the browser uploads,
 * 3. the message is sent with the key and the file is checked and attached.
 */
@Injectable()
export class ChatFilesService {
  constructor(
    private readonly db: ConnectDb,
    private readonly storage: DriveStorage,
  ) {}

  private async isMember(a: Actor, convId: number): Promise<boolean> {
    const r = await this.db.one(
      'SELECT 1 AS ok FROM chat_members WHERE conversation_id = :id AND user_id = :me AND company_id = :c AND left_at IS NULL',
      { id: convId, me: a.user_id, c: a.company_id },
    );
    return !!r;
  }

  /** Type and size checks shared by presign and send. */
  private checkName(rawName: unknown, size: unknown): { name: string; ext: string } {
    const name = sanitizeName(rawName);
    if (!name) throw bad('The file needs a name');
    const { ext } = splitExt(name);
    if (ext && isBlockedExtension(ext)) throw bad(`.${ext} files can't be sent in chat (programs and scripts are blocked)`);
    const n = Number(size);
    if (size !== undefined && (!Number.isFinite(n) || n <= 0)) throw bad('The file is empty');
    if (n > MAX_BYTES) throw bad(`Files can be at most ${MAX_FILE_MB} MB`);
    return { name, ext };
  }

  async presign(a: Actor, body: any) {
    if (!canUse(a)) throw forbidden();
    const convId = posInt(body?.conversation_id);
    if (!convId || !(await this.isMember(a, convId))) throw notFound('Chat');
    if (this.storage.mode === 'unconfigured') throw bad('File storage is not set up on this server');
    const { name, ext } = this.checkName(body?.name, body?.size);
    const mime = normalizeMime(body?.mime);
    const key = this.storage.newKey(a.company_id, ext);
    const upload = await this.storage.uploadTarget(a.company_id, key, mime, MAX_BYTES, CHAT_UPLOAD_PATH);
    void this.storage.sweepOrphans();
    return { key, upload, name, mime };
  }

  /** db/local storage: the bytes (db: one 2 MB part) of an upload, through the API. */
  async receive(a: Actor, token: string, body: Readable, partRaw?: string) {
    if (!canUse(a)) throw forbidden();
    const mode = this.storage.mode;
    if (mode !== 'local' && mode !== 'db') throw bad('Uploads go straight to storage on this server');
    const t = this.storage.verifyUploadToken(token);
    if (!t || t.companyId !== Number(a.company_id) || !this.storage.isCompanyKey(t.key, a.company_id)) {
      throw forbidden('This upload link is invalid or has expired');
    }
    if (await this.db.one('SELECT id FROM chat_attachments WHERE storage_key = :k', { k: t.key })) {
      throw bad('This upload link was already used');
    }
    if (mode === 'db') {
      const seq = partRaw !== undefined && /^\d+$/.test(partRaw) ? Number(partRaw) : 0;
      const part = await this.storage.receivePart(t.key, seq, body, t.maxBytes);
      return { key: t.key, part: seq, size: part.size };
    }
    if (await this.storage.exists(t.key)) throw bad('This upload link was already used');
    const blob = await this.storage.writeStream(t.key, body, t.maxBytes);
    return { key: blob.key, size: blob.size };
  }

  /** Before a message is saved: every file must be uploaded, ours, unused and allowed. */
  async checkIncoming(a: Actor, convId: number, files: IncomingFile[]): Promise<CheckedFile[]> {
    if (this.storage.mode === 'unconfigured') throw bad('File storage is not set up on this server');
    const out: CheckedFile[] = [];
    const seen = new Set<string>();
    for (const f of files) {
      const key = f?.key;
      if (!this.storage.isCompanyKey(key, a.company_id) || seen.has(key)) throw bad('A file upload is not valid — attach it again');
      seen.add(key);
      const { name, ext } = this.checkName(f.name, undefined);
      if (ext !== this.storage.extOfKey(key)) throw bad('The file type changed during upload — attach it again');
      if (await this.db.one('SELECT id FROM chat_attachments WHERE storage_key = :k', { k: key })) {
        throw bad('This file was already sent — attach it again');
      }
      const st = await this.storage.stat(key);
      if (!st) throw bad(`"${name}" didn't finish uploading — try again`);
      if (st.size > MAX_BYTES) {
        await this.storage.discardObject(key);
        throw bad(`Files can be at most ${MAX_FILE_MB} MB`);
      }
      out.push({ key, name, ext, mime: normalizeMime(f.mime), size: st.size, sha256: st.sha256, width: dim(f.width), height: dim(f.height) });
    }
    void convId;
    return out;
  }

  async attach(a: Actor, convId: number, messageId: number, files: CheckedFile[], t?: any) {
    for (const f of files) {
      await this.db.run(
        `INSERT INTO chat_attachments
           (company_id, conversation_id, message_id, uploaded_by, storage_key, original_name, extension, mime_type, size_bytes, checksum_sha256, width, height)
         VALUES (:c, :conv, :msg, :me, :k, :n, :ext, :mime, :size, :sha, :w, :h)`,
        {
          c: a.company_id,
          conv: convId,
          msg: messageId,
          me: a.user_id,
          k: f.key,
          n: f.name,
          ext: f.ext || null,
          mime: f.mime,
          size: f.size,
          sha: f.sha256,
          w: f.width,
          h: f.height,
        },
        t,
      );
    }
  }

  /** Files of these messages, by message id. */
  async forMessages(messageIds: number[]): Promise<Map<number, any[]>> {
    const out = new Map<number, any[]>();
    if (!messageIds.length) return out;
    const rows = await this.db.sel(
      `SELECT id, message_id, original_name, extension, mime_type, size_bytes, width, height
       FROM chat_attachments WHERE message_id IN (:ids) ORDER BY id`,
      { ids: messageIds },
    );
    for (const r of rows) {
      const list = out.get(Number(r.message_id)) || [];
      list.push({
        id: Number(r.id),
        name: r.original_name,
        mime: r.mime_type,
        size: Number(r.size_bytes || 0),
        kind: kindOf(r.extension),
        inline_safe: isInlineSafe(r.mime_type),
        width: r.width ? Number(r.width) : null,
        height: r.height ? Number(r.height) : null,
      });
      out.set(Number(r.message_id), list);
    }
    return out;
  }

  /** A file the person may open: in a chat they're in (or Admin), on a message that still exists. */
  private async resolve(a: Actor, fileId: number) {
    if (!canUse(a)) throw forbidden();
    const f = await this.db.one(
      `SELECT f.*, x.deleted_at FROM chat_attachments f
       JOIN chat_messages x ON x.id = f.message_id
       WHERE f.id = :id AND f.company_id = :c`,
      { id: fileId, c: a.company_id },
    );
    if (!f || f.deleted_at) throw notFound('File');
    if (!canManage(a) && !(await this.isMember(a, Number(f.conversation_id)))) throw notFound('File');
    if (!(await this.storage.exists(f.storage_key))) throw notFound('The stored copy of this file');
    return f;
  }

  /** Where the browser fetches a file: a 15-minute link (S3) or the API (db: in 2 MB parts). */
  async link(a: Actor, fileId: number, inlineRaw?: string) {
    const f = await this.resolve(a, fileId);
    const safe = isInlineSafe(f.mime_type);
    const mime = safe ? f.mime_type : 'application/octet-stream';
    const inline = inlineRaw === '1' && safe;
    if (this.storage.mode === 's3') {
      const url = await this.storage.signedLink(f.storage_key, { filename: f.original_name, mime, inline });
      return { url, via_api: false, filename: f.original_name, mime };
    }
    if (this.storage.mode === 'db') {
      const { count } = await this.storage.chunkInfo(f.storage_key);
      return {
        url: `/connect/files/${fileId}/download`,
        via_api: true,
        filename: f.original_name,
        mime,
        chunked: { parts: count, size: Number(f.size_bytes || 0), mime },
      };
    }
    return { url: `/connect/files/${fileId}/download${inline ? '?inline=1' : ''}`, via_api: true, filename: f.original_name, mime };
  }

  /** local/db: the bytes (db with ?part=n: one 2 MB part). */
  async download(a: Actor, fileId: number, partRaw?: string) {
    const f = await this.resolve(a, fileId);
    const safe = isInlineSafe(f.mime_type);
    if (this.storage.mode === 'db' && partRaw !== undefined) {
      if (!/^\d+$/.test(partRaw)) throw bad('Invalid part');
      const part = await this.storage.readChunk(f.storage_key, Number(partRaw));
      if (!part) throw notFound('Part');
      return { part };
    }
    if (this.storage.mode === 's3') {
      return { redirect: (await this.link(a, fileId)).url };
    }
    return {
      stream: this.storage.open(f.storage_key),
      filename: f.original_name as string,
      mime: (safe ? f.mime_type : 'application/octet-stream') as string,
      inlineSafe: safe,
      size: Number(f.size_bytes || 0),
    };
  }
}
