# sealoffice

An office suite for Word, Excel and PowerPoint files that runs entirely in the
browser. Your documents stay on your device unless you set up a storage of your
own, and you can encrypt them as much as you need: the whole library, one
document, or a single export.

[![Demo: a budget total follows a changed number, a job offer is edited and turned into a passphrase-protected link, then the library is locked](docs/demo.webp)](https://sealoffice.maxgfr.fr/)

Live: https://sealoffice.maxgfr.fr/

Powered by [ibisOffice](https://github.com/ibisjp/ibis-office).

## What it does

- Opens on a home screen with your documents: create a Word document, an
  Excel workbook or a PowerPoint presentation in one click, or open an
  existing one. Documents show as cards (type, name, date, size) with search,
  sorting and folders.
- Opens, edits and saves `.docx`, `.xlsx` and `.pptx` files with the ibisOffice
  editor compiled to WebAssembly. The editor has an app bar with the document
  name, save state, Share, Download and more.
- Stores documents in the browser's Origin Private File System (OPFS),
  each one encrypted with [pqbox](https://github.com/maxgfr/pqbox), a
  post-quantum toolkit (suite `pqbox-max`, see [Cryptography](#cryptography)).
- Imports plain Office files, password-protected Office files (Agile
  encryption) and sealoffice `.pqb` files; downloads as plain Office files,
  encrypted `.pqb` files or password-protected Office files.
- Works offline after the first load (service worker), except the first PDF
  export, which downloads the converter.
- Saves automatically and keeps 10 earlier versions of each document: the last
  few minutes in detail, then further and further apart, back to the first.
- Backs up the whole library as one file, `sealoffice-backup-YYYY-MM-DD.tar.pqb`,
  and restores it.
- Keeps the documents on a storage of your own too, if you set one up in
  Settings: GitHub, GitLab, Codeberg, S3, WebDAV, or a folder of yours, synced
  by Google Drive or iCloud for example. They are encrypted first, with
  [localkeep](https://github.com/maxgfr/localkeep), and merged between your
  devices (see [Your own storage](#your-own-storage)).
- Links a document to an encrypted file on disk and keeps it in sync (Chrome
  and Edge only).
- Shares a document as an encrypted link, with the key in the link or sent
  separately.
- Live sessions (`live.html`): edit a document with others, peer to peer.
  "Shared document" on the home screen starts one on a blank document; its
  invite link is in the address bar (and copied). One person holds the "pen"
  and edits, the others follow; typing takes the pen once the one editing
  has paused for 5 seconds.
- Without WebGPU or WebGL2 the editor cannot run; the page then opens without
  editing (import, export, backup).
- Exports Word, Excel and PowerPoint documents as PDF, from the Download
  menu or the editor's File > Export > PDF (which includes unsaved edits).
  The conversion runs in the page with [office2pdf](https://github.com/developer0hye/office2pdf)
  (Typst); nothing is uploaded. Its layout is Typst's, so the PDF can differ
  slightly from what the editor shows. CSV files cannot be exported as PDF.
  The converter (about 40 MB, 18 MB compressed) is not downloaded with the
  app: the first PDF export needs a connection to fetch it, checked against
  the deploy's SHA-256 before use; later exports work offline.
- Printing is not available: export a PDF and print it.

## Your own storage

Off until you set it up in Settings, for a protected library only. Without it
no page loads anything of this section, and nothing is asked of a storage. Its
code (about 1 MB) is downloaded with the rest of the app, to work offline too.

- **What goes there:** each document as it is now, with its name, folder, dates
  and Office password. A locked document goes as the ciphertext it is, without
  its Office password.
- **What does not:** the earlier versions, the passphrase, the recovery key,
  the passkey, the links to files on disk and the settings. Each device has its
  own.
- **On a new device**, create a library with any passphrase, then give the
  setup code in Settings. It holds the access to the storage and the key: keep
  it as you would a password. For a folder it holds the key only: choose the
  same folder there too.
- **When a sync replaces a document here**, what it replaces stays in its
  version history. The history goes when the document was locked, unlocked, or
  locked again with another passphrase, on the other device: it is encrypted
  for a key that is no longer the document's.
- **Changed on two devices at once**, the version edited last is kept, and the
  other is set aside: Settings lists it on every device, to put it back. A
  locked version is always kept over one that is not, whenever it was edited.
- **A damaged document** is left out, and Settings names it. Deleted here, it
  comes back whole from the storage, if it was sent there.
- **Sizes.** A document can take 20 MB on GitHub, GitLab and Codeberg (500 MB in
  all), 100 MB on S3, WebDAV and a folder (5 GB in all). One that does not fit
  stays on the device, and Settings names it.
- The open document is sent when you leave it, 5 minutes after its last save, or
  every 10 minutes while you keep typing: a storage keeps every version of a
  document over 64 KB that it was sent, and sealoffice never deletes them. When
  the library locks before that, it goes the next time the library is opened.
- A live session does not sync: its document goes the next time the library is
  opened.
- Every document is decrypted in memory during a sync, so a library of several
  hundred megabytes makes it slow.

## Encryption, three levels

1. **The whole library, by default.** The first launch asks for a passphrase
   that protects every document. The library then opens on a lock screen,
   and you get a recovery key, `sealoffice-recovery-key.txt`, that opens it
   without the passphrase. You can also unlock with a passkey (WebAuthn PRF),
   added in Settings, if your browser and authenticator support it. Starting
   unprotected is possible, but only through "Continue without protection…"
   and an acknowledged warning; an unprotected library then shows a banner
   on the home screen, once per session, with "Protect this library".
   Protection can be turned off again in Settings, after the same warning.
2. **One document.** A padlock on a document gives it its own passphrase, on
   top of the library. There is no recovery: forget that passphrase and the
   document is lost.
3. **One export.** Download a document as an encrypted `.pqb` file or as a
   password-protected Office file.

## Cryptography

sealoffice's own keys, ciphertexts and hashes go through
[pqbox](https://github.com/maxgfr/pqbox) 1.x (the `pqbox` crate, compiled into
the `seal-crypto` wasm module) and its default suite, `pqbox-max`, with the
exceptions listed further down:

- **Keys and sealed boxes.** The library key and each locked document's key
  are pqbox-max KEM keys: ML-KEM-1024 (FIPS 203) combined with ECDH P-384, so
  that breaking one of the two is not enough. Documents, their versions, the
  index and linked disk files are pqbox sealed boxes to such a key (hybrid KEM,
  then HKDF-SHA-256 and XChaCha20-Poly1305). This is meant to keep a copy of
  the storage recorded today unreadable to a future quantum computer
  ("harvest now, decrypt later"), as long as ML-KEM-1024 holds.
- **Passphrases.** A passphrase goes through pqbox's Argon2id key derivation
  (`password::derive_key`, 64 MiB, 3 passes, 1 lane, 16-byte random salt), and
  the result is the key of a pqbox XChaCha20-Poly1305 ciphertext. This
  protects the library key, locked documents' keys, `.pqb` exports, backups
  and share links. A passphrase file is `sealoffice/passphrase`, a format
  version byte (`2`), the salt, then the pqbox AEAD object, with everything
  before it authenticated as associated data. The Argon2id costs belong to the
  format version and are never read from the file; a file of another version
  is refused before any work.
- **Passkeys.** The WebAuthn PRF output goes through pqbox's HKDF-SHA-256 to a
  key that encrypts a copy of the library key (pqbox AEAD).
- **Live sessions.** Messages are encrypted with pqbox's AEAD
  (XChaCha20-Poly1305) under the 256-bit key in the invite link.
- **Integrity and randomness.** Stored blobs are checked against their SHA-256
  (pqbox) in the index. Keys come from pqbox, which draws on the operating
  system's CSPRNG (`crypto.getRandomValues` in the browser).
- **No signatures.** sealoffice signs nothing, so pqbox's composite
  signatures (ML-DSA-87 + ECDSA P-384) are not used. Sealed boxes do not
  authenticate a sender: anyone with a key's public half could make one, and
  sealoffice never stores or sends that public half on its own.

What does not go through pqbox, and why:

- **What localkeep keeps in this browser** (the settings of your own storage,
  what it last saw there, its safety copies) is encrypted with the browser's
  AES-256-GCM under a random key, itself sealed to the library key
  (`sync-key.pqb`). What it sends is sealed with pqbox's JavaScript build.
- **Password-protected Office files** use Office Agile encryption (AES, SHA-512,
  HMAC), which the Office file format imposes so that Office and LibreOffice
  can open them.
- **Deploy integrity checks** (the service worker and the PDF converter
  download) use the browser's SHA-256 to compare files with `build-info.json`
  and `SHA256SUMS`; the service worker checks the crypto module itself, so it
  cannot depend on it.
- **Live-session transport.** Trystero's Nostr signalling (secp256k1 event
  signatures, its own encryption of connection offers) and WebRTC's DTLS are
  imposed by those protocols; the messages they carry are encrypted with pqbox
  on top.
- **Identifiers** (document ids, blob names, live room ids, WebAuthn
  challenges and salts) are random values from `crypto.getRandomValues`, not
  keys.

pqbox, and the post-quantum crates it is built on (RustCrypto's `ml-kem`),
have not been independently audited; see pqbox's
[threat model](https://github.com/maxgfr/pqbox/blob/main/THREAT_MODEL.md).

## Security model

- **Unprotected library (an explicit opt-out).** Documents and the index are
  still stored as pqbox sealed boxes, but the library key sits in the clear next
  to them (`identity.key`). Anyone who can use this browser profile, or read its
  files, can open your documents. This keeps casual inspection of the storage
  from showing plain files; it is not protection against someone with access
  to your computer.
- **Protected library.** Protecting generates a new pqbox-max key, wraps it
  with your passphrase (Argon2id, then pqbox's AEAD), and encrypts every
  document and version again for it. The key that was in the clear then
  opens nothing. The switch is committed in an order that survives a crash or
  a closed tab: the library comes back either as it was or fully protected.
  Files linked on disk are written again for it too, and you are told about any
  that could not be. In a browser that can link files, the dialog offers the
  old key for download first: `.pqb` files saved on disk before (copies of
  linked files, files no longer linked) open with nothing else. The passphrase
  is never stored.
- **Changing the passphrase** also generates a new library key, the same way as
  protecting (every document and version encrypted again, linked files written
  again, a crash leaves the library whole under one passphrase or the other).
  You get a new recovery key, and a passkey has to be added again. If the page
  closes or locks before you have confirmed that you stored that key, it is
  shown again, and the linked files are written, the next time the library
  opens (`new-key.json` remembers it, with a hash of the public key and no
  secret). Someone who
  has the old passphrase or recovery key cannot open what you write from then
  on; they still open any copy of the library made before. Keep the old
  recovery key for the `.pqb` files saved on disk before the change (copies of
  linked files, files no longer linked): they still need it, the new one does
  not open them. The change needs as much free space as the library takes; if
  there is not enough, nothing is changed. Backups are files
  of their own: each still opens with the passphrase it was made with.
  Resetting a forgotten passphrase with the recovery key keeps the library key.
- **Documents.** Each document and the library index are sealed to the
  library key. Every blob in OPFS is a pqbox sealed box (it starts with
  `PQB`), except the wrapped key, a passphrase file. Sealed boxes are
  authenticated, and the index records each blob's SHA-256, so a tampered or
  swapped blob is reported as an error.
- **Locked documents.** A locked document has its own pqbox-max key, wrapped
  with the document passphrase (Argon2id) and kept in the index. Its current
  bytes and all its versions are encrypted to that identity only, so the
  library key, the recovery key and the passkey cannot read it. While it is
  open the key stays in memory; it is dropped when you lock the library or
  reload the page. Backups keep locked documents encrypted, and they come back
  locked after a restore.
- **Recovery key.** The recovery key file is the library's pqbox secret key
  in plain text (standard base64, starting with `UFFCAgIC`), which the
  `pqbox` command-line tool reads as it is. Whoever holds it can read every document (except locked ones)
  without the passphrase; backups open with their own passphrase, not with
  it. Keep it offline. Without the
  passphrase and the recovery key, the only way out is to delete everything
  from the lock screen.
- **Passkey.** A passkey unlock wraps the library key with a key derived
  (HKDF-SHA-256) from the output of the WebAuthn PRF extension. The wrapped key
  is stored in OPFS; the PRF output is never stored.
- **Encrypted exports.** A `.pqb` export is encrypted with a passphrase you
  choose for that file; a protected Office export uses Office Agile
  encryption. Both are independent of the library.
- **PDF exports** are not encrypted, like the plain Word, Excel or PowerPoint file. They are
  made in the page by the seal-pdf wasm; the document is not sent anywhere
  to be converted.
- **Share links.** The decryption key travels in the link's `#fragment`,
  which browsers never send to the server. Anyone with the full link can open
  the document. With "separate key", the link carries no key and you send the
  key another way.
- **No network after load.** `index.html` fetches its own code and assets from
  its origin and nothing else (the PDF converter too, on the first PDF
  export). A Content Security Policy restricts scripts, connections and
  frames to the same origin.
- **Your own storage is the first exception**, once you have set it up. The page
  itself still connects to nothing else: a frame, `localkeep.html`, does it for
  it under a policy of its own; it has the access to your storage, and gets the
  documents already sealed. The storage, and whoever can read it, sees how many
  files there are, their sizes and when they change, never a name or a content. Removing the protection of the library
  disconnects it first, since the key of its settings would then be in the
  clear.
- **Live sessions are the other.** Only `live.html` opens these network
  connections, and only while you are in a session. Peers find each other
  through [Trystero](https://github.com/dmotz/trystero) over third-party
  Nostr relays, and connect with WebRTC using public STUN servers. Document
  data goes directly between peers, encrypted. The relays see that a session
  exists and who joins it; peers see each other's IP address. There is no
  TURN relay, so about 1 connection in 10 fails when both sides are behind a
  symmetric NAT.
- **Locking** a protected library drops the keys and reloads the page, which
  clears the editor's memory.

### Limits

- Anyone who controls the origin or the build (a compromised GitHub account,
  repository or Pages deployment) can ship code that reads your passphrase or
  documents. Verify the deployment (below) if that matters to you.
- While a document is open, its key and its contents are in the browser's
  memory in plaintext. Malware on your machine or a malicious browser
  extension can read them.
- OPFS belongs to the origin, not the path. A script running on any page of
  that origin can read the library's files: for an unprotected library that
  includes `identity.key`, so it can open your documents. The live site has
  its origin to itself, but it was served from `maxgfr.github.io` before,
  which the account's other GitHub Pages projects share: a library made there
  stays there, readable by a bug or a compromised dependency of any of them.
  [move.html](https://sealoffice.maxgfr.fr/move.html) copies it to the new
  address and leaves the old copy where it is. Protect the library if that
  matters to you, and give a self-hosted copy an origin of its own.
- Clearing site data deletes the library. Make backups or set up a storage of
  your own, and keep the recovery key and the setup code. Clearing data for the
  old address, `maxgfr.github.io`, clears every project's data at once.
- A passkey only works at the address it was made for. A library copied from
  the old address opens with its passphrase or its recovery key; then remove
  the passkey in Settings and add a new one.
- A weak passphrase can be brute-forced from a copy of the library or of a
  locked document. Argon2id slows this down; it does not prevent it. A
  quantum computer does not help against the passphrase or the sealed boxes,
  but it does not make a weak passphrase stronger either.

## Verifying a deployment

Each deployment publishes `build-info.json` (source commit, upstream editor
commit, file list, wasm hashes) and `SHA256SUMS`.

Rebuild from the same commit and compare:

```sh
curl -sO https://sealoffice.maxgfr.fr/SHA256SUMS
scripts/build.sh --release
diff SHA256SUMS dist/SHA256SUMS
```

Builds are not guaranteed to be bit-for-bit reproducible across toolchain
versions. The CI build attests its wasm and JavaScript files; check a
downloaded file against that attestation with the GitHub CLI:

```sh
curl -sO https://sealoffice.maxgfr.fr/pkg/seal/seal_crypto_bg.wasm
gh attestation verify seal_crypto_bg.wasm --repo maxgfr/sealoffice
```

## Decrypting files without sealoffice

A file encrypted to the library key (a file linked on disk, or a document blob
copied out of OPFS) is a raw pqbox sealed box. Open it with the
[pqbox command-line tool](https://github.com/maxgfr/pqbox) (`cargo install
pqbox-cli`) and the recovery key file:

```sh
pqbox open --key sealoffice-recovery-key.txt -i report.docx.pqb > report.docx
```

A file linked to a locked document is sealed to that document's own key, which
only sealoffice can unwrap with the document passphrase.

A `.pqb` export, a library backup and the file of a large share link are
passphrase files (see [Cryptography](#cryptography)). There is no command for
them in the pqbox CLI; with pqbox's Python package (1.1 or later):

```python
import pqbox  # pip install "pqbox>=1.1"

data = open("report.docx.pqb", "rb").read()
header, box = data[:38], data[38:]
assert header[:22] == b"sealoffice/passphrase\x02"  # format version 2
key = pqbox.password_derive_key("your passphrase", header[22:38], m_cost=65536, t_cost=3, p_cost=1)
open("report.docx", "wb").write(pqbox.decrypt(key, box, aad=header))
```

A backup decrypted this way is a tar archive (`tar x`). Locked documents stay
encrypted inside it; only sealoffice, with the document passphrase, opens them
after a restore.

A password-protected Office export opens in Microsoft Office, LibreOffice or
any tool that supports Office Agile encryption.

## Building from source

Requirements: Rust stable with the `wasm32-unknown-unknown` target,
`wasm-bindgen-cli` 0.2.128 (must match the editor's `Cargo.lock`), bun,
python3, unzip; optionally binaryen's `wasm-opt`.

```sh
git clone --recurse-submodules https://github.com/maxgfr/sealoffice
cd sealoffice
cargo install --locked wasm-bindgen-cli --version 0.2.128
scripts/build.sh --release      # output in dist/
python3 -m http.server -d dist 8080
```

`scripts/build.sh` applies `patches/*.patch` to `vendor/ibis-office` (once),
builds the editor, seal-crypto (pqbox and Office encryption) and seal-pdf wasm modules, bundles the page and
writes `dist/build-info.json` and `dist/SHA256SUMS`. `--crypto-only` builds only the
seal-crypto module into `web/src/pkg/seal/` for the unit tests.

Tests:

```sh
cargo test -p seal-crypto -p seal-pdf
scripts/build.sh --crypto-only && (cd web && bun test)
```

In Chrome, against a built `dist/`: `bun run test:e2e`, `test:e2e:sync`,
`test:e2e:sw`, `test:e2e:word` and `test:e2e:live`, from `web/`.

## Credits and license

The document editor is [ibisOffice](https://github.com/ibisjp/ibis-office)
by ibis inc., included as a submodule and modified by the patches in
`patches/`. sealoffice is not affiliated with or endorsed by ibis inc.;
"ibisOffice" is their trademark.

sealoffice is licensed under the GNU Affero General Public License v3.0 only
(`LICENSE`). As required by the additional term under AGPL-3.0 section 7(b)
in ibisOffice's `NOTICE`, the user interface displays "Powered by ibisOffice"
with a link to the upstream repository; derivatives of sealoffice must keep
it. See `NOTICE` and `vendor/ibis-office/www/license.md` for third-party
licenses; PDF export uses office2pdf and Typst (Apache-2.0).
