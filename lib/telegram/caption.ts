/**
 * Caption / text utilities for Telegram messages.
 *
 * The functions here are pure and side-effect free so they can be unit-tested
 * without any external network or SDK dependency.
 */

/**
 * Escapes the five HTML special characters recommended by grammY's
 * `entity-parser` `textSanitizer` default implementation. We apply this to any
 * user-provided caption before sending it to Telegram with `parse_mode: "HTML"`
 * to prevent 400 "Cannot parse entities" errors.
 */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Maximum characters in a media caption (Telegram Bot API limit). */
export const CAPTION_LIMIT = 1024;
/** Maximum characters in a text message (Telegram Bot API limit). */
export const MESSAGE_LIMIT = 4096;

const PARTIAL_ENTITY_RE = /&(?:#\d*|#x[\da-fA-F]*|[a-zA-Z]{0,10})$/;
const COMPLETE_ENTITY_RE = /^&(?:#\d+|#x[\da-fA-F]+|[a-zA-Z]+);/;

/**
 * Moves `cut` backward if it would bisect a UTF-16 surrogate pair or an HTML
 * entity reference (e.g. `&amp;`, `&lt;`, `&#39;`).
 */
function adjustSafeCut(text: string, cut: number): number {
  let safe = Math.max(0, Math.min(cut, text.length));
  if (safe > 0 && safe < text.length) {
    const prev = text.charCodeAt(safe - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) {
      safe -= 1;
    }
  }
  const windowStart = Math.max(0, safe - 12);
  const partialMatch = text.slice(windowStart, safe).match(PARTIAL_ENTITY_RE);
  if (partialMatch && partialMatch.index !== undefined) {
    const ampIndex = windowStart + partialMatch.index;
    if (COMPLETE_ENTITY_RE.test(text.slice(ampIndex))) {
      safe = ampIndex;
    }
  }
  return safe;
}

/**
 * Truncates a caption to fit Telegram's 1024-character caption limit. When the
 * text exceeds `limit` characters, the function returns at most `limit - 3`
 * characters followed by an ellipsis (`...`), without bisecting HTML entities
 * or UTF-16 surrogate pairs. Text at or below `limit` is returned unchanged.
 */
export function truncateForCaption(text: string, limit = CAPTION_LIMIT): string {
  if (text.length <= limit) {
    return text;
  }
  const rawCut = Math.max(0, limit - 3);
  const safeCut = adjustSafeCut(text, rawCut);
  return text.slice(0, safeCut) + '...';
}

/**
 * Splits text (optionally HTML-escaped) into chunks of at most `limit`
 * characters without bisecting HTML entities or UTF-16 surrogate pairs.
 */
export function splitHtmlChunks(text: string, limit = MESSAGE_LIMIT): string[] {
  if (text.length === 0) return [];
  const chunks: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    const target = offset + limit;
    if (target >= text.length) {
      chunks.push(text.slice(offset));
      break;
    }
    let end = adjustSafeCut(text, target);
    if (end <= offset) {
      end = target;
    }
    chunks.push(text.slice(offset, end));
    offset = end;
  }
  return chunks;
}
