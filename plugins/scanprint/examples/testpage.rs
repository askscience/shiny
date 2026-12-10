fn main() {
    let out = std::env::args().nth(1).unwrap_or_else(|| "/tmp/testpage.pdf".into());
    std::fs::write(&out, shiny_scanprint_plugin::testpage::pdf("LiteAura Test", "10 Dec 2026, 12:40")).unwrap();
}
