// Verified by the installed public Hermes fixture in tests/install/hermes_standalone_photo_fixture.py.
// This digest covers both native helper modules, separated by NUL; the CLI also checks source patch hashes.
export const VERIFIED_STANDALONE_PHOTO_HELPERS = [
  {
    adapterVersion: 'hermes-v0.23.4',
    helperSha256: 'e4bc436c875f988a44572b753e35739126e3d489c52036919770576086741087'
  },
  {
    adapterVersion: 'hermes-v0.23.4',
    helperSha256: '04bb30f8e0c6f2cf9a6c6839f051f4bcea8e8c9e24805a531d1658eaf47ec165'
  },
  {
    adapterVersion: 'hermes-v0.23.4',
    helperSha256: '242542edd6da639f51815037c034e85029b1536e91dd6b0371bcd6a8c5159d3d'
  }
] as const
