import type { ReactNode } from 'react';

// Tiny Markdown preview for the CV and LinkedIn text. React elements only: no HTML is ever injected,
// so `<` and `>` that came from the document are shown as text (React escapes them).
//
// Supported: headings (#, ##, ###; deeper ones look like ###), bullet and numbered lists (indent by
// two spaces nests one level, visually), pipe tables, horizontal rules, paragraphs (line breaks are
// kept, which reads better for pasted text), **bold**, `code` and [text](url) (text only, never a
// link). No *italic* or __bold__: CV text has too many stray `*` and `_` (*nix, __init__). HTML comments such as `<!-- page 3 -->` are hidden.

type Block =
  | { type: 'heading'; level: 1 | 2 | 3; text: string }
  | { type: 'list'; ordered: boolean; start: number; items: { depth: number; text: string; num?: string }[] }
  | { type: 'table'; header: string[] | null; rows: string[][] }
  | { type: 'rule' }
  | { type: 'paragraph'; lines: string[] };

const HEADING_RE = /^(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const BULLET_RE = /^(\s*)[-*+•]\s+(.*)$/;
const ORDERED_RE = /^(\s*)(\d{1,9})[.)]\s+(.*)$/;
const RULE_RE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const COMMENT_RE = /^\s*<!--.*-->\s*$/;

function isTableLine(line: string): boolean {
  return /^\s*\|/.test(line);
}

function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, '|').trim());
}

function parse(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || COMMENT_RE.test(line)) {
      i++;
      continue;
    }
    const h = HEADING_RE.exec(line);
    if (h) {
      blocks.push({ type: 'heading', level: Math.min(h[1].length, 3) as 1 | 2 | 3, text: h[2] });
      i++;
      continue;
    }
    if (RULE_RE.test(line)) {
      blocks.push({ type: 'rule' });
      i++;
      continue;
    }
    if (isTableLine(line)) {
      const rows: string[] = [];
      while (i < lines.length && isTableLine(lines[i])) rows.push(lines[i++]);
      const hasHeader = rows.length > 1 && TABLE_SEP_RE.test(rows[1]);
      const body = (hasHeader ? rows.slice(2) : rows).filter((r) => !TABLE_SEP_RE.test(r)).map(splitRow);
      blocks.push({ type: 'table', header: hasHeader ? splitRow(rows[0]) : null, rows: body });
      continue;
    }
    const bullet = BULLET_RE.exec(line);
    const ordered = ORDERED_RE.exec(line);
    if (bullet || ordered) {
      const isOrdered = !bullet;
      const items: { depth: number; text: string; num?: string }[] = [];
      const start = ordered && !bullet ? Number(ordered[2]) : 1;
      while (i < lines.length) {
        const b = BULLET_RE.exec(lines[i]);
        const o = b ? null : ORDERED_RE.exec(lines[i]);
        const m = b ?? o;
        if (!m) break;
        const depth = Math.min(Math.floor(m[1].replace(/\t/g, '  ').length / 2), 4);
        const itemOrdered = !b;
        // A top-level item of the other kind starts a new list; nested ones of either kind stay inside.
        if (depth === 0 && itemOrdered !== isOrdered) break;
        items.push(o ? { depth, text: o[3], num: itemOrdered !== isOrdered ? `${o[2]}.` : undefined } : { depth, text: m[2] });
        i++;
      }
      blocks.push({ type: 'list', ordered: isOrdered, start, items });
      continue;
    }
    const para: string[] = [];
    while (i < lines.length) {
      const l = lines[i];
      if (!l.trim() || COMMENT_RE.test(l) || HEADING_RE.test(l) || RULE_RE.test(l) || isTableLine(l) || BULLET_RE.test(l) || ORDERED_RE.test(l)) break;
      para.push(l.trim().replace(/^\\(?=[#>*+\-\d])/, '')); // the extractor escapes a leading marker
      i++;
    }
    blocks.push({ type: 'paragraph', lines: para });
  }
  return blocks;
}

const INLINE_RE = /(\*\*[^*\n]+?\*\*|`[^`\n]+`|\[[^\]\n]+\]\([^)\n]*\))/g;

function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let k = 0;
  for (const m of text.matchAll(INLINE_RE)) {
    const tok = m[0];
    const at = m.index ?? 0;
    if (at > last) out.push(text.slice(last, at));
    if (tok.startsWith('**')) out.push(<strong key={k++}>{inline(tok.slice(2, -2))}</strong>);
    else if (tok.startsWith('`')) out.push(<code key={k++}>{tok.slice(1, -1)}</code>);
    else out.push(<span key={k++} className="md-preview__link">{tok.slice(1, tok.indexOf(']'))}</span>);
    last = at + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function MarkdownPreview({ markdown }: { markdown: string }) {
  const blocks = parse(markdown);
  if (blocks.length === 0) return <p className="md-preview__empty">A pré-visualização aparece aqui.</p>;
  return (
    <>
      {blocks.map((b, i) => {
        switch (b.type) {
          case 'heading': {
            const Tag = b.level === 1 ? 'h3' : b.level === 2 ? 'h4' : 'h5';
            return (
              <Tag key={i} className={`md-preview__h${b.level}`}>
                {inline(b.text)}
              </Tag>
            );
          }
          case 'rule':
            return <hr key={i} />;
          case 'list': {
            const items = b.items.map((it, j) => (
              <li key={j} style={it.depth ? { marginLeft: `${it.depth * 1.25}em` } : undefined}>
                {it.num && `${it.num} `}
                {inline(it.text)}
              </li>
            ));
            return b.ordered ? (
              <ol key={i} start={b.start}>
                {items}
              </ol>
            ) : (
              <ul key={i}>{items}</ul>
            );
          }
          case 'table':
            return (
              <div key={i} className="md-preview__table">
                <table>
                  {b.header && (
                    <thead>
                      <tr>
                        {b.header.map((c, j) => (
                          <th key={j}>{inline(c)}</th>
                        ))}
                      </tr>
                    </thead>
                  )}
                  <tbody>
                    {b.rows.map((r, j) => (
                      <tr key={j}>
                        {r.map((c, n) => (
                          <td key={n}>{inline(c)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case 'paragraph':
            return (
              <p key={i}>
                {b.lines.map((l, j) => (
                  <span key={j}>
                    {j > 0 && <br />}
                    {inline(l)}
                  </span>
                ))}
              </p>
            );
        }
      })}
    </>
  );
}
