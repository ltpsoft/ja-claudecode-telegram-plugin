/**
 * Claude Code emits GitHub-flavoured markdown. Telegram understands a small HTML
 * subset, and nothing at all above 4096 chars. Sending raw markdown produces
 * literal `**bold**` noise and "Bad Request: can't parse entities" failures —
 * so this module is the whole transport layer's contract:
 *
 *   splitForTelegram(text) -> [chunk, ...]   each valid Telegram HTML, <= 4096
 *
 * Chunking happens on *segments* (prose vs code block) so a <pre> block is
 * never cut mid-tag; oversized blocks are sliced and each slice re-wrapped.
 */

const TG_LIMIT = 4096;

export function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Inline markdown on already-escaped text. */
function inlineMd(escaped) {
  let out = escaped;

  // [label](url) -> link.  URLs are taken literally; Telegram needs a scheme.
  out = out.replace(/\[([^\]]+)\]\((\S+?)\)/g, (_m, label, rawUrl) => {
    const url = rawUrl.replace(/&amp;/g, '&').replace(/^"|"$/g, '');
    if (!/^(https?:|mailto:|tg:)/i.test(url)) return label;
    return `<a href="${url}">${label}</a>`;
  });

  // `code` must be protected from the emphasis pass below.
  const spans = [];
  out = out.replace(/`([^`\n]+)`/g, (_m, code) => {
    spans.push(`<code>${code}</code>`);
    return `\u0000SPAN${spans.length - 1}\u0000`;
  });

  out = out
    .replace(/\*\*\*([^*\n]+)\*\*\*/g, '<b><i>$1</i></b>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
    .replace(/__([^_\n]+)__/g, '<b>$1</b>')
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s.,;:!?)\n]|$)/g, '$1<i>$2</i>')
    .replace(/(^|[\s(])_([^_\n]+)_(?=[\s.,;:!?)\n]|$)/g, '$1<i>$2</i>')
    .replace(/~~([^~\n]+)~~/g, '<s>$1</s>');

  out = out.replace(/\u0000SPAN(\d+)\u0000/g, (_m, i) => spans[Number(i)]);
  return out;
}

/** Prose block (no fences) -> HTML lines. */
function proseToHtml(block) {
  const lines = block.split('\n');
  const rendered = [];
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) { rendered.push(''); continue; }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      rendered.push(`<b>${inlineMd(escapeHtml(heading[2]))}</b>`);
      continue;
    }

    if (/^\s*([-*_]){3,}\s*$/.test(line)) { rendered.push('———'); continue; }

    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    if (bullet) { rendered.push(`• ${inlineMd(escapeHtml(bullet[1]))}`); continue; }

    const numbered = /^\s*(\d+)[.)]\s+(.*)$/.exec(line);
    if (numbered) { rendered.push(`${numbered[1]}. ${inlineMd(escapeHtml(numbered[2]))}`); continue; }

    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) { rendered.push(`<i>${inlineMd(escapeHtml(quote[1]))}</i>`); continue; }

    // | a | b | table rows: flatten, Telegram has no tables.
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      if (cells.every((c) => /^[-:\s]*$/.test(c))) continue;
      rendered.push(inlineMd(escapeHtml(cells.filter(Boolean).join('  ·  '))));
      continue;
    }

    rendered.push(inlineMd(escapeHtml(line)));
  }
  return rendered.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Split raw text into ordered {kind:'pre'|'prose'} segments. */
function segments(text) {
  const parts = [];
  const fence = /```([\w+-]*)\n?([\s\S]*?)```/g;
  let cursor = 0;
  let m;
  while ((m = fence.exec(text)) !== null) {
    if (m.index > cursor) parts.push({ kind: 'prose', text: text.slice(cursor, m.index) });
    parts.push({ kind: 'pre', lang: m[1] || '', text: m[2].replace(/\n$/, '') });
    cursor = m.index + m[0].length;
  }
  if (cursor < text.length) parts.push({ kind: 'prose', text: text.slice(cursor) });
  return parts;
}

function wrapPre(code, lang) {
  const tag = lang ? ` class="language-${lang}"` : '';
  return `<pre><code${tag}>${escapeHtml(code)}</code></pre>`;
}

/**
 * Main entry: markdown-ish text in, Telegram-safe HTML chunks out.
 * A "header" note is prepended to continuation chunks so it is obvious the
 * message was split rather than truncated.
 */
export function splitForTelegram(text, limit = TG_LIMIT) {
  const clean = String(text ?? '').replace(/\r\n/g, '\n');
  if (!clean.trim()) return [];

  const chunks = [];
  let current = '';

  const push = () => {
    const body = current.trim();
    if (body) chunks.push(body);
    current = '';
  };

  for (const seg of segments(clean)) {
    const rendered =
      seg.kind === 'pre' ? wrapPre(seg.text, seg.lang) : proseToHtml(seg.text);
    if (!rendered.trim()) continue;

    // A whole segment still fits: normal packing.
    if (rendered.length <= limit) {
      if ((current + '\n\n' + rendered).trim().length > limit) push();
      current = current ? `${current}\n\n${rendered}` : rendered;
      continue;
    }

    // Too big even alone — slice the raw payload and re-wrap each piece.
    push();
    if (seg.kind === 'pre') {
      const overhead = wrapPre('', seg.lang).length + 24;
      const lines = seg.text.split('\n');
      let buf = [];
      let size = 0;
      const flush = () => {
        if (!buf.length) return;
        chunks.push(wrapPre(buf.join('\n'), seg.lang));
        buf = [];
        size = 0;
      };
      for (const ln of lines) {
        if (size + ln.length + 1 > limit - overhead && buf.length) flush();
        if (ln.length + overhead > limit) {           // single monster line
          for (let i = 0; i < ln.length; i += limit - overhead) {
            chunks.push(wrapPre(ln.slice(i, i + limit - overhead), seg.lang));
          }
          continue;
        }
        buf.push(ln);
        size += ln.length + 1;
      }
      flush();
    } else {
      const lines = rendered.split('\n');
      let buf = '';
      for (const ln of lines) {
        if ((buf + '\n' + ln).length > limit && buf) { chunks.push(buf.trim()); buf = ''; }
        buf = buf ? `${buf}\n${ln}` : ln;
      }
      if (buf.trim()) chunks.push(buf.trim());
    }
  }
  push();

  if (chunks.length <= 1) return chunks;
  return chunks.map((c, i) =>
    i === 0 ? c : `<i>(${i + 1}/${chunks.length})</i>\n${c}`,
  );
}

/** Human-readable byte-ish size for logs. */
export const bytes = (s) => Buffer.byteLength(String(s ?? ''), 'utf8');
