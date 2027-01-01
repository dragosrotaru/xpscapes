'use client'

import { useState } from 'react'
import {
  CHANNELS,
  PILLARS,
  filterChannels,
  packagesForRuntime,
  type ChannelId,
  type RuntimeFilter,
} from '../_domain/matrix'
import styles from './Pathways.module.css'

const RUNTIME_OPTIONS: readonly { readonly id: RuntimeFilter; readonly label: string }[] = [
  { id: 'all', label: 'TypeScript + Rust' },
  { id: 'ts', label: 'TypeScript (npm)' },
  { id: 'rust', label: 'Rust (Cargo)' },
]

export function DistributionMatrix() {
  const [channelFilter, setChannelFilter] = useState<ChannelId | 'all'>('all')
  const [runtimeFilter, setRuntimeFilter] = useState<RuntimeFilter>('all')

  const visibleChannels = filterChannels(channelFilter)

  return (
    <div>
      <div className={styles.matrixControls} aria-label="Filter matrix view">
        <div className={styles.filterGroup} role="group" aria-label="Distribution channel">
          <span className={styles.filterLabel}>Channel</span>
          <button
            type="button"
            className={styles.filterPill + (channelFilter === 'all' ? ' ' + styles.filterPillActive : '')}
            aria-pressed={channelFilter === 'all'}
            onClick={() => setChannelFilter('all')}
          >
            All channels
          </button>
          {CHANNELS.map((channel) => {
            const active = channelFilter === channel.id
            return (
              <button
                key={channel.id}
                type="button"
                className={styles.filterPill + (active ? ' ' + styles.filterPillActive : '')}
                aria-pressed={active}
                onClick={() => setChannelFilter(channel.id)}
              >
                {channel.shortLabel}
              </button>
            )
          })}
        </div>

        <div className={styles.filterGroup} role="group" aria-label="Package runtime">
          <span className={styles.filterLabel}>Packages</span>
          {RUNTIME_OPTIONS.map((option) => {
            const active = runtimeFilter === option.id
            return (
              <button
                key={option.id}
                type="button"
                className={styles.filterPill + (active ? ' ' + styles.filterPillActive : '')}
                aria-pressed={active}
                onClick={() => setRuntimeFilter(option.id)}
              >
                {option.label}
              </button>
            )
          })}
        </div>
      </div>

      <div className={styles.matrixWrap} tabIndex={0} role="region" aria-label="Distribution and functionality matrix">
        <table className={styles.matrixTable}>
          <thead>
            <tr>
              <th scope="col">
                Functional Pillar &amp; Packages
                <span className={styles.thSub}>Five independent building blocks</span>
              </th>
              {visibleChannels.map((channel) => (
                <th key={channel.id} scope="col">
                  {channel.label}
                  <span className={styles.thSub}>{channel.audience}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {PILLARS.map((pillar) => {
              const pkgs = packagesForRuntime(pillar, runtimeFilter)
              return (
                <tr key={pillar.id}>
                  <th scope="row" className={styles.pillarCell}>
                    <div className={styles.pillarHead}>
                      <span className={styles.pillarNum}>{pillar.number}</span>
                      <span className={styles.pillarName}>{pillar.name}</span>
                    </div>
                    <p className={styles.pillarSummary}>{pillar.summary}</p>
                    <div className={styles.pkgStack}>
                      {pkgs.ts.length > 0 && (
                        <div className={styles.pkgRow}>
                          <span className={styles.pkgTag}>npm</span>
                          {pkgs.ts.map((name) => (
                            <code key={name} className={styles.pkgPill}>
                              {name}
                            </code>
                          ))}
                        </div>
                      )}
                      {pkgs.rust.length > 0 && (
                        <div className={styles.pkgRow}>
                          <span className={styles.pkgTag}>Cargo</span>
                          {pkgs.rust.map((name) => (
                            <code key={name} className={styles.pkgPill}>
                              {name}
                            </code>
                          ))}
                        </div>
                      )}
                    </div>
                  </th>
                  {visibleChannels.map((channel) => (
                    <td key={channel.id} className={styles.matrixCell}>
                      {pillar.channels[channel.id]}
                    </td>
                  ))}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}
