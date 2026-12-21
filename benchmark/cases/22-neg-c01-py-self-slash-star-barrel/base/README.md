# Query Engine

## Usage

Import `Evaluator` and `run_query` from `pkg/__init__.py`:

```python
engine = Evaluator()
score = engine.evaluate("1+1")
rows = run_query("select 1")
```
