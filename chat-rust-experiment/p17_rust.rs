//! Offline benchmark only. No JSON parser, runtime, sockets, or global cache.
use std::collections::HashMap;
use std::slice;
use std::time::Instant;

fn group(ids: &[u64], keys: &[&[u8]]) -> Vec<Vec<u64>> {
    let mut index = HashMap::new();
    let mut groups = Vec::new();
    for (&uid, &key) in ids.iter().zip(keys) {
        let slot = index.entry(key).or_insert_with(|| {
            groups.push(Vec::new());
            groups.len() - 1
        });
        groups[*slot].push(uid);
    }
    groups
}

/// # Safety
/// The local driver lends three arrays of n elements, each key readable for
/// lengths[i] bytes, and an exclusive output array of 2*n + 1 u64s. No retention.
#[no_mangle]
pub unsafe extern "C" fn group_wire(
    n: usize,
    ids: *const u64,
    pointers: *const *const u8,
    lengths: *const usize,
    output: *mut u64,
) -> usize {
    let ids = slice::from_raw_parts(ids, n);
    let pointers = slice::from_raw_parts(pointers, n);
    let lengths = slice::from_raw_parts(lengths, n);
    let keys: Vec<_> = pointers
        .iter()
        .zip(lengths)
        .map(|(&p, &len)| slice::from_raw_parts(p, len))
        .collect();
    let output = slice::from_raw_parts_mut(output, 2 * n + 1);

    let start = Instant::now();
    let groups = group(ids, &keys);
    output[0] = start.elapsed().as_nanos() as u64;

    // Stable group order, then stable recipient order: [count, uid..., count, uid...].
    let mut cursor = 1;
    for members in groups {
        output[cursor] = members.len() as u64;
        cursor += 1;
        output[cursor..cursor + members.len()].copy_from_slice(&members);
        cursor += members.len();
    }
    cursor
}
