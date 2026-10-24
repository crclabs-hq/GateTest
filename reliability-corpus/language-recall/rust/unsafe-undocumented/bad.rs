pub fn first_byte(bytes: &[u8]) -> u8 {
    // gatetest-expect: unsafe-block
    unsafe { *bytes.get_unchecked(0) }
}
