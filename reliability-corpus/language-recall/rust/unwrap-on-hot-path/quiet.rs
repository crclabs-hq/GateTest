use std::sync::{Mutex, RwLock};

pub fn bump(counter: &Mutex<u64>) {
    let mut n = counter.lock().unwrap();
    *n += 1;
}

pub fn read_config(cfg: &RwLock<String>) -> String {
    cfg.read().unwrap().clone()
}

pub fn port(raw: &str) -> u16 {
    raw.parse().unwrap_or(8080)
}

pub fn first<'a>(items: &'a [&'a str]) -> Option<&'a str> {
    items.first().copied()
}
