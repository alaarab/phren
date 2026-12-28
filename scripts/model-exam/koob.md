# Koob quick reference

Koob uses TypeScript-like syntax with a small built-in library. Keep the
types and naming style of the surrounding code.

- Use `type Bin = { size: int }`, `Bin[]`, `string`, `boolean`, `int` or
  `number`. Give empty lists and maps a type. Declare one variable at a time.
- Assignment copies values, including nested objects and lists. Equality
  compares contents. Use `let` for mutation. A `const` freezes nested values.
- Use `function grow(ref bin: Bin, n: int) { bin.size += n }` to mutate a
  caller's variable. Call it as `grow(bin, n)`. Ordinary arguments are copies.
- Branch on a boolean, such as `s != ""`. Use `&&`, `||` and `ok ? a : b`
  for short-circuit evaluation. Use exhaustive `match` with `_` as a fallback.
- `0` infers a signed 64-bit integer. `0.0` and division produce a `number`.
  Use `Math.floor` or `Math.trunc` for integer quotients. Check `isInt(s)`
  before `parseInt(s)` because invalid input stops execution.
- Iterate with `for (const x of xs)`. For indices use a counting loop.
  List callbacks such as `map(x => x.size)` take the item alone.
  `sortBy(x => x.size)` returns a new, stable ordering. Lists also have
  `push`, `pop`, `slice`, `filter`, `includes`, `join` and `length`.
- Use `Record<string, int>` or integer keys. Test `k in m` or provide a
  default with `m[k] ?? 0`. Missing keys and out-of-range list accesses
  otherwise halt execution. `Object.keys(m)` returns keys in ascending order.
- String lengths and slice offsets count UTF-8 bytes. Iterate over characters
  with `for (const c of s)`. Use `lines()`, `words()`, `split(by)`, `trim()`,
  `startsWith(prefix)` and `replaceAll(old, replacement)`. No regular expressions.
- Console I/O requires `uses Console` on the function and its callers.
  `readInput()` returns all standard input. Print with `console.log(value)`.

Based on the [Koob language guide](https://github.com/alaarab/koob/blob/3d01d111f74780fa7a6c881adfc472da7dd12769/GUIDE.md).
