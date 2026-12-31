"""Minimal Mapbox Vector Tile reader for tests: point features of a tile as plain dicts.

Only what the water-body tiles use (protobuf varints, length-delimited fields, MoveTo points), so the tests
need no extra package.
"""
from __future__ import annotations

import struct


def _varint(b: bytes, i: int) -> tuple[int, int]:
    shift = val = 0
    while True:
        c = b[i]
        i += 1
        val |= (c & 0x7F) << shift
        if c < 0x80:
            return val, i
        shift += 7


def _fields(b: bytes):
    i = 0
    while i < len(b):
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
        yield num, wt, v


def _packed(b: bytes) -> list[int]:
    out, i = [], 0
    while i < len(b):
        v, i = _varint(b, i)
        out.append(v)
    return out


def _zz(n: int) -> int:
    return (n >> 1) ^ -(n & 1)


def _value(b: bytes):
    for num, wt, v in _fields(b):
        if num == 1:
            return v.decode()
        if num == 2:
            return struct.unpack("<f", v)[0]
        if num == 3:
            return struct.unpack("<d", v)[0]
        if num in (4, 5):
            return v if v < 2 ** 63 else v - 2 ** 64
        if num == 6:
            return _zz(v)
        if num == 7:
            return bool(v)
    return None


def decode(tile: bytes) -> dict[str, list[dict]]:
    """{layer name: [{"x": .., "y": .., **properties}]} (first point of each feature)."""
    layers: dict[str, list[dict]] = {}
    for num, _, lb in _fields(tile):
        if num != 3:
            continue
        name, keys, values, feats = "", [], [], []
        for n2, _, v in _fields(lb):
            if n2 == 1:
                name = v.decode()
            elif n2 == 2:
                feats.append(v)
            elif n2 == 3:
                keys.append(v.decode())
            elif n2 == 4:
                values.append(_value(v))
        out = []
        for fb in feats:
            props, geom = {}, []
            for n3, _, v in _fields(fb):
                if n3 == 2:
                    t = _packed(v)
                    props.update({keys[t[k]]: values[t[k + 1]] for k in range(0, len(t), 2)})
                elif n3 == 4:
                    geom = _packed(v)
            if len(geom) >= 3:
                props["x"], props["y"] = _zz(geom[1]), _zz(geom[2])
            out.append(props)
        layers[name] = out
    return layers
