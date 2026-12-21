from typing import overload


class Evaluator:
    @overload
    def evaluate(self, expr: str, /) -> int: ...

    @overload
    def evaluate(self, expr: str, /, *, strict: bool, timeout: float = 2.0) -> int: ...

    def evaluate(
        self,
        expr: str,
        /,
        *,
        strict: bool = False,
        timeout: float = 2.0,
    ) -> int:
        """Evaluate an expression string.

        Example snippet that is documentation only:
        def fake_broken():
            return 0
        """
        cleaned = expr.strip() if strict else expr
        return len(cleaned) if timeout > 0 else 0


def run_query(sql: str, *, limit: int = 100, timeout: float = 2.0) -> list[str]:
    """Run a synthetic query with optional timeout."""
    return [sql][:limit] if timeout > 0 else []
