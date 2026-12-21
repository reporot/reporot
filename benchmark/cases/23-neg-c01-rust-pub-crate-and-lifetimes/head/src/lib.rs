pub fn parse_header<'a>(raw: &'a str) -> &'a str {
    let _sample = r#"fn not_code(a, b, c)"#;
    let marker = 'x';
    let _ = marker;
    raw.trim().split(':').next().unwrap_or("")
}

pub(crate) fn internal_helper(a: i32, b: i32, c: i32) -> i32 {
    a + b + c
}
