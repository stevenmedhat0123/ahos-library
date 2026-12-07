// Opening a "name.ahostx" file: the sound / video / photo goes into the library like any other file, and its text comes with it.
import { extOf } from '../util.js';
import { state, updateItem, emitNow } from '../store.js';
import { toast } from '../ui.js';
import { t } from '../i18n.js';
import { importFiles } from '../import.js';
import { unpackTx } from './pack.js';

/** importPacked(files, folderId, { quiet }) -> { ok, skipped, failed, bytes, ids }  (same shape as importFiles) */
export async function importPacked(files, folderId = null, { quiet = false } = {}) {
  const r = { ok: 0, skipped: 0, failed: 0, bytes: 0, ids: [] };
  let withText = 0;
  for (const f of files) {
    let u = null;
    try { u = await unpackTx(typeof f.__load === 'function' ? await f.__load() : f); } catch { /* damaged */ }
    if (!u || !u.media) { r.failed++; continue; }
    let name = String(u.head.name || 'recording').replace(/[\\/\u0000-\u001f]+/g, ' ').trim() || 'recording';
    if (u.head.ext && extOf(name) !== String(u.head.ext).toLowerCase()) name += '.' + u.head.ext;
    const media = new File([u.media], name, { type: u.head.mime || u.media.type });
    const got = await importFiles([media], folderId, { quiet: true, noSubs: true, noPacked: true });
    r.ok += got.ok; r.skipped += got.skipped; r.failed += got.failed; r.bytes += got.bytes; r.ids.push(...got.ids);
    const id = got.ids[0];
    const it = id && state.items.get(id);
    if (!it) continue;
    // an item that is already in the library keeps its text unless the packed one is newer
    if (!it.tx || (u.head.tx.at || 0) > (it.tx.at || 0)) { updateItem(id, { tx: u.head.tx }); withText++; }
  }
  if (r.ok || withText) emitNow();
  if (!quiet) toast(withText ? t('tx_openedN', { n: withText }) : r.failed ? t('tx_packBad') : t('nothingImported'));
  return r;
}
