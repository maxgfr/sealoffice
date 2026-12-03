// SPDX-License-Identifier: AGPL-3.0-only
//! Cryptography for the sealoffice vault, exported to JavaScript. Everything
//! goes through [pqbox](https://github.com/maxgfr/pqbox) and its default suite
//! `pqbox-max` (ML-KEM-1024 + ECDH P-384 hybrid KEM; sealed boxes with
//! HKDF-SHA-256 and XChaCha20-Poly1305), except Office Agile encryption, whose
//! algorithms the Office file format imposes.
//!
//! Formats:
//! - a key ([`Identity`]) is a pqbox-max KEM secret key; its text form is the
//!   standard base64 of the serialized key, which `pqbox open --key` reads;
//! - data encrypted to a key is a raw pqbox sealed box (`PQB`, version 2, type 0x21);
//! - a passphrase file is `sealoffice/pw/v1` ‖ Argon2id m_cost, t_cost,
//!   p_cost (u32, big-endian) ‖ 16-byte salt ‖ a pqbox AEAD object
//!   (XChaCha20-Poly1305) under the Argon2id output, with everything before it
//!   as associated data.
//!
//! Secrets stay inside this module: keys are opaque [`Identity`] handles and
//! every copy of a key or passphrase held here is zeroized.

use argon2::{Argon2, Version};
use base64ct::{Base64, Encoding};
use getrandom::SysRng;
use pqbox::aead::{self, Algorithm};
use pqbox::format::{self, Kind};
use pqbox::{hash, kdf, kem, password, Suite};
use rand_core::UnwrapErr;
use wasm_bindgen::prelude::*;
use zeroize::Zeroizing;

/// The start of a passphrase file.
const PASSPHRASE_MAGIC: &[u8; 16] = b"sealoffice/pw/v1";
/// Magic, three Argon2id costs and the salt.
const PASSPHRASE_HEADER_LEN: usize = PASSPHRASE_MAGIC.len() + 12 + password::SALT_LEN;
/// HKDF info and AEAD associated data of a key wrapped by a passkey's PRF output.
const PRF_CONTEXT: &[u8] = b"sealoffice/v1/passkey-wrap";
/// WebAuthn PRF outputs are 32 bytes.
const PRF_LEN: usize = 32;

/// An error with a short English message; thrown to JavaScript as `Error`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Error(String);

impl Error {
    fn new(message: impl Into<String>) -> Self {
        Error(message.into())
    }

    pub fn message(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl From<Error> for JsValue {
    fn from(e: Error) -> Self {
        JsError::new(&e.0).into()
    }
}

type Result<T> = std::result::Result<T, Error>;

/// The operating system's CSPRNG (`crypto.getRandomValues` in a browser).
fn rng() -> UnwrapErr<SysRng> {
    UnwrapErr(SysRng)
}

/// A vault or document key: a pqbox-max KEM secret key whose secret never leaves wasm.
#[wasm_bindgen]
pub struct Identity {
    inner: kem::SecretKey,
}

#[wasm_bindgen]
impl Identity {
    /// A fresh random key.
    pub fn generate() -> Result<Identity> {
        kem::SecretKey::generate(Suite::Max, &mut rng())
            .map(|inner| Identity { inner })
            .map_err(|_| Error::new("key generation failed"))
    }

    /// Opens a key wrapped by [`Identity::wrap`]; fails on a wrong passphrase.
    pub fn unlock(wrapped: &[u8], passphrase: &str) -> Result<Identity> {
        let bytes = decrypt_passphrase_inner(wrapped, passphrase)?;
        Identity::from_bytes(&bytes)
    }

    /// Opens a key wrapped by [`Identity::wrap_with_prf`] with the same PRF output.
    pub fn unlock_with_prf(wrapped: &[u8], prf: &[u8]) -> Result<Identity> {
        let key = prf_key(prf)?;
        let bytes = aead_open(&key, wrapped, PRF_CONTEXT).map_err(|e| match e {
            pqbox::Error::Decrypt => Error::new("this passkey does not open this library"),
            _ => Error::new("the passkey-wrapped key is damaged"),
        })?;
        Identity::from_bytes(&bytes)
    }

    /// Parses the text form of a key (base64, as [`Identity::secret_key`] writes it).
    pub fn from_secret_key(key: &str) -> Result<Identity> {
        let bytes = Base64::decode_vec(key.trim_ascii())
            .map(Zeroizing::new)
            .map_err(|_| Error::new("not a sealoffice secret key"))?;
        Identity::from_bytes(&bytes).map_err(|_| Error::new("not a sealoffice secret key"))
    }

    /// The public key, base64: files sealed to it open with this key only.
    pub fn recipient(&self) -> String {
        Base64::encode_string(&self.inner.public_key().to_bytes())
    }

    /// The secret key as text (standard base64 of the serialized pqbox key), for a
    /// key stored in the clear or shown as a recovery key.
    pub fn secret_key(&self) -> String {
        let bytes = self.inner.to_bytes();
        Base64::encode_string(&bytes)
    }

    /// The secret key encrypted with `passphrase` (Argon2id, then pqbox AEAD).
    pub fn wrap(&self, passphrase: &str) -> Result<Vec<u8>> {
        encrypt_passphrase(&self.inner.to_bytes(), passphrase)
    }

    /// The secret key encrypted under a key derived (HKDF-SHA-256) from a passkey's PRF output.
    pub fn wrap_with_prf(&self, prf: &[u8]) -> Result<Vec<u8>> {
        let key = prf_key(prf)?;
        aead::encrypt(Algorithm::XChaCha20Poly1305, &key[..], &self.inner.to_bytes(), PRF_CONTEXT, &mut rng())
            .map_err(|_| Error::new("encryption failed"))
    }

    /// Seals `plain` to this key's own public key.
    pub fn encrypt(&self, plain: &[u8]) -> Result<Vec<u8>> {
        pqbox::seal(self.inner.public_key(), plain, &mut rng()).map_err(|_| Error::new("encryption failed"))
    }

    /// Opens a box sealed to this key; fails on another key's box or a tampered one.
    pub fn decrypt(&self, ct: &[u8]) -> Result<Vec<u8>> {
        if !is_sealed_box(ct) {
            return Err(Error::new("not a sealoffice encrypted file"));
        }
        match pqbox::open(&self.inner, ct) {
            Ok(plain) => Ok(plain.to_vec()),
            Err(pqbox::Error::Decrypt) => Err(Error::new("this file is not encrypted to this key, or it was altered")),
            Err(_) => Err(Error::new("damaged encrypted file")),
        }
    }
}

impl Identity {
    fn from_bytes(bytes: &[u8]) -> Result<Identity> {
        kem::SecretKey::from_bytes(bytes)
            .map(|inner| Identity { inner })
            .map_err(|_| Error::new("not a sealoffice key"))
    }
}

/// Seals `plain` to a public key in the base64 form of [`Identity::recipient`].
#[wasm_bindgen]
pub fn encrypt_to(recipient: &str, plain: &[u8]) -> Result<Vec<u8>> {
    let bytes = Base64::decode_vec(recipient.trim_ascii()).map_err(|_| Error::new("not a sealoffice public key"))?;
    let public = kem::PublicKey::from_bytes(&bytes).map_err(|_| Error::new("not a sealoffice public key"))?;
    pqbox::seal(&public, plain, &mut rng()).map_err(|_| Error::new("encryption failed"))
}

/// Encrypts `plain` with a passphrase: Argon2id (pqbox's default costs) derives
/// the key of a pqbox XChaCha20-Poly1305 ciphertext.
#[wasm_bindgen]
pub fn encrypt_passphrase(plain: &[u8], passphrase: &str) -> Result<Vec<u8>> {
    if passphrase.is_empty() {
        return Err(Error::new("empty passphrase"));
    }
    let params = password::Params::default();
    let mut salt = [0u8; password::SALT_LEN];
    getrandom::fill(&mut salt).map_err(|_| Error::new("no secure random source"))?;
    let header = passphrase_header(params, &salt);
    let key = derive_passphrase_key(passphrase, &salt, params)?;
    let ct = aead::encrypt(Algorithm::XChaCha20Poly1305, &key[..], plain, &header, &mut rng())
        .map_err(|_| Error::new("encryption failed"))?;
    Ok([&header[..], &ct].concat())
}

#[wasm_bindgen]
pub fn decrypt_passphrase(ct: &[u8], passphrase: &str) -> Result<Vec<u8>> {
    decrypt_passphrase_inner(ct, passphrase).map(|plain| plain.to_vec())
}

/// A fresh random 256-bit key (pqbox, from the OS CSPRNG), for live sessions.
#[wasm_bindgen]
pub fn generate_key() -> Vec<u8> {
    aead::generate_key(&mut rng()).to_vec()
}

/// Encrypts `plain` under a 256-bit `key` (pqbox AEAD, XChaCha20-Poly1305, random nonce);
/// `aad` is authenticated, not encrypted.
#[wasm_bindgen]
pub fn encrypt_with_key(key: &[u8], plain: &[u8], aad: &[u8]) -> Result<Vec<u8>> {
    aead::encrypt(Algorithm::XChaCha20Poly1305, key, plain, aad, &mut rng()).map_err(|e| match e {
        pqbox::Error::InvalidLength(_) => Error::new("the key must be 32 bytes"),
        _ => Error::new("encryption failed"),
    })
}

/// Decrypts the output of [`encrypt_with_key`]; fails when it was altered, or made with
/// another key or `aad`.
#[wasm_bindgen]
pub fn decrypt_with_key(key: &[u8], ct: &[u8], aad: &[u8]) -> Result<Vec<u8>> {
    if key.len() != aead::KEY_LEN {
        return Err(Error::new("the key must be 32 bytes"));
    }
    aead_open(key, ct, aad)
        .map(|plain| plain.to_vec())
        .map_err(|_| Error::new("altered, or encrypted with another key"))
}

/// Whether `bytes` is a pqbox sealed box (data encrypted to a key).
#[wasm_bindgen]
pub fn is_sealed_box(bytes: &[u8]) -> bool {
    matches!(format::parse(bytes), Ok((header, _)) if header.kind == Kind::SealedBox)
}

/// Whether `bytes` is a sealoffice passphrase file.
#[wasm_bindgen]
pub fn is_passphrase_file(bytes: &[u8]) -> bool {
    bytes.starts_with(PASSPHRASE_MAGIC)
}

#[wasm_bindgen]
pub fn office_is_encrypted(bytes: &[u8]) -> bool {
    ibis_ooxml::encryption::is_encrypted(bytes)
}

#[wasm_bindgen]
pub fn office_decrypt(bytes: &[u8], password: &str) -> Result<Vec<u8>> {
    use ibis_ooxml::encryption::DecryptError;
    ibis_ooxml::encryption::decrypt(bytes, password).map_err(|e| match e {
        DecryptError::WrongPassword => Error::new("wrong password"),
        DecryptError::Unsupported(_) => Error::new("unsupported Office encryption"),
        DecryptError::Damaged(_) => Error::new("damaged encrypted Office file"),
    })
}

/// Protects an Office package with a password (Agile encryption, as the Office format requires).
#[wasm_bindgen]
pub fn office_protect(package: &[u8], password: &str) -> Result<Vec<u8>> {
    if password.is_empty() {
        return Err(Error::new("empty password"));
    }
    let mut failed = false;
    let mut random = |buf: &mut [u8]| failed |= getrandom::fill(buf).is_err();
    let out = ibis_ooxml::encryption::encrypt(package, password, &mut random);
    if failed {
        return Err(Error::new("no secure random source"));
    }
    Ok(out)
}

/// SHA-256 (pqbox), lowercase hex.
#[wasm_bindgen]
pub fn sha256_hex(bytes: &[u8]) -> String {
    hash::sha256(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

fn passphrase_header(params: password::Params, salt: &[u8; password::SALT_LEN]) -> [u8; PASSPHRASE_HEADER_LEN] {
    let mut header = [0u8; PASSPHRASE_HEADER_LEN];
    let (magic, rest) = header.split_at_mut(PASSPHRASE_MAGIC.len());
    magic.copy_from_slice(PASSPHRASE_MAGIC);
    let (costs, salt_out) = rest.split_at_mut(12);
    costs[0..4].copy_from_slice(&params.m_cost.to_be_bytes());
    costs[4..8].copy_from_slice(&params.t_cost.to_be_bytes());
    costs[8..12].copy_from_slice(&params.p_cost.to_be_bytes());
    salt_out.copy_from_slice(salt);
    header
}

/// The Argon2id output for `passphrase`, refusing costs above pqbox's verification limits
/// (a file's costs come from whoever wrote it).
fn derive_passphrase_key(passphrase: &str, salt: &[u8], params: password::Params) -> Result<Zeroizing<[u8; aead::KEY_LEN]>> {
    let limits = password::Limits::DEFAULT;
    if params.m_cost > limits.max_m_cost || params.t_cost > limits.max_t_cost || params.p_cost > limits.max_p_cost {
        return Err(Error::new("passphrase work factor too high"));
    }
    let argon_params = argon2::Params::new(params.m_cost, params.t_cost, params.p_cost, Some(aead::KEY_LEN))
        .map_err(|_| Error::new("damaged encrypted file"))?;
    let mut key = Zeroizing::new([0u8; aead::KEY_LEN]);
    Argon2::new(argon2::Algorithm::Argon2id, Version::V0x13, argon_params)
        .hash_password_into(passphrase.as_bytes(), salt, &mut key[..])
        .map_err(|_| Error::new("damaged encrypted file"))?;
    Ok(key)
}

fn decrypt_passphrase_inner(ct: &[u8], passphrase: &str) -> Result<Zeroizing<Vec<u8>>> {
    if !is_passphrase_file(ct) {
        return Err(Error::new("not a sealoffice passphrase file"));
    }
    let Some((header, body)) = ct.split_first_chunk::<PASSPHRASE_HEADER_LEN>() else {
        return Err(Error::new("damaged encrypted file"));
    };
    let cost = |at: usize| u32::from_be_bytes([header[at], header[at + 1], header[at + 2], header[at + 3]]);
    let base = PASSPHRASE_MAGIC.len();
    let params = password::Params { m_cost: cost(base), t_cost: cost(base + 4), p_cost: cost(base + 8) };
    let salt = &header[base + 12..];
    let key = derive_passphrase_key(passphrase, salt, params)?;
    aead_open(&key[..], body, header).map_err(|e| match e {
        pqbox::Error::Decrypt => Error::new("wrong passphrase"),
        _ => Error::new("damaged encrypted file"),
    })
}

/// pqbox AEAD decryption, XChaCha20-Poly1305 only.
fn aead_open(key: &[u8], ct: &[u8], aad: &[u8]) -> pqbox::Result<Zeroizing<Vec<u8>>> {
    let (header, _) = format::expect(ct, Kind::AeadCiphertext)?;
    if header.suite != Algorithm::XChaCha20Poly1305 as u8 {
        return Err(pqbox::Error::InvalidParams("not XChaCha20-Poly1305"));
    }
    aead::decrypt(key, ct, aad)
}

fn prf_key(prf: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
    if prf.len() != PRF_LEN {
        return Err(Error::new("the passkey returned an unexpected PRF output"));
    }
    kdf::hkdf_sha256(prf, b"", PRF_CONTEXT, aead::KEY_LEN).map_err(|_| Error::new("key derivation failed"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tiny_zip() -> Vec<u8> {
        use ibis_ooxml::zip::{EntryMeta, Writer};
        let mut w = Writer::new();
        w.add("[Content_Types].xml", EntryMeta::default(), b"<Types/>").unwrap();
        w.add("word/document.xml", EntryMeta::default(), b"<w:document>hello</w:document>").unwrap();
        w.finish().unwrap()
    }

    /// Every single-bit flip of `ct`, one per byte (sampled for long inputs), must fail `open`.
    fn assert_every_flip_fails(ct: &[u8], open: impl Fn(&[u8]) -> bool) {
        let step = (ct.len() / 64).max(1);
        for i in (0..ct.len()).step_by(step).chain([ct.len() - 1]) {
            let mut bad = ct.to_vec();
            bad[i] ^= 0x01;
            assert!(!open(&bad), "a flip at byte {i} of {} went unnoticed", ct.len());
        }
    }

    #[test]
    fn sealed_box_round_trip() {
        let id = Identity::generate().unwrap();
        let ct = encrypt_to(&id.recipient(), b"secret text").unwrap();
        assert!(ct.starts_with(b"PQB\x02\x21\x02"), "a pqbox-max sealed box");
        assert!(is_sealed_box(&ct));
        assert!(!is_passphrase_file(&ct));
        assert_eq!(id.decrypt(&ct).unwrap(), b"secret text");
        assert_eq!(id.decrypt(&id.encrypt(b"again").unwrap()).unwrap(), b"again");
        assert_eq!(id.decrypt(&id.encrypt(b"").unwrap()).unwrap(), b"");
    }

    #[test]
    fn sealed_box_wrong_key() {
        let id = Identity::generate().unwrap();
        let other = Identity::generate().unwrap();
        let ct = id.encrypt(b"for id only").unwrap();
        assert_eq!(
            other.decrypt(&ct).unwrap_err().message(),
            "this file is not encrypted to this key, or it was altered"
        );
    }

    #[test]
    fn sealed_box_tamper_is_detected() {
        let id = Identity::generate().unwrap();
        let ct = id.encrypt(&[7u8; 1000]).unwrap();
        assert_every_flip_fails(&ct, |bad| id.decrypt(bad).is_ok());
        assert!(id.decrypt(&ct[..ct.len() - 1]).is_err());
        assert_eq!(id.decrypt(b"PK\x03\x04").unwrap_err().message(), "not a sealoffice encrypted file");
    }

    #[test]
    fn recipient_parsing() {
        assert_eq!(encrypt_to("not base64!", b"x").unwrap_err().message(), "not a sealoffice public key");
        let id = Identity::generate().unwrap();
        // A secret key is not a public key.
        assert!(encrypt_to(&id.secret_key(), b"x").is_err());
    }

    #[test]
    fn secret_key_text_form() {
        let id = Identity::generate().unwrap();
        let key = id.secret_key();
        // Standard base64 of `PQB` ‖ version 2 ‖ KEM secret key ‖ pqbox-max: what `pqbox open --key` reads.
        assert!(key.starts_with("UFFCAgIC"), "{key}");
        let ct = id.encrypt(b"kept").unwrap();
        let back = Identity::from_secret_key(&format!("  {key}\n")).unwrap();
        assert_eq!(back.recipient(), id.recipient());
        assert_eq!(back.decrypt(&ct).unwrap(), b"kept");
        assert!(Identity::from_secret_key("UFFCAgIC").is_err());
        assert!(Identity::from_secret_key(&id.recipient()).is_err());
        assert_eq!(Identity::from_secret_key("nope").err().unwrap().message(), "not a sealoffice secret key");
    }

    #[test]
    fn wrap_unlock_round_trip() {
        let id = Identity::generate().unwrap();
        let wrapped = id.wrap("correct horse").unwrap();
        assert!(is_passphrase_file(&wrapped));
        let back = Identity::unlock(&wrapped, "correct horse").unwrap();
        assert_eq!(back.recipient(), id.recipient());
        let err = Identity::unlock(&wrapped, "wrong horse").err().unwrap();
        assert_eq!(err.message(), "wrong passphrase");
    }

    #[test]
    fn prf_wrap_round_trip() {
        let id = Identity::generate().unwrap();
        let prf = [9u8; 32];
        let wrapped = id.wrap_with_prf(&prf).unwrap();
        assert_eq!(Identity::unlock_with_prf(&wrapped, &prf).unwrap().recipient(), id.recipient());
        assert_eq!(
            Identity::unlock_with_prf(&wrapped, &[8u8; 32]).err().unwrap().message(),
            "this passkey does not open this library"
        );
        assert!(Identity::unlock_with_prf(&wrapped, &[9u8; 16]).is_err());
        assert!(id.wrap_with_prf(&[1u8; 31]).is_err());
        assert_every_flip_fails(&wrapped, |bad| Identity::unlock_with_prf(bad, &prf).is_ok());
    }

    #[test]
    fn passphrase_round_trip() {
        let ct = encrypt_passphrase(b"plain bytes", "pw").unwrap();
        assert!(ct.starts_with(PASSPHRASE_MAGIC));
        assert!(!is_sealed_box(&ct));
        // pqbox's default Argon2id costs: 64 MiB, 3 passes, 1 lane.
        assert_eq!(&ct[16..28], &[0, 1, 0, 0, 0, 0, 0, 3, 0, 0, 0, 1]);
        assert_eq!(decrypt_passphrase(&ct, "pw").unwrap(), b"plain bytes");
        assert_eq!(decrypt_passphrase(&ct, "nope").unwrap_err().message(), "wrong passphrase");
        assert_eq!(encrypt_passphrase(b"x", "").unwrap_err().message(), "empty passphrase");
        // A fresh salt and nonce each time.
        assert_ne!(encrypt_passphrase(b"plain bytes", "pw").unwrap(), ct);
    }

    #[test]
    fn passphrase_tamper_is_detected() {
        let ct = encrypt_passphrase(&[3u8; 300], "pw").unwrap();
        // Header (costs, salt) and ciphertext: every field is authenticated or feeds the key.
        for i in [16, 19, 20, 27, 28, 43, 44, 50, 60, 80, ct.len() - 1] {
            let mut bad = ct.clone();
            bad[i] ^= 0x01;
            assert!(decrypt_passphrase(&bad, "pw").is_err(), "a flip at byte {i} went unnoticed");
        }
        assert!(decrypt_passphrase(&ct[..ct.len() - 1], "pw").is_err());
        assert!(decrypt_passphrase(&ct[..40], "pw").is_err());
        assert_eq!(decrypt_passphrase(b"PK\x03\x04", "pw").unwrap_err().message(), "not a sealoffice passphrase file");
    }

    #[test]
    fn passphrase_costs_above_the_limits_are_refused() {
        let ct = encrypt_passphrase(b"x", "pw").unwrap();
        for (at, value) in [(16, password::MAX_M_COST + 1), (20, password::MAX_T_COST + 1), (24, password::MAX_P_COST + 1), (16, u32::MAX)] {
            let mut bad = ct.clone();
            bad[at..at + 4].copy_from_slice(&value.to_be_bytes());
            let start = std::time::Instant::now();
            assert_eq!(decrypt_passphrase(&bad, "pw").unwrap_err().message(), "passphrase work factor too high");
            assert!(start.elapsed() < std::time::Duration::from_millis(50));
        }
    }

    #[test]
    fn key_aead_round_trip() {
        let key = generate_key();
        assert_eq!(key.len(), 32);
        assert_ne!(generate_key(), key);
        let ct = encrypt_with_key(&key, b"live message", b"ctx").unwrap();
        assert!(ct.starts_with(b"PQB\x02\x31\x01"), "a pqbox XChaCha20-Poly1305 ciphertext");
        assert_eq!(decrypt_with_key(&key, &ct, b"ctx").unwrap(), b"live message");
        assert!(decrypt_with_key(&key, &ct, b"other").is_err());
        assert!(decrypt_with_key(&generate_key(), &ct, b"ctx").is_err());
        assert!(decrypt_with_key(&key[..31], &ct, b"ctx").is_err());
        assert!(encrypt_with_key(&key[..31], b"x", b"").is_err());
        assert_every_flip_fails(&ct, |bad| decrypt_with_key(&key, bad, b"ctx").is_ok());
        // An AES-256-GCM object under the same key is refused.
        let gcm = aead::encrypt(Algorithm::Aes256Gcm, &key, b"x", b"ctx", &mut rng()).unwrap();
        assert!(decrypt_with_key(&key, &gcm, b"ctx").is_err());
    }

    #[test]
    fn office_round_trip() {
        let zip = tiny_zip();
        assert!(!office_is_encrypted(&zip));
        let protected = office_protect(&zip, "office pw").unwrap();
        assert!(office_is_encrypted(&protected));
        assert_eq!(office_decrypt(&protected, "office pw").unwrap(), zip);
        assert_eq!(office_decrypt(&protected, "other").unwrap_err().message(), "wrong password");
    }

    #[test]
    fn sha256() {
        assert_eq!(sha256_hex(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }
}
