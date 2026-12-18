import { test } from 'node:test'
import { deepEqual, equal } from 'node:assert/strict'
import {
  collectHeadingIds,
  collectIslands,
  collectLinks,
  inlineToText,
  isSafeHref,
  parseInline,
  parseMarkdown,
} from './markdown.ts'

test('parses frontmatter with quoted and unquoted values and ignores comments', () => {
  const doc = parseMarkdown(`---
# metadata
id: overview
order: 1
label: "What is XP Scapes?"
title: 'What is XP Scapes?'
---

Hello world.`)

  deepEqual(doc.frontmatter, {
    id: 'overview',
    order: '1',
    label: 'What is XP Scapes?',
    title: 'What is XP Scapes?',
  })
  deepEqual(doc.blocks, [{ type: 'paragraph', children: [{ type: 'text', value: 'Hello world.' }] }])
})

test('handles BOM, CRLF line endings, and unclosed frontmatter safely', () => {
  const doc = parseMarkdown('\uFEFF---\r\nid: broken\r\nno closing fence')
  deepEqual(doc.frontmatter, {})
  equal(doc.blocks.length, 1)
  equal(doc.blocks[0].type, 'paragraph')
})

test('parses headings h1 through h4 with optional {#anchor-id} and inline formatting', () => {
  const doc = parseMarkdown(`# The slop flood is coming.<br />*Did you build your ark?*

## Art will be subversive again.

### Try a package that contains only text {#writing}

#### Check the source of a signed release {#source-files}
`)

  deepEqual(doc.blocks, [
    {
      type: 'heading',
      level: 1,
      children: [
        { type: 'text', value: 'The slop flood is coming.' },
        { type: 'break' },
        { type: 'em', children: [{ type: 'text', value: 'Did you build your ark?' }] },
      ],
    },
    {
      type: 'heading',
      level: 2,
      children: [{ type: 'text', value: 'Art will be subversive again.' }],
    },
    {
      type: 'heading',
      level: 3,
      id: 'writing',
      children: [{ type: 'text', value: 'Try a package that contains only text' }],
    },
    {
      type: 'heading',
      level: 4,
      id: 'source-files',
      children: [{ type: 'text', value: 'Check the source of a signed release' }],
    },
  ])
  deepEqual(collectHeadingIds(doc.blocks), ['writing', 'source-files'])
})

test('parses callout blocks (:::lead, :::compare, custom kinds) and nested blocks', () => {
  const doc = parseMarkdown(`:::lead
A **Scape** can be anything you want it to be.
:::

:::compare
**Think of [peer dependencies in npm](https://docs.npmjs.com/cli/v11/configuring-npm/package-json/#peerdependencies).** Opening the file never installs a plugin.
:::
`)

  deepEqual(doc.blocks, [
    {
      type: 'callout',
      kind: 'lead',
      blocks: [
        {
          type: 'paragraph',
          children: [
            { type: 'text', value: 'A ' },
            { type: 'strong', children: [{ type: 'text', value: 'Scape' }] },
            { type: 'text', value: ' can be anything you want it to be.' },
          ],
        },
      ],
    },
    {
      type: 'callout',
      kind: 'compare',
      blocks: [
        {
          type: 'paragraph',
          children: [
            {
              type: 'strong',
              children: [
                { type: 'text', value: 'Think of ' },
                {
                  type: 'link',
                  href: 'https://docs.npmjs.com/cli/v11/configuring-npm/package-json/#peerdependencies',
                  children: [{ type: 'text', value: 'peer dependencies in npm' }],
                },
                { type: 'text', value: '.' },
              ],
            },
            { type: 'text', value: ' Opening the file never installs a plugin.' },
          ],
        },
      ],
    },
  ])
})

test('parses collapsible blocks in both :::details and <details><summary> forms with nested content', () => {
  const doc = parseMarkdown(`:::details Try a control
Read \`control/glow\`.

\`\`\`bash title="Terminal"
echo "::: not a close"
\`\`\`
:::

<details>
<summary>Where to find each part</summary>

### Subheading inside details

\`apps/player\`
: The studio edits files.

1. First step.
2. Second step.

</details>
`)

  equal(doc.blocks.length, 2)
  equal(doc.blocks[0].type, 'details')
  equal(inlineToText(doc.blocks[0].summary), 'Try a control')
  equal(doc.blocks[0].blocks.length, 2)
  equal(doc.blocks[0].blocks[1].type, 'code')
  equal(doc.blocks[0].blocks[1].title, 'Terminal')
  equal(doc.blocks[0].blocks[1].value, 'echo "::: not a close"')

  equal(doc.blocks[1].type, 'details')
  equal(inlineToText(doc.blocks[1].summary), 'Where to find each part')
  deepEqual(
    doc.blocks[1].blocks.map((b) => b.type),
    ['heading', 'deflist', 'list'],
  )
})

test('parses ordered lists, unordered lists, definition lists, blockquotes, and tables', () => {
  const doc = parseMarkdown(`1. First **item**
   continues on next line.
2. Second item with \`code\`.

- Bullet one
- Bullet two

Repository
: A repository holds the project and its history.

Commit
: A commit saves a version.

> Quoted paragraph.
>
> Second quoted paragraph.

| File | Rights | Note |
| :--- | :---: | ---: |
| \`a \\| b\` | CC0 | Safe |
`)

  deepEqual(
    doc.blocks.map((b) => b.type),
    ['list', 'list', 'deflist', 'blockquote', 'table'],
  )
  equal(doc.blocks[0].ordered, true)
  equal(doc.blocks[0].items.length, 2)
  equal(inlineToText(doc.blocks[0].items[0]), 'First item continues on next line.')

  equal(doc.blocks[1].ordered, false)
  equal(doc.blocks[1].items.length, 2)

  equal(doc.blocks[2].items.length, 2)
  equal(inlineToText(doc.blocks[2].items[0].term), 'Repository')
  equal(inlineToText(doc.blocks[2].items[1].definition), 'A commit saves a version.')

  equal(doc.blocks[3].blocks.length, 2)

  deepEqual(doc.blocks[4].alignments, ['left', 'center', 'right'])
  equal(doc.blocks[4].headers.length, 3)
  equal(doc.blocks[4].rows.length, 1)
  equal(inlineToText(doc.blocks[4].rows[0][0]), 'a | b')
})

test('parses fenced code blocks with title, escaped quotes, tildes, and no title', () => {
  const doc = parseMarkdown(`\`\`\`pal title="control/glow"
0.35
\`\`\`

~~~bash title="Source folder / \\"quoted\\""
printf '%s\\n' 'ok'
~~~

\`\`\`
plain block
\`\`\`
`)

  deepEqual(doc.blocks, [
    { type: 'code', lang: 'pal', title: 'control/glow', value: '0.35' },
    { type: 'code', lang: 'bash', title: 'Source folder / "quoted"', value: "printf '%s\\n' 'ok'" },
    { type: 'code', value: 'plain block' },
  ])
})

test('parses island directives with and without attributes and ignores regular HTML comments', () => {
  const doc = parseMarkdown(`<!-- regular comment -->
<!-- island:Journey -->
<!--
multi-line comment
-->
<!-- island:CustomLab mode="live" count='3' -->
`)

  deepEqual(doc.blocks, [
    { type: 'island', name: 'Journey' },
    { type: 'island', name: 'CustomLab', props: { mode: 'live', count: '3' } },
  ])
  deepEqual(collectIslands(doc.blocks), ['Journey', 'CustomLab'])
})

test('parses inline formatting, links with {external}, kbd, code escapes, and intraword underscores', () => {
  const nodes = parseInline(
    'Open [Explorer ↗](/explore){external} and press <kbd>Ctrl+C</kbd>. Write `\\n` and `\\\\` with XPSCAPES_SCAPE, *italic*, **bold**, ***both***, and \\*literal\\*.',
  )

  deepEqual(nodes, [
    { type: 'text', value: 'Open ' },
    { type: 'link', href: '/explore', external: true, children: [{ type: 'text', value: 'Explorer ↗' }] },
    { type: 'text', value: ' and press ' },
    { type: 'kbd', value: 'Ctrl+C' },
    { type: 'text', value: '. Write ' },
    { type: 'code', value: '\\n' },
    { type: 'text', value: ' and ' },
    { type: 'code', value: '\\\\' },
    { type: 'text', value: ' with XPSCAPES_SCAPE, ' },
    { type: 'em', children: [{ type: 'text', value: 'italic' }] },
    { type: 'text', value: ', ' },
    { type: 'strong', children: [{ type: 'text', value: 'bold' }] },
    { type: 'text', value: ', ' },
    { type: 'strong', children: [{ type: 'em', children: [{ type: 'text', value: 'both' }] }] },
    { type: 'text', value: ', and *literal*.' },
  ])

  const links = collectLinks([{ type: 'paragraph', children: nodes }])
  deepEqual(links, [{ href: '/explore', external: true }])
})

test('handles inline code spans containing backticks and does not split emphasis on code or links', () => {
  const nodes = parseInline('Use ``a ` b`` and **keep `a**b` together** and **[x](https://example.com/a*b)**.')
  deepEqual(nodes, [
    { type: 'text', value: 'Use ' },
    { type: 'code', value: 'a ` b' },
    { type: 'text', value: ' and ' },
    {
      type: 'strong',
      children: [
        { type: 'text', value: 'keep ' },
        { type: 'code', value: 'a**b' },
        { type: 'text', value: ' together' },
      ],
    },
    { type: 'text', value: ' and ' },
    {
      type: 'strong',
      children: [{ type: 'link', href: 'https://example.com/a*b', children: [{ type: 'text', value: 'x' }] }],
    },
    { type: 'text', value: '.' },
  ])
})

test('rejects unsafe link protocols and handles malformed or unclosed constructs without throwing', () => {
  equal(isSafeHref('#people'), true)
  equal(isSafeHref('/explore#node'), true)
  equal(isSafeHref('https://xpscapes.com'), true)
  equal(isSafeHref('mailto:hi@example.org'), true)
  equal(isSafeHref('javascript:alert(1)'), false)
  equal(isSafeHref('JAVASCRIPT:alert(1)'), false)
  equal(isSafeHref('data:text/html,<script>alert(1)</script>'), false)
  equal(isSafeHref('//evil.example/path'), false)

  const unsafe = parseInline('[click me](javascript:alert(1)) and <script>bad()</script>')
  deepEqual(unsafe, [{ type: 'text', value: 'click me and <script>bad()</script>' }])

  const malformed = parseMarkdown(`:::lead
Unclosed callout with **unclosed bold and [broken](link and \`unclosed code

\`\`\`bash
unclosed fence
:::

</details>
`)
  equal(malformed.blocks.length, 1)
  equal(malformed.blocks[0].type, 'callout')
})
