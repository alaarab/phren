"""Interpret a bounded expression over a test vector. Never execute a model reply."""

import copy
import json
import math
import operator
import re

# Only the expression subset used in these edits is in scope. Tokens are data,
# including names after a dot. No reflection, dynamic calls or host objects.
TOKEN = re.compile(
    r"""[A-Za-z_]\w*|\d[\d_]*(?:\.(?![a-zA-Z_])\d*)?|"""
    r'''"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|'''
    r"""===|!==|==|!=|>=|<=|>>|<<|\*\*|::|&&|\|\||\?\?|[.!+*/%<>()\[\],?:-]""",
    re.ASCII,
)
LEVELS = ["?? ||", "&&", "== != === !==", "in < <= > >=", ">> <<", "+ -", "* / %", "**"]
PRECEDENCE = {op: n for n, level in enumerate(LEVELS, 1) for op in level.split()}


def remainder(a, b):
    # The sign follows the dividend. Preserve integer indices and map keys.
    if type(a) is int and type(b) is int:
        return (abs(a) % abs(b)) * (-1 if a < 0 else 1)
    return math.fmod(a, b)


BINARY = {
    "+": operator.add, "-": operator.sub, "*": operator.mul, "/": operator.truediv,
    "%": remainder, "==": operator.eq, "!=": operator.ne, "===": operator.eq,
    "!==": operator.ne, "<": operator.lt, "<=": operator.le, ">": operator.gt,
    ">=": operator.ge, ">>": operator.rshift, "<<": operator.lshift, "**": math.pow,
}
MATH = {"min": min, "max": max, "floor": math.floor, "ceil": math.ceil,
        "round": lambda x: math.floor(x + 0.5), "trunc": math.trunc,
        "abs": abs, "sqrt": math.sqrt, "hypot": math.hypot, "pow": math.pow}


class Parser:
    def __init__(self, text, row):
        self.names = set(row["inputs"])
        self.lang = row["path"].rsplit(".", 1)[1]
        self.tokens = []
        pos = 0
        while pos < len(text):
            if text[pos].isspace():
                pos += 1
                continue
            match = TOKEN.match(text, pos)
            if not match or len(self.tokens) >= 128:
                raise ValueError
            self.tokens.append(match[0])
            pos = match.end()
        self.tokens.reverse()

    def peek(self):
        return self.tokens[-1] if self.tokens else ""

    def take(self, expected):
        if self.tokens.pop() != expected:
            raise ValueError

    def arguments(self):
        self.take("(")
        args = []
        if self.peek() != ")":
            args.append(self.expression())
            while self.peek() == ",":
                self.tokens.pop()
                args.append(self.expression())
        self.take(")")
        return args

    def atom(self):
        token = self.tokens.pop()
        if token == "(":
            node = self.expression()
            self.take(")")
        elif token in ("!", "-"):
            return ("unary", token, self.atom())
        elif token[0] in ("'", '"'):
            if token[0] == "'":
                if self.lang == "rs":
                    raise ValueError
                token = '"' + token[1:-1].replace("\\'", "'").replace('"', '\\"') + '"'
            node = ("literal", json.loads(token))
        elif token[0].isdigit() or (token == "." and self.lang == "ts"):
            if token == ".":
                token += self.tokens.pop()
            node = ("literal", float(token) if "." in token else int(token))
        elif token in ("true", "false"):
            node = ("literal", token == "true")
        elif token in self.names:
            node = ("input", token)
        elif token == "Math" and self.lang != "rs":
            self.take(".")
            node = ("math", self.tokens.pop(), self.arguments())
        elif self.lang == "rs" and token in ("std", "core"):
            self.take("::")
            self.take("cmp")
            self.take("::")
            name = self.tokens.pop()
            args = self.arguments()
            if name not in ("min", "max") or len(args) != 2:
                raise ValueError
            node = ("math", name, args)
        elif token == "isInt" and self.lang == "koob":
            node = ("isInt", self.arguments())
        else:
            raise ValueError
        while self.peek() in (".", "["):
            if self.tokens.pop() == "[":
                node = ("index", node, self.expression())
                self.take("]")
            else:
                field = self.tokens.pop()
                if self.peek() == "(":
                    node = ("call", node, field, self.arguments())
                else:
                    node = ("field", node, field)
        return node

    def expression(self, level=0):
        left = self.atom()
        while PRECEDENCE.get(self.peek(), -1) >= level:
            op = self.tokens.pop()
            if self.lang != "ts" and op in ("===", "!=="):
                raise ValueError
            if self.lang == "rs" and op in ("in", "??", "**"):
                raise ValueError
            # Exponentiation associates to the right.
            right = self.expression(PRECEDENCE[op] + (0 if op == "**" else 1))
            left = ("binary", op, left, right)
        if level == 0 and self.lang != "rs" and self.peek() == "?":
            self.tokens.pop()
            yes = self.expression()
            self.take(":")
            left = ("choice", left, yes, self.expression())
        return left


def method(lang, obj, name, args):
    if lang == "rs":
        if name in ("min", "max"):
            other, = args
            return MATH[name](obj, other)
        if name == "clamp":
            lo, hi = args
            if lo > hi:
                raise ValueError
            return max(lo, min(hi, obj))
        if name == "saturating_sub":
            other, = args
            return max(obj - other, 0)
        if not args:
            if name == "is_some":
                return obj is not None
            if name == "is_none":
                return obj is None
            if name == "len":
                return len(obj)
            if name == "is_empty":
                return len(obj) == 0
        raise ValueError
    if isinstance(obj, set):
        if name != "has":
            raise ValueError
        key, = args
        return key in obj
    if name == "slice":
        start, *rest = args or [0]
        end, = rest or [None]
        if lang == "koob" and isinstance(obj, str):
            # A code point belongs to the slice containing its first UTF-8 byte.
            lo, hi, _ = slice(start, end).indices(len(obj.encode()))
            offset, result = 0, []
            for char in obj:
                if lo <= offset < hi:
                    result.append(char)
                offset += len(char.encode())
            return "".join(result)
        return obj[start:end]
    if name == "split":
        sep, = args
        return list(obj) if sep == "" else obj.split(sep)
    if name == "join":
        sep, = args
        return sep.join(obj)
    if name in ("startsWith", "endsWith"):
        part, = args
        return obj.startswith(part) if name == "startsWith" else obj.endswith(part)
    if name == "at":
        i, = args
        return obj[i]
    if name == "includes":
        key, = args
        return key in obj
    if not args:
        if name == "trim":
            return obj.strip()
        if name == "trimEnd":
            return obj.rstrip()
        if name == "shift":
            return obj.pop(0)
        if name == "sort" and lang == "koob":
            return sorted(obj)
    raise ValueError


def evaluate(node, env, lang):
    def read(child):
        return evaluate(child, env, lang)

    kind, *parts = node
    if kind == "literal":
        return parts[0]
    if kind == "input":
        return env[parts[0]]
    if kind == "math":
        name, args = parts
        return MATH[name](*map(read, args))
    if kind == "isInt":
        s, = map(read, parts[0])
        return bool(re.fullmatch(r"[+-]?[0-9]+", s)) and -(2**63) <= int(s) < 2**63
    if kind == "unary":
        op, child = parts
        return not read(child) if op == "!" else -read(child)
    if kind == "choice":
        condition, yes, no = parts
        return read(yes) if read(condition) else read(no)
    if kind == "call":
        obj, name, args = parts
        result = method(lang, read(obj), name, list(map(read, args)))
    elif kind == "field":
        obj, field = read(parts[0]), parts[1]
        if isinstance(obj, dict):
            return obj.get(field) if lang == "ts" else obj[field]
        if lang == "rs" and field in ("0", "1"):
            return obj[int(field)]
        if lang != "rs" and field == "length":
            return len(obj.encode()) if lang == "koob" and isinstance(obj, str) else len(obj)
        raise ValueError
    elif kind == "index":
        obj, key = map(read, parts)
        if isinstance(obj, dict):
            return obj.get(str(key))
        if type(key) is not int or key < 0:
            raise ValueError
        if key >= len(obj) and lang == "ts":
            return None
        return obj[key]
    else:
        op, left, right = parts
        a = read(left)
        if op == "&&":
            return a and read(right)
        if op == "||":
            return a or read(right)
        if op == "??":
            return read(right) if a is None else a
        b = read(right)
        if op == "in":
            return str(a) in b
        if op in ("*", "/", "%", "-", "**", "<<", ">>") and any(type(x) not in (int, float) for x in (a, b)):
            raise ValueError
        if op in ("<<", ">>") and not 0 <= b < 64:
            raise ValueError
        if lang == "rs" and op == "/" and type(a) is type(b) is int:
            return (abs(a) // abs(b)) * (-1 if (a < 0) != (b < 0) else 1)
        if op == "+" and (isinstance(a, (dict, list, bool)) or isinstance(b, (dict, list, bool))):
            raise ValueError
        if lang == "rs" and op == "-" and type(a) is int and a < b:
            raise ValueError  # unsigned counters in the Rust cases
        result = BINARY[op](a, b)
    if isinstance(result, (list, str)) and len(result) > 4096:
        raise ValueError
    if isinstance(result, int) and result.bit_length() > 128:
        raise ValueError
    return result


def reference(row):
    return row["reference"]


def assignable(node):
    if node[0] == "input":
        return True
    if node[0] in ("field", "index") or (node[0] == "call" and node[2] == "at"):
        return assignable(node[1])
    return False


def grade(row, answer):
    if not answer or len(answer) > 1024 or not row["tests"]:
        return False
    text = answer.strip()
    fence = re.fullmatch(r"```\w*\n(.*)\n```", text, re.S)
    try:
        parser = Parser(fence[1] if fence else text, row)
        tree = parser.expression()
        if parser.tokens or (row.get("place") and not assignable(tree)):
            return False
        for i, vector in enumerate(row["tests"]):
            *values, expected = vector
            env = dict(zip(row["inputs"], copy.deepcopy(values), strict=True))
            for name in row.get("sets", []):
                env[name] = set(env[name])
            for name in row.get("floats", []):
                env[name] = float(env[name])
            actual = evaluate(tree, env, parser.lang)
            if type(expected) in (int, float):
                if type(actual) not in (int, float) or not math.isclose(actual, expected, abs_tol=1e-8):
                    return False
            elif actual != expected or type(actual) is not type(expected):
                return False
            if "after" in row and env != row["after"][i]:
                return False
        return True
    except (ArithmeticError, AttributeError, LookupError, TypeError, ValueError, RecursionError):
        return False
