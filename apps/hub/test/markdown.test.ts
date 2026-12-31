import { describe, expect, it } from 'vitest';
import { hasMarkdownSyntax, renderMarkdown, renderMarkdownInline } from '../web/markdown.js';

describe('web markdown rendering', () => {
  it('keeps plain text unchanged and escaped', () => {
    expect(renderMarkdown('a < b & c\nnext')).toBe('<div class="md-plain">a &lt; b &amp; c\nnext</div>');
    expect(hasMarkdownSyntax('普通文本 foo_bar_baz 2 * 3')).toBe(false);
  });

  it('renders headings, emphasis and inline code', () => {
    const html = renderMarkdown('# 标题\n\n**重点** 与 *斜体*，以及 `code`');
    expect(html).toContain('<h1>标题</h1>');
    expect(html).toContain('<strong>重点</strong>');
    expect(html).toContain('<em>斜体</em>');
    expect(html).toContain('<code>code</code>');
  });

  it('renders nested unordered lists and ordered lists', () => {
    expect(renderMarkdown('- 一\n  - 子项\n- 二')).toContain(
      '<ul><li><p>一</p><ul><li><p>子项</p></li></ul></li><li><p>二</p></li></ul>'
    );
    expect(renderMarkdown('3. 第三项\n4. 第四项')).toContain('<ol start="3"><li><p>第三项</p></li><li><p>第四项</p></li></ol>');
  });

  it('renders fenced code blocks without executing HTML', () => {
    const html = renderMarkdown('```js\nconst x = "<tag>";\n```');
    expect(html).toContain('<pre><code class="language-js">const x = &quot;&lt;tag&gt;&quot;;</code></pre>');
    expect(html).not.toContain('<tag>');
  });

  it('renders tables and blockquotes', () => {
    const html = renderMarkdown('| 名称 | 数量 |\n| --- | ---: |\n| A | **2** |\n\n> 引用');
    expect(html).toContain('<table><thead><tr><th>名称</th><th style="text-align:right">数量</th></tr></thead>');
    expect(html).toContain('<td style="text-align:right"><strong>2</strong></td>');
    expect(html).toContain('<blockquote><p>引用</p></blockquote>');
  });

  it('only links explicit safe protocols', () => {
    const html = renderMarkdown('[文档](https://example.com/a?x=1&y=2) 和 [坏链接](javascript:alert(1))');
    expect(html).toContain('<a href="https://example.com/a?x=1&amp;y=2" target="_blank" rel="noopener noreferrer">文档</a>');
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain('[坏链接](javascript:alert(1))');
  });

  it('escapes raw HTML even when Markdown syntax is present', () => {
    const html = renderMarkdown('**重点**\n\n<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>');
    expect(html).toContain('<strong>重点</strong>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img ');
  });

  it('renders inline Markdown for compact labels', () => {
    expect(renderMarkdownInline('**已完成** 见 `report.md`')).toBe('<strong>已完成</strong> 见 <code>report.md</code>');
    expect(renderMarkdownInline('<b>plain</b>')).toBe('&lt;b&gt;plain&lt;/b&gt;');
  });
});
