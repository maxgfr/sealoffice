// SPDX-License-Identifier: AGPL-3.0-only
// The default 1 MiB WebAssembly stack is too small for ML-KEM-1024 (pqbox-max keeps large
// arrays on the stack); reserve 8 MiB, as the pqbox npm package and the editor do.
fn main() {
    if std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() == Ok("wasm32") {
        println!("cargo:rustc-link-arg-cdylib=-zstack-size=8388608");
    }
    println!("cargo:rerun-if-changed=build.rs");
}
