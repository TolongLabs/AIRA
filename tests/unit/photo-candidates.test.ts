import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  mentionsPhotoSubject,
  rankPhotoCandidates,
  selectPhotoCandidate,
  selectPhotoCandidateDetailed,
  signatureMatches,
  validatePhotoImage,
  validatePhotoSignature
} from '../../src/tools/photo-candidates.js'
import { createFetchPagePort, type ImageCandidate, type ImageEvidence } from '../../src/tools/ports.js'

const subject = 'Driver Kestrel'

function candidate(asset: string, title: string, fields: Partial<ImageEvidence> = {}): ImageCandidate {
  return {
    url: `https://assets.example.test/${asset}`,
    evidence: [
      {
        parentTitle: title,
        parentUrl: 'https://one.example.test/driver-kestrel',
        relation: 'main',
        providerRank: 1,
        ...fields
      }
    ]
  }
}

describe('subject-grounded photo ranking', () => {
  it.each(['a red panda', 'the red panda'])(
    'matches the exact noun phrase despite a conversational article: %s',
    (target) => {
      const correct = candidate('red-panda.jpg', 'Red panda | Species profile')
      const map = candidate('red-panda-map.jpg', 'Red panda')
      const other = candidate('giant-panda.jpg', 'Giant panda')
      expect(rankPhotoCandidates(target, [map, other, correct])).toEqual([correct])
    }
  )

  it('supports an indefinite vowel article without dropping qualifiers or a proper initial', () => {
    const oak = candidate('oak-tree.jpg', 'Oak tree')
    expect(rankPhotoCandidates('an oak tree', [oak])).toEqual([oak])
    expect(rankPhotoCandidates('an old oak tree', [oak])).toEqual([])
    expect(rankPhotoCandidates('A. Smith', [candidate('smith.jpg', 'Smith')])).toEqual([])
    expect(rankPhotoCandidates('the Who', [candidate('who.jpg', 'Who')])).toEqual([])
  })

  it('prefers the individual topic main image over a mention and excludes the circuit map and unlabeled extra', () => {
    const map = candidate('circuit-map.jpg', 'Driver Kestrel')
    const circuit = candidate('race-circuit.jpg', 'Driver Kestrel')
    const anonymousResults = candidate('b8492', 'Driver Kestrel | Site', {
      parentUrl: 'https://one.example.test/race-results'
    })
    const portrait = candidate('a7f192', 'Driver Kestrel | Racing profiles', { providerRank: 3 })
    const mention = candidate('driver-kestrel.jpg', 'Interviews with Driver Kestrel and Driver Falcon')
    const extra = candidate('b8491', 'Driver Kestrel', { relation: 'extra' })
    expect(rankPhotoCandidates(subject, [map, circuit, anonymousResults, mention, extra, portrait])).toEqual([
      portrait,
      mention
    ])
  })

  it('requires a specific subject for extras, and refuses misleading labels or other individuals', () => {
    const relevant = candidate('b84a1', 'Race coverage', {
      relation: 'extra',
      assetLabel: 'Driver Kestrel at the podium'
    })
    const logo = candidate('c7291', 'Driver Kestrel', { assetLabel: 'Driver Kestrel team logo' })
    const other = candidate('driver-falcon.jpg', 'Driver Kestrel')
    const results = candidate('a92b1', 'Driver Kestrel - Race results')
    const placeholder = candidate('avatar-placeholder.png', 'Driver Kestrel')
    expect(rankPhotoCandidates(subject, [logo, other, results, placeholder, relevant])).toEqual([relevant])
  })

  it('binds the main stock image to its exact subject-naming photo item, not a generic collection', () => {
    const pexels: ImageCandidate = {
      url: 'https://images.pexels.com/photos/101/pexels-photo-101.jpeg',
      evidence: [
        {
          parentTitle: 'Mount Fuji · Free Stock Photo',
          parentUrl: 'https://www.pexels.com/photo/mount-fuji-101/',
          relation: 'main',
          providerRank: 2
        }
      ]
    }
    const pixabay: ImageCandidate = {
      url: 'https://cdn.pixabay.com/photo/2020/01/02/03/04/mountain-202_640.jpg',
      evidence: [
        {
          parentTitle: 'Mount Fuji above the clouds, Photo - Pixabay',
          parentUrl: 'https://pixabay.com/photos/mountain-volcano-202/',
          relation: 'main',
          providerRank: 1
        }
      ]
    }
    expect(rankPhotoCandidates('Mount Fuji', [pexels, pixabay])).toEqual([pixabay, pexels])
    expect(
      rankPhotoCandidates('Mount Fuji', [
        {
          ...pexels,
          evidence: [...pexels.evidence!, { ...pexels.evidence![0]!, relation: 'extra' }]
        }
      ])
    ).toHaveLength(1)
    const item = pexels.evidence![0]!
    const withEvidence = (fields: Partial<ImageEvidence>): ImageCandidate => ({
      ...pexels,
      evidence: [{ ...item, ...fields }]
    })
    for (const refused of [
      withEvidence({ relation: 'extra' }),
      withEvidence({ parentUrl: 'https://www.pexels.com/photo/mount-fuji-999/' }),
      withEvidence({ parentUrl: 'https://www.pexels.com/search/mount-fuji/' }),
      withEvidence({ parentUrl: 'https://impostor.example.test/photo/mount-fuji-101/' }),
      withEvidence({ parentTitle: 'Mount Everest · Free Stock Photo' }),
      withEvidence({ parentTitle: 'Mount Fuji map · Free Stock Photo' }),
      withEvidence({ assetLabel: 'Mount Everest' }),
      { ...pexels, url: 'https://impostor.example.test/photos/101/pexels-photo-101.jpeg' }
    ])
      expect(rankPhotoCandidates('Mount Fuji', [refused])).toEqual([])
  })

  it('does not mistake a numeric-prefixed different name or graphic directory for an opaque asset', () => {
    expect(
      rankPhotoCandidates(subject, [candidate('2020-driver-falcon.jpg', subject), candidate('charts/a72f', subject)])
    ).toEqual([])
  })

  it('abstains on conflicting evidence for the same image, including duplicate records', () => {
    const one = candidate('b78a', 'Driver Kestrel')
    const two = candidate('b78a', 'Driver Falcon', {
      parentUrl: 'https://two.example.test/driver-falcon'
    })
    expect(rankPhotoCandidates(subject, [one, two])).toEqual([])
    expect(rankPhotoCandidates(subject, [{ ...one, evidence: [...one.evidence!, ...two.evidence!] }])).toEqual([])
  })

  it('requires grounded evidence and HTTPS, handles Unicode subject names, and caps the ranked attempts at three', () => {
    const fixtures = Array.from({ length: 5 }, (_, i) =>
      candidate(`a9b${i}`, '蓝色小鸟 | Species profiles', { providerRank: 5 - i })
    )
    const forbidden = { ...fixtures[0]!, url: 'https://localhost/photo.jpg' }
    const ungrounded = { url: 'https://assets.example.test/蓝色小鸟.jpg' }
    expect(rankPhotoCandidates('蓝色小鸟', [forbidden, ungrounded, ...fixtures])).toEqual(fixtures.slice(2).reverse())
  })
})

function image(format: 'png' | 'mjpeg' | 'webp' | 'gif', width = 320, height = 480): Buffer {
  return execFileSync(
    'ffmpeg',
    [
      '-nostdin',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      `testsrc=size=${width}x${height}:rate=1`,
      '-frames:v',
      '1',
      '-threads',
      '1',
      '-c:v',
      format,
      '-f',
      'image2pipe',
      'pipe:1'
    ],
    { maxBuffer: 5_000_000, timeout: 5000 }
  )
}

const portable = ['image/jpeg', 'image/png']
const signal = () => new AbortController().signal

describe('bounded image validation', () => {
  it('accepts real portrait JPEG and object PNG, keeping original bytes and canonical MIME', async () => {
    const jpeg = image('mjpeg')
    const png = image('png', 640, 320)
    expect(
      await validatePhotoImage({ data: jpeg, contentType: 'Image/JPG; charset=binary' }, 'portrait', portable, signal())
    ).toEqual({ data: jpeg, mime: 'image/jpeg', ext: '.jpg', width: 320, height: 480 })
    expect(await validatePhotoImage({ data: png, contentType: 'image/png' }, 'object', portable, signal())).toEqual({
      data: png,
      mime: 'image/png',
      ext: '.png',
      width: 640,
      height: 320
    })
  })

  it('rejects spoofed MIME, truncated data, oversized bytes, thumbnails and extreme aspect ratios', async () => {
    const png = image('png')
    // A real PNG labelled as JPEG is not spoofing: its signature names an allowed format and it is decoded as PNG.
    expect(
      (await validatePhotoImage({ data: png, contentType: 'image/jpeg' }, 'portrait', portable, signal()))?.mime
    ).toBe('image/png')
    const bad = [
      { data: Buffer.from('<html>not media</html>'), contentType: 'image/jpeg' },
      { data: Buffer.from('<html>not media</html>'), contentType: 'image/png' },
      { data: png.subarray(0, png.length - 13), contentType: 'image/png' },
      { data: Buffer.alloc(5_000_001), contentType: 'image/png' },
      { data: image('png', 32, 32), contentType: 'image/png' },
      { data: image('png', 1200, 200), contentType: 'image/png' }
    ]
    for (const attempt of bad) expect(await validatePhotoImage(attempt, 'portrait', portable, signal())).toBeUndefined()
  })

  it('refuses a pixel bomb even when compressed bytes fit the download cap', async () => {
    const png = image('png', 4100, 4000)
    expect(png.length).toBeLessThan(5_000_000)
    expect(
      await validatePhotoImage({ data: png, contentType: 'image/png' }, 'object', portable, signal())
    ).toBeUndefined()
  })

  it('rechecks the synchronous signature and MIME for an already validated stored file', () => {
    const jpeg = image('mjpeg')
    expect(signatureMatches(jpeg, 'image/jpeg')).toBe(true)
    expect(signatureMatches(jpeg, 'image/png')).toBe(false)
    expect(signatureMatches(jpeg.subarray(0, jpeg.length - 2), 'image/jpeg')).toBe(false)
    expect(validatePhotoSignature({ data: jpeg, contentType: 'image/jpeg' }, portable)).toEqual({
      mime: 'image/jpeg',
      ext: '.jpg'
    })
    expect(validatePhotoSignature({ data: jpeg, contentType: 'image/jpeg' }, ['image/png'])).toBeUndefined()
    // A generic binary type is named by the file's own signature, still only within the allowed formats.
    expect(validatePhotoSignature({ data: jpeg, contentType: 'application/octet-stream' }, portable)).toEqual(
      validatePhotoSignature({ data: jpeg, contentType: 'image/jpeg' }, portable)
    )
    expect(validatePhotoSignature({ data: jpeg, contentType: 'binary/octet-stream' }, ['image/png'])).toBeUndefined()
    // A JPEG served as PNG is read as the JPEG it is.
    expect(validatePhotoSignature({ data: jpeg, contentType: 'image/png' }, portable)).toEqual(
      validatePhotoSignature({ data: jpeg, contentType: 'image/jpeg' }, portable)
    )
    expect(
      validatePhotoSignature({ data: Buffer.from('<html>'), contentType: 'application/octet-stream' }, portable)
    ).toBeUndefined()
    expect(
      validatePhotoSignature({ data: jpeg.subarray(0, jpeg.length - 2), contentType: 'image/jpeg' }, portable)
    ).toBeUndefined()
  })

  it('rejects internally damaged bytes even when the signature check passes', async () => {
    const png = image('png')
    const idat = png.indexOf('IDAT', 8, 'ascii')
    expect(idat).toBeGreaterThan(8)
    png[idat + 4] = 0
    expect(signatureMatches(png, 'image/png')).toBe(true)
    expect(
      await validatePhotoImage({ data: png, contentType: 'image/png' }, 'photo', portable, signal())
    ).toBeUndefined()
  })

  it('requires negotiated MIME and refuses aborted validation', async () => {
    const webp = image('webp')
    const file = { data: webp, contentType: 'image/webp' }
    expect(await validatePhotoImage(file, 'portrait', portable, signal())).toBeUndefined()
    expect(await validatePhotoImage(file, 'portrait', ['image/webp'], signal())).toMatchObject({
      mime: 'image/webp',
      ext: '.webp',
      width: 320,
      height: 480
    })
    const gif = image('gif')
    expect(
      await validatePhotoImage({ data: gif, contentType: 'image/gif' }, 'portrait', ['image/gif'], signal())
    ).toMatchObject({
      mime: 'image/gif',
      ext: '.gif',
      width: 320,
      height: 480
    })
    const aborted = AbortSignal.abort()
    expect(await validatePhotoImage(file, 'portrait', ['image/webp'], aborted)).toBeUndefined()
  })

  it('tries ranked candidates at most three times, skips invalid and unsupported downloads, returns validated bytes', async () => {
    const candidates = Array.from({ length: 5 }, (_, i) => candidate(`a9b${i}`, subject, { providerRank: i + 1 }))
    const tried: string[] = []
    const png = image('png')
    const webp = image('webp')
    const result = await selectPhotoCandidate({
      subject,
      depiction: 'portrait',
      candidates,
      allowedMimes: portable,
      signal: signal(),
      page: {
        async download(url, receivedSignal, maxBytes) {
          expect(receivedSignal.aborted).toBe(false)
          expect(maxBytes).toBe(5_000_000)
          tried.push(url)
          if (tried.length === 1) return { data: webp, contentType: 'image/webp' }
          if (tried.length === 2) return { data: Buffer.from('not an image'), contentType: 'image/png' }
          return { data: png, contentType: 'image/png' }
        }
      }
    })
    expect(tried).toEqual(candidates.slice(0, 3).map(({ url }) => url))
    expect(result).toMatchObject({ data: png, mime: 'image/png', ext: '.png' })
    tried.length = 0
    expect(
      await selectPhotoCandidate({
        subject,
        depiction: 'portrait',
        candidates,
        allowedMimes: portable,
        signal: signal(),
        page: {
          async download(url) {
            tried.push(url)
            throw new Error('fixture refused')
          }
        }
      })
    ).toBeUndefined()
    expect(tried).toEqual(candidates.slice(0, 3).map(({ url }) => url))
  })
})

describe('guarded selection', () => {
  it('keeps DNS, redirect and streamed byte guards when using the existing page port', async () => {
    const candidates = [
      candidate('a1', subject, { providerRank: 1 }),
      candidate('a2', subject, { providerRank: 2 }),
      candidate('a3', subject, { providerRank: 3 }),
      candidate('a4', subject, { providerRank: 4 })
    ]
    const seen: string[] = []
    let lookups = 0
    const page = createFetchPagePort({
      lookup: async () => [++lookups === 1 ? '127.0.0.1' : '192.0.2.10'],
      fetch: async (url) => {
        seen.push(String(url))
        if (String(url).endsWith('/a2'))
          return new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/a' } })
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(2_500_001))
              controller.enqueue(new Uint8Array(2_500_000))
              controller.close()
            }
          }),
          { headers: { 'content-type': 'image/png' } }
        )
      }
    })
    expect(
      await selectPhotoCandidate({
        subject,
        depiction: 'portrait',
        candidates,
        page,
        allowedMimes: portable,
        signal: signal()
      })
    ).toBeUndefined()
    expect(seen).toEqual(candidates.slice(1, 3).map(({ url }) => url))
  })

  it('stops waiting at caller abort even if a lookup or port has not settled', async () => {
    const controller = new AbortController()
    let attempts = 0
    const selected = selectPhotoCandidate({
      subject,
      depiction: 'portrait',
      candidates: [candidate('a1', subject), candidate('a2', subject)],
      allowedMimes: portable,
      signal: controller.signal,
      page: {
        download: async () => {
          attempts++
          controller.abort()
          return new Promise(() => {})
        }
      }
    })
    expect(await selected).toBeUndefined()
    expect(attempts).toBe(1)
  })
})

describe('compositional evidence', () => {
  it('requires both grounded components in asset evidence and rejects misleading titles and graphics', () => {
    const options = { primarySubject: 'red panda', qualifier: 'mug', product: true }
    const correct = candidate('mugs-showing-red-pandas.jpg', 'Ceramic mugs with red pandas')
    const wrong = candidate('red-panda.jpg', 'Red panda mugs')
    const misleading = candidate('red-panda-mug.jpg', 'Red panda in the forest')
    const graphic = candidate('red-panda-mug-poster.jpg', 'Red panda mugs')
    expect(rankPhotoCandidates('red panda mug', [wrong, misleading, graphic, correct], options)).toEqual([correct])
  })
  it('compares a grounded possessive qualifier by its physical noun', () => {
    const options = { primarySubject: 'Kestrel', qualifier: "'s plush", product: true }
    const correct = candidate('a7f192', 'Kestrel plush toy', { relation: 'image', assetLabel: 'Kestrel plush toy' })
    expect(rankPhotoCandidates("Kestrel's plush", [correct], options)).toEqual([correct])
  })
  it('matches contiguous Han product labels without accepting a poster', () => {
    const options = { primarySubject: '风雀', qualifier: '毛绒玩具', product: true }
    const correct = candidate('a7f192', '风雀毛绒玩具实拍', { relation: 'image', assetLabel: '风雀毛绒玩具' })
    const poster = candidate('b7f193', '风雀毛绒玩具海报', { relation: 'image', assetLabel: '风雀毛绒玩具海报' })
    expect(rankPhotoCandidates('风雀毛绒玩具', [poster, correct], options)).toEqual([correct])
  })
  it('reports expired budget before attempting a download', async () => {
    const result = await selectPhotoCandidateDetailed({
      subject,
      depiction: 'portrait',
      candidates: [candidate('a1', subject)],
      page: {
        async download() {
          throw new Error('must not download')
        }
      },
      allowedMimes: portable,
      signal: signal(),
      deadline: Date.now() - 1
    })
    expect(result).toEqual({ reason: 'budget_exhausted' })
  })
  it('distinguishes download failure from invalid downloaded bytes', async () => {
    const input = {
      subject,
      depiction: 'portrait' as const,
      candidates: [candidate('a1', subject)],
      allowedMimes: portable,
      signal: signal(),
      deadline: Date.now() + 5000
    }
    expect(
      await selectPhotoCandidateDetailed({
        ...input,
        page: {
          async download() {
            throw new Error('fixture failure')
          }
        }
      })
    ).toEqual({ reason: 'all_downloads_failed' })
    expect(
      await selectPhotoCandidateDetailed({
        ...input,
        page: {
          async download() {
            return { data: Buffer.from('invalid'), contentType: 'image/png' }
          }
        }
      })
    ).toEqual({ reason: 'all_decodes_failed' })
  })
})

describe('bounded preparation attempts', () => {
  it('skips an exactly repeated image and selects the next grounded candidate', async () => {
    const previous = image('png')
    const distinct = image('mjpeg')
    const candidates = [candidate('a1', subject), candidate('a2', subject, { providerRank: 2 })]
    const download = vi.fn(async (url: string) =>
      url === candidates[0]!.url
        ? { data: previous, contentType: 'image/png' }
        : { data: distinct, contentType: 'image/jpeg' }
    )
    const input = {
      subject,
      depiction: 'portrait' as const,
      candidates,
      allowedMimes: portable,
      signal: signal(),
      page: { download }
    }
    const excluded = createHash('sha256').update(previous).digest('hex')
    expect(await selectPhotoCandidateDetailed({ ...input, excludeImageSha256: excluded })).toMatchObject({
      photo: { data: distinct }
    })
    expect(download).toHaveBeenCalledTimes(2)
    expect(await selectPhotoCandidateDetailed(input)).toMatchObject({ photo: { data: previous } })
    expect(
      await selectPhotoCandidateDetailed({ ...input, candidates: [candidates[0]!], excludeImageSha256: excluded })
    ).toEqual({ reason: 'no_eligible_candidates' })
  })
  it('does not enter decode after the total deadline passes during download', async () => {
    let now = 0
    const download = vi.fn(async () => {
      now = 1000
      return { data: Buffer.from('fixture'), contentType: 'image/png' }
    })
    expect(
      await selectPhotoCandidateDetailed({
        subject,
        depiction: 'portrait',
        candidates: [candidate('a1', subject), candidate('a2', subject)],
        allowedMimes: portable,
        signal: signal(),
        deadline: 1000,
        now: () => now,
        page: { download }
      })
    ).toEqual({ reason: 'budget_exhausted' })
    expect(download).toHaveBeenCalledTimes(1)
  })
  it('counts at most three downloads even when every downloaded image is invalid', async () => {
    const download = vi.fn(async () => ({ data: Buffer.from('fixture'), contentType: 'image/png' }))
    const candidates = Array.from({ length: 5 }, (_, i) => candidate(`a${i}`, subject, { providerRank: i + 1 }))
    expect(
      await selectPhotoCandidateDetailed({
        subject,
        depiction: 'portrait',
        candidates,
        deadline: Date.now() + 5000,
        allowedMimes: portable,
        signal: signal(),
        page: { download }
      })
    ).toEqual({ reason: 'all_decodes_failed' })
    expect(download).toHaveBeenCalledTimes(3)
  })
  it('rejects a dedicated image with conflicting label or a poster filename', () => {
    const wrong = candidate('opaque.jpg', 'Red panda', { relation: 'image', assetLabel: 'Fox' })
    const poster = candidate('red-panda-poster.jpg', 'Red panda', { relation: 'image' })
    expect(rankPhotoCandidates('red panda', [wrong, poster])).toEqual([])
  })
})

describe('model-named multiword subjects', () => {
  it('match a title holding every content word in any order, singular or plural', () => {
    expect(mentionsPhotoSubject('Kyoto Cherry Blossom Season', 'cherry blossoms kyoto')).toBe(true)
    expect(mentionsPhotoSubject('Snow leopard resting in snow', 'snow leopard in the snow')).toBe(true)
    expect(mentionsPhotoSubject('Blue switch mechanical keyboard', 'mechanical keyboard blue switches')).toBe(true)
  })

  it('still reject a title missing a content word, and keep single words and Han exact', () => {
    expect(mentionsPhotoSubject('Cherry blossoms in Tokyo', 'cherry blossoms kyoto')).toBe(false)
    expect(mentionsPhotoSubject('Leopard in the snow', 'snow leopard in the snow')).toBe(true)
    expect(mentionsPhotoSubject('A cheetah running', 'leopard')).toBe(false)
    expect(mentionsPhotoSubject('大熊猫在吃竹子', '熊猫')).toBe(true)
    expect(mentionsPhotoSubject('熊在吃竹子', '熊猫')).toBe(false)
  })

  it('match a subject named in two scripts on either name in full', () => {
    expect(mentionsPhotoSubject('Durian fruit at a market', '榴莲 durian fruit')).toBe(true)
    expect(mentionsPhotoSubject('新鲜榴莲', '榴莲 durian fruit')).toBe(true)
    expect(mentionsPhotoSubject('Fresh fruit stall', '榴莲 durian fruit')).toBe(false)
  })
})

describe('social page candidates', () => {
  it('drops social platform page URLs before ranking', () => {
    const candidate = (url: string) => ({ url, evidence: [{ parentTitle: 'Vivlos racehorse', parentUrl: url }] })
    const ranked = rankPhotoCandidates('Vivlos racehorse', [
      candidate('https://www.tiktok.com/@someone/photo/1'),
      candidate('https://www.instagram.com/p/abc/'),
      candidate('https://lookaside.instagram.com/seo/google_widget/crawler/?media_id=1'),
      candidate('https://images.example.org/vivlos-racehorse.jpg')
    ] as never)
    expect(ranked.map((c) => new URL(c.url).hostname)).not.toContain('www.tiktok.com')
    expect(ranked.map((c) => new URL(c.url).hostname)).not.toContain('www.instagram.com')
    expect(ranked.map((c) => new URL(c.url).hostname)).not.toContain('lookaside.instagram.com')
  })
})

describe('class words in model-named subjects', () => {
  it('treats racehorse as optional when a name remains', () => {
    expect(mentionsPhotoSubject('Vivlos - Wikipedia', 'vivlos racehorse')).toBe(true)
    expect(mentionsPhotoSubject('A racehorse at Meydan', 'vivlos racehorse')).toBe(false)
  })

  it('matches product nouns within their class', () => {
    expect(
      mentionsPhotoSubject('Uma Musume Pretty Derby Statuette PVC 1/7 Special Week', 'special week uma musume figurine')
    ).toBe(true)
    expect(mentionsPhotoSubject('Special Week Uma Musume wallpaper', 'special week uma musume figurine')).toBe(false)
    expect(mentionsPhotoSubject('Vivlos plushie from the event', 'vivlos plush')).toBe(true)
  })
})

describe('page-image candidates for model-named subjects', () => {
  const main = (url: string, parentUrl: string, parentTitle: string) => ({
    url,
    evidence: [{ parentTitle, parentUrl, relation: 'main', providerRank: 1 }]
  })

  it('accepts an opaque CDN token on the subject page and a place-qualified heading', () => {
    expect(
      rankPhotoCandidates('Angel Falls', [
        main(
          'https://lh3.googleusercontent.com/ci/AL18g_SfvFfdsATNqWBFsQ2pMIxrignSILnN7HrEd0rZ7EQsj6vMhajemPvny',
          'https://artsandculture.google.com/entity/angel-falls',
          'Angel Falls — Google Arts & Culture'
        )
      ] as never)
    ).toHaveLength(1)
    expect(
      rankPhotoCandidates('Masjid Kristal Terengganu', [
        main(
          'https://media.example.org/masjid-kristal.jpg',
          'https://www.example.org/masjid-kristal',
          'Masjid Kristal, Kuala Terengganu'
        )
      ] as never)
    ).toHaveLength(1)
  })

  it('still rejects a file that names another subject', () => {
    expect(
      rankPhotoCandidates('Angel Falls', [
        main('https://media.example.org/niagara-falls-night.jpg', 'https://www.example.org/angel-falls', 'Angel Falls')
      ] as never)
    ).toHaveLength(0)
  })
})
