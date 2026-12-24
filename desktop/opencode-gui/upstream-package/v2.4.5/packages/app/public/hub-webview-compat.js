;(function () {
  'use strict'
  // Legacy WebView runtimes (older Android System WebView inside the HUB mobile shell)
  // lack URL.parse/canParse and the array copying methods the upstream bundle relies on.
  // Classic render-blocking install before any module chunk evaluates; native implementations
  // always win, so modern engines are untouched.
  function fallback(target, name, fn) {
    if (typeof target[name] !== 'function') Object.defineProperty(target, name, { value: fn, configurable: true, writable: true })
  }
  function parse(input, base) {
    try { return base === undefined ? new URL(input) : new URL(input, base) } catch { return null }
  }
  fallback(URL, 'parse', parse)
  fallback(URL, 'canParse', function (input, base) { return parse(input, base) !== null })
  fallback(Array.prototype, 'toSorted', function (compare) { return Array.from(this).sort(compare) })
  fallback(Array.prototype, 'toReversed', function () { return Array.from(this).reverse() })
  fallback(Array.prototype, 'toSpliced', function () { var copy = Array.from(this); copy.splice.apply(copy, arguments); return copy })
  fallback(Array.prototype, 'with', function (index, value) { var copy = Array.from(this); var offset = Math.trunc(+index) || 0; var i = offset < 0 ? copy.length + offset : offset; if (i < 0 || i >= copy.length) throw new RangeError('Invalid index'); copy[i] = value; return copy })
})()
