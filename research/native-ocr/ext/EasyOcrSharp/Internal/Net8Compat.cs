// net8 compatibility shim for the research integration (upstream EasyOcrSharp targets net10).
// System.Collections.Generic.OrderedDictionary<,> is net9+; upstream uses only Add/Count/enumeration
// in insertion order, which this minimal implementation provides. NOT for upstream submission —
// the correct fix upstream is multi-targeting with the real type where available.
#if NET8_0
namespace System.Collections.Generic;

internal class OrderedDictionary<TKey, TValue> : IEnumerable<KeyValuePair<TKey, TValue>> where TKey : notnull
{
    private readonly Dictionary<TKey, TValue> _inner;
    private readonly List<TKey> _order = new();

    public OrderedDictionary(int capacity, IEqualityComparer<TKey>? comparer = null)
    {
        _inner = new Dictionary<TKey, TValue>(capacity, comparer);
    }

    public int Count => _inner.Count;

    public TValue this[TKey key]
    {
        get => _inner[key];
        set
        {
            if (!_inner.ContainsKey(key))
                _order.Add(key);
            _inner[key] = value;
        }
    }

    public void Add(TKey key, TValue value)
    {
        _inner.Add(key, value);
        _order.Add(key);
    }

    public bool TryGetValue(TKey key, out TValue value) => _inner.TryGetValue(key, out value!);

    public IEnumerator<KeyValuePair<TKey, TValue>> GetEnumerator()
    {
        foreach (var key in _order)
            yield return new KeyValuePair<TKey, TValue>(key, _inner[key]);
    }

    Collections.IEnumerator Collections.IEnumerable.GetEnumerator() => GetEnumerator();
}
#endif
