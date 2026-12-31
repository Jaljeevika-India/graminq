"""Mapbox Vector Tiles: join tiles of the same place made by different databases (app/federation.py).

A tile is a list of layers ("clusters", "points", "polygons", "boundaries", ...). Two tiles cannot simply be
appended: a map reads one layer per name, so the second "points" layer would hide the first. Layers of the same
name are joined instead: their features are kept as they are (geometry untouched) and their property names and
values are put into one shared table.
"""
from __future__ import annotations


def _varint(b: bytes, i: int) -> tuple[int, int]:
    shift = val = 0
    while True:
        c = b[i]
        i += 1
        val |= (c & 0x7F) << shift
        if c < 0x80:
            return val, i
        shift += 7


def _put_varint(n: int) -> bytes:
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def _fields(b: bytes):
    """(field number, wire type, value, raw bytes of the whole field)"""
    i = 0
    while i < len(b):
        start = i
        key, i = _varint(b, i)
        num, wt = key >> 3, key & 7
        if wt == 0:
            v, i = _varint(b, i)
        elif wt == 1:
            v, i = b[i:i + 8], i + 8
        elif wt == 2:
            n, i = _varint(b, i)
            v, i = b[i:i + n], i + n
        elif wt == 5:
            v, i = b[i:i + 4], i + 4
        else:
            raise ValueError(f"wire type {wt}")
        yield num, wt, v, b[start:i]


def _packed(b: bytes) -> list[int]:
    out, i = [], 0
    while i < len(b):
        v, i = _varint(b, i)
        out.append(v)
    return out


def _len_field(num: int, payload: bytes) -> bytes:
    return _put_varint(num << 3 | 2) + _put_varint(len(payload)) + payload


class _Layer:
    def __init__(self, name: str):
        self.name = name
        self.version: bytes | None = None      # raw field
        self.extent: bytes | None = None       # raw field
        self.keys: list[bytes] = []            # raw key strings
        self.values: list[bytes] = []          # raw Value messages (payload)
        self.key_ix: dict[bytes, int] = {}
        self.value_ix: dict[bytes, int] = {}
        self.features: list[bytes] = []        # encoded Feature messages (payload)

    def add(self, layer: bytes) -> None:
        keys, values, feats = [], [], []
        for num, _, v, raw in _fields(layer):
            if num == 15:
                self.version = self.version or raw
            elif num == 5:
                self.extent = self.extent or raw
            elif num == 3:
                keys.append(v)
            elif num == 4:
                values.append(v)
            elif num == 2:
                feats.append(v)
        kmap = [self._key(k) for k in keys]
        vmap = [self._value(v) for v in values]
        for f in feats:
            out = bytearray()
            for num, _, v, raw in _fields(f):
                if num == 2:                                   # tags: key/value index pairs
                    t = _packed(v)
                    re = b"".join(_put_varint(kmap[t[k]]) + _put_varint(vmap[t[k + 1]]) for k in range(0, len(t), 2))
                    out += _len_field(2, re)
                else:
                    out += raw
            self.features.append(bytes(out))

    def _key(self, k: bytes) -> int:
        if k not in self.key_ix:
            self.key_ix[k] = len(self.keys)
            self.keys.append(k)
        return self.key_ix[k]

    def _value(self, v: bytes) -> int:
        if v not in self.value_ix:
            self.value_ix[v] = len(self.values)
            self.values.append(v)
        return self.value_ix[v]

    def encode(self) -> bytes:
        out = bytearray(self.version or (_put_varint(15 << 3 | 0) + _put_varint(2)))
        out += _len_field(1, self.name.encode())
        for f in self.features:
            out += _len_field(2, f)
        for k in self.keys:
            out += _len_field(3, k)
        for v in self.values:
            out += _len_field(4, v)
        if self.extent:
            out += self.extent
        return bytes(out)


def merge(tiles: list[bytes]) -> bytes:
    """One tile with every layer of the given tiles; layers of the same name joined."""
    tiles = [t for t in tiles if t]
    if len(tiles) <= 1:
        return tiles[0] if tiles else b""
    layers: dict[str, _Layer] = {}
    for tile in tiles:
        for num, _, v, _raw in _fields(tile):
            if num != 3:
                continue
            name = next((n.decode() for k, _, n, _ in _fields(v) if k == 1), "")
            layers.setdefault(name, _Layer(name)).add(v)
    return b"".join(_len_field(3, layer.encode()) for layer in layers.values())
