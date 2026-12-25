fn main() {
    println!("cargo:rerun-if-changed=assets/icon.ico");
    println!("cargo:rerun-if-changed=windows/app.manifest");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        winresource::WindowsResource::new()
            .set_icon("assets/icon.ico")
            .set_manifest_file("windows/app.manifest")
            .set("ProductName", "Deonix Desk")
            .set("FileDescription", "Deonix Desk")
            .set("CompanyName", "DeoniX")
            .set("LegalCopyright", "© DeoniX")
            .set("InternalName", "DeonixDesk")
            .set("OriginalFilename", "DeonixDesk.exe")
            .compile()
            .expect("Не удалось встроить значок приложения");
    }
}
