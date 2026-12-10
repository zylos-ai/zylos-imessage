import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';

const MAX_C4_ID = '9223372036854775807';
const STAGED_PREFIX = '/zylos/data/.c4-outbound';
const STAGED = /^\/zylos\/data\/\.c4-outbound\/([a-f0-9]{32})\/([^/]+)$/u;
export const ATTACHMENT_TIMEOUT_MS = 180_000;

export function parseAttachments(list) {
  if (!Array.isArray(list) || list.length < 1 || list.length > 10) {
    throw new Error('attachments must list 1-10 files');
  }
  return list.map((item, index) => {
    if (!item || Object.keys(item).length !== 3 ||
        !['image', 'file'].includes(item.kind) ||
        typeof item.path !== 'string' || !path.isAbsolute(item.path) || /[\0\r\n]/u.test(item.path) ||
        item.path.slice(1).split('/').some(segment => !segment || segment === '.' || segment === '..') ||
        typeof item.name !== 'string' || !item.name || item.name === '.' || item.name === '..' ||
        /[\/\0\r\n]/u.test(item.name)) {
      throw new Error(`Invalid attachment at position ${index + 1}`);
    }
    if (item.path === STAGED_PREFIX || item.path.startsWith(STAGED_PREFIX + '/')) {
      if (STAGED.exec(item.path)?.[2] !== item.name) {
        throw new Error(`Invalid staged attachment at position ${index + 1}`);
      }
    }
    return { kind: item.kind, path: item.path, name: item.name };
  });
}

export function parsePacket(raw) {
  let packet;
  try { packet = JSON.parse(raw); } catch { throw new Error('Invalid delivery JSON'); }
  const fields = ['version', 'c4_id', 'channel', 'endpoint_id', 'session_group', 'content'];
  if (!packet || !fields.every(field => Object.hasOwn(packet, field)) ||
      Object.keys(packet).some(field => field !== 'attachments' && !fields.includes(field))) {
    throw new Error('Invalid delivery packet fields');
  }
  const id = packet.c4_id;
  const validId = typeof id === 'string'
    ? /^[1-9][0-9]{0,18}$/u.test(id) && (id.length < MAX_C4_ID.length || id <= MAX_C4_ID)
    : Number.isSafeInteger(id) && id > 0;
  if (packet.version !== 1 || !validId || packet.channel !== 'imessage' ||
      (packet.endpoint_id !== null && typeof packet.endpoint_id !== 'string') ||
      typeof packet.session_group !== 'string' ||
      typeof packet.content !== 'string') {
    throw new Error('Invalid iMessage delivery packet');
  }
  return {
    endpoint: packet.endpoint_id,
    text: packet.content,
    attachments: Object.hasOwn(packet, 'attachments') ? parseAttachments(packet.attachments) : []
  };
}

async function openAttachment(item, dataDir) {
  const staged = STAGED.exec(item.path);
  let handle;
  try {
    const file = staged ? path.join(await fs.realpath(dataDir), '.c4-outbound', staged[1], item.name) : item.path;
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error();
    if (staged) {
      if (process.platform === 'linux') {
        if (await fs.realpath(`/proc/self/fd/${handle.fd}`) !== file) throw new Error();
      } else {
        const current = await fs.stat(file);
        if (await fs.realpath(file) !== file || current.dev !== stat.dev || current.ino !== stat.ino) throw new Error();
      }
    }
    return { handle, name: item.name };
  } catch {
    await handle?.close().catch(() => {});
    throw new Error('Attachment is not a readable regular file or its staged path changed');
  }
}

export async function withAttachments(items, dataDir, send) {
  const files = [];
  try {
    for (const item of parseAttachments(items)) files.push(await openAttachment(item, dataDir));
    return await send(files);
  } finally {
    await Promise.all(files.map(({ handle }) => handle.close().catch(() => {})));
  }
}
