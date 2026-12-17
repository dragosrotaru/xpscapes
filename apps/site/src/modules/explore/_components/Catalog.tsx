'use client'
import { useState } from 'react'
import Explorer from './Explorer'
import { Player, type Selection } from '@/modules/player/_components/Player'
export function Catalog() {
  const [files, select] = useState<Selection>()
  return (
    <>
      <Explorer open={(file, proof, pin) => select({ file, proof, pin })} />
      {files && <Player source={files} close={() => select(undefined)} />}
    </>
  )
}
