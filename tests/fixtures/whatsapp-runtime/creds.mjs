// Synthetic Baileys credentials in the stored form. Every "key" is zeros built here: none is or was real.
const buffer = (length) => ({ type: 'Buffer', data: Buffer.alloc(length).toString('base64') })
const pair = () => ({ private: buffer(32), public: buffer(32) })

export const syntheticCreds = () => ({
  noiseKey: pair(),
  signedIdentityKey: pair(),
  signedPreKey: { keyPair: pair(), signature: buffer(64), keyId: 1 },
  registrationId: 1,
  me: { id: '1234567890:1@s.whatsapp.net' }
})
