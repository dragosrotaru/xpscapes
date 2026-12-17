# Public ideas

A public idea holds a prompt or a reply. A Scape or a book can carry the same idea file. Each reply can link to several earlier ideas. An optional `work` link names the manifest digest of another public work.

Use only text and links that the person chose to publish. **Keep the private journal outside the selection.** Do not include its digest or a link to it. The reader cannot tell if a person pasted private text or a private digest into an allowed field.

## Share a reply

This example uses the [idea functions](../../../packages/scape-core/src/modules/package/_domain/ideas.ts) with the [package functions](../../../packages/scape-core/src/modules/package/_domain/package.ts) in Node or a browser.

```ts
const first = await publicIdea({ text: 'Let the light follow the tide.' })
const reply = await publicIdea({ text: 'Let it stay bright at low tide.', parents: [first.id] })
const files = new Map([['book.txt', new TextEncoder().encode('Two tides')]])
for (const idea of [first, reply]) files.set(idea.path, idea.bytes)
const book = await pack(files)
const item = await unpack(book.data, book.id)
const trail = await readIdeas(item.files)
```

To reply to another published work, pass its manifest digest as `work` to `publicIdea`. The reader does not fetch or open that work. Include each parent idea file in the selection, even when the parent first appeared in a different work.

## Check a trail

Each file is `statements/idea-<hex>.json`. The 64 lowercase hexadecimal digits are the SHA-256 digest of the exact UTF-8 bytes. The idea ID is `sha256:<hex>`. The file uses compact JSON with the fields in this order. It has no byte order mark or final newline.

```text
{"public":true,"text":"Let the light follow the tide.","parents":[]}
```

An optional `work` field follows `parents`. A file holds at most 16 KiB and 16 distinct parent IDs. A trail holds at most 256 files. The reader checks the name, bytes, fields and parent links. It returns each parent before its replies. It leaves other statement formats alone. Show the text as plain text. Never execute it.

A missing parent breaks the trail. To detect the loss of a final reply or the whole trail, check the [package](viewer.md) against a manifest digest from a trusted source. A package signature covers the selection. It cannot establish who wrote each prompt.
