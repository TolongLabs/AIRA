import { expect, it } from 'vitest'
import { isPhotoCancellation } from '../../src/turn/photo-cancel.js'

it.each(['特别想去', '特別想去看照片', 'never been there'])('keeps pending requests for "%s"', (text) => {
  expect(isPhotoCancellation(text)).toBe(false)
})

it.each([
  'no more photos',
  'cancel that',
  'I changed my mind.',
  'batalkan itu',
  'Saya dah ubah fikiran.',
  '算了',
  '我改變主意了。',
  '别发照片',
  '別再發圖片'
])('cancels a pending request for "%s"', (text) => {
  expect(isPhotoCancellation(text)).toBe(true)
})
