import type { CSSProperties } from 'react'

export const FINISHES = [
  { value: 'plain', label: 'Plain', glass: 'smooth' },
  { value: 'lattice', label: 'Lattice', glass: 'fine' },
  { value: 'stipple', label: 'Stipple', glass: 'fine' },
  { value: 'shader-gradient', label: 'Shader Gradient', glass: 'smooth' },
  { value: 'contours', label: 'Contours', glass: 'relief' },
  { value: 'crosshatch', label: 'Crosshatch', glass: 'fine' },
  { value: 'hatching', label: 'Hatching', glass: 'fine' },
  { value: 'flow-lines', label: 'Flow Lines', glass: 'relief' },
  { value: 'film-grain', label: 'Film Grain', glass: 'fine' },
  { value: 'digits', label: 'Digits', glass: 'screen' },
  { value: 'ring-halftone', label: 'Ring Halftone', glass: 'geometric' },
  { value: 'engraving', label: 'Engraving', glass: 'fine' },
  { value: 'triangle-dots', label: 'Triangle Dots', glass: 'geometric' },
  { value: 'led-matrix', label: 'LED Matrix', glass: 'geometric' },
  { value: 'hex-dots', label: 'Hex Dots', glass: 'geometric' },
  { value: 'fluted-glass', label: 'Fluted Glass', glass: 'relief' },
  { value: 'wave-lines', label: 'Wave Lines', glass: 'relief' },
  { value: 'contour-bands', label: 'Contour Bands', glass: 'relief' },
  { value: 'ascii', label: 'ASCII', glass: 'screen' },
  { value: 'braille', label: 'Braille Dots', glass: 'geometric' },
  { value: 'mezzotint', label: 'Mezzotint', glass: 'fine' },
  { value: 'diamond-dots', label: 'Diamond Dots', glass: 'geometric' },
  { value: 'bayer-dither', label: 'Bayer Dither', glass: 'screen' },
  { value: 'pixel-dither', label: 'Pixel Dither', glass: 'screen' },
  { value: 'crt-scanlines', label: 'CRT Scanlines', glass: 'screen' },
  { value: 'halftone', label: 'Halftone', glass: 'geometric' }
] as const

export type Finish = (typeof FINISHES)[number]['value']

type Palette = {
  value: string
  label: string
  finish: Finish
  // Five equally spaced stops from the reference linked in docs/DESIGN.md.
  stops: readonly [string, string, string, string, string]
}

export const PALETTES = [
  { value: 'aira', label: 'AIRA', finish: 'plain', stops: ['#d4e7e4', '#edf3f1', '#b9d6d3', '#c4d9d8', '#94c5bf'] },
  {
    value: 'indigo-hour',
    label: 'Indigo Hour',
    finish: 'hatching',
    stops: ['#23284F', '#403D6E', '#826897', '#DBA29E', '#F4C99E']
  },
  {
    value: 'cedar-smoke',
    label: 'Cedar Smoke',
    finish: 'flow-lines',
    stops: ['#1E1A17', '#3A312A', '#685B50', '#A09487', '#CFC6BA']
  },
  {
    value: 'moon-haze',
    label: 'Moon Haze',
    finish: 'film-grain',
    stops: ['#3A404E', '#A19D98', '#E2D8C7', '#747883', '#232836']
  },
  {
    value: 'kyoto-dusk',
    label: 'Kyoto Dusk',
    finish: 'digits',
    stops: ['#0A1633', '#1E3D6E', '#8294A8', '#EBAE7E', '#E66C27']
  },
  {
    value: 'harbor-dawn',
    label: 'Harbor Dawn',
    finish: 'ring-halftone',
    stops: ['#0F1A30', '#263953', '#62687C', '#B28887', '#D9AB9E']
  },
  {
    value: 'moss-light',
    label: 'Moss Light',
    finish: 'engraving',
    stops: ['#DFE3D3', '#A6B79C', '#5D765D', '#223225', '#090D0A']
  },
  {
    value: 'yuzu-grove',
    label: 'Yuzu Grove',
    finish: 'triangle-dots',
    stops: ['#F3EFD2', '#E9DEA1', '#CFC770', '#99A454', '#5B6E3B']
  },
  {
    value: 'aurora-field',
    label: 'Aurora Field',
    finish: 'led-matrix',
    stops: ['#8AAEDB', '#9BC79F', '#487F48', '#0F271A', '#050807']
  },
  {
    value: 'sage-horizon',
    label: 'Sage Horizon',
    finish: 'hex-dots',
    stops: ['#0E1A31', '#2B4872', '#7C9FC4', '#9DBB87', '#6F9658']
  },
  {
    value: 'kelp-forest',
    label: 'Kelp Forest',
    finish: 'fluted-glass',
    stops: ['#08130F', '#15332F', '#51664D', '#A5A36E', '#E3D7A4']
  },
  {
    value: 'low-tide',
    label: 'Low Tide',
    finish: 'wave-lines',
    stops: ['#C8D5C7', '#86B1AC', '#3E767E', '#173C4A', '#0A1A24']
  },
  {
    value: 'fuji-morning',
    label: 'Fuji Morning',
    finish: 'contour-bands',
    stops: ['#F4EAE2', '#ECC8B8', '#C0B7BE', '#7989A7', '#3E5079']
  },
  {
    value: 'snow-country',
    label: 'Snow Country',
    finish: 'ascii',
    stops: ['#D6DADF', '#C7CDD4', '#9BA2AC', '#59606B', '#252A32']
  },
  {
    value: 'lantern-dusk',
    label: 'Lantern Dusk',
    finish: 'braille',
    stops: ['#28344F', '#65637A', '#C1AC9A', '#BDA6A3', '#8E939E']
  },
  {
    value: 'tottori-dunes',
    label: 'Tottori Dunes',
    finish: 'mezzotint',
    stops: ['#1A2B4A', '#476285', '#B2B4AF', '#CCA371', '#A9733F']
  },
  {
    value: 'autumn-ridge',
    label: 'Autumn Ridge',
    finish: 'diamond-dots',
    stops: ['#24160F', '#5D2E1C', '#A45631', '#D38D5C', '#EAC08C']
  },
  {
    value: 'persimmon-haze',
    label: 'Persimmon Haze',
    finish: 'bayer-dither',
    stops: ['#C4CCD3', '#D3BEB8', '#E0A68F', '#E28058', '#D45530']
  },
  {
    value: 'plum-ember',
    label: 'Plum Ember',
    finish: 'pixel-dither',
    stops: ['#2A0E16', '#8F302B', '#BB866C', '#8CBBC4', '#D8D3DC']
  },
  {
    value: 'shrine-gate',
    label: 'Shrine Gate',
    finish: 'crt-scanlines',
    stops: ['#10121E', '#2D1827', '#7C2D32', '#C57B71', '#E2D3CE']
  },
  {
    value: 'red-horizon',
    label: 'Red Horizon',
    finish: 'halftone',
    stops: ['#0C0B0C', '#7A2621', '#D7585E', '#EEB0BD', '#C2C6CD']
  }
] as const satisfies readonly Palette[]

export type PaletteId = (typeof PALETTES)[number]['value']
export type AppearanceChoice = { palette: PaletteId; finish: Finish }
export const APPEARANCE_DEFAULT: AppearanceChoice = { palette: 'aira', finish: 'plain' }

export function paletteOf(value: unknown) {
  return PALETTES.find((palette) => palette.value === value) ?? PALETTES[0]
}

export function finishOf(value: unknown) {
  return FINISHES.find((finish) => finish.value === value) ?? FINISHES[0]
}

export function normalizeAppearance(value: unknown): AppearanceChoice {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return { palette: 'aira', finish: finishOf(value).value }
    }
  }
  if (typeof value !== 'object' || value === null) return APPEARANCE_DEFAULT
  return {
    palette: paletteOf('palette' in value ? value.palette : null).value,
    finish: finishOf('finish' in value ? value.finish : null).value
  }
}

export function sameAppearance(a: AppearanceChoice, b: AppearanceChoice): boolean {
  return a.palette === b.palette && a.finish === b.finish
}

export function paletteStyle(palette: Palette): CSSProperties {
  const tonal = palette.stops.map(
    (stop) => `color-mix(in srgb, var(--appearance-base) var(--appearance-blend), ${stop})`
  )
  return {
    '--appearance-raw': `linear-gradient(135deg, ${palette.stops.join(', ')})`,
    '--appearance-tonal': `linear-gradient(135deg, ${tonal.join(', ')})`
  } as CSSProperties
}
