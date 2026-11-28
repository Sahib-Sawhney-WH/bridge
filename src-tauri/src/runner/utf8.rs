/// Turns a byte stream into strings without breaking multi-byte UTF-8 characters at chunk edges.
#[derive(Default)]
pub struct Utf8Carry {
    pending: Vec<u8>,
}

impl Utf8Carry {
    pub fn push(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let mut out = String::new();
        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(s) => {
                    out.push_str(s);
                    self.pending.clear();
                    return out;
                }
                Err(e) => {
                    let valid = e.valid_up_to();
                    if valid > 0 {
                        if let Ok(s) = std::str::from_utf8(&self.pending[..valid]) {
                            out.push_str(s);
                        }
                    }
                    match e.error_len() {
                        Some(bad_len) => {
                            out.push('\u{fffd}');
                            self.pending.drain(..valid + bad_len);
                        }
                        None => {
                            // Incomplete character at the end: keep only the trailing bytes.
                            self.pending.drain(..valid);
                            return out;
                        }
                    }
                }
            }
        }
    }

    /// Flushes any trailing incomplete UTF-8 sequence on EOF as replacement characters.
    pub fn flush(&mut self) -> String {
        if self.pending.is_empty() {
            return String::new();
        }
        let out = String::from_utf8_lossy(&self.pending).into_owned();
        self.pending.clear();
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn joins_split_characters() {
        let bytes = "✓ ok".as_bytes();
        let mut c = Utf8Carry::default();
        assert_eq!(c.push(&bytes[..1]), "");
        assert_eq!(c.push(&bytes[1..]), "✓ ok");
    }

    #[test]
    fn invalid_bytes_become_replacement() {
        let mut c = Utf8Carry::default();
        assert_eq!(c.push(&[0xff, b'a']), "\u{fffd}a");
    }

    #[test]
    fn invalid_byte_does_not_corrupt_following_split_utf8_and_flush_emits_tail() {
        let mut c = Utf8Carry::default();
        // 0xff (invalid), 'a', then first 2 bytes of '✓' (0xe2 0x9c 0x93)
        assert_eq!(c.push(&[0xff, b'a', 0xe2, 0x9c]), "\u{fffd}a");
        assert_eq!(c.push(&[0x93]), "✓");
        assert_eq!(c.push(&[0xe2]), "");
        assert_eq!(c.flush(), "\u{fffd}");
        assert_eq!(c.flush(), "");
    }
}
