'use client'
import { memo, useEffect, useId, useRef, useState } from 'react'
import styles from './RedPill.module.css'

export type RedPillProps = {
  label: string
  running: boolean
  disabled?: boolean
  frozen?: boolean
  onClick: () => void
}

type Point = readonly [number, number]

type Pose = {
  px: number
  py: number
  cx: number
  cy: number
  hx: number
  hy: number
  headDeg: number
  rumpR: number
  chestR: number
  backArch: number
  bellyTuck: number
  earNear: number
  earFar: number
  earBend: number
  tailDeg: number
  hThighLen: number
  hShinLen: number
  hFootLen: number
  hThigh: number
  hShin: number
  hFoot: number
  hThighF: number
  hShinF: number
  hFootF: number
  fUpper: number
  fLower: number
  fPaw: number
  fUpperF: number
  fLowerF: number
  fPawF: number
}

type RabbitPaths = {
  body: string
  eye: Point
  hindNear: string
  hindFar: string
  foreNear: string
  foreFar: string
  earNear: string
  earFar: string
  tail: string
  liftY: number
  earTip: Point
  spineMid: Point
}

type RabbitRefs = {
  group: SVGGElement | null
  earFar: SVGPathElement | null
  hindFar: SVGPathElement | null
  foreFar: SVGPathElement | null
  tail: SVGPathElement | null
  body: SVGPathElement | null
  hindNear: SVGPathElement | null
  foreNear: SVGPathElement | null
  earNear: SVGPathElement | null
  eye: SVGCircleElement | null
}

type LayoutMetrics = {
  w: number
  h: number
  idleX: number
}

const DEG = Math.PI / 180
const HEADROOM = 18
const STRIDE_PERIOD = 0.56
const MORPH_DURATION = 0.34
const RAMP_DURATION = 0.36
const ECHO_OFFSETS = [0.044, 0.094, 0.148, 0.208] as const
const ECHO_STYLES = [
  { fill: '#fff0f3', opacity: 0.3 },
  { fill: '#ff284a', opacity: 0.24 },
  { fill: '#e01035', opacity: 0.14 },
  { fill: '#a40826', opacity: 0.06 },
] as const
const SPARK_SEEDS = [
  { vx: -34, vy: -19, r: 1.15, white: true },
  { vx: -52, vy: -11, r: 0.9, white: false },
  { vx: -18, vy: -24, r: 0.85, white: false },
  { vx: -42, vy: -5, r: 0.72, white: true },
  { vx: -26, vy: -14, r: 0.95, white: false },
  { vx: -60, vy: -17, r: 0.68, white: false },
] as const
const TICK_COUNT = 16

const n = (v: number) => v.toFixed(2)
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
const lerp = (a: number, b: number, t: number) => a + (b - a) * t
const smoothstep = (e0: number, e1: number, x: number) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1)
  return t * t * (3 - 2 * t)
}
const cos = (d: number) => Math.cos(d * DEG)
const sin = (d: number) => Math.sin(d * DEG)

function polar(origin: Point, len: number, deg: number): Point {
  return [origin[0] + Math.cos(deg * DEG) * len, origin[1] + Math.sin(deg * DEG) * len]
}

function lerpAngle(a: number, b: number, t: number) {
  const delta = ((b - a + 540) % 360) - 180
  return a + delta * t
}

function catmullRom(p0: number, p1: number, p2: number, p3: number, t: number) {
  const t2 = t * t
  const t3 = t2 * t
  return 0.5 * (2 * p1 + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
}

function taperedLimb(pts: readonly [Point, Point, Point, Point], widths: readonly [number, number, number, number]) {
  const left: Point[] = []
  const right: Point[] = []
  for (let i = 0; i < 4; i++) {
    const prev = pts[Math.max(0, i - 1)]!
    const next = pts[Math.min(3, i + 1)]!
    const dx = next[0] - prev[0]
    const dy = next[1] - prev[1]
    const len = Math.hypot(dx, dy) || 1
    const nx = -dy / len
    const ny = dx / len
    const w = widths[i]!
    const cur = pts[i]!
    left.push([cur[0] + nx * w, cur[1] + ny * w])
    right.push([cur[0] - nx * w, cur[1] - ny * w])
  }

  const rDx = pts[1][0] - pts[0][0]
  const rDy = pts[1][1] - pts[0][1]
  const rLen = Math.hypot(rDx, rDy) || 1
  const rootBack: Point = [pts[0][0] - (rDx / rLen) * widths[0] * 0.9, pts[0][1] - (rDy / rLen) * widths[0] * 0.9]

  const tDx = pts[3][0] - pts[2][0]
  const tDy = pts[3][1] - pts[2][1]
  const tLen = Math.hypot(tDx, tDy) || 1
  const tipFwd: Point = [pts[3][0] + (tDx / tLen) * widths[3] * 1.2, pts[3][1] + (tDy / tLen) * widths[3] * 1.2]

  const l0 = left[0]!
  const l1 = left[1]!
  const l2 = left[2]!
  const l3 = left[3]!
  const r0 = right[0]!
  const r1 = right[1]!
  const r2 = right[2]!
  const r3 = right[3]!

  return (
    `M ${n(l0[0])} ${n(l0[1])}` +
    ` L ${n((l0[0] + l1[0]) / 2)} ${n((l0[1] + l1[1]) / 2)}` +
    ` Q ${n(l1[0])} ${n(l1[1])} ${n((l1[0] + l2[0]) / 2)} ${n((l1[1] + l2[1]) / 2)}` +
    ` Q ${n(l2[0])} ${n(l2[1])} ${n((l2[0] + l3[0]) / 2)} ${n((l2[1] + l3[1]) / 2)}` +
    ` L ${n(l3[0])} ${n(l3[1])}` +
    ` Q ${n(tipFwd[0])} ${n(tipFwd[1])} ${n(r3[0])} ${n(r3[1])}` +
    ` L ${n((r3[0] + r2[0]) / 2)} ${n((r3[1] + r2[1]) / 2)}` +
    ` Q ${n(r2[0])} ${n(r2[1])} ${n((r2[0] + r1[0]) / 2)} ${n((r2[1] + r1[1]) / 2)}` +
    ` Q ${n(r1[0])} ${n(r1[1])} ${n((r1[0] + r0[0]) / 2)} ${n((r1[1] + r0[1]) / 2)}` +
    ` L ${n(r0[0])} ${n(r0[1])}` +
    ` Q ${n(rootBack[0])} ${n(rootBack[1])} ${n(l0[0])} ${n(l0[1])} Z`
  )
}

function buildEarPath(base: Point, deg: number, len: number, bend: number, width: number) {
  const c = cos(deg)
  const s = sin(deg)
  const tx = (u: number, v: number): Point => [base[0] + u * c - v * s, base[1] + u * s + v * c]
  const p0 = tx(-0.6, -width * 0.4)
  const c1 = tx(len * 0.3, -width * 1.15 + bend * 0.25)
  const c2 = tx(len * 0.78, -width * 0.9 + bend * 0.85)
  const tip = tx(len, bend)
  const c3 = tx(len * 0.78, width * 0.64 + bend * 0.75)
  const c4 = tx(len * 0.32, width * 0.88 + bend * 0.2)
  const p5 = tx(-0.4, width * 0.44)
  return (
    `M ${n(p0[0])} ${n(p0[1])}` +
    ` C ${n(c1[0])} ${n(c1[1])}, ${n(c2[0])} ${n(c2[1])}, ${n(tip[0])} ${n(tip[1])}` +
    ` C ${n(c3[0])} ${n(c3[1])}, ${n(c4[0])} ${n(c4[1])}, ${n(p5[0])} ${n(p5[1])} Z`
  )
}

function buildTailPath(pelvis: Point, rumpAngle: number, size: number) {
  const base = polar(pelvis, 5.4, rumpAngle)
  const c = cos(rumpAngle)
  const s = sin(rumpAngle)
  const tx = (u: number, v: number): Point => [base[0] + u * c - v * s, base[1] + u * s + v * c]
  const a = tx(-1.1, -size * 0.68)
  const b = tx(size * 0.55, -size * 1.12)
  const c1 = tx(size * 1.38, -size * 0.65)
  const tip = tx(size * 1.48, -size * 0.05)
  const d1 = tx(size * 1.3, size * 0.75)
  const e = tx(size * 0.4, size * 0.98)
  const f = tx(-1.1, size * 0.62)
  return (
    `M ${n(a[0])} ${n(a[1])}` +
    ` C ${n(b[0])} ${n(b[1])}, ${n(c1[0])} ${n(c1[1])}, ${n(tip[0])} ${n(tip[1])}` +
    ` C ${n(d1[0])} ${n(d1[1])}, ${n(e[0])} ${n(e[1])}, ${n(f[0])} ${n(f[1])} Z`
  )
}

function buildRabbit(p: Pose): RabbitPaths {
  const pel: Point = [p.px, p.py]
  const ch: Point = [p.cx, p.cy]
  const hd: Point = [p.hx, p.hy]
  const hc = cos(p.headDeg)
  const hs = sin(p.headDeg)
  const htx = (u: number, v: number): Point => [hd[0] + u * hc - v * hs, hd[1] + u * hs + v * hc]

  const dx = ch[0] - pel[0]
  const dy = ch[1] - pel[1]
  const slen = Math.hypot(dx, dy) || 1
  const fx = dx / slen
  const fy = dy / slen
  const ux = fy
  const uy = -fx

  const rumpTop: Point = [pel[0] + fx * 0.2 + ux * p.rumpR, pel[1] + fy * 0.2 + uy * p.rumpR]
  const rumpRear: Point = [pel[0] - fx * (p.rumpR * 1.08), pel[1] - fy * (p.rumpR * 1.08)]
  const rumpLow: Point = [pel[0] + fx * 0.2 - ux * (p.rumpR * 0.92), pel[1] + fy * 0.2 - uy * (p.rumpR * 0.92)]

  const nape = htx(-5.2, -1.6)
  const napeCtrl = htx(-4.6, -3.5)
  const crown = htx(-2.6, -4.4)
  const brow = htx(1.8, -4.4)
  const bridge = htx(5.4, -2.5)
  const noseTop = htx(7.0, -0.9)
  const noseTip = htx(7.3, 0.85)
  const muzzleLow = htx(7.2, 2.0)
  const mouth = htx(5.9, 2.35)
  const chin = htx(3.1, 2.95)
  const cheek = htx(-0.5, 3.6)
  const throat = htx(-3.5, 3.2)

  const withers: Point = [ch[0] + fx * 1.0 + ux * (p.chestR * 0.88), ch[1] + fy * 1.0 + uy * (p.chestR * 0.88)]
  const spineDist = Math.hypot(withers[0] - rumpTop[0], withers[1] - rumpTop[1])
  const backC1: Point = [
    rumpTop[0] + fx * (spineDist * 0.38) + ux * (p.backArch * 0.65),
    rumpTop[1] + fy * (spineDist * 0.38) + uy * (p.backArch * 0.65),
  ]
  const backC2: Point = [
    withers[0] - fx * (spineDist * 0.34) + ux * (p.backArch * 0.7),
    withers[1] - fy * (spineDist * 0.34) + uy * (p.backArch * 0.7),
  ]

  const neckTopC1: Point = [withers[0] + fx * 3.2 + ux * 0.1, withers[1] + fy * 3.2 + uy * 0.1]
  const neckTopC2 = htx(-6.6, -0.4)

  const chestFront: Point = [ch[0] + fx * (p.chestR * 0.96) - ux * 1.1, ch[1] + fy * (p.chestR * 0.96) - uy * 1.1]
  const sternum: Point = [ch[0] + fx * 0.8 - ux * (p.chestR * 0.94), ch[1] + fy * 0.8 - uy * (p.chestR * 0.94)]

  const bellyC1: Point = [
    lerp(sternum[0], rumpLow[0], 0.35) + ux * p.bellyTuck,
    lerp(sternum[1], rumpLow[1], 0.35) + uy * p.bellyTuck,
  ]
  const bellyC2: Point = [
    lerp(sternum[0], rumpLow[0], 0.72) + ux * (p.bellyTuck * 0.75),
    lerp(sternum[1], rumpLow[1], 0.72) + uy * (p.bellyTuck * 0.75),
  ]

  const k = 0.58 * p.rumpR
  const rumpLowBackC: Point = [rumpLow[0] - fx * k, rumpLow[1] - fy * k]
  const rumpRearLowC: Point = [rumpRear[0] - ux * k, rumpRear[1] - uy * k]
  const rumpRearHighC: Point = [rumpRear[0] + ux * k, rumpRear[1] + uy * k]
  const rumpTopBackC: Point = [rumpTop[0] - fx * k, rumpTop[1] - fy * k]

  const body =
    `M ${n(rumpTop[0])} ${n(rumpTop[1])}` +
    ` C ${n(backC1[0])} ${n(backC1[1])}, ${n(backC2[0])} ${n(backC2[1])}, ${n(withers[0])} ${n(withers[1])}` +
    ` C ${n(neckTopC1[0])} ${n(neckTopC1[1])}, ${n(neckTopC2[0])} ${n(neckTopC2[1])}, ${n(nape[0])} ${n(nape[1])}` +
    ` C ${n(napeCtrl[0])} ${n(napeCtrl[1])}, ${n(crown[0])} ${n(crown[1])}, ${n(brow[0])} ${n(brow[1])}` +
    ` C ${n(bridge[0])} ${n(bridge[1])}, ${n(noseTop[0])} ${n(noseTop[1])}, ${n(noseTip[0])} ${n(noseTip[1])}` +
    ` C ${n(muzzleLow[0])} ${n(muzzleLow[1])}, ${n(mouth[0])} ${n(mouth[1])}, ${n(chin[0])} ${n(chin[1])}` +
    ` C ${n(cheek[0])} ${n(cheek[1])}, ${n(throat[0])} ${n(throat[1])}, ${n(chestFront[0])} ${n(chestFront[1])}` +
    ` C ${n(chestFront[0] - fx * 0.2 - ux * 3.6)} ${n(chestFront[1] - fy * 0.2 - uy * 3.6)}, ${n(sternum[0] + fx * 3.2)} ${n(sternum[1] + fy * 3.2)}, ${n(sternum[0])} ${n(sternum[1])}` +
    ` C ${n(bellyC1[0])} ${n(bellyC1[1])}, ${n(bellyC2[0])} ${n(bellyC2[1])}, ${n(rumpLow[0])} ${n(rumpLow[1])}` +
    ` C ${n(rumpLowBackC[0])} ${n(rumpLowBackC[1])}, ${n(rumpRearLowC[0])} ${n(rumpRearLowC[1])}, ${n(rumpRear[0])} ${n(rumpRear[1])}` +
    ` C ${n(rumpRearHighC[0])} ${n(rumpRearHighC[1])}, ${n(rumpTopBackC[0])} ${n(rumpTopBackC[1])}, ${n(rumpTop[0])} ${n(rumpTop[1])} Z`

  const eye = htx(2.1, -1.0)
  const earBaseNear = htx(-3.3, -3.3)
  const earBaseFar = htx(-1.9, -3.8)

  const hipN: Point = [p.px + 0.8, p.py + 1.0]
  const kneeN = polar(hipN, p.hThighLen, p.hThigh)
  const hockN = polar(kneeN, p.hShinLen, p.hShin)
  const toeN = polar(hockN, p.hFootLen, p.hFoot)
  const hindNear = taperedLimb([hipN, kneeN, hockN, toeN], [5.2, 2.75, 1.38, 1.25])

  const hipF: Point = [p.px + 2.2, p.py + 0.4]
  const kneeF = polar(hipF, p.hThighLen * 0.96, p.hThighF)
  const hockF = polar(kneeF, p.hShinLen * 0.96, p.hShinF)
  const toeF = polar(hockF, p.hFootLen * 0.95, p.hFootF)
  const hindFar = taperedLimb([hipF, kneeF, hockF, toeF], [4.5, 2.4, 1.22, 1.15])

  const shN: Point = [p.cx + 1.0, p.cy + 1.8]
  const elN = polar(shN, 6.2, p.fUpper)
  const wrN = polar(elN, 6.5, p.fLower)
  const tipN = polar(wrN, 2.2, p.fPaw)
  const foreNear = taperedLimb([shN, elN, wrN, tipN], [2.6, 1.58, 1.12, 0.98])

  const shF: Point = [p.cx + 2.3, p.cy + 1.2]
  const elF = polar(shF, 5.9, p.fUpperF)
  const wrF = polar(elF, 6.2, p.fLowerF)
  const tipF = polar(wrF, 2.0, p.fPawF)
  const foreFar = taperedLimb([shF, elF, wrF, tipF], [2.3, 1.42, 1.02, 0.88])

  const earNear = buildEarPath(earBaseNear, p.earNear, 17.5, p.earBend, 2.65)
  const earFar = buildEarPath(earBaseFar, p.earFar, 16.6, p.earBend * 0.85, 2.4)
  const tail = buildTailPath(pel, p.tailDeg, 3.85)

  const lowestY = Math.max(toeN[1] + 1.2, toeF[1] + 1.1, tipN[1] + 1.0, tipF[1] + 0.9, hockN[1] + 1.3)
  const liftY = lowestY > 0 ? -lowestY : 0

  const earTip = polar(earBaseNear, 16.5, p.earNear)
  const spineMid: Point = [(pel[0] + ch[0]) * 0.5, (pel[1] + ch[1]) * 0.5 - 2]

  return { body, eye, hindNear, hindFar, foreNear, foreFar, earNear, earFar, tail, liftY, earTip, spineMid }
}

const IDLE_POSE: Pose = {
  px: -6.8,
  py: -10.2,
  cx: 2.0,
  cy: -15.8,
  hx: 8.6,
  hy: -22.8,
  headDeg: 4,
  rumpR: 7.0,
  chestR: 5.3,
  backArch: 3.4,
  bellyTuck: -1.4,
  earNear: -124,
  earFar: -108,
  earBend: 1.8,
  tailDeg: -162,
  hThighLen: 7.8,
  hShinLen: 8.2,
  hFootLen: 8.6,
  hThigh: 38,
  hShin: 161,
  hFoot: 0,
  hThighF: 44,
  hShinF: 155,
  hFootF: 1,
  fUpper: 92,
  fLower: 76,
  fPaw: 6,
  fUpperF: 84,
  fLowerF: 72,
  fPawF: 5,
}

// Eight evenly spaced keyframes describing a full rotary hare gallop.
const GALLOP_KEYS: readonly Pose[] = [
  {
    px: -8.8,
    py: -14.8,
    cx: 2.2,
    cy: -17.6,
    hx: 10.8,
    hy: -22.6,
    headDeg: 4,
    rumpR: 6.4,
    chestR: 5.2,
    backArch: 3.8,
    bellyTuck: 3.2,
    earNear: -146,
    earFar: -133,
    earBend: 1.5,
    tailDeg: -168,
    hThighLen: 8.4,
    hShinLen: 8.6,
    hFootLen: 8.4,
    hThigh: 38,
    hShin: 146,
    hFoot: 4,
    hThighF: 44,
    hShinF: 140,
    hFootF: 8,
    fUpper: 118,
    fLower: 56,
    fPaw: 24,
    fUpperF: 104,
    fLowerF: 44,
    fPawF: 16,
  },
  {
    px: -9.8,
    py: -18.4,
    cx: 4.0,
    cy: -22.2,
    hx: 13.2,
    hy: -26.8,
    headDeg: -6,
    rumpR: 6.2,
    chestR: 5.1,
    backArch: 2.2,
    bellyTuck: 3.4,
    earNear: -158,
    earFar: -147,
    earBend: 1.1,
    tailDeg: 178,
    hThighLen: 8.5,
    hShinLen: 8.6,
    hFootLen: 8.4,
    hThigh: 76,
    hShin: 156,
    hFoot: 52,
    hThighF: 68,
    hShinF: 150,
    hFootF: 44,
    fUpper: 54,
    fLower: 26,
    fPaw: 32,
    fUpperF: 40,
    fLowerF: 16,
    fPawF: 24,
  },
  {
    px: -10.8,
    py: -20.2,
    cx: 5.6,
    cy: -24.2,
    hx: 15.0,
    hy: -27.8,
    headDeg: -6,
    rumpR: 6.0,
    chestR: 5.0,
    backArch: 1.3,
    bellyTuck: 3.9,
    earNear: -168,
    earFar: -158,
    earBend: 0.8,
    tailDeg: 174,
    hThighLen: 8.6,
    hShinLen: 8.6,
    hFootLen: 8.4,
    hThigh: 126,
    hShin: 146,
    hFoot: 152,
    hThighF: 118,
    hShinF: 140,
    hFootF: 146,
    fUpper: 34,
    fLower: 16,
    fPaw: 28,
    fUpperF: 22,
    fLowerF: 6,
    fPawF: 18,
  },
  {
    px: -12.2,
    py: -24.2,
    cx: 7.0,
    cy: -26.0,
    hx: 16.8,
    hy: -28.0,
    headDeg: -2,
    rumpR: 5.8,
    chestR: 4.9,
    backArch: 0.6,
    bellyTuck: 4.4,
    earNear: -173,
    earFar: -164,
    earBend: 0.6,
    tailDeg: 172,
    hThighLen: 8.6,
    hShinLen: 8.6,
    hFootLen: 8.4,
    hThigh: 150,
    hShin: 164,
    hFoot: 174,
    hThighF: 142,
    hShinF: 156,
    hFootF: 166,
    fUpper: 22,
    fLower: 10,
    fPaw: 24,
    fUpperF: 12,
    fLowerF: 2,
    fPawF: 16,
  },
  {
    px: -12.6,
    py: -24.4,
    cx: 7.4,
    cy: -24.6,
    hx: 17.2,
    hy: -26.2,
    headDeg: 3,
    rumpR: 5.8,
    chestR: 4.9,
    backArch: 0.5,
    bellyTuck: 4.4,
    earNear: -171,
    earFar: -162,
    earBend: 0.7,
    tailDeg: 173,
    hThighLen: 8.6,
    hShinLen: 8.6,
    hFootLen: 8.4,
    hThigh: 154,
    hShin: 169,
    hFoot: 178,
    hThighF: 146,
    hShinF: 162,
    hFootF: 172,
    fUpper: 34,
    fLower: 24,
    fPaw: 28,
    fUpperF: 24,
    fLowerF: 16,
    fPawF: 20,
  },
  {
    px: -11.6,
    py: -20.4,
    cx: 6.2,
    cy: -17.8,
    hx: 15.4,
    hy: -20.6,
    headDeg: 9,
    rumpR: 6.0,
    chestR: 5.1,
    backArch: 2.0,
    bellyTuck: 3.6,
    earNear: -158,
    earFar: -148,
    earBend: 1.1,
    tailDeg: -175,
    hThighLen: 8.6,
    hShinLen: 8.6,
    hFootLen: 8.4,
    hThigh: 126,
    hShin: 164,
    hFoot: 176,
    hThighF: 112,
    hShinF: 156,
    hFootF: 170,
    fUpper: 62,
    fLower: 52,
    fPaw: 18,
    fUpperF: 50,
    fLowerF: 42,
    fPawF: 12,
  },
  {
    px: -10.2,
    py: -17.6,
    cx: 4.6,
    cy: -15.4,
    hx: 13.4,
    hy: -19.6,
    headDeg: 10,
    rumpR: 6.2,
    chestR: 5.2,
    backArch: 3.4,
    bellyTuck: 3.5,
    earNear: -142,
    earFar: -130,
    earBend: 1.5,
    tailDeg: -170,
    hThighLen: 8.5,
    hShinLen: 8.6,
    hFootLen: 8.4,
    hThigh: 60,
    hShin: 162,
    hFoot: 164,
    hThighF: 48,
    hShinF: 156,
    hFootF: 154,
    fUpper: 84,
    fLower: 72,
    fPaw: 8,
    fUpperF: 72,
    fLowerF: 64,
    fPawF: 6,
  },
  {
    px: -9.2,
    py: -16.2,
    cx: 3.2,
    cy: -16.2,
    hx: 11.8,
    hy: -21.0,
    headDeg: 8,
    rumpR: 6.3,
    chestR: 5.2,
    backArch: 4.0,
    bellyTuck: 3.4,
    earNear: -138,
    earFar: -126,
    earBend: 1.6,
    tailDeg: -168,
    hThighLen: 8.4,
    hShinLen: 8.6,
    hFootLen: 8.4,
    hThigh: 18,
    hShin: 156,
    hFoot: 68,
    hThighF: 26,
    hShinF: 150,
    hFootF: 52,
    fUpper: 104,
    fLower: 70,
    fPaw: 14,
    fUpperF: 90,
    fLowerF: 60,
    fPawF: 10,
  },
]

const ANGLE_KEYS = new Set<keyof Pose>([
  'headDeg',
  'earNear',
  'earFar',
  'tailDeg',
  'hThigh',
  'hShin',
  'hFoot',
  'hThighF',
  'hShinF',
  'hFootF',
  'fUpper',
  'fLower',
  'fPaw',
  'fUpperF',
  'fLowerF',
  'fPawF',
])
const LINEAR_ANGLE_KEYS = new Set<keyof Pose>(['hFoot', 'hFootF'])
const ALL_POSE_KEYS = Object.keys(IDLE_POSE) as (keyof Pose)[]

function sampleGallop(phase: number): Pose {
  const count = GALLOP_KEYS.length
  const wrapped = ((phase % 1) + 1) % 1
  const scaled = wrapped * count
  const i1 = Math.floor(scaled) % count
  const t = scaled - Math.floor(scaled)
  const k0 = GALLOP_KEYS[(i1 - 1 + count) % count]!
  const k1 = GALLOP_KEYS[i1]!
  const k2 = GALLOP_KEYS[(i1 + 1) % count]!
  const k3 = GALLOP_KEYS[(i1 + 2) % count]!
  const out = { ...IDLE_POSE }
  for (const key of ALL_POSE_KEYS) {
    if (LINEAR_ANGLE_KEYS.has(key)) {
      const s = t * t * (3 - 2 * t)
      out[key] = lerpAngle(k1[key], k2[key], s)
    } else if (ANGLE_KEYS.has(key)) {
      const a1 = k1[key]
      const a0 = a1 + (((k0[key] - a1 + 540) % 360) - 180)
      const a2 = a1 + (((k2[key] - a1 + 540) % 360) - 180)
      const a3 = a2 + (((k3[key] - a2 + 540) % 360) - 180)
      out[key] = catmullRom(a0, a1, a2, a3, t)
    } else {
      out[key] = catmullRom(k0[key], k1[key], k2[key], k3[key], t)
    }
  }
  return out
}

function blendPose(a: Pose, b: Pose, t: number): Pose {
  const out = { ...a }
  for (const key of ALL_POSE_KEYS) {
    out[key] = ANGLE_KEYS.has(key) ? lerpAngle(a[key], b[key], t) : lerp(a[key], b[key], t)
  }
  return out
}

function idlePoseAt(idleSeconds: number, hover: number): Pose {
  const breath = Math.sin(idleSeconds * 1.75) * 0.35
  const cycle = idleSeconds % 4.6
  let twitchNear = 0
  let twitchFar = 0
  if (cycle > 3.85 && cycle < 4.35) {
    const u = (cycle - 3.85) / 0.5
    twitchNear = Math.sin(u * Math.PI * 2) * Math.exp(-u * 1.8) * 7.5
  }
  if (cycle > 3.9 && cycle < 4.38) {
    const u = (cycle - 3.9) / 0.48
    twitchFar = Math.sin(u * Math.PI * 2) * Math.exp(-u * 2.1) * 4.2
  }
  return {
    ...IDLE_POSE,
    cx: IDLE_POSE.cx + hover * 0.9,
    cy: IDLE_POSE.cy - breath - hover * 0.55,
    hx: IDLE_POSE.hx + hover * 1.35,
    hy: IDLE_POSE.hy - breath * 1.1 - hover * 0.65,
    headDeg: IDLE_POSE.headDeg - hover * 4.5,
    earNear: IDLE_POSE.earNear + twitchNear + hover * 7.5,
    earFar: IDLE_POSE.earFar + twitchFar + hover * 9.0,
    earBend: IDLE_POSE.earBend - hover * 0.25,
  }
}

type RunMetrics = {
  w: number
  h: number
  idleX: number
  idleY: number
  horizonY: number
  idleScale: number
  runScale: number
  speed: number
  leftBound: number
  rightBound: number
  span: number
}

function metricsFor(layout: LayoutMetrics): RunMetrics {
  const { w, h, idleX } = layout
  const idleScale = clamp(h / 71, 0.58, 0.82)
  const runScale = clamp(h / 60, 0.68, 0.94)
  const idleY = HEADROOM + h * 0.745
  const horizonY = HEADROOM + h - 5.5
  const strideLen = 75 * runScale
  const speed = strideLen / STRIDE_PERIOD
  const leftBound = -28 * runScale
  const rightBound = w + 30 * runScale
  return {
    w,
    h,
    idleX,
    idleY,
    horizonY,
    idleScale,
    runScale,
    speed,
    leftBound,
    rightBound,
    span: rightBound - leftBound,
  }
}

function travelDistance(t: number, speed: number) {
  if (t <= 0) return 0
  if (t < RAMP_DURATION) return 0.5 * (speed / RAMP_DURATION) * t * t
  return 0.5 * speed * RAMP_DURATION + speed * (t - RAMP_DURATION)
}

function sampleRunAt(t: number, m: RunMetrics, launchPose: Pose, launchXOffset: number) {
  const morph = smoothstep(0, MORPH_DURATION, t)
  const dist = travelDistance(t, m.speed)
  const rawX = m.idleX + launchXOffset + dist
  let pass = 0
  let x = rawX
  if (rawX > m.rightBound) {
    const wrapped = rawX - m.rightBound
    pass = 1 + Math.floor(wrapped / m.span)
    x = m.leftBound + (wrapped % m.span)
  }
  const yBase = lerp(m.idleY, m.horizonY, morph)
  const scale = lerp(m.idleScale, m.runScale, morph)
  const phase = (t / STRIDE_PERIOD) % 1
  const gallop = sampleGallop(phase)
  const pose = morph < 1 ? blendPose(launchPose, gallop, morph) : gallop
  const paths = buildRabbit(pose)
  const y = yBase + paths.liftY * scale
  return { x, y, scale, pass, morph, paths, dist, phase }
}

function applyRabbit(refs: RabbitRefs, paths: RabbitPaths, x: number, y: number, scale: number, opacity = 1) {
  if (!refs.group) return
  refs.group.setAttribute('transform', `translate(${n(x)}, ${n(y)}) scale(${n(scale)})`)
  refs.group.setAttribute('opacity', n(opacity))
  refs.earFar?.setAttribute('d', paths.earFar)
  refs.hindFar?.setAttribute('d', paths.hindFar)
  refs.foreFar?.setAttribute('d', paths.foreFar)
  refs.tail?.setAttribute('d', paths.tail)
  refs.body?.setAttribute('d', paths.body)
  refs.hindNear?.setAttribute('d', paths.hindNear)
  refs.foreNear?.setAttribute('d', paths.foreNear)
  refs.earNear?.setAttribute('d', paths.earNear)
  if (refs.eye) {
    refs.eye.setAttribute('cx', n(paths.eye[0]))
    refs.eye.setAttribute('cy', n(paths.eye[1]))
  }
}

function emptyRefs(): RabbitRefs {
  return {
    group: null,
    earFar: null,
    hindFar: null,
    foreFar: null,
    tail: null,
    body: null,
    hindNear: null,
    foreNear: null,
    earNear: null,
    eye: null,
  }
}

const DEFAULT_LAYOUT: LayoutMetrics = { w: 222, h: 54, idleX: 35 }
const DEFAULT_METRICS = metricsFor(DEFAULT_LAYOUT)
const INITIAL_IDLE = buildRabbit(IDLE_POSE)

type StageCanvasProps = {
  viewW: number
  viewH: number
  horizonY: number
  horizonGradId: string
  spotGradId: string
  portalMaskId: string
  portalGradId: string
  glowFilterId: string
  mainRefs: React.RefObject<RabbitRefs>
  echoRefs: React.RefObject<RabbitRefs[]>
  streakTopRef: React.RefObject<SVGPathElement | null>
  streakMidRef: React.RefObject<SVGPathElement | null>
  horizonGroupRef: React.RefObject<SVGGElement | null>
  horizonGlowRef: React.RefObject<SVGRectElement | null>
  horizonCoreRef: React.RefObject<SVGRectElement | null>
  horizonSpotRef: React.RefObject<SVGRectElement | null>
  tickRefs: React.RefObject<(SVGLineElement | null)[]>
  rippleHindRef: React.RefObject<SVGEllipseElement | null>
  rippleForeRef: React.RefObject<SVGEllipseElement | null>
  sparkRefs: React.RefObject<(SVGCircleElement | null)[]>
  portalGroupRef: React.RefObject<SVGGElement | null>
}

// Memoized so parent caption ticks in Feature.tsx never disturb rAF-driven SVG attributes.
const StageCanvas = memo(function StageCanvas({
  viewW,
  viewH,
  horizonY,
  horizonGradId,
  spotGradId,
  portalMaskId,
  portalGradId,
  glowFilterId,
  mainRefs,
  echoRefs,
  streakTopRef,
  streakMidRef,
  horizonGroupRef,
  horizonGlowRef,
  horizonCoreRef,
  horizonSpotRef,
  tickRefs,
  rippleHindRef,
  rippleForeRef,
  sparkRefs,
  portalGroupRef,
}: StageCanvasProps) {
  const idleInitX = DEFAULT_METRICS.idleX
  const idleInitY = DEFAULT_METRICS.idleY + INITIAL_IDLE.liftY * DEFAULT_METRICS.idleScale

  function bindRabbit(target: RabbitRefs, fill: string, farFill: string, eyeFill?: string) {
    return (
      <>
        <path
          ref={(el) => {
            target.earFar = el
          }}
          d={INITIAL_IDLE.earFar}
          fill={farFill}
        />
        <path
          ref={(el) => {
            target.hindFar = el
          }}
          d={INITIAL_IDLE.hindFar}
          fill={farFill}
        />
        <path
          ref={(el) => {
            target.foreFar = el
          }}
          d={INITIAL_IDLE.foreFar}
          fill={farFill}
        />
        <path
          ref={(el) => {
            target.tail = el
          }}
          d={INITIAL_IDLE.tail}
          fill={fill}
        />
        <path
          ref={(el) => {
            target.body = el
          }}
          d={INITIAL_IDLE.body}
          fill={fill}
        />
        <path
          ref={(el) => {
            target.hindNear = el
          }}
          d={INITIAL_IDLE.hindNear}
          fill={fill}
        />
        <path
          ref={(el) => {
            target.foreNear = el
          }}
          d={INITIAL_IDLE.foreNear}
          fill={fill}
        />
        <path
          ref={(el) => {
            target.earNear = el
          }}
          d={INITIAL_IDLE.earNear}
          fill={fill}
        />
        {eyeFill && (
          <circle
            ref={(el) => {
              target.eye = el
            }}
            cx={INITIAL_IDLE.eye[0]}
            cy={INITIAL_IDLE.eye[1]}
            r="0.78"
            fill={eyeFill}
          />
        )}
      </>
    )
  }

  return (
    <svg
      className={styles.stage}
      aria-hidden="true"
      viewBox={`0 0 ${viewW} ${viewH}`}
      preserveAspectRatio="xMinYMax meet"
    >
      <defs>
        <linearGradient id={horizonGradId} gradientUnits="userSpaceOnUse" x1="0" y1={horizonY} x2={viewW} y2={horizonY}>
          <stop offset="0%" stopColor="#ff2442" stopOpacity="0" />
          <stop offset="14%" stopColor="#ff2442" stopOpacity="0.82" />
          <stop offset="50%" stopColor="#ff5e78" stopOpacity="1" />
          <stop offset="86%" stopColor="#ff2442" stopOpacity="0.82" />
          <stop offset="100%" stopColor="#ff2442" stopOpacity="0" />
        </linearGradient>
        <linearGradient id={spotGradId} x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="0" />
          <stop offset="50%" stopColor="#ffd6de" stopOpacity="0.92" />
          <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
        </linearGradient>
        <linearGradient id={portalGradId} gradientUnits="userSpaceOnUse" x1="0" y1="0" x2={viewW} y2="0">
          <stop offset="0%" stopColor="#000000" />
          <stop offset="10%" stopColor="#ffffff" />
          <stop offset="90%" stopColor="#ffffff" />
          <stop offset="100%" stopColor="#000000" />
        </linearGradient>
        <mask id={portalMaskId} maskUnits="userSpaceOnUse" x="0" y="-16" width={viewW} height={viewH + 32}>
          <rect x="0" y="-16" width={viewW} height={viewH + 32} fill={`url(#${portalGradId})`} />
        </mask>
        <filter id={glowFilterId} x="-25%" y="-180%" width="150%" height="460%">
          <feGaussianBlur stdDeviation="2.6" result="blur" />
          <feMerge>
            <feMergeNode in="blur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>

      <g ref={horizonGroupRef} opacity="0">
        <rect
          ref={horizonGlowRef}
          x="0"
          y={horizonY - 1.8}
          width={viewW}
          height="3.6"
          fill={`url(#${horizonGradId})`}
          opacity="0.34"
          filter={`url(#${glowFilterId})`}
        />
        <rect
          ref={horizonCoreRef}
          x="0"
          y={horizonY - 0.65}
          width={viewW}
          height="1.35"
          fill={`url(#${horizonGradId})`}
        />
        <rect
          ref={horizonSpotRef}
          x="0"
          y={horizonY - 0.85}
          width="72"
          height="1.7"
          fill={`url(#${spotGradId})`}
          opacity="0"
        />
        {Array.from({ length: TICK_COUNT }, (_, i) => (
          <line
            key={i}
            ref={(el) => {
              tickRefs.current[i] = el
            }}
            x1="0"
            x2="0"
            y1={horizonY}
            y2={horizonY + 3}
            stroke="#ff3d5c"
            strokeWidth="0.8"
            opacity="0"
          />
        ))}
      </g>

      <g ref={portalGroupRef}>
        <ellipse
          ref={rippleHindRef}
          cx="0"
          cy={horizonY}
          rx="4"
          ry="1"
          fill="none"
          stroke="#ff3d5c"
          strokeWidth="0.95"
          opacity="0"
        />
        <ellipse
          ref={rippleForeRef}
          cx="0"
          cy={horizonY}
          rx="4"
          ry="1"
          fill="none"
          stroke="#ff6b84"
          strokeWidth="0.75"
          opacity="0"
        />
        {SPARK_SEEDS.map((seed, i) => (
          <circle
            key={i}
            ref={(el) => {
              sparkRefs.current[i] = el
            }}
            cx="0"
            cy={horizonY}
            r={seed.r}
            fill={seed.white ? '#ffffff' : '#ff3352'}
            opacity="0"
          />
        ))}

        <path
          ref={streakTopRef}
          d=""
          fill="none"
          stroke="#ff3558"
          strokeWidth="1.05"
          strokeLinecap="round"
          opacity="0"
        />
        <path
          ref={streakMidRef}
          d=""
          fill="none"
          stroke="#ffe8ed"
          strokeWidth="0.8"
          strokeLinecap="round"
          opacity="0"
        />

        {[3, 2, 1, 0].map((idx) => (
          <g
            key={idx}
            ref={(el) => {
              echoRefs.current[idx]!.group = el
            }}
            opacity="0"
          >
            {bindRabbit(echoRefs.current[idx]!, ECHO_STYLES[idx]!.fill, ECHO_STYLES[idx]!.fill)}
          </g>
        ))}

        <g
          ref={(el) => {
            mainRefs.current.group = el
          }}
          transform={`translate(${n(idleInitX)}, ${n(idleInitY)}) scale(${n(DEFAULT_METRICS.idleScale)})`}
        >
          {bindRabbit(mainRefs.current, '#ffffff', '#cfc2d1', '#ff2442')}
        </g>
      </g>
    </svg>
  )
})

export function RedPill({ label, running, disabled = false, frozen = false, onClick }: RedPillProps) {
  const uid = useId().replace(/:/g, '')
  const rootRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const spacerRef = useRef<HTMLSpanElement>(null)

  const [layout, setLayout] = useState<LayoutMetrics>(DEFAULT_LAYOUT)
  const layoutRef = useRef(layout)
  layoutRef.current = layout

  const [reducedMotion, setReducedMotion] = useState(false)
  const reducedRef = useRef(false)
  reducedRef.current = reducedMotion

  const runningRef = useRef(running)
  runningRef.current = running
  const frozenRef = useRef(frozen)
  frozenRef.current = frozen
  const hoverTargetRef = useRef(false)
  const hoverLevelRef = useRef(0)
  const idleTimeRef = useRef(0)
  const runTimeRef = useRef(0)
  const launchPoseRef = useRef<Pose>(IDLE_POSE)
  const launchXOffsetRef = useRef(0)
  const wasRunningRef = useRef(false)

  const mainRefs = useRef<RabbitRefs>(emptyRefs())
  const echoRefs = useRef<RabbitRefs[]>([emptyRefs(), emptyRefs(), emptyRefs(), emptyRefs()])
  const streakTopRef = useRef<SVGPathElement>(null)
  const streakMidRef = useRef<SVGPathElement>(null)
  const horizonGroupRef = useRef<SVGGElement>(null)
  const horizonGlowRef = useRef<SVGRectElement>(null)
  const horizonCoreRef = useRef<SVGRectElement>(null)
  const horizonSpotRef = useRef<SVGRectElement>(null)
  const tickRefs = useRef<(SVGLineElement | null)[]>([])
  const rippleHindRef = useRef<SVGEllipseElement>(null)
  const rippleForeRef = useRef<SVGEllipseElement>(null)
  const sparkRefs = useRef<(SVGCircleElement | null)[]>([])
  const portalGroupRef = useRef<SVGGElement>(null)

  const horizonGradId = `rp-h-${uid}`
  const spotGradId = `rp-s-${uid}`
  const portalMaskId = `rp-m-${uid}`
  const portalGradId = `rp-p-${uid}`
  const glowFilterId = `rp-g-${uid}`

  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    const sync = () => setReducedMotion(mq.matches)
    sync()
    mq.addEventListener('change', sync)
    return () => mq.removeEventListener('change', sync)
  }, [])

  useEffect(() => {
    const btn = buttonRef.current
    if (!btn) return
    const measure = () => {
      const rect = btn.getBoundingClientRect()
      if (rect.width <= 40 || rect.height <= 20) return
      const w = Math.round(rect.width)
      const h = Math.round(rect.height)
      const spacer = spacerRef.current
      const idleX = spacer ? Math.round((spacer.offsetLeft + spacer.offsetWidth * 0.5) * 10) / 10 : Math.round(h * 0.63)
      setLayout((prev) => (prev.w === w && prev.h === h && prev.idleX === idleX ? prev : { w, h, idleX }))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(btn)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    if (running && !wasRunningRef.current) {
      // Capture exact current idle pose & hover offset for a seamless frame-0 launch
      launchPoseRef.current = idlePoseAt(idleTimeRef.current, hoverLevelRef.current)
      launchXOffsetRef.current = hoverLevelRef.current * 1.4
      runTimeRef.current = 0
    } else if (!running) {
      runTimeRef.current = 0
      launchPoseRef.current = IDLE_POSE
      launchXOffsetRef.current = 0
    }
    wasRunningRef.current = running
  }, [running])

  useEffect(() => {
    let frameId = 0
    let lastTs = 0

    function clearRunDecorations() {
      for (let i = 0; i < ECHO_OFFSETS.length; i++) {
        echoRefs.current[i]?.group?.setAttribute('opacity', '0')
      }
      streakTopRef.current?.setAttribute('opacity', '0')
      streakMidRef.current?.setAttribute('opacity', '0')
      rippleHindRef.current?.setAttribute('opacity', '0')
      rippleForeRef.current?.setAttribute('opacity', '0')
      for (let i = 0; i < SPARK_SEEDS.length; i++) {
        sparkRefs.current[i]?.setAttribute('opacity', '0')
      }
      horizonGroupRef.current?.setAttribute('opacity', '0')
      portalGroupRef.current?.removeAttribute('mask')
    }

    function renderIdle(idleSeconds: number, hover: number) {
      const m = metricsFor(layoutRef.current)
      const pose = idlePoseAt(idleSeconds, hover)
      const paths = buildRabbit(pose)
      applyRabbit(mainRefs.current, paths, m.idleX + hover * 1.4, m.idleY + paths.liftY * m.idleScale, m.idleScale, 1)
      clearRunDecorations()
    }

    function renderStaticActive() {
      const m = metricsFor(layoutRef.current)
      const centerX = m.w * 0.57
      const apexPaths = buildRabbit(sampleGallop(0.46))
      applyRabbit(mainRefs.current, apexPaths, centerX, m.horizonY + apexPaths.liftY * m.runScale, m.runScale, 1)

      if (horizonGroupRef.current) horizonGroupRef.current.setAttribute('opacity', '1')
      horizonCoreRef.current?.setAttribute('x', '0')
      horizonCoreRef.current?.setAttribute('width', n(m.w))
      horizonGlowRef.current?.setAttribute('x', '0')
      horizonGlowRef.current?.setAttribute('width', n(m.w))
      if (horizonSpotRef.current) {
        const spotW = Math.max(54, m.w * 0.34)
        horizonSpotRef.current.setAttribute('x', n(centerX - spotW * 0.5))
        horizonSpotRef.current.setAttribute('width', n(spotW))
        horizonSpotRef.current.setAttribute('opacity', '0.85')
      }
      portalGroupRef.current?.setAttribute('mask', `url(#${portalMaskId})`)

      for (let i = 0; i < TICK_COUNT; i++) {
        const line = tickRefs.current[i]
        if (!line) continue
        const tx = i * 18 + 10
        const u = tx / m.w
        const env = u > 0.06 && u < 0.94 ? Math.sin(((u - 0.06) / 0.88) * Math.PI) : 0
        line.setAttribute('x1', n(tx))
        line.setAttribute('x2', n(tx))
        line.setAttribute('y1', n(m.horizonY + 0.5))
        line.setAttribute('y2', n(m.horizonY + (i % 3 === 0 ? 4.0 : 2.5)))
        line.setAttribute('opacity', n(env * 0.38))
      }

      for (let i = 0; i < ECHO_OFFSETS.length; i++) {
        const slot = echoRefs.current[i]!
        const style = ECHO_STYLES[i]!
        const ex = centerX - (i + 1) * 14 * m.runScale
        const ep = buildRabbit(sampleGallop(0.46 - (i + 1) * 0.08))
        applyRabbit(slot, ep, ex, m.horizonY + ep.liftY * m.runScale, m.runScale, style.opacity)
      }
      streakTopRef.current?.setAttribute('opacity', '0')
      streakMidRef.current?.setAttribute('opacity', '0')
      rippleHindRef.current?.setAttribute('opacity', '0')
      rippleForeRef.current?.setAttribute('opacity', '0')
      for (let i = 0; i < SPARK_SEEDS.length; i++) sparkRefs.current[i]?.setAttribute('opacity', '0')
    }

    function renderRunAt(t: number) {
      const m = metricsFor(layoutRef.current)
      const lp = launchPoseRef.current
      const lx = launchXOffsetRef.current
      const main = sampleRunAt(t, m, lp, lx)
      applyRabbit(mainRefs.current, main.paths, main.x, main.y, main.scale, 1)

      // Crimson horizon line ignites outward from the rabbit's launch point as the pill shell dissolves
      const horizonReveal = smoothstep(0.05, 0.34, t)
      const lineSpread = 1 - Math.pow(1 - horizonReveal, 3)
      const lineStart = lerp(m.idleX, 0, lineSpread)
      const lineEnd = lerp(m.idleX + 18, m.w, lineSpread)
      const lineW = Math.max(0, lineEnd - lineStart)
      if (horizonGroupRef.current) horizonGroupRef.current.setAttribute('opacity', n(horizonReveal))
      horizonCoreRef.current?.setAttribute('x', n(lineStart))
      horizonCoreRef.current?.setAttribute('width', n(lineW))
      horizonGlowRef.current?.setAttribute('x', n(lineStart))
      horizonGlowRef.current?.setAttribute('width', n(lineW))

      if (portalGroupRef.current) {
        if (t > 0.2) portalGroupRef.current.setAttribute('mask', `url(#${portalMaskId})`)
        else portalGroupRef.current.removeAttribute('mask')
      }

      if (horizonSpotRef.current) {
        const spotW = Math.max(54, m.w * 0.34)
        horizonSpotRef.current.setAttribute('x', n(main.x - spotW * 0.5))
        horizonSpotRef.current.setAttribute('width', n(spotW))
        horizonSpotRef.current.setAttribute('opacity', n(horizonReveal * 0.9))
      }

      const tickStep = 18
      const scroll = (main.dist * 0.34) % tickStep
      for (let i = 0; i < TICK_COUNT; i++) {
        const line = tickRefs.current[i]
        if (!line) continue
        const tx = i * tickStep - scroll + 8
        const u = tx / m.w
        const env = u > 0.06 && u < 0.94 ? Math.sin(((u - 0.06) / 0.88) * Math.PI) : 0
        line.setAttribute('x1', n(tx))
        line.setAttribute('x2', n(tx))
        line.setAttribute('y1', n(m.horizonY + 0.5))
        line.setAttribute('y2', n(m.horizonY + (i % 3 === 0 ? 4.2 : 2.6)))
        line.setAttribute('opacity', n(env * 0.44 * horizonReveal))
      }

      const trailPointsEar: Point[] = [
        [main.x + main.paths.earTip[0] * main.scale, main.y + main.paths.earTip[1] * main.scale],
      ]
      const trailPointsSpine: Point[] = [
        [main.x + main.paths.spineMid[0] * main.scale, main.y + main.paths.spineMid[1] * main.scale],
      ]

      for (let i = 0; i < ECHO_OFFSETS.length; i++) {
        const echoT = t - ECHO_OFFSETS[i]!
        const slot = echoRefs.current[i]!
        if (echoT <= 0.06) {
          slot.group?.setAttribute('opacity', '0')
          continue
        }
        const sample = sampleRunAt(echoT, m, lp, lx)
        const style = ECHO_STYLES[i]!
        const fadeIn = smoothstep(0.06, 0.24, echoT)
        applyRabbit(slot, sample.paths, sample.x, sample.y, sample.scale, style.opacity * fadeIn)
        if (i < 2 && sample.pass === main.pass) {
          trailPointsEar.push([
            sample.x + sample.paths.earTip[0] * sample.scale,
            sample.y + sample.paths.earTip[1] * sample.scale,
          ])
          trailPointsSpine.push([
            sample.x + sample.paths.spineMid[0] * sample.scale,
            sample.y + sample.paths.spineMid[1] * sample.scale,
          ])
        }
      }

      if (trailPointsEar.length === 3 && t > 0.22) {
        const [e0, e1, e2] = trailPointsEar as [Point, Point, Point]
        const [s0, s1, s2] = trailPointsSpine as [Point, Point, Point]
        const streakAlpha = smoothstep(0.22, 0.42, t)
        streakTopRef.current?.setAttribute(
          'd',
          `M ${n(e2[0] - 8)} ${n(e2[1] + 1)} Q ${n(e1[0])} ${n(e1[1])} ${n(e0[0] - 2)} ${n(e0[1])}`,
        )
        streakTopRef.current?.setAttribute('opacity', n(0.42 * streakAlpha))
        streakMidRef.current?.setAttribute(
          'd',
          `M ${n(s2[0] - 10)} ${n(s2[1] + 2)} Q ${n(s1[0])} ${n(s1[1])} ${n(s0[0] - 4)} ${n(s0[1])}`,
        )
        streakMidRef.current?.setAttribute('opacity', n(0.24 * streakAlpha))
      } else {
        streakTopRef.current?.setAttribute('opacity', '0')
        streakMidRef.current?.setAttribute('opacity', '0')
      }

      const renderContact = (phaseAt: number, rippleEl: SVGEllipseElement | null, withSparks: boolean) => {
        const cycle = Math.floor(t / STRIDE_PERIOD - phaseAt)
        const contactT = (cycle + phaseAt) * STRIDE_PERIOD
        const age = t - contactT
        if (contactT < 0.08 || age < 0 || age > 0.56) {
          rippleEl?.setAttribute('opacity', '0')
          if (withSparks) {
            for (let i = 0; i < SPARK_SEEDS.length; i++) sparkRefs.current[i]?.setAttribute('opacity', '0')
          }
          return
        }
        const contact = sampleRunAt(contactT, m, lp, lx)
        const contactX = contact.x + (withSparks ? -6 : 9) * contact.scale
        const u = age / 0.56
        const easeOut = 1 - (1 - u) * (1 - u)
        const fade = (1 - u) * (1 - u)
        if (rippleEl) {
          rippleEl.setAttribute('cx', n(contactX))
          rippleEl.setAttribute('cy', n(m.horizonY))
          rippleEl.setAttribute('rx', n(lerp(3.5, withSparks ? 20 : 14, easeOut)))
          rippleEl.setAttribute('ry', n(lerp(0.8, withSparks ? 2.1 : 1.5, easeOut)))
          rippleEl.setAttribute('opacity', n(fade * (withSparks ? 0.72 : 0.45)))
        }
        if (withSparks) {
          for (let i = 0; i < SPARK_SEEDS.length; i++) {
            const dot = sparkRefs.current[i]
            const seed = SPARK_SEEDS[i]!
            if (!dot) continue
            const sx = contactX + seed.vx * age * (1 - 0.35 * u)
            const sy = m.horizonY + seed.vy * age + 18 * age * age
            const sFade = clamp(1 - u * 1.15, 0, 1)
            dot.setAttribute('cx', n(sx))
            dot.setAttribute('cy', n(Math.min(m.horizonY + 1, sy)))
            dot.setAttribute('r', n(seed.r * (0.65 + 0.35 * sFade)))
            dot.setAttribute('opacity', n(sFade * (seed.white ? 0.9 : 0.75)))
          }
        }
      }

      renderContact(0.14, rippleHindRef.current, true)
      renderContact(0.75, rippleForeRef.current, false)
    }

    const isDomFrozen = () => frozenRef.current || !!rootRef.current?.closest("[data-frozen='true']")

    if (reducedRef.current) {
      if (runningRef.current) renderStaticActive()
      else renderIdle(0, 0)
      return
    }

    if (isDomFrozen()) {
      if (runningRef.current) renderRunAt(Math.max(0.28, runTimeRef.current))
      else renderIdle(idleTimeRef.current, hoverLevelRef.current)
      return
    }

    // Paint the exact first frame synchronously before scheduling rAF so resize/toggle never flashes.
    if (runningRef.current) renderRunAt(runTimeRef.current)
    else renderIdle(idleTimeRef.current, hoverLevelRef.current)

    function step(ts: number) {
      if (lastTs === 0) lastTs = ts
      const dt = Math.min(0.05, Math.max(0, (ts - lastTs) / 1000))
      lastTs = ts

      if (!isDomFrozen()) {
        if (runningRef.current) {
          runTimeRef.current += dt
          renderRunAt(runTimeRef.current)
        } else {
          idleTimeRef.current += dt
          const target = hoverTargetRef.current ? 1 : 0
          hoverLevelRef.current += (target - hoverLevelRef.current) * Math.min(1, dt * 11)
          renderIdle(idleTimeRef.current, hoverLevelRef.current)
        }
      }
      frameId = requestAnimationFrame(step)
    }

    frameId = requestAnimationFrame(step)
    return () => cancelAnimationFrame(frameId)
  }, [running, frozen, reducedMotion, layout, portalMaskId])

  const viewW = layout.w
  const viewH = layout.h + HEADROOM
  const m = metricsFor(layout)

  return (
    <div ref={rootRef} className={styles.root} data-running={running} data-frozen={frozen}>
      <button
        ref={buttonRef}
        type="button"
        className={styles.trigger}
        disabled={disabled || running}
        tabIndex={running ? -1 : undefined}
        aria-label={running ? 'Playing the opening dialogue' : undefined}
        onClick={onClick}
        onPointerEnter={() => {
          hoverTargetRef.current = true
        }}
        onPointerLeave={() => {
          hoverTargetRef.current = false
        }}
        onFocus={() => {
          hoverTargetRef.current = true
        }}
        onBlur={() => {
          hoverTargetRef.current = false
        }}
      >
        <span className={styles.pulse} aria-hidden="true" />
        <span className={styles.shell} aria-hidden="true" />

        <StageCanvas
          viewW={viewW}
          viewH={viewH}
          horizonY={m.horizonY}
          horizonGradId={horizonGradId}
          spotGradId={spotGradId}
          portalMaskId={portalMaskId}
          portalGradId={portalGradId}
          glowFilterId={glowFilterId}
          mainRefs={mainRefs}
          echoRefs={echoRefs}
          streakTopRef={streakTopRef}
          streakMidRef={streakMidRef}
          horizonGroupRef={horizonGroupRef}
          horizonGlowRef={horizonGlowRef}
          horizonCoreRef={horizonCoreRef}
          horizonSpotRef={horizonSpotRef}
          tickRefs={tickRefs}
          rippleHindRef={rippleHindRef}
          rippleForeRef={rippleForeRef}
          sparkRefs={sparkRefs}
          portalGroupRef={portalGroupRef}
        />

        <span ref={spacerRef} className={styles.spacer} aria-hidden="true" />
        <span className={styles.label} aria-hidden={running}>
          {label}
        </span>
      </button>
    </div>
  )
}
