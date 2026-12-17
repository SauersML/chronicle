//! same DIR LEAST: which bytes of each body are new against the body before it (no common run of 32 bytes), and of those, which stand in the log
//! in a run of at least LEAST bytes. Prints "body from to kind place": kind 0 = in the log before the body's entry, 1 = only after it, 2 = nowhere.
use std::collections::HashMap;
const B: u64 = 0x100000001b3;
fn hash(b: &[u8]) -> u64 { b.iter().fold(0u64, |h, &x| h.wrapping_mul(B).wrapping_add(x as u64 + 1)) }
struct Index { w: usize, map: HashMap<u64, Vec<usize>>, done: usize }
impl Index {
    fn new(w: usize) -> Self { Index { w, map: HashMap::new(), done: 0 } }
    fn grow(&mut self, hay: &[u8], to: usize) {
        while self.done + self.w <= to { let v = self.map.entry(hash(&hay[self.done..self.done + self.w])).or_default(); if v.len() < 64 { v.push(self.done); } self.done += self.w; }
    }
    /// Runs of at least `least` bytes that `b` shares with hay[..to]: (from, to, place).
    fn runs(&self, b: &[u8], hay: &[u8], to: usize, least: usize) -> Vec<(usize, usize, usize)> {
        let (w, mut out, mut done, mut i) = (self.w, Vec::new(), 0, 0);
        if b.len() < w { return out; }
        let top = (1..w).fold(1u64, |p, _| p.wrapping_mul(B)); let mut h = hash(&b[..w]);
        loop {
            let mut best = (0, 0, 0);
            if let Some(v) = self.map.get(&h) { for &p in v { if hay[p..p + w] == b[i..i + w] {
                let back = b[done..i].iter().rev().zip(hay[..p].iter().rev()).take_while(|(x, y)| x == y).count();
                let ahead = b[i + w..].iter().zip(&hay[p + w..to]).take_while(|(x, y)| x == y).count();
                if back + w + ahead >= best.1 - best.0 { best = (i - back, i + w + ahead, p - back); }
            } } }
            if best.1 - best.0 >= least { out.push(best); done = best.1; i = best.1; if i + w > b.len() { return out; } h = hash(&b[i..i + w]); continue; }
            if i + w >= b.len() { return out; }
            h = h.wrapping_sub(top.wrapping_mul(b[i] as u64 + 1)).wrapping_mul(B).wrapping_add(b[i + w] as u64 + 1); i += 1;
        }
    }
}
fn gaps(runs: &[(usize, usize, usize)], len: usize) -> Vec<(usize, usize)> {
    let (mut at, mut out) = (0, Vec::new());
    for r in runs { if r.0 > at { out.push((at, r.0)); } at = r.1; }
    if at < len { out.push((at, len)); }
    out
}
fn main() {
    let a: Vec<String> = std::env::args().collect(); let least: usize = a[2].parse().unwrap(); let dir = &a[1]; let whole = a[3] == "whole";
    let log = std::fs::read(format!("{dir}/log")).unwrap(); let list = std::fs::read_to_string(format!("{dir}/list")).unwrap();
    let w = least / 2; let (mut early, mut all) = (Index::new(w), Index::new(w)); all.grow(&log, log.len());
    let mut last: Option<Vec<u8>> = None;
    for line in list.lines() {
        let (at, k) = line.split_once(' ').unwrap(); let at: usize = at.parse().unwrap(); let body = std::fs::read(format!("{dir}/{k}")).unwrap();
        if at >= early.done { early.grow(&log, at); }
        let skip = whole && k.parse::<usize>().unwrap() % 20 != 0;
        if let (Some(prev), false) = (&last, skip) {
            let mut one = Index::new(16); one.grow(prev, prev.len());
            let new = if whole { vec![(0, body.len())] } else { gaps(&one.runs(&body, prev, prev.len(), 32), body.len()) };
            for (s, e) in new {
                let part = &body[s..e]; let found = early.runs(part, &log, at, least);
                for r in &found { println!("{k} {} {} 0 {}", s + r.0, s + r.1, r.2); }
                for (x, y) in gaps(&found, part.len()) {
                    let later = all.runs(&part[x..y], &log, log.len(), least);
                    for r in &later { println!("{k} {} {} 1 {}", s + x + r.0, s + x + r.1, r.2); }
                    for (p, q) in gaps(&later, y - x) { println!("{k} {} {} 2 0", s + x + p, s + x + q); }
                }
            }
        }
        last = Some(body);
    }
}
