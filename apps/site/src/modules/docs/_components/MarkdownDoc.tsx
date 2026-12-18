import { Fragment, type ReactNode } from 'react'
import type { BlockNode, InlineNode, TableAlign } from '../_domain/markdown'
import { resolveIsland } from './Islands'
import { Snippet } from './Tools'
import s from './Guide.module.css'

export type MarkdownVariant = 'guide' | 'manifesto'

export function renderInline(nodes: InlineNode[]): ReactNode[] {
  return nodes.map((node, index) => {
    switch (node.type) {
      case 'text':
        return <Fragment key={index}>{node.value}</Fragment>
      case 'strong':
        return <strong key={index}>{renderInline(node.children)}</strong>
      case 'em':
        return <em key={index}>{renderInline(node.children)}</em>
      case 'code':
        return <code key={index}>{node.value}</code>
      case 'kbd':
        return <kbd key={index}>{node.value}</kbd>
      case 'break':
        return <br key={index} />
      case 'link':
        return node.external ? (
          <a key={index} href={node.href} target="_blank" rel="noreferrer">
            {renderInline(node.children)}
          </a>
        ) : (
          <a key={index} href={node.href}>
            {renderInline(node.children)}
          </a>
        )
    }
  })
}

function calloutClassName(kind: string, variant: MarkdownVariant): string | undefined {
  if (variant === 'manifesto') {
    if (kind === 'lead') return 'lead'
    return kind
  }
  if (kind === 'lead') return s.lead
  if (kind === 'compare') return s.compare
  return undefined
}

function alignStyle(align: TableAlign | undefined): { textAlign: 'left' | 'center' | 'right' } | undefined {
  return align ? { textAlign: align } : undefined
}

function renderBlock(block: BlockNode, index: number, variant: MarkdownVariant): ReactNode {
  switch (block.type) {
    case 'heading': {
      const children = renderInline(block.children)
      if (block.level === 1)
        return (
          <h1 key={index} id={block.id}>
            {children}
          </h1>
        )
      if (block.level === 2)
        return (
          <h2 key={index} id={block.id}>
            {children}
          </h2>
        )
      if (block.level === 3)
        return (
          <h3 key={index} id={block.id}>
            {children}
          </h3>
        )
      return (
        <h4 key={index} id={block.id}>
          {children}
        </h4>
      )
    }
    case 'paragraph':
      return <p key={index}>{renderInline(block.children)}</p>
    case 'callout': {
      const className = calloutClassName(block.kind, variant)
      if (block.blocks.length === 1 && block.blocks[0]?.type === 'paragraph') {
        return (
          <p key={index} className={className}>
            {renderInline(block.blocks[0].children)}
          </p>
        )
      }
      return (
        <div key={index} className={className}>
          <MarkdownDoc blocks={block.blocks} variant={variant} />
        </div>
      )
    }
    case 'details':
      return (
        <details key={index}>
          <summary>{renderInline(block.summary)}</summary>
          <MarkdownDoc blocks={block.blocks} variant={variant} />
        </details>
      )
    case 'list': {
      const items = block.items.map((item, itemIdx) => <li key={itemIdx}>{renderInline(item)}</li>)
      return block.ordered ? <ol key={index}>{items}</ol> : <ul key={index}>{items}</ul>
    }
    case 'deflist':
      return (
        <dl key={index}>
          {block.items.map((item, itemIdx) => (
            <Fragment key={itemIdx}>
              <dt>{renderInline(item.term)}</dt>
              <dd>{renderInline(item.definition)}</dd>
            </Fragment>
          ))}
        </dl>
      )
    case 'code':
      if (block.title !== undefined) {
        return <Snippet key={index} title={block.title} code={block.value} />
      }
      return (
        <pre key={index}>
          <code>{block.value}</code>
        </pre>
      )
    case 'blockquote':
      return (
        <blockquote key={index}>
          <MarkdownDoc blocks={block.blocks} variant={variant} />
        </blockquote>
      )
    case 'table':
      return (
        <table key={index}>
          <thead>
            <tr>
              {block.headers.map((header, colIdx) => (
                <th key={colIdx} style={alignStyle(block.alignments[colIdx])}>
                  {renderInline(header)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {block.rows.map((row, rowIdx) => (
              <tr key={rowIdx}>
                {row.map((cell, colIdx) => (
                  <td key={colIdx} style={alignStyle(block.alignments[colIdx])}>
                    {renderInline(cell)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )
    case 'island': {
      const Island = resolveIsland(block.name)
      return <Island key={index} props={block.props} />
    }
  }
}

export function MarkdownDoc({ blocks, variant = 'guide' }: { blocks: BlockNode[]; variant?: MarkdownVariant }) {
  return <>{blocks.map((block, index) => renderBlock(block, index, variant))}</>
}
