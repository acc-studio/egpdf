// Password-protected (encrypted) PDFs.
//
// pdf.js can display an encrypted file, but the save pipeline is pdf-lib,
// which cannot decrypt: with `ignoreEncryption` it copies encrypted streams
// and strings verbatim while writing new, unencrypted content next to them,
// so the result is unreadable. So encrypted files are decrypted once on open
// and the tab works on plain bytes. The file is encrypted again only when it
// is written to disk (or shared).
//
// The @cantoo/pdf-lib fork handles the Standard security handler (RC4-40,
// RC4-128, AES-128, AES-256, incl. object streams) both ways. It is used only
// here, and only bytes cross between it and the stock pdf-lib in save.js.
// All of this runs locally; nothing leaves the machine.
import { PDFDocument as SecurePDF, PDFName, PDFDict, PDFInvalidObject } from '@cantoo/pdf-lib';

const ENCRYPT = [0x2f, 0x45, 0x6e, 0x63, 0x72, 0x79, 0x70, 0x74]; // "/Encrypt"

// Cheap pre-check so unencrypted files skip the extra parse. The /Encrypt key
// lives in the trailer or the (never compressed) xref stream dictionary, so
// it is always visible in the raw bytes. A false positive only costs a parse.
export function looksEncrypted(bytes) {
  const n = bytes.length - ENCRYPT.length;
  outer: for (let i = 0; i <= n; i++) {
    if (bytes[i] !== 0x2f) continue;
    for (let j = 1; j < ENCRYPT.length; j++) {
      if (bytes[i + j] !== ENCRYPT[j]) continue outer;
    }
    return true;
  }
  return false;
}

export class WrongPasswordError extends Error {
  constructor() { super('Incorrect password'); this.name = 'WrongPasswordError'; }
}

/**
 * Decrypt `bytes` with `password` (user or owner password; '' for files
 * that only restrict permissions). Returns plain PDF bytes, or null when the
 * file turns out not to be encrypted. Throws WrongPasswordError.
 */
export async function decryptPdf(bytes, password) {
  let doc;
  try {
    doc = await SecurePDF.load(bytes, { password, updateMetadata: false });
  } catch (e) {
    if (/password/i.test(e?.message || '')) throw new WrongPasswordError();
    throw e;
  }
  const ctx = doc.context;
  // Probe hit a stray "/Encrypt" — the file is not actually encrypted.
  if (!ctx.isDecrypted) return null;

  // The objects are decrypted in memory now. Make sure the written file no
  // longer announces encryption, or readers would "decrypt" plain data.
  // Sources with xref *streams* need extra care: the fork drops /Info from
  // the trailer and leaves the encryption dictionary and the old xref stream
  // behind as ordinary objects.
  const infoRef = ctx.trailerInfo.Info || findInfoRef(bytes, ctx);
  ctx.trailerInfo.Encrypt = undefined;
  ctx.security = undefined;
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (isEncryptDict(obj) || isXrefLeftover(obj)) ctx.delete(ref);
  }
  if (infoRef) ctx.trailerInfo.Info = infoRef;
  // A classic xref table keeps /Info (title, author) in the trailer.
  return await doc.save({ updateFieldAppearances: false, useObjectStreams: false });
}

const N = (s) => PDFName.of(s);

function isEncryptDict(obj) {
  if (!(obj instanceof PDFDict)) return false; // plain dictionaries, not streams
  return obj.get(N('Filter')) === N('Standard') && !!obj.get(N('O')) && !!obj.get(N('U')) && !!obj.get(N('P'));
}

function isXrefLeftover(obj) {
  if (obj?.dict?.get?.(N('Type')) === N('XRef')) return true;
  // an xref stream the fork failed to decrypt-parse is kept as raw bytes
  const raw = obj instanceof PDFInvalidObject ? obj.data : null;
  if (!raw) return false;
  const head = String.fromCharCode(...raw.subarray(0, Math.min(raw.length, 400)));
  return /\/Type\s*\/XRef\b/.test(head);
}

// The last "/Info n g R" in the raw file is the current trailer's.
function findInfoRef(bytes, ctx) {
  const tail = bytes.subarray(Math.max(0, bytes.length - 262144));
  let s = '';
  for (let i = 0; i < tail.length; i++) s += String.fromCharCode(tail[i]);
  const all = [...s.matchAll(/\/Info\s+(\d+)\s+(\d+)\s+R/g)];
  if (!all.length) return null;
  const [, num, gen] = all[all.length - 1];
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (ref.objectNumber === +num && ref.generationNumber === +gen) {
      return obj instanceof PDFDict ? ref : null;
    }
  }
  return null;
}

/** Encrypt plain PDF bytes with AES-256; the password opens it with full rights. */
export async function encryptPdf(bytes, password) {
  const doc = await SecurePDF.load(bytes, { updateMetadata: false });
  doc.encrypt({
    userPassword: password,
    ownerPassword: password,
    algorithm: 'AES-256',
    permissions: {
      printing: 'highResolution',
      modifying: true,
      copying: true,
      annotating: true,
      fillingForms: true,
      contentAccessibility: true,
      documentAssembly: true,
    },
  });
  return await doc.save({ updateFieldAppearances: false });
}
