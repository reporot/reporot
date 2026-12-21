pub fn parse_header<'a>(raw: &'a str) -> &'a str {
    let sep = ':';
    raw.split(sep).next().unwrap_or("")
}

pub(crate) fn internal_helper(a: i32) -> i32 {
    a + 1
}
