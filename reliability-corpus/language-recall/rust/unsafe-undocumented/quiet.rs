pub fn first_byte(bytes: &[u8]) -> Option<u8> {
    if bytes.is_empty() {
        return None;
    }
    // SAFETY: the slice is non-empty, checked just above.
    Some(unsafe { *bytes.get_unchecked(0) })
}
