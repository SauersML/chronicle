//! convert patches TIMES COUNT FROM TO | whole FROM TO | check FROM TO

use chronicle::convert::{check_converted, convert, Form, Limits};
use std::time::Instant;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let began = Instant::now();
    let done = match args[..] {
        ["patches", times, patches, from, to] => {
            let limits = Limits { times: times.parse().unwrap(), patches: patches.parse().unwrap() };
            format!("{:?}", convert(from.as_ref(), to.as_ref(), Form::Patches(limits)).unwrap())
        }
        ["whole", from, to] => format!("{:?}", convert(from.as_ref(), to.as_ref(), Form::Whole).unwrap()),
        ["check", from, to] => format!("{} records are the same", check_converted(from.as_ref(), to.as_ref()).unwrap()),
        _ => panic!("convert patches TIMES COUNT FROM TO | whole FROM TO | check FROM TO"),
    };
    let memory = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
    let peak = memory.lines().find(|line| line.starts_with("VmHWM")).unwrap_or("").to_string();
    println!("{} took {:.2} s, {peak}: {done}", args[0], began.elapsed().as_secs_f64());
}
