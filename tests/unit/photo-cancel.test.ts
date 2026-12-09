import { expect, it } from 'vitest'
import { isPhotoCancellation } from '../../src/turn/photo-cancel.js'

it.each([
  'Cancel that.',
  'No more photos',
  "Don't send a picture",
  'Jangan hantar gambar',
  'Tak nak gambar',
  '不用发照片',
  '不要再发图了'
])('cancels a pending photo for %s', (text) => expect(isPhotoCancellation(text)).toBe(true))

it('does not treat the subject of a photo as a cancellation', () => {
  expect(isPhotoCancellation('photo of a no-entry sign')).toBe(false)
})
