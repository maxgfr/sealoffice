# Security policy

## Reporting a vulnerability

Report vulnerabilities privately through GitHub security advisories:
https://github.com/maxgfr/sealoffice/security/advisories/new

Do not open a public issue for a security problem. Include the affected
commit or deployment (the `commit` field of `build-info.json`), steps to
reproduce, and the impact you expect. You should get a first answer within
7 days.

## Scope

In scope: the library format and key handling (protected library, per-document
locks, the crash-safe switch to a protected library), the seal-crypto and
seal-pdf wasm modules (including how seal-crypto uses pqbox: key wrapping,
the passphrase file format, sealed boxes and live-session encryption), the
page and service worker code (including `live.html` and live sessions), the
recovery key, passkey and share-link key handling,
encrypted exports and backups, how the documents go to a storage of the user's
own (with localkeep), the Content Security Policy, and the build and
deployment pipeline.

## Threat model in brief

- **Unprotected library (explicit opt-out; new libraries are protected by
  default).** Readable by anyone with access to the
  browser profile, and by any script on the site's origin (for a library left
  at the live site's old address, the shared `maxgfr.github.io` origin): the
  library key is stored in the clear next to the encrypted documents. Reading
  it that way is not a vulnerability.
- **Protected library.** Documents, versions and the index must not be
  readable from a copy of the storage without the passphrase, the recovery
  key or the passkey.
- **Locked document.** Must not be readable without its own passphrase, even
  with the library key or the recovery key. There is no recovery by design.
- **Your own storage.** What is there must not be readable without the setup
  code or the key it holds, nor must the access to it be readable from a copy
  of a protected library. Whoever has the setup code can read and change what
  is there, except the contents of locked documents. A document that comes from
  there must not make the library unreadable.
- **Encrypted export.** A `.pqb` or Office-protected download must not be
  readable without the passphrase or password chosen for it.
- **Harvest now, decrypt later.** Everything sealoffice encrypts with a key
  uses pqbox's `pqbox-max` suite (ML-KEM-1024 + ECDH P-384 hybrid KEM,
  XChaCha20-Poly1305), and passphrases go through pqbox's Argon2id (64 MiB,
  3 passes, fixed by the file format version) into pqbox's AEAD. A copy of
  the storage, a backup, an export, a share link or recorded live-session
  traffic must stay unreadable to an adversary who later has a quantum
  computer, as long as ML-KEM-1024 holds (P-384 only guards against a flaw in
  ML-KEM before such a computer exists) and the passphrase is not guessed.
- **Not covered by pqbox, by design.** Password-protected Office files use
  Office Agile encryption (imposed by the format). Live sessions rely on
  Trystero (Nostr, secp256k1) and WebRTC (DTLS) for transport; their messages
  are encrypted with pqbox on top. Deploy integrity checks use the browser's
  SHA-256 against the published `SHA256SUMS`.
- **Not audited.** pqbox and the post-quantum crates it builds on have not
  been independently audited; see pqbox's threat model
  (https://github.com/maxgfr/pqbox/blob/main/THREAT_MODEL.md). Report
  problems in pqbox itself to https://github.com/maxgfr/pqbox/security, and
  in localkeep to https://github.com/maxgfr/localkeep/security.

See the README's security model for details and known limits.

Bugs in the document editor itself (vendor/ibis-office) that are not specific
to sealoffice should also be reported to https://github.com/ibisjp/ibis-office.

Out of scope: what live-session relays and peers can observe by design
(session membership, IP addresses), as described in the README's security
model.
