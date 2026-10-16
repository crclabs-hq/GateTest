pub fn parse_port(s: &str) -> u16 {
    match s.parse() {
        Ok(p) => p,
        // gatetest-expect: panic-macro
        Err(e) => panic!("bad port {s}: {e}"),
    }
}
