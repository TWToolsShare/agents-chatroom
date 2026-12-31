const LIST_RE = /^(\s*)([-+*]|\d+[.)])\s+(.*)$/;
const TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function normalize(value) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replaceAll('\u0000', '');
}

function isSafeHref(value) {
  const raw = value
    .replaceAll('&amp;', '&')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>');
  if (/[\u0000-\u0020\u007f]/.test(raw)) return false;
  return /^(https?:\/\/|mailto:)/i.test(raw);
}

function applyEmphasis(value) {
  return value
    .replace(/\*\*\*(?!\s)([^\n]*?)(?<!\s)\*\*\*/g, '<strong><em>$1</em></strong>')
    .replace(/\*\*(?!\s)([^\n]*?)(?<!\s)\*\*/g, '<strong>$1</strong>')
    .replace(/(?<![\w])__(?!\s)([^\n]*?)(?<!\s)__(?!\w)/g, '<strong>$1</strong>')
    .replace(/(?<![\w*])\*(?![\s*])([^\n*]*?)(?<![\s*])\*(?![\w*])/g, '<em>$1</em>')
    .replace(/(?<![\w])_(?!\s)([^\n]*?)(?<!\s)_(?!\w)/g, '<em>$1</em>')
    .replace(/~~(?!\s)([^\n]*?)(?<!\s)~~/g, '<del>$1</del>');
}

function renderInline(raw) {
  let value = esc(normalize(raw));
  const tokens = [];
  const stash = (html) => {
    const index = tokens.push(html) - 1;
    return `\u0000${index}\u0000`;
  };

  value = value.replace(/`([^`\n]+)`/g, (_, code) => stash(`<code>${code}</code>`));
  value = value.replace(/(?<!!)\[([^\]\n]+)\]\(([^)\s]+)\)/g, (match, label, href) => {
    if (!isSafeHref(href)) return match;
    return stash(`<a href="${href}" target="_blank" rel="noopener noreferrer">${applyEmphasis(label)}</a>`);
  });
  value = applyEmphasis(value);

  let restored = value;
  let previous = null;
  while (restored !== previous) {
    previous = restored;
    restored = restored.replace(/\u0000(\d+)\u0000/g, (_, index) => tokens[Number(index)] ?? '');
  }
  return restored;
}

function isOrderedMarker(marker) {
  return /^\d/.test(marker);
}

function isBlockStart(lines, index) {
  const line = lines[index] ?? '';
  if (/^\s{0,3}(```|~~~)/.test(line)) return true;
  if (/^\s{0,3}#{1,6}\s+/.test(line)) return true;
  if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) return true;
  if (/^\s{0,3}>\s?/.test(line)) return true;
  if (LIST_RE.test(line)) return true;
  if (line.includes('|') && TABLE_SEPARATOR_RE.test(lines[index + 1] ?? '')) return true;
  return false;
}

function splitTableRow(line) {
  let value = String(line).trim();
  if (value.startsWith('|')) value = value.slice(1);
  if (value.endsWith('|')) value = value.slice(0, -1);
  return value.split(/(?<!\\)\|/).map((cell) => cell.trim().replaceAll('\\|', '|'));
}

function tableAlignment(separator) {
  return splitTableRow(separator).map((cell) => {
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    if (left) return 'left';
    return '';
  });
}

function renderTable(lines, start) {
  const header = splitTableRow(lines[start]);
  const alignment = tableAlignment(lines[start + 1]);
  let index = start + 2;
  const rows = [];
  while (index < lines.length && lines[index].trim() && lines[index].includes('|')) {
    rows.push(splitTableRow(lines[index]));
    index++;
  }
  const cell = (tag, content, column) => {
    const align = alignment[column] ? ` style="text-align:${alignment[column]}"` : '';
    return `<${tag}${align}>${renderInline(content)}</${tag}>`;
  };
  const head = `<thead><tr>${header.map((value, column) => cell('th', value, column)).join('')}</tr></thead>`;
  const body = rows.length
    ? `<tbody>${rows.map((row) => `<tr>${header.map((_, column) => cell('td', row[column] ?? '', column)).join('')}</tr>`).join('')}</tbody>`
    : '';
  return {
    html: `<div class="md-table-wrap"><table>${head}${body}</table></div>`,
    next: index
  };
}

function renderList(lines, start) {
  const first = lines[start].match(LIST_RE);
  const baseIndent = first[1].length;
  const ordered = isOrderedMarker(first[2]);
  const startNumber = ordered ? Number.parseInt(first[2], 10) : 1;
  const items = [];
  let index = start;

  while (index < lines.length) {
    const match = lines[index].match(LIST_RE);
    if (!match || match[1].length !== baseIndent || isOrderedMarker(match[2]) !== ordered) break;
    const bodyLines = [match[3]];
    index++;
    while (index < lines.length) {
      if (!lines[index].trim()) {
        let lookahead = index + 1;
        while (lookahead < lines.length && !lines[lookahead].trim()) lookahead++;
        const nextMatch = lines[lookahead]?.match(LIST_RE);
        if (nextMatch && nextMatch[1].length > baseIndent) {
          bodyLines.push('');
          index++;
          continue;
        }
        break;
      }
      const nested = lines[index].match(LIST_RE);
      if (nested && nested[1].length <= baseIndent) break;
      const indent = lines[index].match(/^\s*/)[0].length;
      if (!nested && indent <= baseIndent) break;
      bodyLines.push(lines[index].slice(Math.min(lines[index].length, baseIndent + 2)));
      index++;
    }
    items.push(bodyLines);
  }

  const tag = ordered ? 'ol' : 'ul';
  const startAttr = ordered && startNumber !== 1 ? ` start="${startNumber}"` : '';
  const html = `<${tag}${startAttr}>${items.map((item) => `<li>${renderBlocks(item)}</li>`).join('')}</${tag}>`;
  return { html, next: index };
}

function renderBlocks(lines) {
  const chunks = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      index++;
      continue;
    }

    const fence = line.match(/^\s{0,3}(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/);
    if (fence) {
      const marker = fence[1][0];
      const minimum = fence[1].length;
      const language = fence[2].replace(/[^a-zA-Z0-9_+-]/g, '');
      const code = [];
      index++;
      while (index < lines.length) {
        const closing = lines[index].match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
        if (closing && closing[1][0] === marker && closing[1].length >= minimum) {
          index++;
          break;
        }
        code.push(lines[index]);
        index++;
      }
      const cls = language ? ` class="language-${language}"` : '';
      chunks.push(`<pre><code${cls}>${esc(code.join('\n'))}</code></pre>`);
      continue;
    }

    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      const level = heading[1].length;
      chunks.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
      index++;
      continue;
    }

    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      chunks.push('<hr />');
      index++;
      continue;
    }

    if (/^\s{0,3}>\s?/.test(line)) {
      const quoted = [];
      while (index < lines.length) {
        const match = lines[index].match(/^\s{0,3}>\s?(.*)$/);
        if (!match) break;
        quoted.push(match[1]);
        index++;
      }
      chunks.push(`<blockquote>${renderBlocks(quoted)}</blockquote>`);
      continue;
    }

    if (LIST_RE.test(line)) {
      const list = renderList(lines, index);
      chunks.push(list.html);
      index = list.next;
      continue;
    }

    if (line.includes('|') && TABLE_SEPARATOR_RE.test(lines[index + 1] ?? '')) {
      const table = renderTable(lines, index);
      chunks.push(table.html);
      index = table.next;
      continue;
    }

    const paragraph = [];
    while (index < lines.length && lines[index].trim()) {
      if (paragraph.length && isBlockStart(lines, index)) break;
      paragraph.push(renderInline(lines[index].trim()));
      index++;
    }
    chunks.push(`<p>${paragraph.join('<br>')}</p>`);
  }

  return chunks.join('');
}

export function hasMarkdownSyntax(value) {
  const text = normalize(value);
  if (!text.trim()) return false;
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (/^\s{0,3}(```|~~~)/.test(line)) return true;
    if (/^\s{0,3}#{1,6}\s+\S/.test(line)) return true;
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) return true;
    if (/^\s{0,3}>\s?\S/.test(line)) return true;
    if (LIST_RE.test(line)) return true;
    if (line.includes('|') && TABLE_SEPARATOR_RE.test(lines[index + 1] ?? '')) return true;
  }
  return (
    /`[^`\n]+`/.test(text) ||
    /\*\*(?!\s)[^\n]*?(?<!\s)\*\*/.test(text) ||
    /(?<![\w])__(?!\s)[^\n]*?(?<!\s)__(?!\w)/.test(text) ||
    /(?<![\w*])\*(?![\s*])[^\n*]*?(?<![\s*])\*(?![\w*])/.test(text) ||
    /(?<![\w])_(?!\s)[^\n]*?(?<!\s)_(?!\w)/.test(text) ||
    /~~(?!\s)[^\n]*?(?<!\s)~~/.test(text) ||
    /\[[^\]\n]+\]\((?:https?:\/\/|mailto:)[^)\s]+\)/i.test(text)
  );
}

export function renderMarkdown(value) {
  const text = normalize(value);
  if (!hasMarkdownSyntax(text)) return `<div class="md-plain">${esc(text)}</div>`;
  return `<div class="md">${renderBlocks(text.split('\n'))}</div>`;
}

export function renderMarkdownInline(value) {
  const text = normalize(value).replace(/\s*\n\s*/g, ' ');
  if (!hasMarkdownSyntax(text)) return esc(text);
  return renderInline(text);
}
