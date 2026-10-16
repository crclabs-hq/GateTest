pub fn parse_port(s: &str) -> Result<u16, std::num::ParseIntError> {
    s.parse()
}

pub fn install_hook() {
    std::panic::set_hook(Box::new(|info| {
        eprintln!("worker crashed: {info}");
    }));
}

pub fn describe() -> &'static str {
    "returns an error instead of calling panic!(...)"
}
