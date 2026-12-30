interface Bytes {
  type: 'Buffer'
  data: string
}
interface KeyPair {
  private: Bytes
  public: Bytes
}

export declare function syntheticCreds(): {
  noiseKey: KeyPair
  signedIdentityKey: KeyPair
  signedPreKey: { keyPair: KeyPair; signature: Bytes; keyId: number }
  registrationId: number
  me: { id: string }
}
