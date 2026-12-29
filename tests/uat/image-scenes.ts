import { chromium } from 'playwright'

const rows = 4
const columns = 10
export const chart = Object.freeze({ values: Object.freeze([26, 73, 48]), label: 'VEXLUM' })

function crowd(row: number, column: number) {
  return Object.freeze({ row, column, count: rows * columns })
}

export const layouts = Object.freeze({ first: crowd(3, 4), shifted: crowd(2, 8), absent: null })

export async function imageScenes() {
  const browser = await chromium.launch().catch(() => {
    throw new Error('BLOCKED: install Playwright Chromium for the offline drawings')
  })
  try {
    const page = await browser.newPage({ offline: true })
    const encoded = await page.locator('body').evaluate(
      (body, { rows, columns, layouts, chart }) => {
        const canvas = body.ownerDocument.createElement('canvas')
        canvas.width = columns * 110
        canvas.height = rows * 150
        const ctx = canvas.getContext('2d')!
        const ink = '#202020'
        const clear = () => {
          ctx.fillStyle = 'white'
          ctx.fillRect(0, 0, canvas.width, canvas.height)
        }
        const png = () => canvas.toDataURL('image/png').split(',')[1]!
        const colors = ['#bd3030', '#198038', '#ed9100', '#963969', '#684624']

        function drawCrowd(target: typeof layouts.first | null) {
          clear()
          for (let row = 1; row <= rows; row++) {
            for (let column = 1; column <= columns; column++) {
              const x = column * 110 - 55
              const y = row * 150 - 105
              ctx.strokeStyle = ink
              ctx.lineWidth = 4
              ctx.beginPath()
              ctx.arc(x, y, 20, 0, Math.PI * 2)
              ctx.moveTo(x, y + 20)
              ctx.lineTo(x, y + 60)
              ctx.lineTo(x - 20, y + 88)
              ctx.moveTo(x, y + 60)
              ctx.lineTo(x + 20, y + 88)
              ctx.moveTo(x - 26, y + 48)
              ctx.lineTo(x, y + 32)
              ctx.lineTo(x + 26, y + 48)
              ctx.stroke()
              ctx.fillStyle = ink
              for (const dx of [-8, 8]) ctx.fillRect(x + dx - 2, y, 5, 5)

              const blue = target?.row === row && target.column === column
              ctx.fillStyle = blue ? '#0000ff' : colors[(row + column) % colors.length]!
              ctx.beginPath()
              ctx.arc(x, y - 9, 23, Math.PI, 2 * Math.PI)
              ctx.fill()
              ctx.fillRect(x - 24, y - 11, 58, 6)
            }
          }

          // Check every opaque blue pixel, including stray marks outside the intended cap.
          const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data
          let solid = 0
          for (let i = 0; i < pixels.length; i += 4) {
            if (pixels[i] !== 0 || pixels[i + 1] !== 0 || pixels[i + 2] !== 255 || pixels[i + 3] !== 255) continue
            const x = (i / 4) % canvas.width
            const y = Math.floor(i / 4 / canvas.width)
            if (
              !target ||
              Math.abs(x - (target.column * 110 - 55)) > 34 ||
              y < target.row * 150 - 137 ||
              y >= target.row * 150 - 110
            ) {
              throw new Error('Unexpected blue pixels')
            }
            solid++
          }
          if (target && solid < 900) throw new Error('Missing solid blue cap')
          return png()
        }

        clear()
        ctx.textAlign = 'center'
        chart.values.forEach((value, index) => {
          const x = 250 + index * 300
          ctx.fillStyle = '#198038'
          ctx.fillRect(x - 80, 500 - value * 5, 160, value * 5)
          ctx.fillStyle = ink
          ctx.font = 'bold 32px sans-serif'
          ctx.fillText(String(value), x, 485 - value * 5)
          ctx.fillText(String.fromCharCode(65 + index), x, 545)
        })
        ctx.font = '16px sans-serif'
        ctx.fillText(chart.label, 550, 580)
        return {
          chart: png(),
          first: drawCrowd(layouts.first),
          shifted: drawCrowd(layouts.shifted),
          absent: drawCrowd(layouts.absent)
        }
      },
      { rows, columns, layouts, chart }
    )

    return Object.freeze({
      first: Buffer.from(encoded.first, 'base64'),
      shifted: Buffer.from(encoded.shifted, 'base64'),
      absent: Buffer.from(encoded.absent, 'base64'),
      chart: Buffer.from(encoded.chart, 'base64')
    })
  } finally {
    await browser.close()
  }
}
