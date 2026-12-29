import { execFileSync } from 'node:child_process'
import { chromium } from 'playwright'
import type { Scene } from '../support/photo-search.js'

// photo-361-v1. Fixed geometry, no fonts, labels, downloads or random choices.
function bicycle(color: string) {
  return `<g fill="none" stroke-width="4">
    <circle cx="37" cy="102" r="29"/><circle cx="125" cy="102" r="29"/>
    <path stroke="${color}" stroke-width="6" d="M37 102L59 64H106L72 102H37M72 102L54 51M125 102L100 44"/>
    <path d="M89 44H113M43 51H65M69 97L77 111H85"/></g>`
}

const drawings = {
  map: `<rect width="160" height="160" fill="#aed592"/>
    <path d="M22 113Q0 50 52 38L130 14Q166 35 128 57L82 62Q63 86 139 117Q149 158 101 136L46 140Z"
      fill="none" stroke-width="11"/>`,
  blue: bicycle('#1766cd'),
  ground: `<path fill="#369346" d="M30 65H130L160 150H0Z"/><path fill="#1678bd" d="M42 68H118L154 146H6Z"/>
    <path fill="#555" d="M14 67H146V90H14Z"/><path d="M14 63V94M146 63V94"/>`,
  car: `<path fill="#ee7729" d="M10 101L20 74H52L71 56H106L124 81L152 87V109H10Z"/>
    <circle cx="39" cy="108" r="18"/><circle cx="123" cy="108" r="18"/>`,
  bicycle: bicycle('#ef2424'),
  sailboat: `<rect fill="#2d91ce" stroke="none" y="119" width="160" height="41"/>
    <path fill="#ffdc16" d="M15 108H146L125 132H39Z M80 16V99H23Z M88 35L135 99H88Z"/>
    <path d="M84 13V108" stroke-width="4"/>`,
  umbrella: `<path d="M80 17V130Q80 155 57 140L55 130" fill="none" stroke-width="6"/>
    <path fill="#8b24cd" d="M8 88C10 2 150 2 152 88Q134 68 116 88Q98 68 80 88Q62 68 44 88Q26 68 8 88"/>
    <path fill="none" d="M44 88Q44 36 80 23Q116 36 116 88"/>`,
  tractor: `<path d="M121 73V41H115V73" fill="#444"/>
    <path fill="#23a441" d="M13 38H84V71H141V109H11Z M12 30H91V39H12Z"/>
    <path fill="#caecff" d="M27 43H72V70H27Z"/>
    <circle cx="43" cy="102" r="38"/><circle cx="126" cy="115" r="23"/>
    <g fill="#f9cd3d"><circle cx="43" cy="102" r="21"/><circle cx="126" cy="115" r="12"/></g>`,
  balloon: `<path d="M70 134L62 105H98L90 134" fill="none"/>
    <path fill="#f24925" d="M64 113C-65 -22 225 -22 96 113Z"/>
    <path fill="#fee635" d="M72 113C10 -18 150 -18 88 113Z"/>
    <path fill="#a26930" d="M67 129H93L90 149H70Z"/>`,
  bus: `<path fill="#ffca14" d="M6 103V55Q6 43 19 43H123L132 79H149V112H6Z"/>
    <path d="M7 84H123M7 93H123"/>
    <path fill="#24445f" d="M14 53H32V73H14Z M37 53H55V73H37Z M60 53H78V73H60Z
      M83 53H101V73H83Z M107 53H120L126 73H107Z"/>
    <circle cx="34" cy="110" r="15"/><circle cx="124" cy="110" r="15"/>`,
  rainbow:
    ['#f43326', '#ff8a00', '#ffe609', '#1baa47', '#1664ff', '#6731b6']
      .map((color, i) => `<circle cx="80" cy="111" r="${72 - i * 8}" stroke="${color}" stroke-width="9" fill="none"/>`)
      .join('') + '<rect y="111" width="160" height="49" fill="#e7f6fc" stroke="none"/>',
  lighthouse: `<path d="M0 139H160V160H0" fill="#3784c1"/>
    <path fill="white" d="M50 142L65 49H95L110 142Z"/>
    <path fill="#ed3228" d="M60 80H100L97 61H63Z M54 118H106L103 99H57Z M53 31L80 12L107 31Z"/>
    <path fill="#ffed57" d="M62 31H98V49H62Z"/><path d="M53 49H107M74 141V125H86V141Z"/>`,
  court: `<rect width="160" height="160" fill="#388950"/>
    <g stroke="white" stroke-width="1.5"><rect x="44" y="7" width="72" height="146" fill="#257bc3"/>
    <path d="M53 7V153M107 7V153M53 40H107M53 120H107M80 40V120"/></g><path d="M40 80H120" stroke-width="4"/>`,
  driver: `<path fill="#21824a" d="M13 160Q11 105 55 102H105Q149 105 147 160"/>
    <rect x="33" y="10" width="94" height="106" rx="43" fill="#e83322"/>
    <path fill="#192638" d="M40 54Q80 41 120 54L113 80Q80 91 47 80Z"/>
    <path d="M59 55L48 69M75 54L54 77" stroke="#7993ad" stroke-width="5"/>
    <path d="M72 100H88M80 117V160"/><path stroke="white" stroke-width="8" d="M35 118L42 160M125 118L118 160"/>`
} satisfies Record<Scene, string>

export function decode(bytes: Buffer) {
  return execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-xerror',
      '-i',
      'pipe:0',
      '-frames:v',
      '1',
      '-pix_fmt',
      'rgba',
      '-threads',
      '1',
      '-f',
      'rawvideo',
      'pipe:1'
    ],
    { input: bytes }
  )
}

export async function photoScenes() {
  const browser = await chromium.launch().catch(() => {
    throw new Error('BLOCKED: install Playwright Chromium for the photo fixtures')
  })
  try {
    const page = await browser.newPage({ offline: true })
    const catalogue = new Map<Scene, Buffer>()
    for (const [name, drawing] of Object.entries(drawings)) {
      const data = await page.locator('body').evaluate(async (body, fragment) => {
        const doc = body.ownerDocument
        const image = doc.createElement('img')
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="320" viewBox="0 0 160 160">
          <rect width="160" height="160" fill="#e7f6fc"/>
          <g stroke="#182533" stroke-width="2.5" stroke-linejoin="round" fill="#182533">${fragment}</g></svg>`
        image.src = 'data:image/svg+xml,' + encodeURIComponent(svg)
        await image.decode()
        const canvas = doc.createElement('canvas')
        canvas.width = canvas.height = 320
        canvas.getContext('2d')!.drawImage(image, 0, 0)
        return canvas.toDataURL('image/png').split(',')[1]!
      }, drawing)
      catalogue.set(name as Scene, Buffer.from(data, 'base64'))
    }
    return catalogue
  } finally {
    await browser.close()
  }
}
