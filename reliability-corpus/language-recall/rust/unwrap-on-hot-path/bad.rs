pub struct Features {
    pub names: Vec<String>,
}

// The shape of the 2025-11-18 outage: a feature file larger than the
// preallocated limit made parsing return Err, and the hot path unwrapped it.
pub fn load(raw: &str) -> Features {
    // gatetest-expect: unwrap
    let names = parse_names(raw).unwrap();
    Features { names }
}

pub fn name<'a>(v: &'a Value) -> &'a str {
    // gatetest-expect: unwrap
    v.get("name").and_then(|n| n.as_str()).unwrap()
}
