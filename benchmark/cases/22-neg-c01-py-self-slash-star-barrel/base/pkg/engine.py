from typing import overload


class Evaluator:
    @overload
    def evaluate(self, expr: str, /) -> int: ...

    @overload
    def evaluate(self, expr: str, /, *, strict: bool) -> int: ...

    def evaluate(self, expr: str, /, *, strict: bool = False) -> int:
        return len(expr.strip()) if strict else len(expr)


def run_query(sql: str, *, limit: int = 100) -> list[str]:
    return [sql][:limit]
