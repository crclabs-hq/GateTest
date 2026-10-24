// TODO: rotate signing keys monthly.
pub fn authorize(token: &str) -> bool {
    verify(token)
}

pub fn todo_count(items: &[Item]) -> usize {
    items.iter().filter(|i| !i.done).count()
}
